import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

// A D1Database backed by an in-memory SQLite (node:sqlite), with every
// migration applied. Integration tests run the real SQL instead of a fake
// that pattern-matches query strings, so schema and query drift fail here.

const require = createRequire(import.meta.url);
// Loaded through require so Vite does not try to resolve the builtin itself.
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

type Sqlite = InstanceType<typeof DatabaseSync>;
type SqlValue = null | number | bigint | string | Uint8Array;

function normalize(values: unknown[]): SqlValue[] {
  return values.map((value) => {
    if (value === undefined || value === null) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'string') return value;
    if (value instanceof Uint8Array) return value;
    return String(value);
  });
}

function plain<T>(row: unknown): T {
  return { ...(row as object) } as T;
}

class Statement {
  constructor(private readonly db: Sqlite, readonly sql: string, readonly params: SqlValue[] = []) {}

  bind(...values: unknown[]) {
    return new Statement(this.db, this.sql, normalize(values));
  }

  async first<T>(column?: string): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.params);
    if (!row) return null;
    const value = plain<Record<string, unknown>>(row);
    return (column ? value[column] : value) as T;
  }

  async all<T>() {
    const rows = this.db.prepare(this.sql).all(...this.params).map((row) => plain<T>(row));
    return { results: rows, success: true, meta: {} };
  }

  async raw<T>() {
    const stmt = this.db.prepare(this.sql);
    return stmt.all(...this.params).map((row) => Object.values(row as object)) as T[];
  }

  async run() {
    return this.runSync();
  }

  runSync() {
    const result = this.db.prepare(this.sql).run(...this.params);
    return {
      success: true,
      results: [],
      meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) },
    };
  }
}

export interface SqliteD1 extends D1Database {
  sqlite: Sqlite;
}

export function createSqliteD1(): SqliteD1 {
  const sqlite = new DatabaseSync(':memory:');
  const dir = join(import.meta.dirname, '..', '..', 'migrations');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(join(dir, file), 'utf8'));
  }

  const db = {
    sqlite,
    prepare: (sql: string) => new Statement(sqlite, sql),
    async batch(statements: Statement[]) {
      // D1 runs a batch as one transaction.
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((stmt) => (
          /^\s*(SELECT|WITH)\b/i.test(stmt.sql)
            ? { success: true, results: sqlite.prepare(stmt.sql).all(...stmt.params).map((r) => plain(r)), meta: {} }
            : stmt.runSync()
        ));
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
    withSession() {
      return db;
    },
    dump() {
      throw new Error('not supported');
    },
  };
  return db as unknown as SqliteD1;
}
