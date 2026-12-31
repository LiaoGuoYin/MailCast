import { validateEmailAddress } from '../email/forward';
import { normalizeSenderPrefix, validateSenderPrefix } from '../email/outbound';
import type {
  AgentRecipientPolicy,
  AgentScope,
  AgentTokenRow,
  AgentTokenSummary,
} from '../types';
import type { AgentPrincipal } from './principal';
import { encodeBase64Url } from '../utils/base64url';
import { sealedState, type TokenVault } from './token-vault';

const TOKEN_PREFIX = 'mc_';
const TOKEN_BYTES = 32;
const AGENT_TOKEN_RE = /^mc_[A-Za-z0-9_-]{43}$/;
const DOMAIN_RULE_RE = /^@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MAX_TOKEN_NAME_LENGTH = 60;
const MAX_PREFIX_COUNT = 50;
const MAX_ALLOWLIST_COUNT = 100;
const DEFAULT_SEND_LIMIT_HOUR = 10;
const DEFAULT_SEND_LIMIT_DAY = 30;
const DEFAULT_EXPIRES_IN_DAYS = 90;
const MAX_EXPIRES_IN_DAYS = 3650;
const LAST_USED_THROTTLE_MS = 5 * 60 * 1000;

const VALID_SCOPES: ReadonlySet<AgentScope> = new Set(['mail:read', 'mail:send']);
const encoder = new TextEncoder();

// Every query reads the same columns so toAgentTokenSummary always gets a full row.
const TOKEN_COLUMNS = `
  id, name, kind, token_hash, token_hint, token_ciphertext, oauth_client_id, oauth_client_name,
  oauth_redirect_uri, scopes, prefixes, allow_plus_tags, recipient_policy, recipient_allowlist,
  send_limit_hour, send_limit_day, expires_at, revoked_at, last_used_at, last_used_ip,
  created_at, updated_at`;

// The same column list qualified with a table alias, for joins.
export function agentTokenColumns(alias: string): string {
  return TOKEN_COLUMNS.split(',').map((column) => `${alias}.${column.trim()}`).join(', ');
}

export interface CreateAgentTokenInput {
  name: string;
  scopes: AgentScope[];
  prefixes: string[];
  allowPlusTags: boolean;
  recipientPolicy: AgentRecipientPolicy;
  recipientAllowlist: string[];
  sendLimitHour: number;
  sendLimitDay: number;
  expiresInDays: number | null;
}

export interface CreatedAgentToken {
  token: string;
  item: AgentTokenSummary;
}

export function isAgentTokenFormat(token: string): boolean {
  return AGENT_TOKEN_RE.test(token);
}

export function agentTokenHint(token: string): string {
  const normalized = token.trim();
  if (!normalized) return '';
  return `${TOKEN_PREFIX}…${normalized.slice(-4)}`;
}

export async function hashAgentToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(token));
  return encodeBase64Url(new Uint8Array(digest));
}

export function generateAgentToken(): string {
  const random = encodeBase64Url(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)));
  return `${TOKEN_PREFIX}${random}`;
}

export function validateAllowlistEntry(raw: string): { value: string; error: null } | { value: ''; error: string } {
  const value = raw.trim().toLowerCase();
  if (!value) return { value: '', error: '白名单条目不能为空' };
  if (value.startsWith('@')) {
    if (!DOMAIN_RULE_RE.test(value)) {
      return { value: '', error: `无效的域名白名单规则：${raw}（格式应为 @example.com）` };
    }
    return { value, error: null };
  }
  if (validateEmailAddress(value) !== null) {
    return { value: '', error: `无效的收件人白名单条目：${raw}（请输入完整邮箱或 @domain.com）` };
  }
  return { value, error: null };
}

