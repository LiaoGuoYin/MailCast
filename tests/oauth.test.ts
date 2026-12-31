// @vitest-environment node
// happy-dom's Request drops forbidden headers such as Origin, which the
// same-origin guard tests depend on.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import { createAdminSession } from '../src/auth/session';
import { MAX_REGISTERED_CLIENTS, MAX_REGISTRATIONS_PER_NETWORK, networkBucket } from '../src/oauth/clients';
import { REFRESH_RETRY_LIMIT } from '../src/oauth/tokens';
import { createSqliteD1, type SqliteD1 } from './helpers/sqlite-d1';
import type { Env } from '../src/types';

// End-to-end OAuth 2.1 flow through the real Worker app (app.request), backed
// by an in-memory SQLite with every migration applied. All secrets below are
// test fixtures generated per run; nothing here is a real credential.

const ORIGIN = 'https://mail.example.test';
const MCP_URL = `${ORIGIN}/mcp`;
const REDIRECT = 'https://client.example.test/callback';
const ADMIN_PASSWORD = 'test-admin-password-0001';
// Fresh random vault key per run; never a real Secret.
const TOKEN_VAULT_KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');

let db: SqliteD1;
let env: Env;
let adminToken: string;

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

async function pkcePair() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return { verifier, challenge: b64url(digest) };
}

function request(path: string, init: RequestInit = {}) {
  return app.request(new URL(path, ORIGIN).toString(), init, env);
}

function admin(path: string, body: unknown = {}) {
  return request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function form(path: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
  return request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

function mcp(token: string | null, method: string, params: Record<string, unknown> = {}, origin = ORIGIN) {
  return app.request(new URL('/mcp', origin).toString(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }, env);
}

async function register(body: Record<string, unknown> = {}, ip = '') {
  const res = await request('/api/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(ip ? { 'CF-Connecting-IP': ip } : {}) },
    body: JSON.stringify({ client_name: 'Test Client', redirect_uris: [REDIRECT], ...body }),
  });
  return { res, json: await res.json() as Record<string, unknown> };
}

const READ_POLICY = { name: 'ChatGPT', scopes: ['mail:read'], prefixes: ['*'] };

async function authorizeQuery(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  return new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'state-123',
    resource: MCP_URL,
    scope: 'mail:read mail:send',
    ...extra,
  }).toString();
}

/** Registers a public client and walks the whole flow up to a token pair. */
async function connect(policy: Record<string, unknown> = READ_POLICY) {
  const { json: client } = await register();
  const clientId = String(client.client_id);
  const { verifier, challenge } = await pkcePair();
  const query = await authorizeQuery(clientId, challenge);
  const approve = await admin('/api/settings/mcp/oauth/approve', { query, policy });
  expect(approve.status).toBe(200);
  const redirectTo = new URL(String((await approve.json() as { redirect_to: string }).redirect_to));
  const code = redirectTo.searchParams.get('code') ?? '';
  const tokenRes = await form('/api/oauth/token', {
    grant_type: 'authorization_code',
    code,
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_verifier: verifier,
    resource: MCP_URL,
  });
  expect(tokenRes.status).toBe(200);
  const tokens = await tokenRes.json() as { access_token: string; refresh_token: string; scope: string; expires_in: number };
  return { clientId, code, verifier, tokens, redirectTo };
}

async function auditText(): Promise<string> {
  const rows = await db.prepare('SELECT action, summary, details FROM audit_logs').all<Record<string, string>>();
  return JSON.stringify(rows.results);
}

