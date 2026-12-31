// @vitest-environment node
// happy-dom's Request drops forbidden headers such as Origin, which the
// same-origin tests depend on.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import { createAdminSession } from '../src/auth/session';
import type { Env } from '../src/types';
import { MemoryKV } from './helpers/memory-kv';
import { createSqliteD1, type SqliteD1 } from './helpers/sqlite-d1';

// The OAuth flow through the real Worker app, with the real migrations on
// SQLite. The library has its own protocol tests; these cover what MailCast
// configures or adds. All secrets are generated per run.

const ORIGIN = 'https://mail.example.test';
const REDIRECT = 'https://client.example.test/callback';
const CONSENT = '/api/settings/mcp/oauth';
const POLICY = { name: 'ChatGPT', scopes: ['mail:read'], prefixes: ['*'] };
const randomSecret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32)));

let db: SqliteD1;
let kv: MemoryKV;
let env: Env;
let session: string;

type Json = Record<string, any>;
type Tokens = { access_token: string; refresh_token: string; scope: string };

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const send = (path: string, init: RequestInit = {}) => app.request(new URL(path, ORIGIN).toString(), init, env, ctx);

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return send(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
}
const admin = (path: string, body: unknown = {}) => post(path, body, { Authorization: `Bearer ${session}` });
const listTokens = async () => (await (await send('/api/settings/mcp', {
  headers: { Authorization: `Bearer ${session}` },
})).json() as Json).tokens as Json[];

function tokenRequest(fields: Record<string, string>, headers: Record<string, string> = {}) {
  return send('/api/oauth/token', { method: 'POST', headers, body: new URLSearchParams(fields) });
}

function mcp(token: string | null, method = 'tools/list', origin = ORIGIN) {
  return post(`${origin}/mcp`, { jsonrpc: '2.0', id: 1, method }, token ? { Authorization: `Bearer ${token}` } : {});
}

function register(metadata: Json = {}, ip = '192.0.2.1') {
  return post('/api/oauth/register', {
    client_name: 'Test Client', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', ...metadata,
  }, { 'CF-Connecting-IP': ip });
}

interface Authorization { clientId: string; verifier: string; query: string }

async function startAuthorization(params: Record<string, string> = {}, clientId?: string): Promise<Authorization> {
  const id = clientId ?? (await (await register()).json() as Json).client_id as string;
  const verifier = randomSecret().toString('base64url');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const query = new URLSearchParams({
    client_id: id,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: Buffer.from(digest).toString('base64url'),
    code_challenge_method: 'S256',
    state: 'state-1',
    scope: 'mail:read mail:send',
    resource: `${ORIGIN}/mcp`,
    ...params,
  });
  return { clientId: id, verifier, query: query.toString() };
}

async function approve(auth: Authorization, policy: Json = POLICY): Promise<string> {
  const res = await admin(`${CONSENT}/approve`, { query: auth.query, policy });
  expect(res.status).toBe(200);
  return new URL((await res.json() as Json).redirect_to).searchParams.get('code')!;
}

const redeem = (auth: Authorization, code: string, extra: Record<string, string> = {}) => tokenRequest({
  grant_type: 'authorization_code', client_id: auth.clientId, redirect_uri: REDIRECT, code_verifier: auth.verifier, code, ...extra,
});
const refresh = (clientId: string, token: string, extra: Record<string, string> = {}) => tokenRequest({
  grant_type: 'refresh_token', client_id: clientId, refresh_token: token, ...extra,
});

async function connect(policy: Json = POLICY, clientId?: string) {
  const auth = await startAuthorization({}, clientId);
  const code = await approve(auth, policy);
  const res = await redeem(auth, code);
  expect(res.status).toBe(200);
  return { ...auth, code, tokens: await res.json() as Tokens };
}

async function expectError(res: Response, status: number, error: string) {
  expect({ status: res.status, error: (await res.json() as Json).error }).toEqual({ status, error });
}

const vaultKey = () => randomSecret().toString('base64');

