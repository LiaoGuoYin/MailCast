// @vitest-environment node
// happy-dom's Request drops forbidden headers such as Origin, which the
// same-origin guard tests depend on.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import { createAdminSession } from '../src/auth/session';
import { clearClientMetadataCache, resetRegistrationRateLimit } from '../src/oauth/clients';
import { createSqliteD1, type SqliteD1 } from './helpers/sqlite-d1';
import type { Env } from '../src/types';

// End-to-end OAuth 2.1 flow through the real Worker app (app.request), backed
// by an in-memory SQLite with every migration applied. All secrets below are
// test fixtures generated per run; nothing here is a real credential.

const ORIGIN = 'https://mail.example.test';
const MCP_URL = `${ORIGIN}/mcp`;
const REDIRECT = 'https://client.example.test/callback';
const ADMIN_PASSWORD = 'test-admin-password-0001';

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

async function register(body: Record<string, unknown> = {}) {
  const res = await request('/api/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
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
  env = { DB: db, ADMIN_PASSWORD } as unknown as Env;
  adminToken = (await createAdminSession(db, ADMIN_PASSWORD)).token;
  resetRegistrationRateLimit();
  clearClientMetadataCache();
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

  it('serves authorization server metadata advertising S256, DCR and CIMD', async () => {
    const res = await request('/.well-known/oauth-authorization-server');
    const body = await res.json() as Record<string, unknown>;
    expect(body.issuer).toBe(ORIGIN);
    expect(body.authorization_endpoint).toBe(`${ORIGIN}/api/oauth/authorize`);
    expect(body.token_endpoint).toBe(`${ORIGIN}/api/oauth/token`);
    expect(body.registration_endpoint).toBe(`${ORIGIN}/api/oauth/register`);
    expect(body.code_challenge_methods_supported).toEqual(['S256']);
    expect(body.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
    expect(body.client_id_metadata_document_supported).toBe(true);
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

  it('adds error="invalid_token" when a presented token is rejected', async () => {
    const res = await mcp('mca_not-a-real-token-value-000000000000000000', 'initialize');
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

  it('rejects unsupported grant types and auth methods', async () => {
    expect((await register({ grant_types: ['client_credentials'] })).res.status).toBe(400);
    expect((await register({ token_endpoint_auth_method: 'private_key_jwt' })).res.status).toBe(400);
  });

  it('rate-limits registrations per IP', async () => {
    let last = 0;
    for (let i = 0; i < 21; i += 1) last = (await register()).res.status;
    expect(last).toBe(429);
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
    const body = await res.json() as { client: Record<string, string>; requested_scopes: string[]; resource: string };
    expect(body.client.client_name).toBe('Test Client');
    expect(body.client.source).toBe('registered');
    expect(body.client.redirect_host).toBe('client.example.test');
    expect(body.requested_scopes).toEqual(['mail:read']);
    expect(body.resource).toBe(MCP_URL);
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
    expect(grant).toMatchObject({ name: 'ChatGPT', copy_state: 'oauth', oauth_client_name: 'Test Client', oauth_redirect_host: 'client.example.test' });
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

  it('tolerates a concurrent retry within the grace window without revoking', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { clientId, tokens } = await connect();
    const first = await form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    const next = await first.json() as { access_token: string };
    vi.setSystemTime(Date.now() + 10_000);
    const retry = await form('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(retry.status).toBe(400);
    expect((await mcp(next.access_token, 'initialize')).status).toBe(200);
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
    expect(await auditText()).toContain('auth.oauth.refresh_reuse');
  });

  it('refuses a refresh that widens the scope', async () => {
    const { clientId, tokens } = await connect();
    const res = await form('/api/oauth/token', {
      grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId, scope: 'mail:read mail:send',
    });
    expect((await res.json() as { error: string }).error).toBe('invalid_scope');
  });
});

describe('revocation', () => {
  it('revoking the refresh token disconnects the client (RFC 7009)', async () => {
    const { clientId, tokens } = await connect();
    const res = await form('/api/oauth/revoke', { token: tokens.refresh_token, client_id: clientId });
    expect(res.status).toBe(200);
    expect((await mcp(tokens.access_token, 'initialize')).status).toBe(401);
  });

  it('ignores revocation of another client’s token', async () => {
    const { tokens } = await connect();
    const { json: other } = await register();
    await form('/api/oauth/revoke', { token: tokens.refresh_token, client_id: String(other.client_id) });
    expect((await mcp(tokens.access_token, 'initialize')).status).toBe(200);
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

describe('client ID metadata documents (ChatGPT)', () => {
  const CIMD_ID = 'https://chatgpt.example.test/oauth/client.json';

  function stubMetadata(doc: Record<string, unknown>) {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(doc), { headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('accepts a URL client_id whose document lists the redirect', async () => {
    const fetchMock = stubMetadata({ client_id: CIMD_ID, client_name: 'ChatGPT', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'private_key_jwt' });
    const { challenge } = await pkcePair();
    const res = await admin('/api/settings/mcp/oauth/preview', { query: await authorizeQuery(CIMD_ID, challenge) });
    expect(res.status).toBe(200);
    const body = await res.json() as { client: Record<string, string> };
    expect(body.client).toMatchObject({ source: 'metadata', client_host: 'chatgpt.example.test', client_name: 'ChatGPT' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('rejects a document whose client_id does not match its URL', async () => {
    stubMetadata({ client_id: 'https://evil.example.test/client.json', redirect_uris: [REDIRECT] });
    const { challenge } = await pkcePair();
    const res = await request(`/api/oauth/authorize?${await authorizeQuery(CIMD_ID, challenge)}`);
    expect(res.status).toBe(400);
  });

  it('rejects a redirect the document does not list', async () => {
    stubMetadata({ client_id: CIMD_ID, redirect_uris: ['https://chatgpt.example.test/other'] });
    const { challenge } = await pkcePair();
    const res = await request(`/api/oauth/authorize?${await authorizeQuery(CIMD_ID, challenge)}`);
    expect(res.status).toBe(400);
    expect(res.headers.get('Location')).toBeNull();
  });

  it('refuses to fetch metadata from private or loopback hosts', async () => {
    const fetchMock = stubMetadata({});
    const { challenge } = await pkcePair();
    for (const id of ['https://127.0.0.1/client.json', 'https://localhost/client.json', 'http://chatgpt.example.test/client.json']) {
      const res = await request(`/api/oauth/authorize?${await authorizeQuery(id, challenge)}`);
      expect(res.status, id).toBe(400);
    }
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

  it('reports key_changed after ADMIN_PASSWORD rotation while the token still authenticates', async () => {
    const { id, token } = await createStatic();
    env = { DB: db, ADMIN_PASSWORD: 'rotated-admin-password-0002' } as unknown as Env;
    adminToken = (await createAdminSession(db, env.ADMIN_PASSWORD)).token;

    const list = await request('/api/settings/mcp', { headers: { Authorization: `Bearer ${adminToken}` } });
    expect((await list.json() as { tokens: Array<{ copy_state: string }> }).tokens[0].copy_state).toBe('key_changed');
    expect((await admin(`/api/settings/mcp/tokens/${id}/reveal`)).status).toBe(409);
    expect((await mcp(token, 'initialize')).status).toBe(200);
  });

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
  it('prunes expired OAuth state but keeps live grants', async () => {
    const { pruneOAuthState } = await import('../src/oauth/tokens');
    vi.useFakeTimers({ toFake: ['Date'] });
    const { tokens } = await connect();
    await register(); // never completes an authorization
    vi.setSystemTime(Date.now() + 8 * 86_400_000);
    await pruneOAuthState(db);
    const count = async (table: string) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>('n'));
    expect(await count('oauth_codes')).toBe(0);
    expect(await count('oauth_clients')).toBe(1);
    // The access token expired and was removed; the refresh token is still live.
    expect(await count('oauth_tokens')).toBe(1);
    expect(tokens.refresh_token).toMatch(/^mcr_/);
  });
});
