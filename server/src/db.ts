import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { migrate } from "./migrations.js";

/** The subset of a Postgres client both `pg` and PGlite provide. */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<void>;
}

export interface Db extends Queryable {
  /** Run fn in one transaction on one connection; rolled back if it throws. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface DbOptions {
  databaseUrl?: string;
  pgliteDir?: string;
  /**
   * Postgres only: use (and create) this schema instead of `public`, and drop it on close.
   * Lets each test run get an isolated, throwaway database.
   */
  scratchSchema?: string;
}

export async function openDb(opts: DbOptions): Promise<Db> {
  let db: Db;
  if (opts.databaseUrl) {
    const schema = opts.scratchSchema;
    if (schema && !/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`bad schema name ${schema}`);
    if (schema) {
      const admin = new pg.Client({ connectionString: opts.databaseUrl });
      await admin.connect();
      await admin.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
      await admin.end();
    }
    const pool = new pg.Pool({
      connectionString: opts.databaseUrl,
      ...(schema ? { options: `-c search_path=${schema}` } : {}),
    });
    db = {
      query: async (sql, params) => pool.query(sql, params as unknown[]) as never,
      exec: async (sql) => void (await pool.query(sql)),
      async tx(fn) {
        const c = await pool.connect();
        try {
          await c.query("BEGIN");
          const out = await fn({
            query: async (sql, params) => c.query(sql, params as unknown[]) as never,
            exec: async (sql) => void (await c.query(sql)),
          });
          await c.query("COMMIT");
          return out;
        } catch (err) {
          await c.query("ROLLBACK").catch(() => {});
          throw err;
        } finally {
          c.release();
        }
      },
      close: async () => {
        if (schema) await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        await pool.end();
      },
    };
  } else {
    const lite = opts.pgliteDir ? new PGlite(opts.pgliteDir) : new PGlite();
    db = {
      query: async (sql, params) => lite.query(sql, params as unknown[]) as never,
      exec: async (sql) => void (await lite.exec(sql)),
      tx: (fn) =>
        lite.transaction((t) =>
          fn({
            query: async (sql, params) => t.query(sql, params as unknown[]) as never,
            exec: async (sql) => void (await t.exec(sql)),
          }),
        ),
      close: () => lite.close(),
    };
  }
  await migrate(db);
  return db;
}
