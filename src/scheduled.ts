import PostalMime from 'postal-mime';
import { normalizeEmailDetail } from './api/emails';
import { safeRecordAuditLog } from './audit';
import { pruneOAuthState } from './oauth/tokens';
import {
  claimDownstreamRetry,
  deliverStoredDownstream,
  downstreamErrorDetails,
  settleDownstream,
} from './email/downstream';
import { extractHeaderBlock, firstValidAddress } from './email/reply';
import {
  getBackfillCursor,
  getRoutingAndRetentionSettings,
  setBackfillCursor,
} from './settings';
import type { EmailDownstream, EmailRecord, Env } from './types';

const RETENTION_BATCH_LIMIT = 400;
const AUTO_RETRY_BATCH_LIMIT = 8;
const MAX_AUTO_ATTEMPTS = 3;
const BACKFILL_BATCH_LIMIT = 20;
const TRANSIENT_ERROR_RE = /429|too many requests|rate[ -]?limit|timeout|timed out|abort|http 5\d\d|temporary|无法连接|network|fetch failed/i;

interface ScheduledRetryRow extends EmailRecord {
  downstream_id: number;
  channel: EmailDownstream['channel'];
  target: string;
  telegram_bot_id: number | null;
  telegram_bot_name: string;
  bark_endpoint_id: number | null;
  bark_endpoint_name: string;
  status: EmailDownstream['status'];
  attempt_count: number;
  last_error: string;
}

async function pruneExpiredSessionsAndLogs(db: D1Database): Promise<void> {
  const now = new Date().toISOString();
  await db.batch([
    db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').bind(now),
    db.prepare(`
      DELETE FROM audit_logs
      WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
    `),
  ]);
}

async function pruneExpiredEmails(db: D1Database, retentionDays: number): Promise<void> {
  if (retentionDays <= 0) return;
  const cutoffIso = new Date(Date.now() - retentionDays * 86_400_000).toISOString();

  // Only prune inbound `emails`; `sent_emails` rows back Agent MCP quota accounting
  // and `idx_sent_emails_idem` idempotency deduplication.
  await db.prepare(`
    DELETE FROM emails
    WHERE id IN (
      SELECT id FROM emails
      WHERE replace(created_at, ' ', 'T') < ?
      ORDER BY created_at ASC
      LIMIT ?
    )
  `).bind(cutoffIso, RETENTION_BATCH_LIMIT).run();
}

async function retryTransientDownstreams(env: Env): Promise<void> {
  const rows = await env.DB.prepare(`
    SELECT
      e.id, e.from_addr, e.envelope_from, e.to_addr, e.to_prefix, e.subject,
      e.text_body, e.html_body, e.body_truncated, e.raw_body, e.raw_truncated,
      e.downstream_recorded, e.is_read, e.ai_code, e.ai_summary,
      e.attachment_count, e.attachments_json, e.created_at,
      d.id AS downstream_id,
      d.channel, d.target, d.telegram_bot_id, d.telegram_bot_name,
      d.bark_endpoint_id, d.bark_endpoint_name, d.status, d.attempt_count, d.last_error
    FROM email_downstreams d
    JOIN emails e ON e.id = d.email_id
    WHERE d.source = 'rule'
      AND d.attempt_count < ?
      AND julianday(d.last_triggered_at) >= julianday('now', '-6 hours')
      AND (
        (d.status = 'failed' AND julianday(d.last_triggered_at) <= julianday('now', '-2 minutes'))
        OR (d.status = 'pending' AND julianday(d.last_triggered_at) <= julianday('now', '-5 minutes'))
      )
    ORDER BY d.last_triggered_at ASC
    LIMIT ?
  `).bind(MAX_AUTO_ATTEMPTS, AUTO_RETRY_BATCH_LIMIT).all<ScheduledRetryRow>();

  for (const row of rows.results ?? []) {
    if (row.status === 'failed' && row.last_error && !TRANSIENT_ERROR_RE.test(row.last_error)) {
      continue;
    }

    const claimed = await claimDownstreamRetry(env.DB, row.id, row.downstream_id);
    if (!claimed) continue;

    const nextAttempt = row.attempt_count + 1;
    const detail = normalizeEmailDetail(row);
    let retryError: unknown | null = null;
    try {
      await deliverStoredDownstream(env, {
        ...detail,
        ai_code: row.ai_code,
        ai_summary: row.ai_summary,
        attachment_count: row.attachment_count,
        attachments_json: row.attachments_json,
      }, {
        channel: row.channel,
        target: row.target,
        telegram_bot_id: row.telegram_bot_id,
        bark_endpoint_id: row.bark_endpoint_id,
      });
    } catch (error) {
      retryError = error;
    }

    await settleDownstream(env.DB, row.downstream_id, nextAttempt, retryError).catch(() => undefined);
    const errorInfo = retryError ? downstreamErrorDetails(retryError) : null;
    await safeRecordAuditLog(env.DB, {
      category: 'delivery',
      action: `delivery.${row.channel}.auto_retry`,
      status: errorInfo ? 'failed' : 'success',
      actor: 'system',
      targetType: 'email_downstream',
      targetId: row.downstream_id,
      summary: `定时自动重试${row.channel === 'forward' ? '邮件转发' : row.channel === 'telegram' ? 'Telegram 推送' : 'Bark 推送'}${errorInfo ? '失败' : '成功'}：${row.target}`,
      details: {
        email_id: row.id,
        downstream_id: row.downstream_id,
        channel: row.channel,
        target: row.target,
        attempt: nextAttempt,
        ...(errorInfo ? { error: errorInfo.description } : {}),
      },
    });
  }
}