export function parseCreateAgentTokenInput(
  raw: unknown,
): { ok: true; data: CreateAgentTokenInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: '无效的请求格式' };
  }
  const body = raw as Record<string, unknown>;

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return { ok: false, error: '请填写 Token 名称' };
  if (name.length > MAX_TOKEN_NAME_LENGTH) {
    return { ok: false, error: `Token 名称最多 ${MAX_TOKEN_NAME_LENGTH} 个字符` };
  }

  if (!Array.isArray(body.scopes) || body.scopes.length === 0) {
    return { ok: false, error: '请至少选择一项权限（读取或发信）' };
  }
  const scopes: AgentScope[] = [];
  for (const item of body.scopes) {
    if (typeof item !== 'string' || !VALID_SCOPES.has(item as AgentScope)) {
      return { ok: false, error: `无效的权限项：${String(item)}` };
    }
    if (!scopes.includes(item as AgentScope)) {
      scopes.push(item as AgentScope);
    }
  }

  if (!Array.isArray(body.prefixes) || body.prefixes.length === 0) {
    return { ok: false, error: '请至少指定一个允许的邮件前缀（或使用 *）' };
  }
  if (body.prefixes.length > MAX_PREFIX_COUNT) {
    return { ok: false, error: `前缀数量不能超过 ${MAX_PREFIX_COUNT} 个` };
  }
  const prefixes: string[] = [];
  for (const item of body.prefixes) {
    if (typeof item !== 'string') {
      return { ok: false, error: '前缀格式不正确' };
    }
    const normalized = normalizeSenderPrefix(item);
    if (!normalized) continue;
    if (normalized === '*') {
      if (!prefixes.includes('*')) prefixes.push('*');
      continue;
    }
    const problem = validateSenderPrefix(normalized);
    if (problem) return { ok: false, error: `前缀「${item}」无效：${problem}` };
    if (!prefixes.includes(normalized)) prefixes.push(normalized);
  }
  if (prefixes.length === 0) {
    return { ok: false, error: '请至少指定一个有效的邮件前缀' };
  }
  const finalPrefixes = prefixes.includes('*') ? ['*'] : prefixes;

  const allowPlusTags = body.allow_plus_tags === undefined
    ? true
    : Boolean(body.allow_plus_tags);

  const recipientPolicyRaw = body.recipient_policy === undefined
    ? 'allowlist'
    : body.recipient_policy;
  if (recipientPolicyRaw !== 'allowlist' && recipientPolicyRaw !== 'any') {
    return { ok: false, error: '收件人策略必须为 allowlist 或 any' };
  }
  const recipientPolicy: AgentRecipientPolicy = recipientPolicyRaw;

  const rawAllowlist = Array.isArray(body.recipient_allowlist) ? body.recipient_allowlist : [];
  if (rawAllowlist.length > MAX_ALLOWLIST_COUNT) {
    return { ok: false, error: `收件人白名单最多 ${MAX_ALLOWLIST_COUNT} 条` };
  }
  const recipientAllowlist: string[] = [];
  for (const entry of rawAllowlist) {
    if (typeof entry !== 'string') {
      return { ok: false, error: '收件人白名单格式不正确' };
    }
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const checked = validateAllowlistEntry(trimmed);
    if (checked.error) return { ok: false, error: checked.error };
    if (!recipientAllowlist.includes(checked.value)) {
      recipientAllowlist.push(checked.value);
    }
  }
  if (scopes.includes('mail:send') && recipientPolicy === 'allowlist' && recipientAllowlist.length === 0) {
    return { ok: false, error: '启用发信且使用白名单策略时，请至少填写一个允许的收件邮箱或 @域名' };
  }

  const sendLimitHour = parsePositiveInt(body.send_limit_hour, DEFAULT_SEND_LIMIT_HOUR, 1, 1000);
  if (sendLimitHour === null) {
    return { ok: false, error: '每小时发信上限需为 1–1000 的整数' };
  }
  const sendLimitDay = parsePositiveInt(body.send_limit_day, DEFAULT_SEND_LIMIT_DAY, 1, 10000);
  if (sendLimitDay === null) {
    return { ok: false, error: '每日发信上限需为 1–10000 的整数' };
  }

  let expiresInDays: number | null;
  if (body.expires_in_days === null || body.expires_in_days === '') {
    expiresInDays = null;
  } else if (body.expires_in_days === undefined) {
    expiresInDays = DEFAULT_EXPIRES_IN_DAYS;
  } else {
    const parsedDays = parsePositiveInt(body.expires_in_days, DEFAULT_EXPIRES_IN_DAYS, 1, MAX_EXPIRES_IN_DAYS);
    if (parsedDays === null) {
      return { ok: false, error: `有效期天数需为 1–${MAX_EXPIRES_IN_DAYS} 的整数，或留空表示永不过期` };
    }
    expiresInDays = parsedDays;
  }

  return {
    ok: true,
    data: {
      name,
      scopes,
      prefixes: finalPrefixes,
      allowPlusTags,
      recipientPolicy,
      recipientAllowlist,
      sendLimitHour,
      sendLimitDay,
      expiresInDays,
    },
  };
}

