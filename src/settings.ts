import type { AiConfig, EmailProvider, McpSettings, PublicAiConfig, WildcardMode } from './types';

const EMAIL_FROM_ADDRESS_KEY = 'email_from_address';
const EMAIL_PROVIDER_KEY = 'email_provider';
const RESEND_API_KEY_KEY = 'resend_api_key';
const RECEIVING_DOMAIN_KEY = 'receiving_domain';
const WILDCARD_MODE_KEY = 'wildcard_mode';
const RETENTION_DAYS_KEY = 'retention_days';
const LAST_TEST_SENT_AT_KEY = 'last_test_sent_at';
const BACKFILL_CURSOR_KEY = 'backfill_header_from_cursor';
const MCP_ENABLED_KEY = 'mcp_enabled';
const MCP_DAILY_SEND_LIMIT_KEY = 'mcp_daily_send_limit';
const DEFAULT_MCP_DAILY_SEND_LIMIT = 30;
const MAX_MCP_DAILY_SEND_LIMIT = 10_000;
const UPSERT_SETTING_SQL =
  'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value';

async function getSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind(key)
    .first<{ value: string }>();
  return row?.value ?? null;
}

export async function putSetting(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare(UPSERT_SETTING_SQL)
    .bind(key, value)
    .run();
}

export interface EmailSenderConfig {
  configured_address: string;
  environment_address: string;
  source: 'web' | 'environment' | 'automatic';
}

export interface EmailDeliveryConfig {
  provider: EmailProvider;
  resend_api_key: string;
}

export interface PublicEmailDeliveryConfig {
  provider: EmailProvider;
  resend_configured: boolean;
  resend_key_hint: string;
}

function normalizeEmailProvider(value: string | null): EmailProvider {
  return value === 'cloudflare' ? 'cloudflare' : 'resend';
}

export function resendKeyHint(apiKey: string): string {
  const normalized = apiKey.trim();
  return normalized ? `••••${normalized.slice(-4)}` : '';
}

export async function getEmailDeliveryConfig(db: D1Database): Promise<EmailDeliveryConfig> {
  const [provider, resendApiKey] = await Promise.all([
    getSetting(db, EMAIL_PROVIDER_KEY),
    getSetting(db, RESEND_API_KEY_KEY),
  ]);
  return {
    provider: normalizeEmailProvider(provider),
    resend_api_key: resendApiKey?.trim() ?? '',
  };
}

export async function getPublicEmailDeliveryConfig(
  db: D1Database,
): Promise<PublicEmailDeliveryConfig> {
  const config = await getEmailDeliveryConfig(db);
  return {
    provider: config.provider,
    resend_configured: Boolean(config.resend_api_key),
    resend_key_hint: resendKeyHint(config.resend_api_key),
  };
}

export async function setEmailSenderSettings(
  db: D1Database,
  input: {
    provider: EmailProvider;
    fromAddress: string;
    resendApiKey?: string;
    clearResendApiKey?: boolean;
  },
): Promise<void> {
  const updates: Array<[string, string]> = [
    [EMAIL_FROM_ADDRESS_KEY, input.fromAddress.trim()],
    [EMAIL_PROVIDER_KEY, input.provider],
  ];
  if (input.clearResendApiKey) {
    updates.push([RESEND_API_KEY_KEY, '']);
  } else if (input.resendApiKey?.trim()) {
    updates.push([RESEND_API_KEY_KEY, input.resendApiKey.trim()]);
  }
  await db.batch(updates.map(([key, value]) =>
    db.prepare(UPSERT_SETTING_SQL).bind(key, value)));
}

export async function getEmailSenderConfig(
  db: D1Database,
  environmentAddress?: string,
): Promise<EmailSenderConfig> {
  const configuredAddress = (await getSetting(db, EMAIL_FROM_ADDRESS_KEY))?.trim() ?? '';
  const normalizedEnvironmentAddress = environmentAddress?.trim() ?? '';
  return {
    configured_address: configuredAddress,
    environment_address: normalizedEnvironmentAddress,
    source: configuredAddress
      ? 'web'
      : normalizedEnvironmentAddress ? 'environment' : 'automatic',
  };
}

// `source` is the one place the configured-beats-environment precedence is
// decided; everything that needs the winning address reads it through here.
export function selectedSenderAddress(config: EmailSenderConfig): string {
  if (config.source === 'web') return config.configured_address;
  if (config.source === 'environment') return config.environment_address;
  return '';
}

export async function getEmailSenderAddress(
  db: D1Database,
  environmentAddress: string | undefined,
  receivingAddress: string,
): Promise<string> {
  const config = await getEmailSenderConfig(db, environmentAddress);
  const selected = selectedSenderAddress(config);
  if (selected) return selected;

  const separator = receivingAddress.lastIndexOf('@');
  const domain = separator > 0 ? receivingAddress.slice(separator + 1).trim().toLowerCase() : '';
  if (!domain) {
    throw new Error('无法从收件地址确定发件域名，请在设置中配置发件地址');
  }
  return `forwarder@${domain}`;
}

const DEFAULT_AI_CONFIG: AiConfig = { provider: 'none', model: '', base_url: '', api_key: '' };

export function aiKeyHint(apiKey: string): string {
  const normalized = apiKey.trim();
  return normalized ? `••••${normalized.slice(-4)}` : '';
}

