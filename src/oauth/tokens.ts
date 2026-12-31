import {
  agentTokenColumns,
  oauthGrantInsertStatement,
  oauthGrantPlaceholderHash,
  principalFromRow,
  type CreateAgentTokenInput,
} from '../auth/agent-token';
import type { AgentPrincipal } from '../auth/principal';
import type { AgentScope, AgentTokenRow } from '../types';
import type { AuthorizationRequest } from './authorize';
import { parseScopes } from './authorize';
import { activeGrantForClientSql, touchClient } from './clients';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTHORIZATION_CODE_TTL_SECONDS,
  OAUTH_SCOPES,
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
// A refresh whose response was lost (timeout, dropped connection) leaves the
// client holding a rotated token. Inside this window, presenting it again
// mints a fresh pair, at most REFRESH_RETRY_LIMIT times, and revokes the pair
// the lost response carried. Once that successor has itself been used the
// response clearly arrived, so reuse means the token leaked; the same holds
// after the window. Either way the whole grant is revoked.
export const REFRESH_REUSE_GRACE_MS = 60 * 1000;
export const REFRESH_RETRY_LIMIT = 2;

export type TokenError = { error: string; description: string };

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export interface GrantEvent {
  kind: 'issued' | 'refreshed' | 'refresh_retry' | 'code_reuse' | 'refresh_reuse';
  grantId: number | null;
  clientId: string;
  // Reuse events: whether a grant was actually revoked. A code burned by a
  // failed exchange, or a refresh reused inside the grace window, revokes nothing.
  revoked?: boolean;
  // 'issued': earlier grants of the same client that this one replaced.
  replacedGrants?: number;
}

type ExchangeResult =
  | { ok: true; tokens: TokenResponse; event: GrantEvent }
  | { ok: false; error: TokenError; event?: GrantEvent };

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
  reuse_count: number;
  revoked_at: string | null;
}

interface MintedPair {
  response: TokenResponse;
  access: MintedToken;
  refresh: MintedToken;
}

interface MintedToken {
  hash: string;
  kind: 'access' | 'refresh';
  scopes: AgentScope[];
  expiresAt: string;
}

const invalidGrant = (description: string): { ok: false; error: TokenError } => ({
  ok: false,
  error: { error: 'invalid_grant', description },
});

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
       scopes, grant_policy, grant_id, expires_at, used_at, claim_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?)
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

async function readCode(db: D1Database, codeHash: string): Promise<CodeRow | null> {
  return db.prepare(`
    SELECT code_hash, client_id, client_name, redirect_uri, code_challenge, resource,
           scopes, grant_policy, grant_id, expires_at, used_at
    FROM oauth_codes
    WHERE code_hash = ?
  `).bind(codeHash).first<CodeRow>();
}