export function normalizeAgentTokenId(value: unknown): number | null {
  const num = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+$/.test(value.trim())
      ? Number(value.trim())
      : Number.NaN;
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

// vaultKeyId is the current TOKEN_VAULT_KEY's identifier, or null when the
// vault is disabled (the Secret is missing or invalid).
export function toAgentTokenSummary(
  row: AgentTokenRow,
  nowIso = new Date().toISOString(),
  vaultKeyId: string | null = null,
): AgentTokenSummary {
  const status: AgentTokenSummary['status'] = row.revoked_at
    ? 'revoked'
    : row.expires_at && row.expires_at <= nowIso
      ? 'expired'
      : 'active';

  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    token_hint: row.token_hint,
    copy_state: copyState(row, vaultKeyId),
    oauth_client_name: row.oauth_client_name ?? '',
    oauth_redirect_host: redirectHost(row.oauth_redirect_uri ?? ''),
    // Only listAgentTokens computes it; elsewhere an OAuth grant is assumed
    // connected, which is the safe reading for display.
    oauth_connected: row.kind === 'oauth' ? row.oauth_live === undefined || Boolean(row.oauth_live) : false,
    scopes: parseStringArray<AgentScope>(row.scopes).filter((scope) => VALID_SCOPES.has(scope)),
    prefixes: parseStringArray<string>(row.prefixes),
    allow_plus_tags: Boolean(row.allow_plus_tags),
    recipient_policy: row.recipient_policy,
    recipient_allowlist: parseStringArray<string>(row.recipient_allowlist),
    send_limit_hour: row.send_limit_hour,
    send_limit_day: row.send_limit_day,
    expires_at: row.expires_at,
    revoked_at: row.revoked_at,
    last_used_at: row.last_used_at,
    last_used_ip: row.last_used_ip,
    created_at: row.created_at,
    updated_at: row.updated_at,
    status,
  };
}

function expiresAtFor(input: CreateAgentTokenInput, now: Date): string | null {
  return input.expiresInDays === null
    ? null
    : new Date(now.getTime() + input.expiresInDays * 24 * 60 * 60 * 1000).toISOString();
}

export async function createAgentToken(
  db: D1Database,
  input: CreateAgentTokenInput,
  vault: TokenVault | null,
  options: { expiresAt?: string | null } = {},
): Promise<CreatedAgentToken> {
  const token = generateAgentToken();
  const tokenHash = await hashAgentToken(token);
  const tokenHint = agentTokenHint(token);
  // Bound to the row's hash so a sealed value cannot be swapped onto another row.
  const ciphertext = vault ? await vault.seal(token, tokenHash) : '';
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = options.expiresAt !== undefined ? options.expiresAt : expiresAtFor(input, now);

  const result = await db.prepare(`
    INSERT INTO agent_tokens
      (name, kind, token_hash, token_hint, scopes, prefixes, allow_plus_tags,
       recipient_policy, recipient_allowlist, send_limit_hour, send_limit_day,
       expires_at, revoked_at, last_used_at, last_used_ip, created_at, updated_at,
       token_ciphertext)
    VALUES (?, 'static', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, '', ?, ?, ?)
  `).bind(
    input.name,
    tokenHash,
    tokenHint,
    JSON.stringify(input.scopes),
    JSON.stringify(input.prefixes),
    input.allowPlusTags ? 1 : 0,
    input.recipientPolicy,
    JSON.stringify(input.recipientAllowlist),
    input.sendLimitHour,
    input.sendLimitDay,
    expiresAt,
    nowIso,
    nowIso,
    ciphertext,
  ).run();

  const id = Number(result.meta.last_row_id);
  const item: AgentTokenSummary = {
    id,
    name: input.name,
    kind: 'static',
    token_hint: tokenHint,
    copy_state: ciphertext ? 'available' : 'vault_disabled',
    oauth_client_name: '',
    oauth_redirect_host: '',
    oauth_connected: false,
    scopes: input.scopes,
    prefixes: input.prefixes,
    allow_plus_tags: input.allowPlusTags,
    recipient_policy: input.recipientPolicy,
    recipient_allowlist: input.recipientAllowlist,
    send_limit_hour: input.sendLimitHour,
    send_limit_day: input.sendLimitDay,
    expires_at: expiresAt,
    revoked_at: null,
    last_used_at: null,
    last_used_ip: '',
    created_at: nowIso,
    updated_at: nowIso,
    status: 'active',
  };

  return { token, item };
}

