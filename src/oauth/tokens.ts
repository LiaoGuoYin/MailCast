import {
  agentTokenColumns,
  createOAuthGrant,
  principalFromRow,
  type CreateAgentTokenInput,
} from '../auth/agent-token';
import type { AgentPrincipal } from '../auth/principal';
import type { AgentScope, AgentTokenRow } from '../types';
import type { AuthorizationRequest } from './authorize';
import { parseScopes } from './authorize';
import { touchClient } from './clients';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTHORIZATION_CODE_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  normalizeResource,
} from './config';
import { randomCredential, sha256Base64Url, verifyPkce } from './crypto';

const CODE_PREFIX = 'mco_';
export const ACCESS_TOKEN_PREFIX = 'mca_';
const REFRESH_TOKEN_PREFIX = 'mcr_';
const ACCESS_TOKEN_RE = /^mca_[A-Za-z0-9_-]{43}$/;
const REFRESH_TOKEN_RE = /^mcr_[A-Za-z0-9_-]{43}$/;
const CODE_RE = /^mco_[A-Za-z0-9_-]{43}$/;
// Two refreshes racing (a client retrying after a timeout) look like reuse.
// Inside this window the late one just fails; after it, reuse means the
// refresh token leaked and the whole grant is revoked.
const REFRESH_REUSE_GRACE_MS = 60 * 1000;

export type TokenError = { error: string; description: string };

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export interface GrantEvent {
  kind: 'issued' | 'refreshed' | 'code_reuse' | 'refresh_reuse';
  grantId: number | null;
  clientId: string;
}

interface CodeRow {
  code_hash: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  code_challenge: string;
  resource: string;
  scopes: string;
  grant_policy: string;
  grant_id: number | null;
  expires_at: string;
  used_at: string | null;
}

interface StoredTokenRow {
  token_hash: string;
  kind: 'access' | 'refresh';
  grant_id: number;
  client_id: string;
  resource: string;
  scopes: string;
  expires_at: string;
  rotated_at: string | null;
  revoked_at: string | null;
}

// ---- Authorization codes ----

export async function issueAuthorizationCode(
  db: D1Database,
  request: AuthorizationRequest,
  policy: CreateAgentTokenInput,
  now = new Date(),
): Promise<string> {
  const code = randomCredential(CODE_PREFIX);
  await db.prepare(`
    INSERT INTO oauth_codes
      (code_hash, client_id, client_name, redirect_uri, code_challenge, resource,
       scopes, grant_policy, grant_id, expires_at, used_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)
  `).bind(
    await sha256Base64Url(code),
    request.client.clientId,
    // The client's self-reported name, shown next to the administrator's
    // own grant name so the console can tell which app holds the grant.
    request.client.clientName,
    request.redirectUri,
    request.codeChallenge,
    request.resource,
    JSON.stringify(policy.scopes),
    JSON.stringify(policy),
    new Date(now.getTime() + AUTHORIZATION_CODE_TTL_SECONDS * 1000).toISOString(),
    now.toISOString(),
  ).run();
  return code;
}