async function backfillLegacyHeaderFrom(db: D1Database): Promise<void> {
  const cursor = await getBackfillCursor(db);
  const rows = await db.prepare(`
    SELECT id, from_addr, envelope_from, substr(raw_body, 1, 32768) AS head
    FROM emails
    WHERE id > ?
    ORDER BY id ASC
    LIMIT ?
  `).bind(cursor, BACKFILL_BATCH_LIMIT).all<{
    id: number;
    from_addr: string;
    envelope_from: string;
    head: string;
  }>();

  const items = rows.results ?? [];
  if (!items.length) return;

  const updates: D1PreparedStatement[] = [];
  for (const item of items) {
    if (item.from_addr === item.envelope_from && item.head) {
      const headerBlock = extractHeaderBlock(item.head);
      if (headerBlock) {
        try {
          const parsed = await new PostalMime().parse(headerBlock);
          const headerFrom = firstValidAddress(parsed.from);
          if (headerFrom && headerFrom.toLowerCase() !== item.from_addr.toLowerCase()) {
            updates.push(
              db.prepare('UPDATE emails SET from_addr = ? WHERE id = ?').bind(headerFrom, item.id),
            );
          }
        } catch {
          // Ignore malformed legacy headers and advance cursor.
        }
      }
    }
  }

  if (updates.length > 0) {
    await db.batch(updates);
  }
  await setBackfillCursor(db, items[items.length - 1].id);
}

export async function runScheduledMaintenance(env: Env): Promise<void> {
  await pruneExpiredSessionsAndLogs(env.DB).catch((error) => {
    console.error('scheduled session/log prune failed:', error);
  });

  await pruneOAuthState(env.DB).catch((error) => {
    console.error('scheduled oauth prune failed:', error);
  });

  const routingSettings = await getRoutingAndRetentionSettings(env.DB).catch(() => null);
  if (routingSettings && routingSettings.retention_days > 0) {
    await pruneExpiredEmails(env.DB, routingSettings.retention_days).catch((error) => {
      console.error('scheduled email retention prune failed:', error);
    });
  }

  await retryTransientDownstreams(env).catch((error) => {
    console.error('scheduled downstream auto-retry failed:', error);
  });

  await backfillLegacyHeaderFrom(env.DB).catch((error) => {
    console.error('scheduled legacy header-from backfill failed:', error);
  });
}

export async function handleScheduled(
  _controller: ScheduledController,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  ctx.waitUntil(runScheduledMaintenance(env));
}