export async function listAgentTokens(db: D1Database, vaultKeyId: string | null = null): Promise<AgentTokenSummary[]> {
  const nowIso = new Date().toISOString();
  // An OAuth grant whose refresh tokens are all used up, revoked or expired
  // can no longer mint access tokens: the client has to reconnect even though
  // the grant itself is still active.
  const rows = await db.prepare(`
    SELECT ${TOKEN_COLUMNS},
           CASE WHEN kind = 'oauth' THEN EXISTS (
             SELECT 1 FROM oauth_tokens t
             WHERE t.grant_id = agent_tokens.id AND t.kind = 'refresh'
               AND t.revoked_at IS NULL AND t.rotated_at IS NULL AND t.expires_at > ?
           ) ELSE 0 END AS oauth_live
    FROM agent_tokens
    ORDER BY
      CASE WHEN revoked_at IS NULL THEN 0 ELSE 1 END ASC,
      created_at DESC,
      id DESC
  `).bind(nowIso).all<AgentTokenRow>();

  return (rows.results ?? []).map((row) => toAgentTokenSummary(row, nowIso, vaultKeyId));
}

export async function getAgentTokenRow(db: D1Database, id: number): Promise<AgentTokenRow | null> {
  return db.prepare(`
    SELECT ${TOKEN_COLUMNS}
    FROM agent_tokens
    WHERE id = ?
  `).bind(id).first<AgentTokenRow>();
}

export async function getAgentTokenById(
  db: D1Database,
  id: number,
  vaultKeyId: string | null = null,
): Promise<AgentTokenSummary | null> {
  const row = await getAgentTokenRow(db, id);
  return row ? toAgentTokenSummary(row, new Date().toISOString(), vaultKeyId) : null;
}

export type RevealResult =
  | { ok: true; token: string; item: AgentTokenSummary }
  | { ok: false; status: 404 | 409; error: string };

// Decrypts a static token for the console's copy button. Callers must audit
// the reveal and must never log the returned value.
export async function revealAgentToken(
  db: D1Database,
  id: number,
  vault: TokenVault | null,
): Promise<RevealResult> {
  const row = await getAgentTokenRow(db, id);
  if (!row) return { ok: false, status: 404, error: 'Agent Token 不存在' };
  const item = toAgentTokenSummary(row, new Date().toISOString(), vault?.keyId ?? null);
  if (item.status !== 'active') {
    return { ok: false, status: 409, error: 'Token 已吊销或过期，无法复制' };
  }
  if (item.copy_state !== 'available' || !vault) {
    return { ok: false, status: 409, error: copyUnavailableMessage(item.copy_state) };
  }
  const token = await vault.open(row.token_ciphertext, row.token_hash);
  // Re-hash as an integrity check: never hand out a value that would not authenticate.
  if (!token || await hashAgentToken(token) !== row.token_hash) {
    return { ok: false, status: 409, error: copyUnavailableMessage('key_changed') };
  }
  return { ok: true, token, item };
}

export function copyUnavailableMessage(state: AgentTokenSummary['copy_state']): string {
  if (state === 'legacy') return '此 Token 只保存了哈希（创建于旧版本，或创建时未配置 TOKEN_VAULT_KEY），无法再次显示。可以用相同权限生成一个可复制的新 Token，原 Token 不受影响。';
  if (state === 'key_changed') return 'TOKEN_VAULT_KEY 已更换，无法解密此 Token（Token 本身仍然有效）。可以用相同权限生成一个可复制的新 Token。';
  if (state === 'vault_disabled') return '未配置有效的 TOKEN_VAULT_KEY，复制功能已停用（Token 本身仍然有效）。在 Cloudflare 中配置该 Secret 后，之前加密保存的 Token 可以再次复制；未配置期间新建的 Token 只保存了哈希，仍无法复制。';
  if (state === 'oauth') return 'OAuth 授权的凭据由客户端保管，无法复制。';
  return 'Token 无法复制';
}