export async function exchangeAuthorizationCode(
  db: D1Database,
  input: { code: string; clientId: string; redirectUri: string | null; codeVerifier: string; resource: string | null },
  now = new Date(),
): Promise<{ ok: true; tokens: TokenResponse; event: GrantEvent } | { ok: false; error: TokenError; event?: GrantEvent }> {
  const invalid = (description: string): { ok: false; error: TokenError } => ({
    ok: false,
    error: { error: 'invalid_grant', description },
  });
  if (!CODE_RE.test(input.code)) return invalid('Invalid authorization code');
  const codeHash = await sha256Base64Url(input.code);
  const row = await db.prepare(`
    SELECT code_hash, client_id, client_name, redirect_uri, code_challenge, resource,
           scopes, grant_policy, grant_id, expires_at, used_at
    FROM oauth_codes
    WHERE code_hash = ?
  `).bind(codeHash).first<CodeRow>();
  if (!row) return invalid('Invalid authorization code');

  const nowIso = now.toISOString();
  // Claim the code before checking anything else, atomically, so two
  // concurrent exchanges cannot both succeed. A failed check still burns it.
  const claim = await db.prepare(`
    UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL
  `).bind(nowIso, codeHash).run();
  if (Number(claim.meta.changes ?? 0) !== 1) {
    // OAuth 2.1 §4.1.3: a reused code means it leaked; revoke what it issued.
    const fresh = await db.prepare('SELECT grant_id FROM oauth_codes WHERE code_hash = ?')
      .bind(codeHash).first<{ grant_id: number | null }>();
    const grantId = fresh?.grant_id ?? row.grant_id;
    if (grantId) await revokeGrant(db, grantId, nowIso);
    return { ...invalid('Authorization code was already used'), event: { kind: 'code_reuse', grantId, clientId: row.client_id } };
  }

  if (row.expires_at <= nowIso) return invalid('Authorization code expired');
  if (row.client_id !== input.clientId) return invalid('Authorization code was issued to another client');
  if (input.redirectUri !== null && input.redirectUri !== row.redirect_uri) {
    return invalid('redirect_uri does not match the authorization request');
  }
  if (input.resource !== null && normalizeResource(input.resource) !== row.resource) {
    return { ok: false, error: { error: 'invalid_target', description: 'resource does not match the authorization request' } };
  }
  if (!await verifyPkce(input.codeVerifier, row.code_challenge)) {
    return invalid('PKCE verification failed');
  }

  let policy: CreateAgentTokenInput;
  try {
    policy = JSON.parse(row.grant_policy) as CreateAgentTokenInput;
  } catch {
    return invalid('Authorization code is corrupt');
  }
  const grantId = await createOAuthGrant(db, policy, {
    clientId: row.client_id,
    clientName: row.client_name,
    redirectUri: row.redirect_uri,
  }, now);
  await db.prepare('UPDATE oauth_codes SET grant_id = ? WHERE code_hash = ?').bind(grantId, codeHash).run();
  await touchClient(db, row.client_id, nowIso);

  const grantExpiresAt = policy.expiresInDays === null
    ? null
    : new Date(now.getTime() + policy.expiresInDays * 86_400_000).toISOString();
  const tokens = await issueTokenPair(db, {
    grantId,
    clientId: row.client_id,
    resource: row.resource,
    scopes: parseScopeJson(row.scopes),
    grantExpiresAt,
  }, now);
  return { ok: true, tokens, event: { kind: 'issued', grantId, clientId: row.client_id } };
}

// ---- Refresh ----

export async function refreshAccessToken(
  db: D1Database,
  input: { refreshToken: string; clientId: string; scope: string | null; resource: string | null },
  now = new Date(),
): Promise<{ ok: true; tokens: TokenResponse; event: GrantEvent } | { ok: false; error: TokenError; event?: GrantEvent }> {
  const invalid = (description: string): { ok: false; error: TokenError } => ({
    ok: false,
    error: { error: 'invalid_grant', description },
  });
  if (!REFRESH_TOKEN_RE.test(input.refreshToken)) return invalid('Invalid refresh token');
  const tokenHash = await sha256Base64Url(input.refreshToken);
  const row = await db.prepare(`
    SELECT token_hash, kind, grant_id, client_id, resource, scopes, expires_at, rotated_at, revoked_at
    FROM oauth_tokens
    WHERE token_hash = ? AND kind = 'refresh'
  `).bind(tokenHash).first<StoredTokenRow>();
  if (!row) return invalid('Invalid refresh token');
  if (row.client_id !== input.clientId) return invalid('Refresh token was issued to another client');

  const nowIso = now.toISOString();
  if (row.revoked_at) return invalid('Refresh token was revoked');
  if (row.rotated_at) return handleRefreshReuse(db, row, now);
  if (row.expires_at <= nowIso) return invalid('Refresh token expired');
  if (input.resource !== null && normalizeResource(input.resource) !== row.resource) {
    return { ok: false, error: { error: 'invalid_target', description: 'resource does not match the grant' } };
  }

  const grant = await activeGrant(db, row.grant_id, nowIso);
  if (!grant) return invalid('The authorization was revoked or expired');

  const granted = parseScopeJson(row.scopes);
  let accessScopes = granted;
  if (input.scope !== null) {
    // RFC 6749 §6: a refresh may narrow scope but never widen it.
    const requested = input.scope.split(/\s+/).filter(Boolean);
    if (requested.some((scope) => !granted.includes(scope as AgentScope))) {
      return { ok: false, error: { error: 'invalid_scope', description: 'Requested scope exceeds the grant' } };
    }
    accessScopes = parseScopes(input.scope);
  }

  const rotate = await db.prepare(`
    UPDATE oauth_tokens SET rotated_at = ?
    WHERE token_hash = ? AND rotated_at IS NULL AND revoked_at IS NULL
  `).bind(nowIso, tokenHash).run();
  if (Number(rotate.meta.changes ?? 0) !== 1) {
    return handleRefreshReuse(db, { ...row, rotated_at: nowIso }, now);
  }

  const tokens = await issueTokenPair(db, {
    grantId: row.grant_id,
    clientId: row.client_id,
    resource: row.resource,
    scopes: granted,
    accessScopes,
    grantExpiresAt: grant.expires_at,
  }, now);
  return { ok: true, tokens, event: { kind: 'refreshed', grantId: row.grant_id, clientId: row.client_id } };
}