export async function exchangeAuthorizationCode(
  db: D1Database,
  input: { code: string; clientId: string; redirectUri: string | null; codeVerifier: string; resource: string | null },
  now = new Date(),
): Promise<ExchangeResult> {
  if (!CODE_RE.test(input.code)) return invalidGrant('Invalid authorization code');
  const codeHash = await sha256Base64Url(input.code);
  const row = await readCode(db, codeHash);
  if (!row) return invalidGrant('Invalid authorization code');

  const nowIso = now.toISOString();
  if (row.used_at) return codeReuse(db, row, nowIso);

  let problem: TokenError | null = null;
  let policy: CreateAgentTokenInput | null = null;
  if (row.expires_at <= nowIso) problem = { error: 'invalid_grant', description: 'Authorization code expired' };
  else if (row.client_id !== input.clientId) problem = { error: 'invalid_grant', description: 'Authorization code was issued to another client' };
  else if (input.redirectUri !== null && input.redirectUri !== row.redirect_uri) {
    problem = { error: 'invalid_grant', description: 'redirect_uri does not match the authorization request' };
  } else if (input.resource !== null && normalizeResource(input.resource) !== row.resource) {
    problem = { error: 'invalid_target', description: 'resource does not match the authorization request' };
  } else if (!await verifyPkce(input.codeVerifier, row.code_challenge)) {
    problem = { error: 'invalid_grant', description: 'PKCE verification failed' };
  } else {
    try {
      policy = JSON.parse(row.grant_policy) as CreateAgentTokenInput;
    } catch {
      problem = { error: 'invalid_grant', description: 'Authorization code is corrupt' };
    }
  }
  if (problem || !policy) {
    // A failed check still burns the code, so a stolen code cannot be retried
    // against PKCE. It issued nothing, so there is nothing to revoke later.
    await db.prepare('UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL')
      .bind(nowIso, codeHash).run();
    return { ok: false, error: problem ?? { error: 'invalid_grant', description: 'Authorization code is corrupt' } };
  }

  // One batch (a D1 transaction) claims the code, replaces this client's
  // earlier grants, creates the grant and its tokens, and links the code to
  // the grant. Either all of it lands or none does, so a crash can neither
  // burn a code without issuing tokens nor leave a grant the code cannot
  // revoke on replay. Every write after the claim is guarded by claim_id, so
  // when a concurrent exchange won the claim this batch changes nothing.
  const claimId = randomCredential('');
  const placeholderHash = oauthGrantPlaceholderHash();
  const claimed = 'EXISTS (SELECT 1 FROM oauth_codes WHERE code_hash = ? AND claim_id = ?)';
  const claimBinds = [codeHash, claimId];
  const grantExpiresAt = policy.expiresInDays === null
    ? null
    : new Date(now.getTime() + policy.expiresInDays * 86_400_000).toISOString();
  const pair = await mintTokenPair({ scopes: parseScopeJson(row.scopes), grantExpiresAt }, now);
  const tokenInsert = { clientId: row.client_id, resource: row.resource, nowIso };

  const results = await db.batch([
    db.prepare('UPDATE oauth_codes SET used_at = ?, claim_id = ? WHERE code_hash = ? AND used_at IS NULL')
      .bind(nowIso, claimId, codeHash),
    // ChatGPT reuses one registered client per connection, so a new consent
    // for the same client is a reconnect: the old grant would otherwise sit
    // in the list as a second, stale "active" connection.
    db.prepare(`
      UPDATE oauth_tokens SET revoked_at = ?
      WHERE revoked_at IS NULL AND grant_id IN (
        SELECT id FROM agent_tokens WHERE kind = 'oauth' AND oauth_client_id = ? AND revoked_at IS NULL
      ) AND ${claimed}
    `).bind(nowIso, row.client_id, ...claimBinds),
    db.prepare(`
      UPDATE agent_tokens SET revoked_at = ?, updated_at = ?
      WHERE kind = 'oauth' AND oauth_client_id = ? AND revoked_at IS NULL AND ${claimed}
    `).bind(nowIso, nowIso, row.client_id, ...claimBinds),
    oauthGrantInsertStatement(db, policy, {
      clientId: row.client_id,
      clientName: row.client_name,
      redirectUri: row.redirect_uri,
    }, { placeholderHash, now, guardSql: claimed, guardBinds: claimBinds }),
    insertTokenStatement(db, pair.access, tokenInsert, { placeholderHash }),
    insertTokenStatement(db, pair.refresh, tokenInsert, { placeholderHash }),
    db.prepare(`
      UPDATE oauth_codes SET grant_id = (SELECT id FROM agent_tokens WHERE token_hash = ?)
      WHERE code_hash = ? AND claim_id = ?
    `).bind(placeholderHash, ...claimBinds),
  ]);

  if (Number(results[0].meta.changes ?? 0) !== 1) {
    // A concurrent exchange claimed the code first; its batch has committed,
    // so the code now names the grant it created.
    const fresh = await readCode(db, codeHash);
    return codeReuse(db, fresh ?? row, nowIso);
  }
  const grant = await db.prepare('SELECT id FROM agent_tokens WHERE token_hash = ?')
    .bind(placeholderHash).first<{ id: number }>();
  const grantId = grant?.id ?? null;
  await touchClient(db, row.client_id, nowIso);
  return {
    ok: true,
    tokens: pair.response,
    event: { kind: 'issued', grantId, clientId: row.client_id, replacedGrants: Number(results[2].meta.changes ?? 0) },
  };
}