// Issues a new copyable static token with the same policy and expiry as an
// existing one. The original stays valid: the administrator revokes it
// separately once the new token is in place.
export async function reissueAgentToken(
  db: D1Database,
  id: number,
  vault: TokenVault | null,
): Promise<{ ok: true; created: CreatedAgentToken; source: AgentTokenSummary } | { ok: false; status: 404 | 409; error: string }> {
  // Reissuing without a vault would only produce another uncopyable token.
  if (!vault) return { ok: false, status: 409, error: copyUnavailableMessage('vault_disabled') };
  const row = await getAgentTokenRow(db, id);
  if (!row) return { ok: false, status: 404, error: 'Agent Token 不存在' };
  const source = toAgentTokenSummary(row, new Date().toISOString(), vault.keyId);
  if (source.kind !== 'static') return { ok: false, status: 409, error: 'OAuth 授权无法重新生成 Token' };
  if (source.status !== 'active') return { ok: false, status: 409, error: 'Token 已吊销或过期' };

  const created = await createAgentToken(db, {
    name: source.name,
    scopes: source.scopes,
    prefixes: source.prefixes,
    allowPlusTags: source.allow_plus_tags,
    recipientPolicy: source.recipient_policy,
    recipientAllowlist: source.recipient_allowlist,
    sendLimitHour: source.send_limit_hour,
    sendLimitDay: source.send_limit_day,
    expiresInDays: null,
  }, vault, { expiresAt: source.expires_at });
  return { ok: true, created, source };
}

export interface OAuthGrantClient {
  clientId: string;
  clientName: string;
  redirectUri: string;
}

// An approved OAuth consent becomes an agent_tokens row so it shares the
// static tokens' policy enforcement, quotas, audit trail and revoke buttons.
// Its token_hash is a random `oauth:` placeholder so no presented bearer can
// match it; the caller picks it, so later statements in the same batch can
// find the new row without knowing its id.
//
// Returns a statement rather than running it: the code exchange inserts the
// grant in one batch with the code claim and the tokens, and `guardSql` makes
// the insert a no-op unless that batch's claim succeeded.
export function oauthGrantInsertStatement(
  db: D1Database,
  input: CreateAgentTokenInput,
  client: OAuthGrantClient,
  options: { placeholderHash: string; now: Date; guardSql: string; guardBinds: unknown[] },
): D1PreparedStatement {
  const nowIso = options.now.toISOString();
  return db.prepare(`
    INSERT INTO agent_tokens
      (name, kind, token_hash, token_hint, scopes, prefixes, allow_plus_tags,
       recipient_policy, recipient_allowlist, send_limit_hour, send_limit_day,
       expires_at, revoked_at, last_used_at, last_used_ip, created_at, updated_at,
       token_ciphertext, oauth_client_id, oauth_client_name, oauth_redirect_uri)
    SELECT ?, 'oauth', ?, 'OAuth', ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, '', ?, ?, '', ?, ?, ?
    WHERE ${options.guardSql}
  `).bind(
    input.name,
    options.placeholderHash,
    JSON.stringify(input.scopes),
    JSON.stringify(input.prefixes),
    input.allowPlusTags ? 1 : 0,
    input.recipientPolicy,
    JSON.stringify(input.recipientAllowlist),
    input.sendLimitHour,
    input.sendLimitDay,
    expiresAtFor(input, options.now),
    nowIso,
    nowIso,
    client.clientId.slice(0, 512),
    client.clientName.slice(0, 120),
    client.redirectUri.slice(0, 512),
    ...options.guardBinds,
  );
}

export function oauthGrantPlaceholderHash(): string {
  return `oauth:${encodeBase64Url(crypto.getRandomValues(new Uint8Array(24)))}`;
}