beforeEach(async () => {
  db = createSqliteD1();
  env = { DB: db, ADMIN_PASSWORD, TOKEN_VAULT_KEY } as unknown as Env;
  adminToken = (await createAdminSession(db, ADMIN_PASSWORD)).token;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('discovery', () => {
  it('serves protected resource metadata at the root and /mcp paths with open CORS', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const res = await request(path, { headers: { Origin: 'https://chatgpt.com' } });
      expect(res.status).toBe(200);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
      const body = await res.json() as Record<string, unknown>;
      expect(body.resource).toBe(MCP_URL);
      expect(body.authorization_servers).toEqual([ORIGIN]);
      expect(body.scopes_supported).toEqual(['mail:read', 'mail:send']);
    }
  });

  it('serves authorization server metadata advertising S256 and DCR, not CIMD', async () => {
    const res = await request('/.well-known/oauth-authorization-server');
    const body = await res.json() as Record<string, unknown>;
    expect(body.issuer).toBe(ORIGIN);
    expect(body.authorization_endpoint).toBe(`${ORIGIN}/api/oauth/authorize`);
    expect(body.token_endpoint).toBe(`${ORIGIN}/api/oauth/token`);
    expect(body.registration_endpoint).toBe(`${ORIGIN}/api/oauth/register`);
    expect(body.code_challenge_methods_supported).toEqual(['S256']);
    expect(body.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
    // ChatGPT prefers CIMD when advertised, and its document cannot be
    // fetched from a Worker, so it must not be advertised.
    expect(body).not.toHaveProperty('client_id_metadata_document_supported');
    expect(body.authorization_response_iss_parameter_supported).toBe(true);
  });

  it('answers /mcp without a token with a 401 pointing at the resource metadata', async () => {
    const res = await mcp(null, 'initialize');
    expect(res.status).toBe(401);
    const challenge = res.headers.get('WWW-Authenticate') ?? '';
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    expect(challenge).toContain('scope="mail:read mail:send"');
    expect(challenge).not.toContain('error=');
  });

  it('answers the OpenID discovery probe with a JSON 404', async () => {
    const res = await request('/.well-known/openid-configuration');
    expect(res.status).toBe(404);
    expect(res.headers.get('Content-Type')).toContain('application/json');
  });

  it('adds error="invalid_token" when a presented token is rejected', async () => {
    const res = await mcp(`mca_${'0'.repeat(43)}`, 'initialize');
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
  });
});

describe('dynamic client registration', () => {
  it('registers a public client by default and returns no secret', async () => {
    const { res, json } = await register();
    expect(res.status).toBe(201);
    expect(String(json.client_id)).toMatch(/^mcc_/);
    expect(json.client_secret).toBeUndefined();
    expect(json.token_endpoint_auth_method).toBe('none');
    expect(json.redirect_uris).toEqual([REDIRECT]);
  });

  it('rejects unsafe or malformed redirect URIs', async () => {
    for (const uri of ['http://evil.example.test/cb', 'https://a.test/cb#frag', 'https://user:pw@a.test/cb', 'javascript:alert(1)']) {
      const { res, json } = await register({ redirect_uris: [uri] });
      expect(res.status, uri).toBe(400);
      expect(json.error).toBe('invalid_redirect_uri');
    }
    const { res } = await register({ redirect_uris: ['http://127.0.0.1:8976/callback'] });
    expect(res.status).toBe(201);
  });

  it('rejects only metadata that cannot work, and replaces what it does not support (RFC 7591 §3.2.1)', async () => {
    expect((await register({ grant_types: ['client_credentials'] })).res.status).toBe(400);
    expect((await register({ response_types: ['token'] })).res.status).toBe(400);
    expect((await register({ token_endpoint_auth_method: 42 })).res.status).toBe(400);

    const tolerant = await register({
      grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'],
      token_endpoint_auth_method: 'private_key_jwt',
    });
    expect(tolerant.res.status).toBe(201);
    expect(tolerant.json.token_endpoint_auth_method).toBe('none');
    expect(tolerant.json.client_secret).toBeUndefined();
    expect(tolerant.json.grant_types).toEqual(['authorization_code', 'refresh_token']);
  });

  it('rate-limits registrations per network in D1, so the limit holds across isolates', async () => {
    for (let i = 0; i < MAX_REGISTRATIONS_PER_NETWORK; i += 1) {
      expect((await register({}, '203.0.113.5')).res.status).toBe(201);
    }
    const limited = await register({}, '203.0.113.5');
    expect(limited.res.status).toBe(429);
    expect(limited.json.error).toBe('slow_down');
    // Another network is unaffected.
    expect((await register({}, '198.51.100.7')).res.status).toBe(201);
    // The window slides: an hour later the network may register again.
    await db.prepare("UPDATE oauth_clients SET created_at = '2000-01-01T00:00:00.000Z'").run();
    expect((await register({}, '203.0.113.5')).res.status).toBe(201);
  });

  it('holds the per-network limit under concurrent registrations', async () => {
    const results = await Promise.all(
      Array.from({ length: MAX_REGISTRATIONS_PER_NETWORK + 10 }, () => register({}, '203.0.113.9')),
    );
    const statuses = results.map(({ res }) => res.status);
    expect(statuses.filter((status) => status === 201)).toHaveLength(MAX_REGISTRATIONS_PER_NETWORK);
    expect(statuses.filter((status) => status === 429)).toHaveLength(10);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM oauth_clients').first('n')).toBe(MAX_REGISTRATIONS_PER_NETWORK);
  });

  it('buckets IPv6 by /64', async () => {
    expect(networkBucket('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(networkBucket('2001:0db8:0001:0002:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64');
    expect(networkBucket('::1')).toBe('0:0:0:0::/64');
    expect(networkBucket('203.0.113.5')).toBe('203.0.113.5');
    for (let i = 0; i < MAX_REGISTRATIONS_PER_NETWORK; i += 1) await register({}, `2001:db8:1:2::${i.toString(16)}`);
    expect((await register({}, '2001:db8:1:2:abcd::1')).res.status).toBe(429);
    expect((await register({}, '2001:db8:1:3::1')).res.status).toBe(201);
  });

  it('at the cap, evicts the least recently used idle client but never one with a live grant', async () => {
    const { clientId: liveClient } = await connect();
    // Fill the table with stale, never-authorized registrations, older than the live one.
    await db.prepare(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
      INSERT INTO oauth_clients (client_id, redirect_uris, created_ip_bucket, created_at)
      SELECT 'mcc_filler' || i, '[]', 'filler', '2000-01-01T00:00:' || printf('%02d', i % 60) || '.000Z' FROM n
    `).bind(MAX_REGISTERED_CLIENTS - 1).run();
    const count = async () => (await db.prepare('SELECT COUNT(*) AS n FROM oauth_clients').first<number>('n'));
    expect(await count()).toBe(MAX_REGISTERED_CLIENTS);

    expect((await register()).res.status).toBe(201);
    expect(await count()).toBe(MAX_REGISTERED_CLIENTS);
    expect(await db.prepare('SELECT 1 AS x FROM oauth_clients WHERE client_id = ?').bind(liveClient).first('x')).toBe(1);
    // Concurrent registrations at the cap still evict one-for-one.
    const burst = await Promise.all(Array.from({ length: 5 }, (_, i) => register({}, `198.51.100.${i + 1}`)));
    expect(burst.map(({ res }) => res.status)).toEqual([201, 201, 201, 201, 201]);
    expect(await count()).toBe(MAX_REGISTERED_CLIENTS);

    // With every client backing a live grant, registration is refused rather
    // than evicting a working connection.
    await db.prepare("DELETE FROM oauth_clients WHERE client_id <> ?").bind(liveClient).run();
    await db.prepare(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
      INSERT INTO oauth_clients (client_id, redirect_uris, created_at) SELECT 'mcc_held' || i, '[]', '2000-01-01T00:00:00.000Z' FROM n
    `).bind(MAX_REGISTERED_CLIENTS - 1).run();
    await db.prepare(`
      INSERT INTO agent_tokens (token_hash, token_hint, kind, name, oauth_client_id, prefixes, scopes, created_at, updated_at)
      SELECT 'oauth:held' || client_id, '', 'oauth', 'held', client_id, '["*"]', '["mail:read"]', created_at, created_at
      FROM oauth_clients WHERE client_id LIKE 'mcc_held%'
    `).run();
    const refused = await register();
    expect(refused.res.status).toBe(503);
    expect(await count()).toBe(MAX_REGISTERED_CLIENTS);
  });
});

describe('authorization request validation', () => {
  it('never redirects an invalid request back to the client', async () => {
    const { json: client } = await register();
    const { challenge } = await pkcePair();
    const cases: Record<string, string>[] = [
      { redirect_uri: 'https://attacker.example.test/cb' },
      { code_challenge_method: 'plain' },
      { code_challenge: '' },
      { response_type: 'token' },
      { resource: 'https://other.example.test/mcp' },
      { client_id: 'mcc_unknown' },
    ];
    for (const override of cases) {
      const query = await authorizeQuery(String(client.client_id), challenge, override);
      const res = await request(`/api/oauth/authorize?${query}`);
      expect(res.status, JSON.stringify(override)).toBe(400);
      expect(res.headers.get('Location')).toBeNull();
      expect(res.headers.get('Content-Type')).toContain('text/html');
    }
  });

  it('matches a loopback redirect on any port but nothing else loosely (RFC 8252 §7.3)', async () => {
    const { json: client } = await register({ redirect_uris: ['http://127.0.0.1:1234/callback'] });
    const { challenge } = await pkcePair();
    const status = async (redirect: string) => (await request(`/api/oauth/authorize?${await authorizeQuery(String(client.client_id), challenge, { redirect_uri: redirect })}`)).status;
    expect(await status('http://127.0.0.1:1234/callback')).toBe(302);
    expect(await status('http://127.0.0.1:53111/callback')).toBe(302);
    expect(await status('http://127.0.0.1:53111/other')).toBe(400);
    expect(await status('http://localhost:53111/callback')).toBe(400);
    expect(await status('https://127.0.0.1:53111/callback')).toBe(400);
    expect(await status('http://127.0.0.1:53111/callback?x=1')).toBe(400);
  });

  it('sends a valid request to the console consent page with the query intact', async () => {
    const { json: client } = await register();
    const { challenge } = await pkcePair();
    const query = await authorizeQuery(String(client.client_id), challenge);
    const res = await request(`/api/oauth/authorize?${query}`);
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe(`/oauth/consent?${query}`);
  });
});

describe('consent', () => {
  it('requires an admin session for preview, approve and deny', async () => {
    const { json: client } = await register();
    const { challenge } = await pkcePair();
    const query = await authorizeQuery(String(client.client_id), challenge);
    for (const action of ['preview', 'approve', 'deny']) {
      const res = await request(`/api/settings/mcp/oauth/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, policy: READ_POLICY }),
      });
      expect(res.status, action).toBe(401);
    }
  });

  it('blocks cross-site approval even with a session', async () => {
    const { json: client } = await register();
    const { challenge } = await pkcePair();
    const res = await request('/api/settings/mcp/oauth/approve', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
        Origin: 'https://attacker.example.test',
      },
      body: JSON.stringify({ query: await authorizeQuery(String(client.client_id), challenge), policy: READ_POLICY }),
    });
    expect(res.status).toBe(403);
  });

  it('previews the client, redirect host and requested scopes', async () => {
    const { json: client } = await register();
    const { challenge } = await pkcePair();
    const res = await admin('/api/settings/mcp/oauth/preview', {
      query: await authorizeQuery(String(client.client_id), challenge, { scope: 'mail:read' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      client: Record<string, string>; requested_scopes: string[]; resource: string; scopes_requested: boolean; existing_grants: number;
    };
    expect(body.client.client_name).toBe('Test Client');
    expect(body.client).not.toHaveProperty('source');
    expect(body.client.redirect_host).toBe('client.example.test');
    expect(body.requested_scopes).toEqual(['mail:read']);
    expect(body.scopes_requested).toBe(true);
    expect(body.existing_grants).toBe(0);
    expect(body.resource).toBe(MCP_URL);
  });

  it('flags a request without MailCast scopes and one that would replace a grant', async () => {
    const { clientId } = await connect();
    const { challenge } = await pkcePair();
    const res = await admin('/api/settings/mcp/oauth/preview', {
      query: await authorizeQuery(clientId, challenge, { scope: 'openid offline_access' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { scopes_requested: boolean; requested_scopes: string[]; existing_grants: number };
    expect(body.scopes_requested).toBe(false);
    expect(body.requested_scopes).toEqual(['mail:read', 'mail:send']);
    expect(body.existing_grants).toBe(1);

    // A lapsed grant is no longer something the new consent replaces.
    await db.prepare("UPDATE agent_tokens SET expires_at = '2000-01-01T00:00:00.000Z' WHERE kind = 'oauth'").run();
    const lapsed = await admin('/api/settings/mcp/oauth/preview', { query: await authorizeQuery(clientId, challenge) });
    expect((await lapsed.json() as { existing_grants: number }).existing_grants).toBe(0);
  });

  it('refuses to grant scopes beyond what the client requested', async () => {
    const { json: client } = await register();
    const { challenge } = await pkcePair();
    const res = await admin('/api/settings/mcp/oauth/approve', {
      query: await authorizeQuery(String(client.client_id), challenge, { scope: 'mail:read' }),
      policy: { ...READ_POLICY, scopes: ['mail:read', 'mail:send'], recipient_policy: 'any' },
    });
    expect(res.status).toBe(400);
  });

  it('deny returns access_denied with state and iss to the registered redirect', async () => {
    const { json: client } = await register();
    const { challenge } = await pkcePair();
    const res = await admin('/api/settings/mcp/oauth/deny', {
      query: await authorizeQuery(String(client.client_id), challenge),
    });
    const target = new URL((await res.json() as { redirect_to: string }).redirect_to);
    expect(`${target.origin}${target.pathname}`).toBe(REDIRECT);
    expect(target.searchParams.get('error')).toBe('access_denied');
    expect(target.searchParams.get('state')).toBe('state-123');
    expect(target.searchParams.get('iss')).toBe(ORIGIN);
    expect(target.searchParams.get('code')).toBeNull();
  });
});

describe('token endpoint and MCP access', () => {
  it('issues a token pair that works on /mcp with only the granted scopes', async () => {
    const { tokens, redirectTo } = await connect();
    expect(redirectTo.searchParams.get('state')).toBe('state-123');
    expect(redirectTo.searchParams.get('iss')).toBe(ORIGIN);
    expect(tokens.access_token).toMatch(/^mca_/);
    expect(tokens.refresh_token).toMatch(/^mcr_/);
    expect(tokens.scope).toBe('mail:read');
    expect(tokens.expires_in).toBe(3600);

    const init = await mcp(tokens.access_token, 'initialize', { protocolVersion: '2025-06-18' });
    expect(init.status).toBe(200);
    const list = await mcp(tokens.access_token, 'tools/list');
    const names = ((await list.json() as { result: { tools: Array<{ name: string }> } }).result.tools).map((t) => t.name);
    expect(names).toContain('list_emails');
    expect(names).not.toContain('send_email');
  });

  it('lists the grant as an OAuth row in the console', async () => {
    await connect();
    const res = await request('/api/settings/mcp', { headers: { Authorization: `Bearer ${adminToken}` } });
    const { tokens } = await res.json() as { tokens: Array<Record<string, unknown>> };
    const grant = tokens.find((t) => t.kind === 'oauth');
    expect(grant).toMatchObject({
      name: 'ChatGPT', copy_state: 'oauth', oauth_connected: true, oauth_client_name: 'Test Client', oauth_redirect_host: 'client.example.test',
    });
  });

  it('marks a grant whose refresh token lapsed as needing a reconnect', async () => {
    await connect();
    await db.prepare("UPDATE oauth_tokens SET expires_at = '2000-01-01T00:00:00.000Z' WHERE kind = 'refresh'").run();
    const res = await request('/api/settings/mcp', { headers: { Authorization: `Bearer ${adminToken}` } });
    const { tokens } = await res.json() as { tokens: Array<Record<string, unknown>> };
    expect(tokens.find((t) => t.kind === 'oauth')).toMatchObject({ status: 'active', oauth_connected: false });
  });

  it('rejects the access token on a different audience (host)', async () => {
    const { tokens } = await connect();
    const res = await mcp(tokens.access_token, 'initialize', {}, 'https://other.example.test');
    expect(res.status).toBe(401);
  });

  it('rejects a wrong PKCE verifier', async () => {
    const { json: client } = await register();
    const { challenge } = await pkcePair();
    const approve = await admin('/api/settings/mcp/oauth/approve', {
      query: await authorizeQuery(String(client.client_id), challenge),
      policy: READ_POLICY,
    });
    const code = new URL((await approve.json() as { redirect_to: string }).redirect_to).searchParams.get('code') ?? '';
    const res = await form('/api/oauth/token', {
      grant_type: 'authorization_code',
      code,
      client_id: String(client.client_id),
      redirect_uri: REDIRECT,
      code_verifier: (await pkcePair()).verifier,
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe('invalid_grant');
  });

  it('rejects an expired authorization code', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { json: client } = await register();
    const { verifier, challenge } = await pkcePair();
    const approve = await admin('/api/settings/mcp/oauth/approve', {
      query: await authorizeQuery(String(client.client_id), challenge),
      policy: READ_POLICY,
    });
    const code = new URL((await approve.json() as { redirect_to: string }).redirect_to).searchParams.get('code') ?? '';
    vi.setSystemTime(Date.now() + 6 * 60 * 1000);
    const res = await form('/api/oauth/token', {
      grant_type: 'authorization_code', code, client_id: String(client.client_id), redirect_uri: REDIRECT, code_verifier: verifier,
    });
    expect(res.status).toBe(400);
  });

  it('revokes the whole grant when an authorization code is replayed', async () => {
    const { clientId, code, verifier, tokens } = await connect();
    const replay = await form('/api/oauth/token', {
      grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier,
    });
    expect(replay.status).toBe(400);
    expect((await mcp(tokens.access_token, 'initialize')).status).toBe(401);
    expect(await auditText()).toContain('auth.oauth.code_reuse');
  });

  it('a code burned by a failed check revokes nothing when replayed', async () => {
    const { clientId: other } = await connect();
    const { json: client } = await register();
    const { verifier, challenge } = await pkcePair();
    const approve = await admin('/api/settings/mcp/oauth/approve', {
      query: await authorizeQuery(String(client.client_id), challenge),
      policy: READ_POLICY,
    });
    const code = new URL((await approve.json() as { redirect_to: string }).redirect_to).searchParams.get('code') ?? '';
    const exchange = (codeVerifier: string) => form('/api/oauth/token', {
      grant_type: 'authorization_code', code, client_id: String(client.client_id), redirect_uri: REDIRECT, code_verifier: codeVerifier,
    });
    expect((await exchange((await pkcePair()).verifier)).status).toBe(400);
    // The right verifier no longer helps: the failed attempt burned the code.
    expect((await exchange(verifier)).status).toBe(400);
    expect(other).toMatch(/^mcc_/);
    const reuse = await db.prepare("SELECT summary, details FROM audit_logs WHERE action = 'auth.oauth.code_reuse'").first<{ summary: string; details: string }>();
    expect(reuse?.summary).toContain('没有需要吊销的授权');
    expect(JSON.parse(reuse?.details ?? '{}').revoked).toBe(false);
  });

  it('leaves the code unused when the issuing transaction fails, so a retry succeeds', async () => {
    const { json: client } = await register();
    const { verifier, challenge } = await pkcePair();
    const approve = await admin('/api/settings/mcp/oauth/approve', {
      query: await authorizeQuery(String(client.client_id), challenge),
      policy: READ_POLICY,
    });
    const code = new URL((await approve.json() as { redirect_to: string }).redirect_to).searchParams.get('code') ?? '';
    const exchange = () => form('/api/oauth/token', {
      grant_type: 'authorization_code', code, client_id: String(client.client_id), redirect_uri: REDIRECT, code_verifier: verifier,
    });
    const realBatch = db.batch.bind(db);
    const spy = vi.spyOn(db, 'batch').mockImplementationOnce(async (statements) => {
      // Run the real transaction but make its last statement fail, so the
      // whole batch rolls back as D1 would.
      const broken = [...statements, db.prepare('SELECT * FROM no_such_table')];
      return realBatch(broken);
    });
    expect((await exchange()).status).toBe(500);
    spy.mockRestore();
    const state = await db.prepare('SELECT used_at, grant_id FROM oauth_codes').first<{ used_at: string | null; grant_id: number | null }>();
    expect(state).toEqual({ used_at: null, grant_id: null });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM agent_tokens WHERE kind = 'oauth'").first('n')).toBe(0);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM oauth_tokens').first('n')).toBe(0);

    const retry = await exchange();
    expect(retry.status).toBe(200);
    expect((await mcp((await retry.json() as { access_token: string }).access_token, 'initialize')).status).toBe(200);
  });

  it('a concurrent exchange that loses the claim issues nothing and sees the winner as reuse', async () => {
    const { json: client } = await register();
    const { verifier, challenge } = await pkcePair();
    const approve = await admin('/api/settings/mcp/oauth/approve', {
      query: await authorizeQuery(String(client.client_id), challenge),
      policy: READ_POLICY,
    });
    const code = new URL((await approve.json() as { redirect_to: string }).redirect_to).searchParams.get('code') ?? '';
    const realBatch = db.batch.bind(db);
    vi.spyOn(db, 'batch').mockImplementationOnce(async (statements) => {
      // Another request claims the code between our read and our batch.
      await db.prepare("UPDATE oauth_codes SET used_at = ?, claim_id = 'winner'").bind(new Date().toISOString()).run();
      return realBatch(statements);
    });
    const res = await form('/api/oauth/token', {
      grant_type: 'authorization_code', code, client_id: String(client.client_id), redirect_uri: REDIRECT, code_verifier: verifier,
    });
    expect(res.status).toBe(400);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM agent_tokens WHERE kind = 'oauth'").first('n')).toBe(0);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM oauth_tokens').first('n')).toBe(0);
  });

  it('a new consent from the same client replaces its earlier grant', async () => {
    const first = await connect();
    const { verifier, challenge } = await pkcePair();
    const approve = await admin('/api/settings/mcp/oauth/approve', {
      query: await authorizeQuery(first.clientId, challenge),
      policy: READ_POLICY,
    });
    const code = new URL((await approve.json() as { redirect_to: string }).redirect_to).searchParams.get('code') ?? '';
    const res = await form('/api/oauth/token', {
      grant_type: 'authorization_code', code, client_id: first.clientId, redirect_uri: REDIRECT, code_verifier: verifier,
    });
    expect(res.status).toBe(200);
    const second = await res.json() as { access_token: string };
    expect((await mcp(first.tokens.access_token, 'initialize')).status).toBe(401);
    expect((await mcp(second.access_token, 'initialize')).status).toBe(200);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM agent_tokens WHERE kind = 'oauth' AND revoked_at IS NULL").first('n')).toBe(1);
    // Other clients' grants are untouched.
    const other = await connect();
    expect((await mcp(second.access_token, 'initialize')).status).toBe(200);
    expect((await mcp(other.tokens.access_token, 'initialize')).status).toBe(200);
  });

  it('does not let another client redeem the code', async () => {
    const { json: client } = await register();
    const { json: other } = await register();
    const { verifier, challenge } = await pkcePair();
    const approve = await admin('/api/settings/mcp/oauth/approve', {
      query: await authorizeQuery(String(client.client_id), challenge),
      policy: READ_POLICY,
    });
    const code = new URL((await approve.json() as { redirect_to: string }).redirect_to).searchParams.get('code') ?? '';
    const res = await form('/api/oauth/token', {
      grant_type: 'authorization_code', code, client_id: String(other.client_id), redirect_uri: REDIRECT, code_verifier: verifier,
    });
    expect(res.status).toBe(400);
  });

  it('accepts cross-origin token requests (browser-based MCP clients)', async () => {
    const res = await form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: 'mcr_x', client_id: 'mcc_x' }, {
      Origin: 'https://inspector.example.test',
    });
    // Rejected for the bad client, not by the console's same-origin guard.
    expect(res.status).toBe(401);
    expect((await res.json() as { error: string }).error).toBe('invalid_client');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('expires access tokens after their lifetime', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { tokens } = await connect();
    vi.setSystemTime(Date.now() + 3601 * 1000);
    expect((await mcp(tokens.access_token, 'initialize')).status).toBe(401);
  });
});

describe('refresh tokens', () => {
  it('rotates the refresh token and keeps the grant working', async () => {
    const { clientId, tokens } = await connect();
    const res = await form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(res.status).toBe(200);
    const next = await res.json() as { access_token: string; refresh_token: string };
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect((await mcp(next.access_token, 'initialize')).status).toBe(200);
  });

  it('lets a client whose refresh response was lost retry within the grace window, a bounded number of times', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { clientId, tokens } = await connect();
    const refresh = () => form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    const first = await refresh();
    expect(first.status).toBe(200);
    const lost = await first.json() as { access_token: string };
    vi.setSystemTime(Date.now() + 10_000);

    const retried: Array<{ access_token: string; refresh_token: string }> = [];
    for (let i = 0; i < REFRESH_RETRY_LIMIT; i += 1) {
      const retry = await refresh();
      expect(retry.status).toBe(200);
      retried.push(await retry.json() as { access_token: string; refresh_token: string });
    }
    // The budget is spent: refused, but inside the window nothing is revoked.
    expect((await refresh()).status).toBe(400);
    // Each retry supersedes the pair before it, so one chain stays live.
    expect((await mcp(lost.access_token, 'initialize')).status).toBe(401);
    expect((await mcp(retried[0].access_token, 'initialize')).status).toBe(401);
    const latest = retried[retried.length - 1];
    expect((await mcp(latest.access_token, 'initialize')).status).toBe(200);
    const audit = await auditText();
    expect(audit).toContain('auth.oauth.refresh_retry');
    expect(audit).toContain('请求已拒绝');

    // The successor from the last retry keeps rotating normally.
    const onward = await form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: latest.refresh_token, client_id: clientId });
    expect(onward.status).toBe(200);
  });

  it('revokes the grant when a rotated token is replayed after its successor was used, even inside the window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { clientId, tokens } = await connect();
    const refresh = async (refreshToken: string) => form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });
    const r1 = await (await refresh(tokens.refresh_token)).json() as { refresh_token: string };
    vi.setSystemTime(Date.now() + 5_000);
    const r2Res = await refresh(r1.refresh_token);
    expect(r2Res.status).toBe(200);
    const r2 = await r2Res.json() as { access_token: string; refresh_token: string };
    vi.setSystemTime(Date.now() + 5_000);

    // The client demonstrably received R1, so R0 coming back is a thief.
    expect((await refresh(tokens.refresh_token)).status).toBe(400);
    expect((await mcp(r2.access_token, 'initialize')).status).toBe(401);
    expect((await refresh(r2.refresh_token)).status).toBe(400);
    const reuse = await db.prepare("SELECT details FROM audit_logs WHERE action = 'auth.oauth.refresh_reuse'").first<{ details: string }>();
    expect(JSON.parse(reuse?.details ?? '{}').revoked).toBe(true);
  });

  it('revokes the grant when a successor superseded by a retry shows up', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { clientId, tokens } = await connect();
    const refresh = async (refreshToken: string) => form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });
    // A thief replays R0 inside the window; the real client still holds R1.
    const r1 = await (await refresh(tokens.refresh_token)).json() as { refresh_token: string };
    vi.setSystemTime(Date.now() + 5_000);
    const forked = await (await refresh(tokens.refresh_token)).json() as { access_token: string; refresh_token: string };
    expect((await mcp(forked.access_token, 'initialize')).status).toBe(200);

    // R1 was superseded; its use means two parties hold the chain.
    expect((await refresh(r1.refresh_token)).status).toBe(400);
    expect((await mcp(forked.access_token, 'initialize')).status).toBe(401);
    expect((await refresh(forked.refresh_token)).status).toBe(400);
  });

  it('never keeps two refresh chains alive for one grant', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { clientId, tokens } = await connect();
    const refresh = async (refreshToken: string) => form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });
    await refresh(tokens.refresh_token);
    vi.setSystemTime(Date.now() + 5_000);
    await refresh(tokens.refresh_token);
    const live = await db.prepare(`
      SELECT COUNT(*) AS n FROM oauth_tokens
      WHERE kind = 'refresh' AND revoked_at IS NULL AND rotated_at IS NULL
    `).first('n');
    expect(live).toBe(1);
  });

  it('leaves the refresh token unrotated when the rotation transaction fails', async () => {
    const { clientId, tokens } = await connect();
    const realBatch = db.batch.bind(db);
    const spy = vi.spyOn(db, 'batch').mockImplementationOnce(async (statements) => realBatch([...statements, db.prepare('SELECT * FROM no_such_table')]));
    const refresh = () => form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect((await refresh()).status).toBe(500);
    spy.mockRestore();
    const row = await db.prepare("SELECT rotated_at, reuse_count FROM oauth_tokens WHERE kind = 'refresh'").first<Record<string, unknown>>();
    expect(row).toEqual({ rotated_at: null, reuse_count: 0 });
    expect((await refresh()).status).toBe(200);
  });

  it('revokes the grant when an old refresh token is replayed after the grace window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { clientId, tokens } = await connect();
    const first = await form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    const next = await first.json() as { access_token: string; refresh_token: string };
    vi.setSystemTime(Date.now() + 120_000);
    const replay = await form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(replay.status).toBe(400);
    expect((await mcp(next.access_token, 'initialize')).status).toBe(401);
    const after = await form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: next.refresh_token, client_id: clientId });
    expect(after.status).toBe(400);
    const reuse = await db.prepare("SELECT summary, details FROM audit_logs WHERE action = 'auth.oauth.refresh_reuse'").first<{ summary: string; details: string }>();
    expect(reuse?.summary).toContain('已吊销');
    expect(JSON.parse(reuse?.details ?? '{}').revoked).toBe(true);
  });

  it('refuses a refresh that widens the scope', async () => {
    const { clientId, tokens } = await connect();
    const res = await form('/api/oauth/token', {
      grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId, scope: 'mail:read mail:send',
    });
    expect((await res.json() as { error: string }).error).toBe('invalid_scope');
  });

  it('ignores scopes it does not define and may narrow, but keeps the grant otherwise', async () => {
    const { clientId, tokens } = await connect({ ...READ_POLICY, scopes: ['mail:read', 'mail:send'], recipient_policy: 'any' });
    let refreshToken = tokens.refresh_token;
    const refresh = async (scope: string) => {
      const res = await form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, scope });
      expect(res.status, scope).toBe(200);
      const body = await res.json() as { refresh_token: string; scope: string };
      refreshToken = body.refresh_token;
      return body.scope;
    };
    expect(await refresh('offline_access')).toBe('mail:read mail:send');
    expect(await refresh('')).toBe('mail:read mail:send');
    expect(await refresh('mail:read offline_access')).toBe('mail:read');
    // Narrowing one access token does not shrink the grant behind the refresh token.
    expect(await refresh('mail:send')).toBe('mail:send');
  });
});

describe('revocation', () => {
  it('revoking the refresh token disconnects the client (RFC 7009)', async () => {
    const { clientId, tokens } = await connect();
    const res = await form('/api/oauth/revoke', { token: tokens.refresh_token, client_id: clientId });
    expect(res.status).toBe(200);
    expect((await mcp(tokens.access_token, 'initialize')).status).toBe(401);
  });

  it('rejects a malformed revocation request with 400, not 401', async () => {
    // client_id in the body contradicts the Basic credentials.
    const res = await form('/api/oauth/revoke', { token: 'mcr_x', client_id: 'mcc_a' }, {
      Authorization: `Basic ${btoa('mcc_b:mcs_fake')}`,
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe('invalid_request');
  });

  it('revoke-all also voids pending authorization codes', async () => {
    const { json: client } = await register();
    const { verifier, challenge } = await pkcePair();
    const approve = await admin('/api/settings/mcp/oauth/approve', {
      query: await authorizeQuery(String(client.client_id), challenge),
      policy: READ_POLICY,
    });
    const code = new URL((await approve.json() as { redirect_to: string }).redirect_to).searchParams.get('code') ?? '';
    const { tokens } = await connect();
    expect((await admin('/api/settings/mcp/tokens/revoke-all')).status).toBe(200);
    expect((await mcp(tokens.access_token, 'initialize')).status).toBe(401);
    const res = await form('/api/oauth/token', {
      grant_type: 'authorization_code', code, client_id: String(client.client_id), redirect_uri: REDIRECT, code_verifier: verifier,
    });
    expect(res.status).toBe(400);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM agent_tokens WHERE kind = 'oauth' AND revoked_at IS NULL").first('n')).toBe(0);
  });

  it('ignores revocation of another client’s token', async () => {
    const { tokens } = await connect();
    const { json: other } = await register();
    await form('/api/oauth/revoke', { token: tokens.refresh_token, client_id: String(other.client_id) });
    expect((await mcp(tokens.access_token, 'initialize')).status).toBe(200);
  });

  it('disconnecting a grant also voids the client’s pending authorization codes', async () => {
    const { clientId } = await connect();
    const { verifier, challenge } = await pkcePair();
    const approve = await admin('/api/settings/mcp/oauth/approve', { query: await authorizeQuery(clientId, challenge), policy: READ_POLICY });
    const code = new URL((await approve.json() as { redirect_to: string }).redirect_to).searchParams.get('code') ?? '';
    const row = await db.prepare("SELECT id FROM agent_tokens WHERE kind = 'oauth'").first<{ id: number }>();
    expect((await admin(`/api/settings/mcp/tokens/${row?.id}/revoke`)).status).toBe(200);
    const res = await form('/api/oauth/token', {
      grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier,
    });
    expect(res.status).toBe(400);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM agent_tokens WHERE kind = 'oauth' AND revoked_at IS NULL").first('n')).toBe(0);
  });

  it('disconnecting in the console kills access and refresh tokens', async () => {
    const { clientId, tokens } = await connect();
    const row = await db.prepare("SELECT id FROM agent_tokens WHERE kind = 'oauth'").first<{ id: number }>();
    expect((await admin(`/api/settings/mcp/tokens/${row?.id}/revoke`)).status).toBe(200);
    expect((await mcp(tokens.access_token, 'initialize')).status).toBe(401);
    const refresh = await form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(refresh.status).toBe(400);
  });
});

describe('confidential clients', () => {
  it('requires the client secret at the token endpoint', async () => {
    const { json: client } = await register({ token_endpoint_auth_method: 'client_secret_basic' });
    expect(String(client.client_secret)).toMatch(/^mcs_/);
    const noSecret = await form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: 'mcr_x', client_id: String(client.client_id) });
    expect(noSecret.status).toBe(401);

    const wrong = await form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: 'mcr_x' }, {
      Authorization: `Basic ${btoa(`${String(client.client_id)}:mcs_wrong`)}`,
    });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get('WWW-Authenticate')).toContain('Basic');

    const right = await form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: 'mcr_x' }, {
      Authorization: `Basic ${btoa(`${String(client.client_id)}:${String(client.client_secret)}`)}`,
    });
    // Authenticated; fails only on the bogus refresh token.
    expect(right.status).toBe(400);
    expect((await right.json() as { error: string }).error).toBe('invalid_grant');
  });
});

describe('client ID metadata documents', () => {
  it('treats a URL client_id as unknown and never fetches it', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { challenge } = await pkcePair();
    const res = await request(`/api/oauth/authorize?${await authorizeQuery('https://chatgpt.example.test/oauth/client.json', challenge)}`);
    expect(res.status).toBe(400);
    expect(res.headers.get('Location')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('static Agent Tokens: compatibility and copy', () => {
  async function createStatic(): Promise<{ id: number; token: string }> {
    const res = await admin('/api/settings/mcp/tokens', READ_POLICY);
    expect(res.status).toBe(201);
    const body = await res.json() as { token: string; item: { id: number } };
    return { id: body.item.id, token: body.token };
  }

  it('keeps working on /mcp unchanged', async () => {
    const { token } = await createStatic();
    expect(token).toMatch(/^mc_/);
    expect((await mcp(token, 'initialize')).status).toBe(200);
  });

  it('can be revealed again, without revoking it, and the reveal is audited without the secret', async () => {
    const { id, token } = await createStatic();
    const list = await request('/api/settings/mcp', { headers: { Authorization: `Bearer ${adminToken}` } });
    const listText = await list.text();
    expect(listText).not.toContain(token);
    expect(JSON.parse(listText).tokens[0].copy_state).toBe('available');

    const reveal = await admin(`/api/settings/mcp/tokens/${id}/reveal`);
    expect(reveal.status).toBe(200);
    expect((await reveal.json() as { token: string }).token).toBe(token);
    expect((await mcp(token, 'initialize')).status).toBe(200);

    const audit = await auditText();
    expect(audit).toContain('auth.agent_token.reveal');
    expect(audit).not.toContain(token);
  });

  it('stores only ciphertext and a hash, never the token itself', async () => {
    const { token } = await createStatic();
    const row = await db.prepare('SELECT * FROM agent_tokens').first<Record<string, unknown>>();
    expect(JSON.stringify(row)).not.toContain(token.slice(3));
    expect(String(row?.token_ciphertext)).toMatch(/^v1\./);
  });

  it('marks pre-vault tokens as legacy and offers a non-revoking reissue', async () => {
    const { id, token } = await createStatic();
    // Simulate a token created before migration 0007 (hash only).
    await db.prepare("UPDATE agent_tokens SET token_ciphertext = '' WHERE id = ?").bind(id).run();

    const list = await request('/api/settings/mcp', { headers: { Authorization: `Bearer ${adminToken}` } });
    expect((await list.json() as { tokens: Array<{ copy_state: string }> }).tokens[0].copy_state).toBe('legacy');
    expect((await admin(`/api/settings/mcp/tokens/${id}/reveal`)).status).toBe(409);

    const reissue = await admin(`/api/settings/mcp/tokens/${id}/reissue`);
    expect(reissue.status).toBe(201);
    const fresh = await reissue.json() as { token: string; item: { id: number; copy_state: string; name: string } };
    expect(fresh.token).not.toBe(token);
    expect(fresh.item.copy_state).toBe('available');

    // The original keeps working until the administrator revokes it.
    expect((await mcp(token, 'initialize')).status).toBe(200);
    expect((await mcp(fresh.token, 'initialize')).status).toBe(200);
    const revealed = await admin(`/api/settings/mcp/tokens/${fresh.item.id}/reveal`);
    expect((await revealed.json() as { token: string }).token).toBe(fresh.token);
  });

  it('keeps copy working across an ADMIN_PASSWORD rotation', async () => {
    const { id, token } = await createStatic();
    env = { DB: db, ADMIN_PASSWORD: 'rotated-admin-password-0002', TOKEN_VAULT_KEY } as unknown as Env;
    adminToken = (await createAdminSession(db, env.ADMIN_PASSWORD)).token;
    const reveal = await admin(`/api/settings/mcp/tokens/${id}/reveal`);
    expect((await reveal.json() as { token: string }).token).toBe(token);
  });

  it('reports key_changed after TOKEN_VAULT_KEY rotation while the token still authenticates', async () => {
    const { id, token } = await createStatic();
    env = { ...env, TOKEN_VAULT_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64') } as Env;

    const list = await request('/api/settings/mcp', { headers: { Authorization: `Bearer ${adminToken}` } });
    expect((await list.json() as { tokens: Array<{ copy_state: string }> }).tokens[0].copy_state).toBe('key_changed');
    expect((await admin(`/api/settings/mcp/tokens/${id}/reveal`)).status).toBe(409);
    expect((await mcp(token, 'initialize')).status).toBe(200);
    // Reissue under the new key works and leaves the original alone.
    const reissue = await admin(`/api/settings/mcp/tokens/${id}/reissue`);
    expect(reissue.status).toBe(201);
    expect((await mcp(token, 'initialize')).status).toBe(200);
  });

  for (const [label, key] of [['missing', undefined], ['invalid', 'too-short'], ['the admin password', ADMIN_PASSWORD]] as const) {
    it(`fails safe when TOKEN_VAULT_KEY is ${label}: hash-only tokens, copy disabled, nothing revoked`, async () => {
      const before = await createStatic();
      env = { DB: db, ADMIN_PASSWORD, ...(key === undefined ? {} : { TOKEN_VAULT_KEY: key }) } as unknown as Env;

      const settings = await request('/api/settings/mcp', { headers: { Authorization: `Bearer ${adminToken}` } });
      const body = await settings.json() as { token_vault: string; tokens: Array<{ id: number; copy_state: string }> };
      expect(body.token_vault).toBe(key === undefined ? 'missing' : 'invalid');
      expect(body.tokens.find((t) => t.id === before.id)?.copy_state).toBe('vault_disabled');
      const reveal = await admin(`/api/settings/mcp/tokens/${before.id}/reveal`);
      expect(reveal.status).toBe(409);
      expect((await reveal.json() as { error: string }).error).toContain('TOKEN_VAULT_KEY');
      expect((await admin(`/api/settings/mcp/tokens/${before.id}/reissue`)).status).toBe(409);
      expect((await mcp(before.token, 'initialize')).status).toBe(200);

      // A token created now is shown once and stored as a hash only.
      const created = await admin('/api/settings/mcp/tokens', READ_POLICY);
      expect(created.status).toBe(201);
      const fresh = await created.json() as { token: string; item: { id: number; copy_state: string } };
      expect(fresh.item.copy_state).toBe('vault_disabled');
      const row = await db.prepare('SELECT token_ciphertext FROM agent_tokens WHERE id = ?').bind(fresh.item.id).first<string>('token_ciphertext');
      expect(row).toBe('');
      expect((await mcp(fresh.token, 'initialize')).status).toBe(200);
    });
  }

  it('cannot reveal an OAuth grant or a revoked token', async () => {
    await connect();
    const oauth = await db.prepare("SELECT id FROM agent_tokens WHERE kind = 'oauth'").first<{ id: number }>();
    expect((await admin(`/api/settings/mcp/tokens/${oauth?.id}/reveal`)).status).not.toBe(200);

    const { id } = await createStatic();
    await admin(`/api/settings/mcp/tokens/${id}/revoke`);
    expect((await admin(`/api/settings/mcp/tokens/${id}/reveal`)).status).not.toBe(200);
  });

  it('an OAuth access token cannot be used as a static token and vice versa', async () => {
    const { tokens } = await connect();
    // Strip the prefix so the handler routes it to the static verifier.
    expect((await mcp(`mc_${tokens.access_token.slice(4)}`, 'initialize')).status).toBe(401);
    const { token } = await createStatic();
    expect((await mcp(`mca_${token.slice(3)}`, 'initialize')).status).toBe(401);
  });
});

describe('secret hygiene', () => {
  it('never writes token values into the audit log', async () => {
    const { clientId, tokens } = await connect();
    await form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    const audit = await auditText();
    expect(audit).toContain('auth.oauth.approve');
    expect(audit).toContain('auth.oauth.token_issue');
    expect(audit).not.toMatch(/mc[arso]?_[A-Za-z0-9_-]{20,}/);
  });
});

describe('maintenance', () => {
  it('prunes expired OAuth state but keeps live grants and recently registered clients', async () => {
    const { pruneOAuthState } = await import('../src/oauth/tokens');
    vi.useFakeTimers({ toFake: ['Date'] });
    const { tokens } = await connect();
    await register(); // never completes an authorization
    vi.setSystemTime(Date.now() + 8 * 86_400_000);
    await pruneOAuthState(db);
    const count = async (table: string) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>('n'));
    expect(await count('oauth_codes')).toBe(0);
    // An unused registration is kept for a long idle window, not days.
    expect(await count('oauth_clients')).toBe(2);
    // The access token expired and was removed; the refresh token is still live.
    expect(await count('oauth_tokens')).toBe(1);
    expect(tokens.refresh_token).toMatch(/^mcr_/);
  });

  it('prunes long-idle clients unless they back a live grant (ChatGPT reuses its client)', async () => {
    const { pruneOAuthState } = await import('../src/oauth/tokens');
    vi.useFakeTimers({ toFake: ['Date'] });
    const { clientId } = await connect({ ...READ_POLICY, expires_in_days: null });
    await register();
    vi.setSystemTime(Date.now() + 120 * 86_400_000);
    await pruneOAuthState(db);
    const ids = (await db.prepare('SELECT client_id FROM oauth_clients').all<{ client_id: string }>()).results.map((r) => r.client_id);
    expect(ids).toEqual([clientId]);
  });
});
