import { readFile } from 'node:fs/promises';
import { config } from '../config.ts';

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Queryable {
  /** Runs fn in one transaction; any throw rolls everything back. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Real Postgres when DATABASE_URL is set, otherwise embedded Postgres. The SQL is the same. */
export async function openDb(url = config.databaseUrl, dir = config.pgliteDir): Promise<Db> {
  const db = url ? await openPostgres(url) : await openPglite(dir);
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  const [ready] = await db.query<{ t: string | null }>("SELECT to_regclass('conversations')::text AS t");
  if (!ready!.t) {
    await db.tx(async (q) => {
      // Two servers may start on an empty database together. The lock lets one of them create the tables.
      await q.query('SELECT pg_advisory_xact_lock(7200)');
      for (const statement of schema.split(/;\s*\n/)) if (statement.trim()) await q.query(statement);
    });
  }
  return db;
}

async function openPostgres(url: string): Promise<Db> {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  pool.on('error', (e) => console.error('postgres pool error', e.message));
  return {
    query: async (sql, params) => (await pool.query(sql, params)).rows,
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn({ query: async (sql, params) => (await client.query(sql, params)).rows as never });
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function openPglite(dir: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const lite = dir === 'memory' ? new PGlite() : new PGlite(dir);
  await lite.waitReady;
  return {
    query: async (sql, params) => (await lite.query(sql, params as never[])).rows as never,
    tx: (fn) =>
      lite.transaction((t) =>
        fn({ query: async (sql, params) => (await t.query(sql, params as never[])).rows as never }),
      ) as never,
    close: () => lite.close(),
  };
}
