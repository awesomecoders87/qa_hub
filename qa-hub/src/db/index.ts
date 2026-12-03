/**
 * One small database interface with two drivers:
 *   - SQLite (Node's built-in node:sqlite, nothing to install): the default, a single file in ./data
 *   - PostgreSQL (pg): used when DATABASE_URL starts with postgres:// or postgresql://
 *
 * All SQL in this app is written once, with `?` placeholders and portable types
 * (TEXT ids, ISO-8601 TEXT timestamps, INTEGER numbers/booleans), so switching is a
 * config change, not a code change.
 */
import fs from 'node:fs';
import path from 'node:path';
import { MIGRATIONS } from './migrations.ts';

export type Row = Record<string, any>;
export type Param = string | number | null;

export interface Db {
  kind: 'sqlite' | 'postgres';
  all<T = Row>(sql: string, params?: Param[]): Promise<T[]>;
  get<T = Row>(sql: string, params?: Param[]): Promise<T | undefined>;
  run(sql: string, params?: Param[]): Promise<{ changes: number }>;
  /** Run fn inside one transaction; everything rolls back if it throws. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// ── SQLite ──────────────────────────────────────────────────────────────────
async function openSqlite(file: string): Promise<Db> {
  const { DatabaseSync } = await import('node:sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const plain = (rows: unknown[]) => rows.map((r) => ({ ...(r as Row) }));
  let queue: Promise<unknown> = Promise.resolve();
  const db: Db = {
    kind: 'sqlite',
    async all(sql, params = []) { return plain(raw.prepare(sql).all(...params)) as any; },
    async get(sql, params = []) { const r = raw.prepare(sql).get(...params); return r ? ({ ...(r as Row) } as any) : undefined; },
    async run(sql, params = []) { const r = raw.prepare(sql).run(...params); return { changes: Number(r.changes) }; },
    // SQLite has one writer; serialise transactions so concurrent requests can't interleave.
    tx(fn) {
      const next = queue.then(async () => {
        raw.exec('BEGIN IMMEDIATE');
        try { const out = await fn(db); raw.exec('COMMIT'); return out; }
        catch (e) { raw.exec('ROLLBACK'); throw e; }
      });
      queue = next.catch(() => undefined);
      return next;
    },
    async close() { raw.close(); },
  };
  return db;
}

// ── PostgreSQL ──────────────────────────────────────────────────────────────
/** Convert `?` placeholders to `$1, $2…`, leaving `?` inside string literals alone. */
export function toPgPlaceholders(sql: string): string {
  let n = 0; let inStr = false; let out = '';
  for (const ch of sql) {
    if (ch === "'") inStr = !inStr;
    out += ch === '?' && !inStr ? `$${++n}` : ch;
  }
  return out;
}

async function openPostgres(url: string): Promise<Db> {
  const pg = (await import('pg')).default;
  // COUNT/SUM come back as bigint strings by default; this app's numbers fit in JS numbers.
  pg.types.setTypeParser(20, (v: string) => Number(v));
  pg.types.setTypeParser(1700, (v: string) => Number(v));
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  const wrap = (q: { query: (s: string, p?: unknown[]) => Promise<any> }): Omit<Db, 'tx' | 'close'> => ({
    kind: 'postgres',
    async all(sql, params = []) { return (await q.query(toPgPlaceholders(sql), params)).rows; },
    async get(sql, params = []) { return (await q.query(toPgPlaceholders(sql), params)).rows[0]; },
    async run(sql, params = []) { return { changes: (await q.query(toPgPlaceholders(sql), params)).rowCount ?? 0 }; },
  });
  const db: Db = {
    ...wrap(pool),
    async tx(fn) {
      const client = await pool.connect();
      const inner: Db = { ...wrap(client), tx: (f) => f(inner), close: async () => undefined };
      try {
        await client.query('BEGIN');
        const out = await fn(inner);
        await client.query('COMMIT');
        return out;
      } catch (e) { await client.query('ROLLBACK'); throw e; }
      finally { client.release(); }
    },
    async close() { await pool.end(); },
  };
  return db;
}

// ── Open + migrate ──────────────────────────────────────────────────────────
export async function openDb(url = process.env.DATABASE_URL ?? 'sqlite:./data/qa-hub.db'): Promise<Db> {
  const db = /^postgres(ql)?:\/\//i.test(url)
    ? await openPostgres(url)
    : await openSqlite(path.resolve(url.replace(/^sqlite:/i, '')));
  await migrate(db);
  return db;
}

async function migrate(db: Db) {
  await db.run('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const done = new Set((await db.all<{ version: number }>('SELECT version FROM schema_migrations')).map((r) => Number(r.version)));
  for (const m of MIGRATIONS) {
    if (done.has(m.version)) continue;
    await db.tx(async (t) => {
      for (const stmt of m.sql.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean)) await t.run(stmt);
      await t.run('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)', [m.version, new Date().toISOString()]);
    });
    console.log(`[db] applied migration ${m.version}: ${m.name}`);
  }
}