// OAuth 2.1 §4.1.3: a code presented twice may have leaked, so whatever it
// issued is revoked. A code that never issued anything (its exchange failed
// a check) has no grant, and the event says nothing was revoked.
async function codeReuse(db: D1Database, row: CodeRow, nowIso: string): Promise<ExchangeResult> {
  const grantId = row.grant_id;
  const revoked = grantId ? await revokeGrant(db, grantId, nowIso) : false;
  return {
    ...invalidGrant('Authorization code was already used'),
    event: { kind: 'code_reuse', grantId, clientId: row.client_id, revoked },
  };
}

// ---- Refresh ----

export async function refreshAccessToken(
  db: D1Database,
  input: { refreshToken: string; clientId: string; scope: string | null; resource: string | null },
  now = new Date(),
): Promise<ExchangeResult> {
  if (!REFRESH_TOKEN_RE.test(input.refreshToken)) return invalidGrant('Invalid refresh token');
  const tokenHash = await sha256Base64Url(input.refreshToken);
  const row = await readRefreshToken(db, tokenHash);
  if (!row) return invalidGrant('Invalid refresh token');
  if (row.client_id !== input.clientId) return invalidGrant('Refresh token was issued to another client');

  const nowIso = now.toISOString();
  if (row.revoked_at) {
    // While the grant is still live, the only way a refresh token is revoked
    // is a retry superseding it. Its holder and the retrying client cannot
    // both be the real client, so the grant goes; without this, a thief who
    // replayed the parent first would keep the chain and lock the client out.
    const revoked = await revokeGrant(db, row.grant_id, nowIso);
    return revoked
      ? { ...invalidGrant('Refresh token was revoked'), event: { kind: 'refresh_reuse', grantId: row.grant_id, clientId: row.client_id, revoked } }
      : invalidGrant('Refresh token was revoked');
  }
  if (row.expires_at <= nowIso) return invalidGrant('Refresh token expired');
  if (input.resource !== null && normalizeResource(input.resource) !== row.resource) {
    return { ok: false, error: { error: 'invalid_target', description: 'resource does not match the grant' } };
  }
  if (row.rotated_at && (!withinGrace(row.rotated_at, now) || await successorRotated(db, tokenHash))) {
    return refreshReuse(db, row, nowIso);
  }

  const grant = await activeGrant(db, row.grant_id, nowIso);
  if (!grant) return invalidGrant('The authorization was revoked or expired');

  const granted = parseScopeJson(row.scopes);
  const accessScopes = narrowScopes(granted, input.scope);
  if (!accessScopes) {
    return { ok: false, error: { error: 'invalid_scope', description: 'Requested scope exceeds the grant' } };
  }

  // Rotation and the new pair land in one batch; the inserts are guarded by
  // this request's rotation_id, so a refresh that loses a race to a
  // concurrent one writes nothing.
  const rotationId = randomCredential('');
  const pair = await mintTokenPair({ scopes: granted, accessScopes, grantExpiresAt: grant.expires_at }, now);
  const guard = { sql: 'EXISTS (SELECT 1 FROM oauth_tokens WHERE token_hash = ? AND rotation_id = ?)', binds: [tokenHash, rotationId] };
  const statements: D1PreparedStatement[] = row.rotated_at
    ? [
      // Retry after a lost response: the token was already rotated inside
      // the grace window and its successor is still unused. Count the retry
      // instead of rotating again. The successor check sits in the guard so
      // a successor refreshed concurrently wins.
      db.prepare(`
        UPDATE oauth_tokens SET reuse_count = reuse_count + 1, rotation_id = ?
        WHERE token_hash = ? AND rotated_at IS NOT NULL AND rotated_at > ?
          AND revoked_at IS NULL AND reuse_count < ?
          AND NOT ${SUCCESSOR_ROTATED_SQL}
      `).bind(rotationId, tokenHash, new Date(now.getTime() - REFRESH_REUSE_GRACE_MS).toISOString(), REFRESH_RETRY_LIMIT, tokenHash),
      // The pair from the lost response is superseded. Without this, a
      // stolen parent replayed inside the window would fork a second refresh
      // chain that lives as long as the grant.
      db.prepare(`
        UPDATE oauth_tokens SET revoked_at = ?
        WHERE parent_hash = ? AND revoked_at IS NULL AND ${guard.sql}
      `).bind(nowIso, tokenHash, ...guard.binds),
    ]
    : [
      db.prepare(`
        UPDATE oauth_tokens SET rotated_at = ?, rotation_id = ?
        WHERE token_hash = ? AND rotated_at IS NULL AND revoked_at IS NULL
      `).bind(nowIso, rotationId, tokenHash),
    ];
  const tokenInsert = { clientId: row.client_id, resource: row.resource, nowIso, parentHash: tokenHash };
  const results = await db.batch([
    ...statements,
    insertTokenStatement(db, pair.access, tokenInsert, { grantId: row.grant_id, guard }),
    insertTokenStatement(db, pair.refresh, tokenInsert, { grantId: row.grant_id, guard }),
  ]);

  if (Number(results[0].meta.changes ?? 0) !== 1) {
    // Lost a race, or the retry budget is spent. Inside the window, with the
    // successor unused, that is not evidence of theft, so nothing is revoked.
    const fresh = await readRefreshToken(db, tokenHash);
    if (fresh?.rotated_at && (!withinGrace(fresh.rotated_at, now) || await successorRotated(db, tokenHash))) {
      return refreshReuse(db, fresh, nowIso);
    }
    return {
      ...invalidGrant('Refresh token was already used'),
      event: { kind: 'refresh_reuse', grantId: row.grant_id, clientId: row.client_id, revoked: false },
    };
  }
  await touchClient(db, row.client_id, nowIso);
  return {
    ok: true,
    tokens: pair.response,
    event: { kind: row.rotated_at ? 'refresh_retry' : 'refreshed', grantId: row.grant_id, clientId: row.client_id },
  };
}

