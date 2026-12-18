// Postgres access shared by the hosted services (Aiven for PostgreSQL in
// production, PGlite in tests). SQL is written once with `?` placeholders,
// which work in SQLite too; they are rewritten to `$1..$n` here.
//
// Migrations run at container start (Aiven Runtime has no pre-deploy hook),
// under an advisory lock so several services starting together don't race.
import pg from "pg";

export type Param = string | number | bigint | boolean | null;

export interface Db {
  readonly kind: "pg";
  query<T = any>(sql: string, params?: Param[]): Promise<T[]>;
  /** number of rows affected */
  run(sql: string, params?: Param[]): Promise<number>;
  /** several statements, no parameters */
  exec(sql: string): Promise<void>;
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** `?` → `$n`, skipping quoted strings and identifiers. */
export function toPg(sql: string): string {
  let out = "";
  let n = 0;
  let quote: string | null = null;
  for (const ch of sql) {
    if (quote) {
      if (ch === quote) quote = null;
      out += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else if (ch === "?") out += `$${++n}`;
    else out += ch;
  }
  return out;
}

const norm = (params: Param[] = []) => params.map((p) => (typeof p === "bigint" ? p.toString() : p));

// int8 (COUNT, BIGINT columns) as numbers: every BIGINT we store is < 2^53
// (unix times, ledgers, ids). Amounts are TEXT, and SUM() gives numeric → string.
pg.types.setTypeParser(20, (v: string) => Number(v));

/** Aiven URLs end in sslmode=require; node-postgres needs libpq semantics for that (Aiven docs). */
export function pgUrl(url: string): string {
  if (/sslmode=/.test(url) && !/uselibpqcompat=/.test(url)) return url + (url.includes("?") ? "&" : "?") + "uselibpqcompat=true";
  return url;
}

class PoolDb implements Db {
  readonly kind = "pg" as const;
  private q: pg.Pool | pg.PoolClient;
  private pool?: pg.Pool;
  constructor(q: pg.Pool | pg.PoolClient, pool?: pg.Pool) {
    this.q = q;
    this.pool = pool;
  }
  async query<T>(sql: string, params?: Param[]) {
    return (await this.q.query(toPg(sql), norm(params))).rows as T[];
  }
  async run(sql: string, params?: Param[]) {
    return (await this.q.query(toPg(sql), norm(params))).rowCount ?? 0;
  }
  async exec(sql: string) {
    await this.q.query(sql);
  }
  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    if (!this.pool) return fn(this); // already inside a transaction
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const r = await fn(new PoolDb(c));
      await c.query("COMMIT");
      return r;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }
  async close() {
    await this.pool?.end();
  }
}

/** A pool on DATABASE_URL, optionally confined to one schema (created if missing). */
export async function connectPg(url: string, opts: { schema?: string; max?: number } = {}): Promise<Db> {
  if (opts.schema) assertIdent(opts.schema);
  const pool = new pg.Pool({
    connectionString: pgUrl(url),
    max: opts.max ?? 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
    options: opts.schema ? `-c search_path=${opts.schema},public` : undefined,
  });
  pool.on("error", () => {}); // idle-client errors surface on the next query
  if (opts.schema) {
    // concurrent IF NOT EXISTS can still collide in the catalog (23505 / 42P06): the schema exists either way
    await pool.query(`CREATE SCHEMA IF NOT EXISTS ${opts.schema}`).catch((e) => {
      if (e?.code !== "23505" && e?.code !== "42P06") throw e;
    });
  }
  return new PoolDb(pool, pool);
}

/** Minimal shape of a PGlite instance (tests), so this module doesn't import it. */
export interface PgliteLike {
  query<T>(sql: string, params?: any[]): Promise<{ rows: T[]; affectedRows?: number }>;
  exec(sql: string): Promise<unknown>;
  transaction<T>(fn: (tx: any) => Promise<T>): Promise<T>;
}

class LiteDb implements Db {
  readonly kind = "pg" as const;
  private q: PgliteLike;
  private root: boolean;
  constructor(q: PgliteLike, root: boolean) {
    this.q = q;
    this.root = root;
  }
  async query<T>(sql: string, params?: Param[]) {
    return (await this.q.query<T>(toPg(sql), norm(params))).rows;
  }
  async run(sql: string, params?: Param[]) {
    return (await this.q.query(toPg(sql), norm(params))).affectedRows ?? 0;
  }
  async exec(sql: string) {
    await this.q.exec(sql);
  }
  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    if (!this.root) return fn(this);
    return this.q.transaction((t) => fn(new LiteDb(t, false)));
  }
  async close() {}
}

/** Wrap a PGlite instance (created with `parsers: { 20: Number }`) as a Db. */
export async function fromPglite(lite: PgliteLike, schema?: string): Promise<Db> {
  if (schema) {
    assertIdent(schema);
    await lite.exec(`CREATE SCHEMA IF NOT EXISTS ${schema}; SET search_path TO ${schema}, public;`);
  }
  return new LiteDb(lite, true);
}

function assertIdent(s: string) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(s)) throw new Error(`bad schema name ${s}`);
}

/** Apply named migrations once each, in order, under an advisory lock. */
export async function migrate(db: Db, component: string, steps: { name: string; sql: string }[]): Promise<string[]> {
  return db.tx(async (t) => {
    await t.query("SELECT pg_advisory_xact_lock(?)", [7_041_2026]);
    await t.exec("CREATE TABLE IF NOT EXISTS _migrations (component TEXT NOT NULL, name TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (component, name))");
    const done = new Set((await t.query<{ name: string }>("SELECT name FROM _migrations WHERE component = ?", [component])).map((r) => r.name));
    const applied: string[] = [];
    for (const s of steps) {
      if (done.has(s.name)) continue;
      await t.exec(s.sql);
      await t.run("INSERT INTO _migrations (component, name) VALUES (?, ?)", [component, s.name]);
      applied.push(s.name);
    }
    return applied;
  });
}

// ------------------------------------------------------------------ key/value
// Small JSON documents (keeper state, quoter hedge ids...). One row per (ns, key).
export const KV_MIGRATIONS = [
  { name: "001_kv", sql: "CREATE TABLE IF NOT EXISTS kv (ns TEXT NOT NULL, k TEXT NOT NULL, v JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (ns, k))" },
];

export class Kv {
  private db: Db;
  private ns: string;
  constructor(db: Db, ns: string) {
    this.db = db;
    this.ns = ns;
  }
  static async open(db: Db, ns: string) {
    await migrate(db, "kv", KV_MIGRATIONS);
    return new Kv(db, ns);
  }
  async get<T>(k: string): Promise<T | undefined> {
    const r = await this.db.query<{ v: T }>("SELECT v FROM kv WHERE ns = ? AND k = ?", [this.ns, k]);
    return r[0]?.v;
  }
  async set(k: string, v: unknown): Promise<void> {
    const json = JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
    await this.db.run(
      "INSERT INTO kv (ns, k, v, updated_at) VALUES (?, ?, ?::jsonb, now()) ON CONFLICT (ns, k) DO UPDATE SET v = excluded.v, updated_at = now()",
      [this.ns, k, json],
    );
  }
}

/** DATABASE_URL when the service should use Postgres, else null (local files). */
export const databaseUrl = () => process.env.DATABASE_URL || null;
