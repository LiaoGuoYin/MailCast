import { describe, expect, it, vi } from 'vitest';
import { runScheduledMaintenance } from '../src/scheduled';
import type { Env } from '../src/types';

describe('scheduled maintenance cron', () => {
  it('prunes expired sessions/logs, enforces email retention, and lazily backfills header From', async () => {
    const statements: Array<{ query: string; args: unknown[] }> = [];
    const batchCalls: unknown[][] = [];

    const db = {
      prepare: vi.fn((query: string) => {
        const record = { query, args: [] as unknown[] };
        statements.push(record);
        const stmt = {
          query,
          bind: (...args: unknown[]) => {
            record.args = args;
            return stmt;
          },
          first: async () => {
            if (query.includes('SELECT value FROM settings')) {
              const key = String(record.args[0] ?? '');
              if (key === 'retention_days') return { value: '30' };
              if (key === 'backfill_header_from_cursor') return { value: '10' };
            }
            return null;
          },
          all: async () => {
            if (query.includes('FROM email_downstreams d')) {
              return { results: [] };
            }
            if (query.includes('SELECT id, from_addr, envelope_from')) {
              return {
                results: [{
                  id: 11,
                  from_addr: '0106verp@send.example.com',
                  envelope_from: '0106verp@send.example.com',
                  head: 'From: GitHub <noreply@github.com>\r\nSubject: Hi\r\n\r\nBody',
                }],
              };
            }
            return { results: [] };
          },
          run: async () => ({ meta: { changes: 1 } }),
        };
        return stmt;
      }),
      batch: vi.fn(async (items: unknown[]) => {
        batchCalls.push(items);
        return [];
      }),
    } as unknown as D1Database;

    await runScheduledMaintenance({ DB: db } as Env);

    expect(statements.some(({ query }) => query.includes('DELETE FROM admin_sessions'))).toBe(true);
    expect(statements.some(({ query }) => query.includes('DELETE FROM emails'))).toBe(true);
    // Must NOT delete sent_emails so Agent MCP send quotas and idempotency keys stay intact.
    expect(statements.some(({ query }) => query.includes('DELETE FROM sent_emails'))).toBe(false);
    expect(statements.some(({ query, args }) => (
      query.includes('UPDATE emails SET from_addr = ? WHERE id = ?')
        && args[0] === 'noreply@github.com'
        && args[1] === 11
    ))).toBe(true);
    expect(statements.some(({ query, args }) => (
      query.includes('INSERT INTO settings')
        && args[0] === 'backfill_header_from_cursor'
        && args[1] === '11'
    ))).toBe(true);
  });
});
