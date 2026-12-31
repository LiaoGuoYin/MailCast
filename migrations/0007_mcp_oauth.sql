-- OAuth for the MCP endpoint, plus copyable static Agent Tokens.
--
-- An approved OAuth client is an agent_tokens row with kind = 'oauth', so the
-- prefix, scope, quota, audit and revoke logic of static tokens applies as is.
-- Protocol state (clients, codes, tokens) lives in the OAUTH_KV namespace and
-- is owned by @cloudflare/workers-oauth-provider.

-- AES-GCM sealed copy of a static token, keyed by the TOKEN_VAULT_KEY Secret.
-- Empty when only the hash was stored (older tokens, or no key configured).
ALTER TABLE agent_tokens ADD COLUMN token_ciphertext TEXT NOT NULL DEFAULT '';
-- OAuth rows only: reconnecting the same client replaces its earlier grant.
ALTER TABLE agent_tokens ADD COLUMN oauth_client_id TEXT NOT NULL DEFAULT '';