export function principalFromRow(row: AgentTokenRow, scopeLimit?: AgentScope[]): AgentPrincipal {
  const summary = toAgentTokenSummary(row);
  return {
    kind: 'agent',
    tokenId: summary.id,
    name: summary.name,
    // An OAuth access token may carry fewer scopes than its grant.
    scopes: scopeLimit ? summary.scopes.filter((scope) => scopeLimit.includes(scope)) : summary.scopes,
    prefixes: summary.prefixes,
    allowPlusTags: summary.allow_plus_tags,
    recipientPolicy: summary.recipient_policy,
    recipientAllowlist: summary.recipient_allowlist,
    sendLimitHour: summary.send_limit_hour,
    sendLimitDay: summary.send_limit_day,
  };
}

export async function verifyAgentToken(
  db: D1Database,
  rawToken: string,
): Promise<AgentPrincipal | null> {
  if (!isAgentTokenFormat(rawToken)) return null;
  const tokenHash = await hashAgentToken(rawToken);
  const row = await db.prepare(`
    SELECT ${TOKEN_COLUMNS}
    FROM agent_tokens
    WHERE token_hash = ? AND kind = 'static'
  `).bind(tokenHash).first<AgentTokenRow>();

  if (!row) return null;
  if (row.revoked_at) return null;
  const nowIso = new Date().toISOString();
  if (row.expires_at && row.expires_at <= nowIso) return null;

  return principalFromRow(row);
}

export async function touchAgentTokenUsage(
  db: D1Database,
  tokenId: number,
  ipAddress: string,
): Promise<void> {
  const now = new Date();
  const nowIso = now.toISOString();
  const cutoffIso = new Date(now.getTime() - LAST_USED_THROTTLE_MS).toISOString();
  await db.prepare(`
    UPDATE agent_tokens
    SET last_used_at = ?, last_used_ip = ?
    WHERE id = ?
      AND (last_used_at IS NULL OR last_used_at < ?)
  `).bind(nowIso, ipAddress.slice(0, 64), tokenId, cutoffIso).run();
}

export async function revokeAgentToken(db: D1Database, id: number): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const [result] = await db.batch([
    db.prepare(`
      UPDATE agent_tokens
      SET revoked_at = ?, updated_at = ?
      WHERE id = ? AND revoked_at IS NULL
    `).bind(nowIso, nowIso, id),
    // Disconnecting an OAuth client also voids its approved but not yet
    // exchanged codes; otherwise one could still mint a fresh grant for up
    // to the code lifetime. Static tokens have no client, so this is a no-op.
    db.prepare(`
      DELETE FROM oauth_codes
      WHERE used_at IS NULL AND client_id IN (
        SELECT oauth_client_id FROM agent_tokens
        WHERE id = ? AND kind = 'oauth' AND revoked_at = ?
      )
    `).bind(id, nowIso),
  ]);
  return Number(result.meta.changes ?? 0) > 0;
}

export async function revokeAllAgentTokens(db: D1Database): Promise<number> {
  const nowIso = new Date().toISOString();
  const [result] = await db.batch([
    db.prepare(`
      UPDATE agent_tokens
      SET revoked_at = ?, updated_at = ?
      WHERE revoked_at IS NULL
    `).bind(nowIso, nowIso),
    db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE revoked_at IS NULL').bind(nowIso),
    // An approved but not yet exchanged code would otherwise create a fresh
    // grant right after the administrator revoked everything.
    db.prepare('DELETE FROM oauth_codes WHERE used_at IS NULL'),
  ]);
  return Number(result.meta.changes ?? 0);
}

function copyState(row: AgentTokenRow, vaultKeyId: string | null): AgentTokenSummary['copy_state'] {
  if (row.kind === 'oauth') return 'oauth';
  if (vaultKeyId === null) return 'vault_disabled';
  const state = sealedState(row.token_ciphertext ?? '', vaultKeyId);
  if (state === 'missing') return 'legacy';
  return state;
}

function redirectHost(uri: string): string {
  if (!uri) return '';
  try {
    return new URL(uri).host;
  } catch {
    return '';
  }
}

function parsePositiveInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number | null {
  if (value === undefined || value === null || value === '') return fallback;
  const num = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+$/.test(value.trim())
      ? Number(value.trim())
      : Number.NaN;
  if (!Number.isSafeInteger(num) || num < min || num > max) return null;
  return num;
}

function parseStringArray<T extends string>(raw: string): T[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is T => typeof item === 'string');
  } catch {
    return [];
  }
}