beforeEach(async () => {
  vi.stubGlobal('scheduler', { wait: vi.fn(async () => {}) });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  db = createSqliteD1();
  kv = new MemoryKV();
  env = {
    DB: db, OAUTH_KV: kv, ADMIN_PASSWORD: 'test-admin-password-0001', TOKEN_VAULT_KEY: vaultKey(),
  } as unknown as Env;
  session = (await createAdminSession(db, env.ADMIN_PASSWORD)).token;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('discovery', () => {
  it('leads from a 401 to the resource and authorization server metadata', async () => {
    const challenge = (await mcp(null)).headers.get('WWW-Authenticate')!;
    expect(challenge).not.toContain('error=');
    const prmUrl = challenge.match(/resource_metadata="([^"]+)"/)![1];
    const resource = await (await send(prmUrl)).json() as Json;
    expect(resource).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });

    const server = await (await send('/.well-known/oauth-authorization-server')).json() as Json;
    expect(server).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/consent`,
      token_endpoint: `${ORIGIN}/api/oauth/token`,
      registration_endpoint: `${ORIGIN}/api/oauth/register`,
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['mail:read', 'mail:send'],
    });
    // ChatGPT would prefer CIMD over registration if this were advertised.
    expect(server.client_id_metadata_document_supported).toBeFalsy();
  });

  it('marks a rejected token as invalid_token', async () => {
    for (const token of ['garbage', 'a:b:c', `admin:${'x'.repeat(600)}:c`, `mc_${'x'.repeat(43)}`]) {
      const res = await mcp(token);
      expect(res.status).toBe(401);
      expect(res.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
    }
  });
});

describe('client registration', () => {
  it('rejects unsafe redirect URIs', async () => {
    for (const uri of ['javascript:alert(1)', 'data:text/html,x', 'not a url']) {
      expect((await register({ redirect_uris: [uri] })).status).toBe(400);
    }
  });

  it('limits registrations per IP and in total, also when they arrive at once', async () => {
    const statuses = async (ips: string[]) => (await Promise.all(ips.map((ip) => register({}, ip)))).map((r) => r.status);
    const sameIp = await statuses(Array(15).fill('192.0.2.1'));
    expect(sameIp.filter((status) => status === 201)).toHaveLength(10);
    expect(sameIp.filter((status) => status === 429)).toHaveLength(5);
    const manyIps = await statuses(Array.from({ length: 95 }, (_, i) => `198.51.100.${i}`));
    expect(manyIps.filter((status) => status === 201)).toHaveLength(90);
    vi.useFakeTimers({ now: Date.now() + 25 * 60 * 60 * 1000, toFake: ['Date'] });
    expect(await statuses(['192.0.2.1'])).toEqual([201]);
  });

  it('never fetches a URL client_id', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { query } = await startAuthorization({}, 'https://attacker.example.test/client.json');
    expect((await admin(`${CONSENT}/preview`, { query })).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('consent', () => {
  it('requires an admin session and a same-origin request', async () => {
    const { query } = await startAuthorization();
    for (const action of ['preview', 'approve', 'deny']) {
      const body = { query, policy: POLICY };
      expect((await post(`${CONSENT}/${action}`, body)).status).toBe(401);
      expect((await post(`${CONSENT}/${action}`, body, {
        Authorization: `Bearer ${session}`, Origin: 'https://attacker.example.test',
      })).status).toBe(403);
    }
  });

  it('previews who asks for what', async () => {
    const preview = async (scope: string) => (await admin(`${CONSENT}/preview`, {
      query: (await startAuthorization({ scope })).query,
    })).json();
    expect(await preview('mail:read offline_access')).toMatchObject({
      client: { client_name: 'Test Client', redirect_host: 'client.example.test' },
      requested_scopes: ['mail:read'],
      scopes_requested: true,
      resource: `${ORIGIN}/mcp`,
    });
    expect(await preview('')).toMatchObject({ requested_scopes: ['mail:read', 'mail:send'], scopes_requested: false });
  });

  it('reports an invalid request to the administrator instead of redirecting', async () => {
    const invalid: Record<string, string>[] = [
      { redirect_uri: 'https://attacker.example.test/callback' },
      { redirect_uri: `${REDIRECT}/extra` },
      { client_id: 'unknown' },
      { response_type: 'token' },
      { code_challenge_method: 'plain' },
      { code_challenge: '' },
      { resource: 'https://other.example.test/mcp' },
      { scope: 'admin' },
    ];
    for (const params of invalid) {
      const res = await admin(`${CONSENT}/approve`, { query: (await startAuthorization(params)).query, policy: POLICY });
      expect([params, res.status]).toEqual([params, 400]);
      expect(await res.json()).not.toHaveProperty('redirect_to');
    }
  });

  it('requires PKCE from confidential clients too', async () => {
    const client = await (await register({ token_endpoint_auth_method: 'client_secret_post' })).json() as Json;
    expect(client.client_secret).toBeTruthy();
    const { query } = await startAuthorization({ code_challenge: '', code_challenge_method: '' }, client.client_id);
    const res = await admin(`${CONSENT}/approve`, { query, policy: POLICY });
    expect(res.status).toBe(400);
    expect((await res.json() as Json).error).toContain('PKCE');
  });

  it('cannot grant more than the client requested', async () => {
    const { query } = await startAuthorization({ scope: 'mail:read' });
    const policy = { ...POLICY, scopes: ['mail:read', 'mail:send'], recipient_policy: 'any' };
    const res = await admin(`${CONSENT}/approve`, { query, policy });
    expect(res.status).toBe(400);
    expect((await res.json() as Json).error).toContain('不能超出');
  });

  it('returns access_denied with state and issuer on denial', async () => {
    const { query } = await startAuthorization();
    const { redirect_to } = await (await admin(`${CONSENT}/deny`, { query })).json() as Json;
    const url = new URL(redirect_to);
    expect(url.origin + url.pathname).toBe(REDIRECT);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ error: 'access_denied', state: 'state-1', iss: ORIGIN });
  });
});

describe('authorization code', () => {
  it('connects a client with exactly the approved policy', async () => {
    const { tokens } = await connect();
    expect(tokens.scope).toBe('mail:read');
    const { result } = await (await mcp(tokens.access_token)).json() as Json;
    const names = result.tools.map((tool: Json) => tool.name);
    expect(names).toContain('list_emails');
    expect(names).not.toContain('send_email');
    expect(await listTokens()).toMatchObject([{ kind: 'oauth', name: 'ChatGPT', status: 'active', copyable: false }]);
  });

  it('accepts token requests from another origin', async () => {
    const auth = await startAuthorization();
    const res = await tokenRequest({
      grant_type: 'authorization_code', client_id: auth.clientId, redirect_uri: REDIRECT,
      code_verifier: auth.verifier, code: await approve(auth),
    }, { Origin: 'https://client.example.test' });
    expect(res.status).toBe(200);
  });

  it('is bound to the PKCE verifier, client, redirect URI and resource', async () => {
    const other = await startAuthorization();
    for (const [extra, error] of [
      [{ code_verifier: randomSecret().toString('base64url') }, 'invalid_grant'],
      [{ client_id: other.clientId }, 'invalid_grant'],
      [{ redirect_uri: 'https://client.example.test/other' }, 'invalid_grant'],
      [{ resource: 'https://other.example.test/mcp' }, 'invalid_target'],
    ] as [Record<string, string>, string][]) {
      const auth = await startAuthorization();
      await expectError(await redeem(auth, await approve(auth), extra), 400, error);
    }
    expect(await listTokens()).toEqual([]);
  });

  it('expires', async () => {
    const auth = await startAuthorization();
    const code = await approve(auth);
    vi.useFakeTimers({ now: Date.now() + 11 * 60 * 1000, toFake: ['Date'] });
    await expectError(await redeem(auth, code), 400, 'invalid_grant');
  });

  it('works once: a replay is refused and ends the grant', async () => {
    const { tokens, code, ...auth } = await connect();
    await expectError(await redeem(auth, code), 400, 'invalid_grant');
    await expectError(await refresh(auth.clientId, tokens.refresh_token), 400, 'invalid_grant');
  });

  it('works once even when KV still serves the unused code', async () => {
    const auth = await startAuthorization();
    const code = await approve(auth);
    const beforeRedemption = new Map(kv.store);
    const first = await redeem(auth, code);
    const { access_token } = await first.json() as Tokens;
    expect((await mcp(access_token)).status).toBe(200);
    // Another location may read the old grant record for up to a minute.
    for (const [key, value] of beforeRedemption) kv.store.set(key, value);
    await expectError(await redeem(auth, code), 400, 'invalid_grant');
    expect((await mcp(access_token)).status).toBe(401);
  });

  it('has at most one winner among concurrent redemptions', async () => {
    const auth = await startAuthorization();
    const code = await approve(auth);
    const results = await Promise.all(Array.from({ length: 5 }, () => redeem(auth, code)));
    expect(results.filter((res) => res.status === 200).length).toBeLessThanOrEqual(1);
    for (const res of results.filter((r) => r.status === 200)) {
      expect((await mcp((await res.json() as Tokens).access_token)).status).toBe(401);
    }
  });

  it('can be retried when KV refuses the write, and leaves KV time between writes', async () => {
    const auth = await startAuthorization();
    const code = await approve(auth);
    expect(scheduler.wait).toHaveBeenCalledWith(1100);
    const put = vi.spyOn(kv, 'put').mockRejectedValueOnce(new Error('KV PUT failed: 429 Too Many Requests'));
    expect((await redeem(auth, code)).ok).toBe(false);
    expect(put).toHaveBeenCalled();
    expect(await listTokens()).toEqual([]);
    const retry = await redeem(auth, code);
    expect(retry.status).toBe(200);
    expect((await mcp((await retry.json() as Tokens).access_token)).status).toBe(200);
  });

  it('leaves the earlier connection alone until it is redeemed, and is cleaned up if it never is', async () => {
    const { clientId, tokens } = await connect();
    await approve(await startAuthorization({}, clientId));
    expect((await mcp(tokens.access_token)).status).toBe(200);
    const pending = () => db.prepare("SELECT COUNT(*) AS n FROM agent_tokens WHERE token_hash GLOB 'oauth-pending:*'").first('n');
    expect(await pending()).toBe(1);
    vi.useFakeTimers({ now: Date.now() + 2 * 60 * 60 * 1000, toFake: ['Date'] });
    await approve(await startAuthorization());
    expect(await pending()).toBe(1);
  });

  it('replaces the client’s earlier grant, but no other client’s', async () => {
    const other = await connect();
    const first = await connect();
    const second = await connect(POLICY, first.clientId);
    expect((await mcp(first.tokens.access_token)).status).toBe(401);
    expect((await mcp(second.tokens.access_token)).status).toBe(200);
    expect((await mcp(other.tokens.access_token)).status).toBe(200);
  });
});

describe('access and refresh tokens', () => {
  it('are only valid for this host', async () => {
    const { tokens } = await connect();
    expect((await mcp(tokens.access_token, 'tools/list', 'https://other.example.test')).status).toBe(401);
  });

  it('expire after an hour and can be refreshed', async () => {
    const { clientId, tokens } = await connect();
    vi.useFakeTimers({ now: Date.now() + 61 * 60 * 1000, toFake: ['Date'] });
    expect((await mcp(tokens.access_token)).status).toBe(401);
    const res = await refresh(clientId, tokens.refresh_token);
    expect(res.status).toBe(200);
    expect((await mcp((await res.json() as Tokens).access_token)).status).toBe(200);
  });

  it('rotate: a lost response can be retried, but a superseded token is dead', async () => {
    const { clientId, tokens } = await connect();
    expect((await refresh(clientId, tokens.refresh_token)).status).toBe(200);
    const retried = await (await refresh(clientId, tokens.refresh_token)).json() as Tokens;
    expect(retried.refresh_token).not.toBe(tokens.refresh_token);
    // Using the new token retires the one before it.
    expect((await refresh(clientId, retried.refresh_token)).status).toBe(200);
    await expectError(await refresh(clientId, tokens.refresh_token), 400, 'invalid_grant');
  });

  it('may narrow the scope but never widen it', async () => {
    const { clientId, tokens } = await connect({
      ...POLICY, scopes: ['mail:read', 'mail:send'], recipient_policy: 'any',
    });
    const toolNames = async (accessToken: string) => ((await (await mcp(accessToken)).json() as Json)
      .result.tools as Json[]).map((tool) => tool.name);
    const narrowed = await (await refresh(clientId, tokens.refresh_token, { scope: 'mail:read' })).json() as Tokens;
    expect(await toolNames(tokens.access_token)).toContain('send_email');
    expect(await toolNames(narrowed.access_token)).not.toContain('send_email');

    const readOnly = await connect();
    const res = await refresh(readOnly.clientId, readOnly.tokens.refresh_token, { scope: 'mail:read mail:send' });
    expect(await toolNames((await res.json() as Tokens).access_token)).not.toContain('send_email');
  });

  it('belong to one client', async () => {
    const { tokens } = await connect();
    const other = await startAuthorization();
    await expectError(await refresh(other.clientId, tokens.refresh_token), 400, 'invalid_grant');
    await tokenRequest({ token: tokens.refresh_token, client_id: other.clientId });
    expect((await mcp(tokens.access_token)).status).toBe(200);
  });

  it('require the secret of a confidential client', async () => {
    const client = await (await register({ token_endpoint_auth_method: 'client_secret_post' })).json() as Json;
    const auth = await startAuthorization({}, client.client_id);
    const code = await approve(auth);
    await expectError(await redeem(auth, code), 401, 'invalid_client');
    expect((await redeem(auth, code, { client_secret: client.client_secret })).status).toBe(200);
  });

  it('stop at the expiry the administrator chose', async () => {
    const { clientId, tokens } = await connect({ ...POLICY, expires_in_days: 1 });
    vi.useFakeTimers({ now: Date.now() + 25 * 60 * 60 * 1000, toFake: ['Date'] });
    await expectError(await refresh(clientId, tokens.refresh_token), 400, 'invalid_grant');
  });
});

describe('revocation', () => {
  it('by the client ends both tokens (RFC 7009)', async () => {
    const { clientId, tokens } = await connect();
    expect((await tokenRequest({ token: tokens.refresh_token, client_id: clientId })).status).toBe(200);
    expect((await mcp(tokens.access_token)).status).toBe(401);
    await expectError(await refresh(clientId, tokens.refresh_token), 400, 'invalid_grant');
  });

  it('in the console takes effect at once, whatever KV still holds', async () => {
    const { clientId, tokens } = await connect();
    const [{ id }] = await listTokens();
    expect((await admin(`/api/settings/mcp/tokens/${id}/revoke`)).status).toBe(200);
    expect((await mcp(tokens.access_token)).status).toBe(401);
    await expectError(await refresh(clientId, tokens.refresh_token), 400, 'invalid_grant');
  });

  it('of everything also voids approved codes that were not redeemed yet', async () => {
    const auth = await startAuthorization();
    const code = await approve(auth);
    expect(await listTokens()).toEqual([]);
    expect((await admin('/api/settings/mcp/tokens/revoke-all')).status).toBe(200);
    await expectError(await redeem(auth, code), 400, 'invalid_grant');
  });
});

describe('static Agent Tokens', () => {
  async function createStatic() {
    const res = await admin('/api/settings/mcp/tokens', POLICY);
    expect(res.status).toBe(201);
    return await res.json() as { token: string; item: Json };
  }
  const reveal = (id: number) => admin(`/api/settings/mcp/tokens/${id}/reveal`);

  it('work without the KV binding and are untouched by OAuth', async () => {
    const { token } = await createStatic();
    await connect();
    delete (env as Partial<Env>).OAUTH_KV;
    expect((await mcp(token)).status).toBe(200);
    expect(await listTokens()).toHaveLength(2);
    const other = await mcp('garbage');
    expect(other.status).toBe(503);
    expect((await other.json() as Json).error).toContain('OAUTH_KV');
  });

  it('can be copied again, which is audited, while D1 never holds the plaintext', async () => {
    const { token, item } = await createStatic();
    expect(item.copyable).toBe(true);
    expect(await (await reveal(item.id)).json()).toMatchObject({ token, item: { id: item.id } });
    expect((await mcp(token)).status).toBe(200);

    const { tokens } = await connect();
    const stored = JSON.stringify([
      (await db.prepare('SELECT * FROM agent_tokens').all()).results,
      (await db.prepare('SELECT * FROM audit_logs').all()).results,
    ]);
    expect(stored).toContain('auth.agent_token.reveal');
    expect(stored).toContain('auth.oauth.approve');
    for (const secret of [token.slice(3), tokens.access_token, tokens.refresh_token]) {
      expect(stored).not.toContain(secret);
    }
  });

  it('stay valid but cannot be copied when no current key can open them', async () => {
    const { token, item } = await createStatic();
    const cases: [string | undefined, string][] = [
      [vaultKey(), 'ready'], // rotated
      [undefined, 'missing'],
      ['too-short', 'invalid'],
      [env.ADMIN_PASSWORD, 'invalid'],
    ];
    for (const [key, status] of cases) {
      env = { ...env, TOKEN_VAULT_KEY: key };
      const settings = await (await send('/api/settings/mcp', {
        headers: { Authorization: `Bearer ${session}` },
      })).json() as Json;
      expect(settings.token_vault).toBe(status);
      expect(settings.tokens.find((t: Json) => t.id === item.id)).toMatchObject({ copyable: false, status: 'active' });
      expect((await reveal(item.id)).status).toBe(409);
      expect((await mcp(token)).status).toBe(200);
    }
    // Created without a usable key: shown once and stored as a hash only.
    const later = await createStatic();
    expect(later.item.copyable).toBe(false);
    expect(await db.prepare('SELECT token_ciphertext FROM agent_tokens WHERE id = ?').bind(later.item.id)
      .first('token_ciphertext')).toBe('');
  });

  it('cannot be revealed once revoked, nor can an OAuth grant', async () => {
    const { item } = await createStatic();
    await admin(`/api/settings/mcp/tokens/${item.id}/revoke`);
    await connect();
    for (const { id } of await listTokens()) expect((await reveal(id)).status).toBe(409);
  });
});