async function readRefreshToken(db: D1Database, tokenHash: string): Promise<StoredTokenRow | null> {
  return db.prepare(`
    SELECT token_hash, kind, grant_id, client_id, resource, scopes, expires_at, rotated_at, reuse_count, revoked_at
    FROM oauth_tokens
    WHERE token_hash = ? AND kind = 'refresh'
  `).bind(tokenHash).first<StoredTokenRow>();
}

// True once a refresh token minted from this one has been rotated in turn:
// the client received the earlier response and moved on.
const SUCCESSOR_ROTATED_SQL = `EXISTS (
  SELECT 1 FROM oauth_tokens s
  WHERE s.parent_hash = ? AND s.kind = 'refresh' AND s.rotated_at IS NOT NULL)`;

async function successorRotated(db: D1Database, tokenHash: string): Promise<boolean> {
  const row = await db.prepare(`SELECT ${SUCCESSOR_ROTATED_SQL} AS used`).bind(tokenHash).first<{ used: number }>();
  return Boolean(row?.used);
}

function withinGrace(rotatedAt: string, now: Date): boolean {
  return now.getTime() - Date.parse(rotatedAt) <= REFRESH_REUSE_GRACE_MS;
}

async function refreshReuse(db: D1Database, row: StoredTokenRow, nowIso: string): Promise<ExchangeResult> {
  const revoked = await revokeGrant(db, row.grant_id, nowIso);
  return {
    ...invalidGrant('Refresh token was already used'),
    event: { kind: 'refresh_reuse', grantId: row.grant_id, clientId: row.client_id, revoked },
  };
}

// RFC 6749 §6: a refresh may narrow scope but never widen it. Values this
// server does not define (offline_access, openid, …) are ignored, as at the
// authorization endpoint; a scope parameter naming none of ours, or an empty
// one, keeps the grant's scopes. Returns null when a known scope exceeds the grant.
function narrowScopes(granted: AgentScope[], rawScope: string | null): AgentScope[] | null {
  if (rawScope === null) return granted;
  const requested = rawScope.split(/\s+/).filter((scope) => (OAUTH_SCOPES as readonly string[]).includes(scope));
  if (requested.length === 0) return granted;
  if (requested.some((scope) => !granted.includes(scope as AgentScope))) return null;
  return parseScopes(requested.join(' '));
}

