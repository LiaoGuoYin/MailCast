-- OAuth 2.1 for the MCP endpoint, plus recoverable static Agent Tokens.
--
-- An OAuth grant is an agent_tokens row with kind = 'oauth': it carries the
-- prefix/scope/recipient policy the administrator approved, so the MCP tools,
-- quotas, audit trail and revoke buttons treat it exactly like a static token.
-- The short-lived credentials issued under a grant live in oauth_tokens.

-- AES-GCM sealed copy of a static token. The key is the TOKEN_VAULT_KEY
-- Secret (32+ random bytes), never stored in D1, so a D1 dump alone cannot
-- recover tokens. Empty for tokens created before this migration or while
-- TOKEN_VAULT_KEY is unset (hash only, shown once at creation).
ALTER TABLE agent_tokens ADD COLUMN token_ciphertext TEXT NOT NULL DEFAULT '';
-- OAuth grants only: which client was approved, for display and token binding.
ALTER TABLE agent_tokens ADD COLUMN oauth_client_id TEXT NOT NULL DEFAULT '';
ALTER TABLE agent_tokens ADD COLUMN oauth_client_name TEXT NOT NULL DEFAULT '';
ALTER TABLE agent_tokens ADD COLUMN oauth_redirect_uri TEXT NOT NULL DEFAULT '';

-- Dynamically registered clients (RFC 7591). ChatGPT registers once per MCP
-- connection and reuses the client, so a client with an active grant is
-- never pruned or evicted.
CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_secret_hash TEXT NOT NULL DEFAULT '',
  client_name TEXT NOT NULL DEFAULT '',
  client_uri TEXT NOT NULL DEFAULT '',
  redirect_uris TEXT NOT NULL DEFAULT '[]',
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none'
    CHECK (token_endpoint_auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
  -- Registering network (IPv4 address or IPv6 /64), for the per-network
  -- registration rate limit, which must hold across Worker isolates.
  created_ip_bucket TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  -- Last consent, code exchange or refresh; drives pruning and eviction.
  last_used_at TEXT
);

CREATE INDEX idx_oauth_clients_bucket ON oauth_clients(created_ip_bucket, created_at);
CREATE INDEX idx_oauth_clients_used ON oauth_clients(last_used_at, created_at);

CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL DEFAULT '',
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  -- The approved token policy; the grant row is created on first exchange so
  -- an abandoned consent leaves nothing in the token list.
  grant_policy TEXT NOT NULL DEFAULT '{}',
  grant_id INTEGER,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  -- Random per-exchange value: the grant and token inserts in the same batch
  -- only run when this exchange is the one that claimed the code.
  claim_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_oauth_codes_expires ON oauth_codes(expires_at);

CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  grant_id INTEGER NOT NULL,
  client_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  expires_at TEXT NOT NULL,
  -- Refresh tokens rotate on use. Presenting a rotated one again within a
  -- short grace window, while its successor is unused, is treated as a retry
  -- after a lost response (counted in reuse_count). After the window, once the
  -- successor was used, or when a superseded successor shows up, it means the
  -- token leaked, and the whole grant is revoked.
  rotated_at TEXT,
  rotation_id TEXT,
  reuse_count INTEGER NOT NULL DEFAULT 0,
  -- The refresh token this row was minted from (NULL for the first pair of a
  -- grant). A retry revokes the earlier successors of the same parent, so a
  -- grant only ever has one live refresh chain.
  parent_hash TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_oauth_tokens_grant ON oauth_tokens(grant_id, kind);
CREATE INDEX idx_oauth_tokens_expires ON oauth_tokens(expires_at);
CREATE INDEX idx_oauth_tokens_parent ON oauth_tokens(parent_hash);
