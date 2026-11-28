-- Deduplicate any pre-existing identical rules before adding unique constraints.
DELETE FROM forward_rules
WHERE id NOT IN (
  SELECT MIN(id) FROM forward_rules GROUP BY prefix, destination_id
);

DELETE FROM tg_rules
WHERE id NOT IN (
  SELECT MIN(id) FROM tg_rules GROUP BY prefix, chat_id, bot_id
);

DELETE FROM bark_rules
WHERE id NOT IN (
  SELECT MIN(id) FROM bark_rules GROUP BY prefix, endpoint_id
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_forward_rules_unique
  ON forward_rules(prefix, destination_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tg_rules_unique
  ON tg_rules(prefix, chat_id, bot_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_bark_rules_unique
  ON bark_rules(prefix, endpoint_id);

-- Replace single-column prefix index with composite prefix + created_at index.
DROP INDEX IF EXISTS idx_emails_to_prefix;
CREATE INDEX IF NOT EXISTS idx_emails_to_prefix_created_at
  ON emails(to_prefix, created_at DESC);

-- Persist cleaned snippet, AI extraction results, attachment metadata, and separate inline CID map.
ALTER TABLE emails ADD COLUMN snippet TEXT NOT NULL DEFAULT '';
ALTER TABLE emails ADD COLUMN ai_code TEXT NOT NULL DEFAULT '';
ALTER TABLE emails ADD COLUMN ai_summary TEXT NOT NULL DEFAULT '';
ALTER TABLE emails ADD COLUMN attachment_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE emails ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE emails ADD COLUMN inline_cid_json TEXT NOT NULL DEFAULT '{}';

-- Index transient rule downstream failures for scheduled automatic retries.
CREATE INDEX IF NOT EXISTS idx_email_downstreams_retry
  ON email_downstreams(status, source, attempt_count, last_triggered_at)
  WHERE source = 'rule';