async function handleRefreshReuse(
  db: D1Database,
  row: StoredTokenRow,
  now: Date,
): Promise<{ ok: false; error: TokenError; event?: GrantEvent }> {
  const error = { error: 'invalid_grant', description: 'Refresh token was already used' };
  const rotatedAt = row.rotated_at ? Date.parse(row.rotated_at) : now.getTime();
  if (now.getTime() - rotatedAt <= REFRESH_REUSE_GRACE_MS) return { ok: false, error };
  await revokeGrant(db, row.grant_id, now.toISOString());
  return { ok: false, error, event: { kind: 'refresh_reuse', grantId: row.grant_id, clientId: row.client_id } };
}

async function issueTokenPair(
  db: D1Database,
  input: {
    grantId: number;
    clientId: string;
    resource: string;
    scopes: AgentScope[];
    accessScopes?: AgentScope[];
    grantExpiresAt: string | null;
  },
  now: Date,
): Promise<TokenResponse> {
  const accessToken = randomCredential(ACCESS_TOKEN_PREFIX);
  const refreshToken = randomCredential(REFRESH_TOKEN_PREFIX);
  const accessScopes = input.accessScopes ?? input.scopes;
  // Nothing outlives the grant's own expiry chosen at consent time.
  const cap = input.grantExpiresAt ? Date.parse(input.grantExpiresAt) : Number.POSITIVE_INFINITY;
  const accessExpiry = Math.min(now.getTime() + ACCESS_TOKEN_TTL_SECONDS * 1000, cap);
  const refreshExpiry = Math.min(now.getTime() + REFRESH_TOKEN_TTL_SECONDS * 1000, cap);
  const nowIso = now.toISOString();

  const insert = `
    INSERT INTO oauth_tokens
      (token_hash, kind, grant_id, client_id, resource, scopes, expires_at, rotated_at, revoked_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)
  `;
  await db.batch([
    db.prepare(insert).bind(
      await sha256Base64Url(accessToken), 'access', input.grantId, input.clientId, input.resource,
      JSON.stringify(accessScopes), new Date(accessExpiry).toISOString(), nowIso,
    ),
    db.prepare(insert).bind(
      await sha256Base64Url(refreshToken), 'refresh', input.grantId, input.clientId, input.resource,
      JSON.stringify(input.scopes), new Date(refreshExpiry).toISOString(), nowIso,
    ),
  ]);

  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: Math.max(1, Math.floor((accessExpiry - now.getTime()) / 1000)),
    refresh_token: refreshToken,
    scope: accessScopes.join(' '),
  };
}

// ---- Verification at the MCP endpoint ----

export function isAccessTokenFormat(token: string): boolean {
  return ACCESS_TOKEN_RE.test(token);
}

interface AccessTokenJoinRow extends AgentTokenRow {
  t_client_id: string;
  t_resource: string;
  t_scopes: string;
  t_expires_at: string;
  t_revoked_at: string | null;
}