export async function getAiConfig(db: D1Database): Promise<AiConfig> {
  const raw = await getSetting(db, 'ai_config');
  if (!raw) return { ...DEFAULT_AI_CONFIG };
  try {
    return { ...DEFAULT_AI_CONFIG, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_AI_CONFIG };
  }
}

export async function getPublicAiConfig(db: D1Database): Promise<PublicAiConfig> {
  const config = await getAiConfig(db);
  return {
    provider: config.provider,
    model: config.model,
    base_url: config.base_url,
    api_key_configured: Boolean(config.api_key.trim()),
    api_key_hint: aiKeyHint(config.api_key),
  };
}

export interface RoutingAndRetentionSettings {
  receiving_domain: string;
  wildcard_mode: WildcardMode;
  retention_days: number;
  last_test_sent_at: string;
}

export function normalizeDomainName(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim().toLowerCase().replace(/^@+/, '');
  if (!trimmed) return '';
  if (trimmed.length > 253 || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(trimmed)) {
    return '';
  }
  return trimmed;
}

export function normalizeWildcardMode(value: string | null | undefined): WildcardMode {
  return value === 'fallback' ? 'fallback' : 'always';
}

export function normalizeRetentionDays(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value ?? 0);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(3650, Math.floor(num));
}

export async function getRoutingAndRetentionSettings(
  db: D1Database,
): Promise<RoutingAndRetentionSettings> {
  const [receivingDomain, wildcardMode, retentionDays, lastTestSentAt] = await Promise.all([
    getSetting(db, RECEIVING_DOMAIN_KEY),
    getSetting(db, WILDCARD_MODE_KEY),
    getSetting(db, RETENTION_DAYS_KEY),
    getSetting(db, LAST_TEST_SENT_AT_KEY),
  ]);
  return {
    receiving_domain: normalizeDomainName(receivingDomain),
    wildcard_mode: normalizeWildcardMode(wildcardMode),
    retention_days: normalizeRetentionDays(retentionDays),
    last_test_sent_at: lastTestSentAt?.trim() ?? '',
  };
}

export async function resolveReceiveDomain(db: D1Database): Promise<string> {
  const configured = normalizeDomainName(await getSetting(db, RECEIVING_DOMAIN_KEY));
  if (configured) return configured;
  const row = await db
    .prepare('SELECT to_addr FROM emails ORDER BY id DESC LIMIT 1')
    .first<{ to_addr: string }>();
  const latest = row?.to_addr?.trim() ?? '';
  const separator = latest.lastIndexOf('@');
  return separator > 0 && separator < latest.length - 1
    ? latest.slice(separator + 1).toLowerCase()
    : '';
}

export async function setRoutingAndRetentionSettings(
  db: D1Database,
  input: {
    receivingDomain: string;
    wildcardMode: WildcardMode;
    retentionDays: number;
  },
): Promise<void> {
  await db.batch([
    db.prepare(UPSERT_SETTING_SQL).bind(RECEIVING_DOMAIN_KEY, input.receivingDomain),
    db.prepare(UPSERT_SETTING_SQL).bind(WILDCARD_MODE_KEY, input.wildcardMode),
    db.prepare(UPSERT_SETTING_SQL).bind(RETENTION_DAYS_KEY, String(input.retentionDays)),
  ]);
}

export async function recordLastTestSentAt(db: D1Database, isoTime: string): Promise<void> {
  await putSetting(db, LAST_TEST_SENT_AT_KEY, isoTime);
}

export async function getBackfillCursor(db: D1Database): Promise<number> {
  const raw = await getSetting(db, BACKFILL_CURSOR_KEY);
  const parsed = Number(raw ?? 0);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export async function setBackfillCursor(db: D1Database, cursor: number): Promise<void> {
  await putSetting(db, BACKFILL_CURSOR_KEY, String(Math.max(0, Math.floor(cursor))));
}

export async function getMcpSettings(db: D1Database): Promise<McpSettings> {
  const [enabledRaw, dailyRaw] = await Promise.all([
    getSetting(db, MCP_ENABLED_KEY),
    getSetting(db, MCP_DAILY_SEND_LIMIT_KEY),
  ]);
  const enabled = enabledRaw === null ? true : enabledRaw !== '0' && enabledRaw !== 'false';
  const parsedLimit = dailyRaw !== null && /^\d+$/.test(dailyRaw.trim())
    ? Number(dailyRaw.trim())
    : DEFAULT_MCP_DAILY_SEND_LIMIT;
  const daily_send_limit = Number.isSafeInteger(parsedLimit)
    ? Math.min(MAX_MCP_DAILY_SEND_LIMIT, Math.max(0, parsedLimit))
    : DEFAULT_MCP_DAILY_SEND_LIMIT;
  return { enabled, daily_send_limit };
}

export async function setMcpSettings(
  db: D1Database,
  input: McpSettings,
): Promise<void> {
  const limit = Math.min(MAX_MCP_DAILY_SEND_LIMIT, Math.max(0, Math.floor(input.daily_send_limit)));
  await db.batch([
    db.prepare(UPSERT_SETTING_SQL).bind(MCP_ENABLED_KEY, input.enabled ? '1' : '0'),
    db.prepare(UPSERT_SETTING_SQL).bind(MCP_DAILY_SEND_LIMIT_KEY, String(limit)),
  ]);
}
