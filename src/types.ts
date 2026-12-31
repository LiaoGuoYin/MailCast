export interface Env extends WorkerBindings {
  /** Optional until a domain is onboarded to Cloudflare Email Sending. */
  EMAIL?: SendEmail;
  /** Optional sender override; the web setting wins and the receiving domain is the fallback. */
  EMAIL_FROM_ADDRESS?: string;
  /** Optional emergency forward target if D1 storage completely fails on inbound reception. */
  FALLBACK_EMAIL_ADDRESS?: string;
  /** Optional Secret: 32+ random bytes (base64 or hex) that seal copyable Agent Tokens. Unset disables copying. */
  TOKEN_VAULT_KEY?: string;
}

export type AiProvider = 'none' | 'workers-ai' | 'openai';
export type EmailProvider = 'resend' | 'cloudflare';
export type WildcardMode = 'always' | 'fallback';

export interface AiConfig {
  provider: AiProvider;
  model: string;
  base_url: string;
  api_key: string;
}

export interface PublicAiConfig {
  provider: AiProvider;
  model: string;
  base_url: string;
  api_key_configured: boolean;
  api_key_hint: string;
}

export interface EmailAttachmentMeta {
  filename: string;
  mime_type: string;
  size: number;
  disposition: 'attachment' | 'inline';
}

export interface EmailRecord {
  id: number;
  from_addr: string;
  envelope_from: string;
  to_addr: string;
  to_prefix: string;
  subject: string;
  text_body: string;
  html_body: string;
  body_truncated: number;
  raw_body: string;
  raw_truncated: number;
  downstream_recorded: number;
  is_read: number;
  snippet?: string;
  ai_code?: string;
  ai_summary?: string;
  attachment_count?: number;
  attachments_json?: string;
  inline_cid_json?: string;
  created_at: string;
}

export type DownstreamChannel = 'forward' | 'telegram' | 'bark';
export type DownstreamSource = 'rule' | 'quick_forward';
export type DownstreamStatus = 'pending' | 'success' | 'failed';

export interface EmailDownstream {
  id: number;
  email_id: number;
  channel: DownstreamChannel;
  source: DownstreamSource;
  rule_id: number | null;
  target: string;
  telegram_bot_id: number | null;
  telegram_bot_name: string;
  bark_endpoint_id: number | null;
  bark_endpoint_name: string;
  status: DownstreamStatus;
  attempt_count: number;
  last_error: string;
  last_triggered_at: string;
  created_at: string;
  updated_at: string;
}

export interface ForwardRule {
  id: number;
  prefix: string;
  destination_id: number;
  destination_name: string;
  target_email: string;
  enabled: number;
  created_at: string;
}

export interface EmailDestination {
  id: number;
  name: string;
  email_address: string;
  rule_count: number;
  created_at: string;
  updated_at: string;
}

export interface TgRule {
  id: number;
  prefix: string;
  chat_id: string;
  bot_id: number | null;
  bot_name?: string;
  bot_username?: string;
  enabled: number;
  created_at: string;
}

export interface TelegramBot {
  id: number;
  name: string;
  token: string;
  token_hint: string;
  username: string;
  telegram_user_id: string;
  created_at: string;
  updated_at: string;
}

export interface TelegramBotSummary extends Omit<TelegramBot, 'token'> {
  rule_count: number;
}

export interface BarkEndpoint {
  id: number;
  name: string;
  server_url: string;
  device_key: string;
  key_hint: string;
  created_at: string;
  updated_at: string;
}

export interface BarkEndpointSummary extends Omit<BarkEndpoint, 'device_key'> {
  rule_count: number;
}

export interface BarkRule {
  id: number;
  prefix: string;
  endpoint_id: number;
  endpoint_name?: string;
  server_url?: string;
  enabled: number;
  created_at: string;
}

export type AuditCategory = 'delivery' | 'auth' | 'bot' | 'rule' | 'settings' | 'email';
export type AuditStatus = 'success' | 'failed' | 'info';
export type AuditActor = 'admin' | 'system' | 'agent';

export type SentEmailStatus = 'success' | 'failed';

export type AgentScope = 'mail:read' | 'mail:send';
export type AgentRecipientPolicy = 'allowlist' | 'any';
export type AgentTokenKind = 'static' | 'oauth';
export type AgentTokenCopyState = 'available' | 'legacy' | 'key_changed' | 'vault_disabled' | 'oauth';

export interface AgentTokenRow {
  id: number;
  name: string;
  kind: AgentTokenKind;
  token_hash: string;
  token_hint: string;
  token_ciphertext: string;
  oauth_client_id: string;
  oauth_client_name: string;
  oauth_redirect_uri: string;
  scopes: string;
  prefixes: string;
  allow_plus_tags: number;
  recipient_policy: AgentRecipientPolicy;
  recipient_allowlist: string;
  send_limit_hour: number;
  send_limit_day: number;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  last_used_ip: string;
  created_at: string;
  updated_at: string;
  // Computed by listAgentTokens only: 1 while an OAuth grant still has a usable refresh token.
  oauth_live?: number;
}

export interface AgentTokenSummary {
  id: number;
  name: string;
  kind: AgentTokenKind;
  token_hint: string;
  // Whether the console can copy this token again: `available` (sealed under
  // the current TOKEN_VAULT_KEY), `legacy` (hash only: created before 0007 or
  // while the vault was disabled), `key_changed` (sealed under a previous
  // TOKEN_VAULT_KEY), `vault_disabled` (no usable TOKEN_VAULT_KEY now), or
  // `oauth` (the client holds the credentials).
  copy_state: AgentTokenCopyState;
  oauth_client_name: string;
  oauth_redirect_host: string;
  // OAuth grants only: false once no usable refresh token is left, so the
  // client must reconnect even though the grant is still active.
  oauth_connected: boolean;
  scopes: AgentScope[];
  prefixes: string[];
  allow_plus_tags: boolean;
  recipient_policy: AgentRecipientPolicy;
  recipient_allowlist: string[];
  send_limit_hour: number;
  send_limit_day: number;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  last_used_ip: string;
  created_at: string;
  updated_at: string;
  status: 'active' | 'revoked' | 'expired';
}

export interface McpSettings {
  enabled: boolean;
  daily_send_limit: number;
}

export interface SentEmailRecord {
  id: number;
  from_prefix: string;
  from_addr: string;
  to_addr: string;
  reply_to: string;
  subject: string;
  text_body: string;
  reply_to_email_id: number | null;
  provider: EmailProvider;
  provider_message_id: string;
  status: SentEmailStatus;
  error: string;
  created_at: string;
  agent_token_id?: number | null;
  idempotency_key?: string | null;
}

export interface AuditLog {
  id: number;
  category: AuditCategory;
  action: string;
  status: AuditStatus;
  actor: AuditActor;
  actor_id: string;
  target_type: string;
  target_id: string;
  summary: string;
  details: Record<string, unknown>;
  ip_address: string;
  created_at: string;
}