async function mintTokenPair(
  input: { scopes: AgentScope[]; accessScopes?: AgentScope[]; grantExpiresAt: string | null },
  now: Date,
): Promise<MintedPair> {
  const accessToken = randomCredential(ACCESS_TOKEN_PREFIX);
  const refreshToken = randomCredential(REFRESH_TOKEN_PREFIX);
  const accessScopes = input.accessScopes ?? input.scopes;
  // Nothing outlives the grant's own expiry chosen at consent time.
  const cap = input.grantExpiresAt ? Date.parse(input.grantExpiresAt) : Number.POSITIVE_INFINITY;
  const accessExpiry = Math.min(now.getTime() + ACCESS_TOKEN_TTL_SECONDS * 1000, cap);
  const refreshExpiry = Math.min(now.getTime() + REFRESH_TOKEN_TTL_SECONDS * 1000, cap);
  return {
    response: {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: Math.max(1, Math.floor((accessExpiry - now.getTime()) / 1000)),
      refresh_token: refreshToken,
      scope: accessScopes.join(' '),
    },
    access: {
      hash: await sha256Base64Url(accessToken),
      kind: 'access',
      scopes: accessScopes,
      expiresAt: new Date(accessExpiry).toISOString(),
    },
    refresh: {
      hash: await sha256Base64Url(refreshToken),
      kind: 'refresh',
      scopes: input.scopes,
      expiresAt: new Date(refreshExpiry).toISOString(),
    },
  };
}

const TOKEN_INSERT_COLUMNS = `
  token_hash, kind, grant_id, client_id, resource, scopes, expires_at,
  rotated_at, rotation_id, reuse_count, revoked_at, created_at, parent_hash`;

// The grant is either known (refresh) or the row the same batch just
// inserted under a placeholder hash (code exchange). Either way the insert
// selects nothing, and so writes nothing, unless its guard holds.
function insertTokenStatement(
  db: D1Database,
  token: MintedToken,
  meta: { clientId: string; resource: string; nowIso: string; parentHash?: string },
  grant: { grantId: number; guard: { sql: string; binds: unknown[] } } | { placeholderHash: string },
): D1PreparedStatement {
  const values = [JSON.stringify(token.scopes), token.expiresAt];
  if ('placeholderHash' in grant) {
    return db.prepare(`
      INSERT INTO oauth_tokens (${TOKEN_INSERT_COLUMNS})
      SELECT ?, ?, a.id, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, ?
      FROM agent_tokens a WHERE a.token_hash = ?
    `).bind(token.hash, token.kind, meta.clientId, meta.resource, ...values, meta.nowIso, meta.parentHash ?? null, grant.placeholderHash);
  }
  return db.prepare(`
    INSERT INTO oauth_tokens (${TOKEN_INSERT_COLUMNS})
    SELECT ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, ?
    WHERE ${grant.guard.sql}
  `).bind(token.hash, token.kind, grant.grantId, meta.clientId, meta.resource, ...values, meta.nowIso, meta.parentHash ?? null, ...grant.guard.binds);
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

// Returns whether anything was still live to revoke.
export async function revokeGrant(db: D1Database, grantId: number, nowIso: string): Promise<boolean> {
  const results = await db.batch([
    db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL').bind(nowIso, grantId),
    db.prepare(`
      UPDATE agent_tokens SET revoked_at = ?, updated_at = ?
      WHERE id = ? AND kind = 'oauth' AND revoked_at IS NULL
    `).bind(nowIso, nowIso, grantId),
  ]);
  return results.some((result) => Number(result.meta.changes ?? 0) > 0);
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

export const CLIENT_IDLE_PRUNE_DAYS = 90;

export async function pruneOAuthState(db: D1Database, now = new Date()): Promise<void> {
  const nowIso = now.toISOString();
  const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
  const idleCutoff = new Date(now.getTime() - CLIENT_IDLE_PRUNE_DAYS * 86_400_000).toISOString();
  await db.batch([
    // Used codes stay a day so a late replay is still detected as reuse.
    db.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').bind(dayAgo),
    // Rotated refresh tokens are kept until they expire for reuse detection.
    db.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').bind(nowIso),
    // Registrations idle for a long time and not backing any live grant.
    // ChatGPT registers once and keeps reusing the client, so a client that
    // still holds a grant is kept however long it has been idle; a client
    // that never finished an authorization gets the same long window,
    // because the administrator may approve it days later.
    db.prepare(`
      DELETE FROM oauth_clients
      WHERE COALESCE(last_used_at, created_at) < ?
        AND NOT EXISTS (${activeGrantForClientSql('oauth_clients.client_id')})
    `).bind(idleCutoff),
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