export async function verifyAccessToken(
  db: D1Database,
  rawToken: string,
  expectedResource: string,
  now = new Date(),
): Promise<AgentPrincipal | null> {
  if (!isAccessTokenFormat(rawToken)) return null;
  const tokenHash = await sha256Base64Url(rawToken);
  const row = await db.prepare(`
    SELECT ${agentTokenColumns('a')},
           t.client_id AS t_client_id, t.resource AS t_resource, t.scopes AS t_scopes,
           t.expires_at AS t_expires_at, t.revoked_at AS t_revoked_at
    FROM oauth_tokens t
    JOIN agent_tokens a ON a.id = t.grant_id
    WHERE t.token_hash = ? AND t.kind = 'access' AND a.kind = 'oauth'
  `).bind(tokenHash).first<AccessTokenJoinRow>();
  if (!row) return null;

  const nowIso = now.toISOString();
  if (row.t_revoked_at || row.t_expires_at <= nowIso) return null;
  // Audience check (RFC 8707 / MCP spec): a token minted for another
  // resource, or another hostname of this Worker, is not accepted here.
  if (row.t_resource !== expectedResource) return null;
  if (row.t_client_id !== row.oauth_client_id) return null;
  if (row.revoked_at || (row.expires_at && row.expires_at <= nowIso)) return null;

  return principalFromRow(row, parseScopeJson(row.t_scopes));
}

// ---- Revocation and cleanup ----

export async function revokeGrant(db: D1Database, grantId: number, nowIso: string): Promise<void> {
  await db.batch([
    db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL').bind(nowIso, grantId),
    db.prepare(`
      UPDATE agent_tokens SET revoked_at = ?, updated_at = ?
      WHERE id = ? AND kind = 'oauth' AND revoked_at IS NULL
    `).bind(nowIso, nowIso, grantId),
  ]);
}

// RFC 7009. Revoking a refresh token ends the whole grant (the client
// disconnected); revoking an access token ends only that token. Unknown
// tokens and other clients' tokens are ignored without telling the caller.
export async function revokeToken(
  db: D1Database,
  rawToken: string,
  clientId: string,
  now = new Date(),
): Promise<{ grantId: number; kind: 'access' | 'refresh' } | null> {
  if (!ACCESS_TOKEN_RE.test(rawToken) && !REFRESH_TOKEN_RE.test(rawToken)) return null;
  const tokenHash = await sha256Base64Url(rawToken);
  const row = await db.prepare(`
    SELECT token_hash, kind, grant_id, client_id
    FROM oauth_tokens WHERE token_hash = ?
  `).bind(tokenHash).first<Pick<StoredTokenRow, 'token_hash' | 'kind' | 'grant_id' | 'client_id'>>();
  if (!row || row.client_id !== clientId) return null;
  const nowIso = now.toISOString();
  if (row.kind === 'refresh') {
    await revokeGrant(db, row.grant_id, nowIso);
  } else {
    await db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
      .bind(nowIso, tokenHash).run();
  }
  return { grantId: row.grant_id, kind: row.kind };
}

export async function pruneOAuthState(db: D1Database, now = new Date()): Promise<void> {
  const nowIso = now.toISOString();
  const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  await db.batch([
    // Used codes stay a day so a late replay is still detected as reuse.
    db.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').bind(dayAgo),
    // Rotated refresh tokens are kept until they expire for reuse detection.
    db.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').bind(nowIso),
    // Registrations that never completed an authorization.
    db.prepare(`
      DELETE FROM oauth_clients
      WHERE last_used_at IS NULL AND created_at < ?
    `).bind(weekAgo),
  ]);
}

async function activeGrant(
  db: D1Database,
  grantId: number,
  nowIso: string,
): Promise<{ expires_at: string | null } | null> {
  const grant = await db.prepare(`
    SELECT expires_at, revoked_at FROM agent_tokens WHERE id = ? AND kind = 'oauth'
  `).bind(grantId).first<{ expires_at: string | null; revoked_at: string | null }>();
  if (!grant || grant.revoked_at) return null;
  if (grant.expires_at && grant.expires_at <= nowIso) return null;
  return { expires_at: grant.expires_at };
}

function parseScopeJson(raw: string): AgentScope[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parseScopes(parsed.filter((s) => typeof s === 'string').join(' ')) : [];
  } catch {
    return [];
  }
}
