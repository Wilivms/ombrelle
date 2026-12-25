// Storage behind an interface: SQLite (local dev, node:sqlite) or Postgres
// (Aiven, INDEXER_STORE=postgres + DATABASE_URL). Applying an event is
// idempotent: the raw event row (primary key = RPC event id) is inserted
// first, and derived tables are only touched when that insert actually
// happened, in the same transaction. SQL is shared: `?` placeholders, and
// CAST(... AS BIGINT), which both engines accept.
import { DatabaseSync } from "node:sqlite";
import { instrumentKey, type OmbrelleEvent, type RawEvent } from "./decode.ts";
import { muxedStrkey } from "../../shared/src/muxed.ts";
import { connectPg, migrate, type Db, type Param } from "../../shared/src/db.ts";

export interface Meta {
  market: string;
  oracle_guard: string;
  cursor: string | null;
  last_ledger: number;
}

export interface Store {
  readonly kind: "sqlite" | "postgres";
  meta(): Promise<Meta | null>;
  setMeta(m: Meta): Promise<void>;
  /** resolves false when the event was already applied */
  apply(raw: RawEvent, ev: OmbrelleEvent | null): Promise<boolean>;
  all<T = any>(sql: string, ...params: Param[]): Promise<T[]>;
  get<T = any>(sql: string, ...params: Param[]): Promise<T | undefined>;
  /** row counts per table (migration checks, rebuild comparisons) */
  counts(): Promise<Record<string, number>>;
  close(): Promise<void>;
}

export const TABLES = [
  "events", "series", "positions", "settlements", "fixings", "payouts", "makers", "maker_balances",
  "option_tokens", "token_balances", "token_moves", "early_exits", "redemptions", "open_makers", "late_settlements",
] as const;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, ledger INTEGER NOT NULL, closed_at TEXT NOT NULL, tx_hash TEXT NOT NULL,
  contract TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS series (
  id INTEGER PRIMARY KEY, underlying INTEGER NOT NULL, kind INTEGER NOT NULL, strike TEXT NOT NULL,
  expiry INTEGER NOT NULL, test INTEGER NOT NULL, listed_at TEXT NOT NULL, tx_hash TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS series_expiry ON series (underlying, expiry);
CREATE TABLE IF NOT EXISTS positions (
  id TEXT PRIMARY KEY, idn INTEGER NOT NULL, maker TEXT NOT NULL, taker TEXT NOT NULL, holder TEXT NOT NULL, writer TEXT NOT NULL,
  instrument TEXT NOT NULL, leg1 INTEGER NOT NULL, leg2 INTEGER, side INTEGER NOT NULL,
  size TEXT NOT NULL, premium TEXT NOT NULL, collateral_token TEXT NOT NULL, collateral TEXT NOT NULL, nonce TEXT NOT NULL,
  underlying INTEGER, expiry INTEGER, test INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open', holder_payout TEXT, writer_payout TEXT,
  opened_at TEXT NOT NULL, open_tx TEXT NOT NULL, claimed_at TEXT, claim_tx TEXT);
CREATE INDEX IF NOT EXISTS positions_holder ON positions (holder);
CREATE INDEX IF NOT EXISTS positions_writer ON positions (writer);
CREATE INDEX IF NOT EXISTS positions_expiry ON positions (underlying, expiry);
CREATE TABLE IF NOT EXISTS settlements (
  underlying INTEGER NOT NULL, expiry INTEGER NOT NULL, price_14 TEXT NOT NULL, rule INTEGER NOT NULL,
  used TEXT NOT NULL, rejected TEXT NOT NULL, settled_at TEXT NOT NULL, tx_hash TEXT NOT NULL,
  market_price TEXT, market_tx TEXT, PRIMARY KEY (underlying, expiry));
CREATE TABLE IF NOT EXISTS fixings (
  event_id TEXT PRIMARY KEY, underlying INTEGER NOT NULL, expiry INTEGER NOT NULL, source INTEGER NOT NULL,
  price_14 TEXT NOT NULL, ts INTEGER NOT NULL, recorded_at TEXT NOT NULL, tx_hash TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS fixings_expiry ON fixings (underlying, expiry);
CREATE TABLE IF NOT EXISTS payouts (
  position_id TEXT NOT NULL, owner TEXT NOT NULL, muxed_id TEXT, payout_to TEXT NOT NULL, amount TEXT NOT NULL,
  token TEXT NOT NULL, paid_at TEXT NOT NULL, tx_hash TEXT NOT NULL, PRIMARY KEY (position_id, owner));
CREATE INDEX IF NOT EXISTS payouts_owner ON payouts (owner);
CREATE TABLE IF NOT EXISTS makers (maker TEXT PRIMARY KEY, pubkey TEXT NOT NULL, active INTEGER NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS maker_balances (maker TEXT NOT NULL, token TEXT NOT NULL, balance TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (maker, token));
`;

/** Option tokens (DECISIONS E8/E9): pools, balances from the token contracts' own events, exits, redemptions. */
const TOKENS_SCHEMA = `
CREATE TABLE IF NOT EXISTS option_tokens (
  instrument TEXT PRIMARY KEY, kind TEXT NOT NULL, leg1 INTEGER NOT NULL, leg2 INTEGER,
  long_token TEXT NOT NULL, short_token TEXT NOT NULL, underlying INTEGER NOT NULL, expiry INTEGER NOT NULL,
  collateral TEXT NOT NULL DEFAULT '0', created_ledger INTEGER NOT NULL, created_at TEXT NOT NULL, tx_hash TEXT NOT NULL,
  fetched INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS option_tokens_expiry ON option_tokens (underlying, expiry);
CREATE TABLE IF NOT EXISTS token_balances (token TEXT NOT NULL, holder TEXT NOT NULL, balance TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (token, holder));
CREATE INDEX IF NOT EXISTS token_balances_holder ON token_balances (holder);
CREATE TABLE IF NOT EXISTS token_moves (
  event_id TEXT PRIMARY KEY, token TEXT NOT NULL, kind TEXT NOT NULL, from_addr TEXT, to_addr TEXT, muxed_id TEXT,
  amount TEXT NOT NULL, ledger INTEGER NOT NULL, at TEXT NOT NULL, tx_hash TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS token_moves_token ON token_moves (token);
CREATE TABLE IF NOT EXISTS early_exits (
  event_id TEXT PRIMARY KEY, maker TEXT NOT NULL, taker TEXT NOT NULL, instrument TEXT NOT NULL, side INTEGER NOT NULL,
  size TEXT NOT NULL, premium TEXT NOT NULL, collateral TEXT NOT NULL, nonce TEXT NOT NULL, at TEXT NOT NULL, tx_hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS redemptions (
  event_id TEXT PRIMARY KEY, holder TEXT NOT NULL, instrument TEXT NOT NULL, leg INTEGER NOT NULL, amount TEXT NOT NULL,
  payout TEXT NOT NULL, token TEXT NOT NULL, muxed_id TEXT, to_vault INTEGER NOT NULL, at TEXT NOT NULL, tx_hash TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS redemptions_holder ON redemptions (holder);
`;

/** Self-registered makers (join_as_maker, DECISIONS E18): URL from the chain, never trusted for anything but discovery. */
const OPEN_MAKERS_SCHEMA = `
CREATE TABLE IF NOT EXISTS open_makers (
  maker TEXT PRIMARY KEY, pubkey TEXT NOT NULL, rfq_url TEXT NOT NULL, active INTEGER NOT NULL, banned INTEGER NOT NULL DEFAULT 0,
  joined_at TEXT NOT NULL, updated_at TEXT NOT NULL, tx_hash TEXT NOT NULL);
`;

/** Settlements by the late rule (DECISIONS E23): `price_from` is the expiry whose data gave the price. */
const LATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS late_settlements (
  underlying INTEGER NOT NULL, expiry INTEGER NOT NULL, price_from INTEGER NOT NULL, tx_hash TEXT NOT NULL,
  PRIMARY KEY (underlying, expiry));
`;

/** The same schema for Postgres: unix times, ledgers and ids as BIGINT; amounts stay TEXT (i128 as decimal strings). */
export const PG_MIGRATIONS = [
  { name: "001_schema", sql: SCHEMA.replace(/ INTEGER/g, " BIGINT") },
  { name: "002_option_tokens", sql: TOKENS_SCHEMA.replace(/ INTEGER/g, " BIGINT") },
  { name: "003_open_makers", sql: OPEN_MAKERS_SCHEMA.replace(/ INTEGER/g, " BIGINT") },
  { name: "004_late_settlements", sql: LATE_SCHEMA.replace(/ INTEGER/g, " BIGINT") },
];

const j = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

interface Exec {
  run(sql: string, ...p: Param[]): Promise<number>;
  get<T>(sql: string, ...p: Param[]): Promise<T | undefined>;
}

function metaFrom(rows: { k: string; v: string }[]): Meta | null {
  if (rows.length === 0) return null;
  const m = Object.fromEntries(rows.map((r) => [r.k, r.v]));
  return { market: m.market, oracle_guard: m.oracle_guard, cursor: m.cursor || null, last_ledger: Number(m.last_ledger ?? 0) };
}
const META_UPSERT = "INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v";
const EVENT_INSERT = "INSERT INTO events (id, ledger, closed_at, tx_hash, contract, kind, body) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING";
const eventParams = (raw: RawEvent, ev: OmbrelleEvent | null): Param[] => [raw.id, raw.ledger, raw.closedAt, raw.txHash, raw.contractId, ev?.kind ?? "unknown", j(ev)];

export class SqliteStore implements Store {
  readonly kind = "sqlite" as const;
  db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.db.exec(SCHEMA);
    this.db.exec(TOKENS_SCHEMA);
    this.db.exec(OPEN_MAKERS_SCHEMA);
    this.db.exec(LATE_SCHEMA);
  }
  private x: Exec = {
    run: async (sql, ...p) => Number(this.db.prepare(sql).run(...(p as any[])).changes),
    get: async (sql, ...p) => this.db.prepare(sql).get(...(p as any[])) as any,
  };
  async meta() {
    return metaFrom(await this.all("SELECT k, v FROM meta"));
  }
  async setMeta(m: Meta) {
    const st = this.db.prepare(META_UPSERT);
    for (const [k, v] of Object.entries(m)) st.run(k, String(v ?? ""));
  }
  async all<T>(sql: string, ...params: Param[]): Promise<T[]> {
    return this.db.prepare(sql).all(...(params as any[])) as T[];
  }
  async get<T>(sql: string, ...params: Param[]): Promise<T | undefined> {
    return this.db.prepare(sql).get(...(params as any[])) as T | undefined;
  }
  async counts() {
    return countsOf((sql) => this.get<{ n: number }>(sql));
  }
  async close() {
    this.db.close();
  }
  async apply(raw: RawEvent, ev: OmbrelleEvent | null): Promise<boolean> {
    // node:sqlite is synchronous: nothing else runs on this connection between BEGIN and COMMIT
    this.db.exec("BEGIN");
    try {
      const ins = this.db.prepare(EVENT_INSERT).run(...(eventParams(raw, ev) as any[]));
      if (ins.changes === 0) {
        this.db.exec("ROLLBACK");
        return false;
      }
      if (ev) await derive(this.x, raw, ev);
      this.db.exec("COMMIT");
      return true;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
}

export class PgStore implements Store {
  readonly kind = "postgres" as const;
  readonly db: Db;
  private constructor(db: Db) {
    this.db = db;
  }
  /** Opens (and migrates) the store on an existing Db, e.g. a pool confined to this market's schema. */
  static async open(db: Db): Promise<PgStore> {
    await migrate(db, "indexer", PG_MIGRATIONS);
    return new PgStore(db);
  }
  async meta() {
    return metaFrom(await this.all("SELECT k, v FROM meta"));
  }
  async setMeta(m: Meta) {
    await this.db.tx(async (t) => {
      for (const [k, v] of Object.entries(m)) await t.run(META_UPSERT, [k, String(v ?? "")]);
    });
  }
  all<T>(sql: string, ...params: Param[]): Promise<T[]> {
    return this.db.query<T>(sql, params);
  }
  async get<T>(sql: string, ...params: Param[]): Promise<T | undefined> {
    return (await this.db.query<T>(sql, params))[0];
  }
  async counts() {
    return countsOf((sql) => this.get<{ n: number }>(sql));
  }
  close() {
    return this.db.close();
  }
  apply(raw: RawEvent, ev: OmbrelleEvent | null): Promise<boolean> {
    return this.db.tx(async (t) => {
      if ((await t.run(EVENT_INSERT, eventParams(raw, ev))) === 0) return false;
      if (ev) await derive({ run: (sql, ...p) => t.run(sql, p), get: async (sql, ...p) => (await t.query<any>(sql, p))[0] }, raw, ev);
      return true;
    });
  }
}

async function countsOf(get: (sql: string) => Promise<{ n: number } | undefined>) {
  const out: Record<string, number> = {};
  for (const t of TABLES) out[t] = Number((await get(`SELECT COUNT(*) AS n FROM ${t}`))?.n ?? 0);
  return out;
}

async function derive(x: Exec, raw: RawEvent, ev: OmbrelleEvent): Promise<void> {
  switch (ev.kind) {
    case "series":
      await x.run(
        "INSERT INTO series (id, underlying, kind, strike, expiry, test, listed_at, tx_hash) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT (id) DO NOTHING",
        ev.id, ev.underlying, ev.optionKind, ev.strike.toString(), ev.expiry, ev.test ? 1 : 0, raw.closedAt, raw.txHash,
      );
      break;
    case "fill": {
      const s = await x.get<{ underlying: number; expiry: number; test: number }>("SELECT underlying, expiry, test FROM series WHERE id = ?", ev.instrument.legs[0]);
      const takerBuys = ev.side === 0;
      await x.run(
        `INSERT INTO positions (id, idn, maker, taker, holder, writer, instrument, leg1, leg2, side, size, premium, collateral_token,
           collateral, nonce, underlying, expiry, test, opened_at, open_tx) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (id) DO NOTHING`,
        ev.positionId.toString(), Number(ev.positionId), ev.maker, ev.taker,
        takerBuys ? ev.taker : ev.maker, takerBuys ? ev.maker : ev.taker,
        ev.instrument.type, ev.instrument.legs[0], ev.instrument.legs[1] ?? null, ev.side,
        ev.size.toString(), ev.premium.toString(), ev.collateralToken, ev.collateral.toString(), ev.nonce.toString(),
        s?.underlying ?? null, s?.expiry ?? null, s?.test ?? 0, raw.closedAt, raw.txHash,
      );
      break;
    }
    case "claim":
      await x.run(
        "UPDATE positions SET status = 'claimed', holder_payout = ?, writer_payout = ?, claimed_at = ?, claim_tx = ? WHERE id = ?",
        ev.holderPayout.toString(), ev.writerPayout.toString(), raw.closedAt, raw.txHash, ev.positionId.toString(),
      );
      break;
    case "settled":
      await x.run(
        `INSERT INTO settlements (underlying, expiry, price_14, rule, used, rejected, settled_at, tx_hash) VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT (underlying, expiry) DO UPDATE SET price_14 = excluded.price_14, rule = excluded.rule, used = excluded.used,
           rejected = excluded.rejected, settled_at = excluded.settled_at, tx_hash = excluded.tx_hash`,
        ev.underlying, ev.expiry, ev.price.toString(), ev.rule, j(ev.used), j(ev.rejected), raw.closedAt, raw.txHash,
      );
      break;
    case "settled_late":
      await x.run(
        "INSERT INTO late_settlements (underlying, expiry, price_from, tx_hash) VALUES (?,?,?,?) ON CONFLICT DO NOTHING",
        ev.underlying, ev.expiry, ev.priceFrom, raw.txHash,
      );
      break;
    case "settle":
      // market copy; normally in the same tx as the oracle_guard "settled" event (which comes first)
      await x.run(
        `INSERT INTO settlements (underlying, expiry, price_14, rule, used, rejected, settled_at, tx_hash, market_price, market_tx)
         VALUES (?,?,?,?,'[]','[]',?,?,?,?) ON CONFLICT (underlying, expiry) DO UPDATE SET market_price = excluded.market_price, market_tx = excluded.market_tx`,
        ev.underlying, ev.expiry, (ev.price * 10_000_000n).toString(), ev.rule, raw.closedAt, raw.txHash, ev.price.toString(), raw.txHash,
      );
      break;
    case "fixing":
      await x.run(
        "INSERT INTO fixings (event_id, underlying, expiry, source, price_14, ts, recorded_at, tx_hash) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
        raw.id, ev.underlying, ev.expiry, ev.source, ev.price.toString(), ev.ts, raw.closedAt, raw.txHash,
      );
      break;
    case "muxed_payout":
      await x.run(
        "INSERT INTO payouts (position_id, owner, muxed_id, payout_to, amount, token, paid_at, tx_hash) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
        ev.positionId.toString(), ev.owner, ev.muxedId === null ? null : ev.muxedId.toString(),
        ev.muxedId === null ? ev.owner : muxedStrkey(ev.owner, ev.muxedId), ev.amount.toString(), ev.token, raw.closedAt, raw.txHash,
      );
      break;
    case "maker":
      await x.run(
        "INSERT INTO makers (maker, pubkey, active, updated_at) VALUES (?,?,?,?) ON CONFLICT (maker) DO UPDATE SET pubkey = excluded.pubkey, active = excluded.active, updated_at = excluded.updated_at",
        ev.maker, ev.pubkey, ev.active ? 1 : 0, raw.closedAt,
      );
      break;
    case "maker_joined":
      await x.run(
        `INSERT INTO open_makers (maker, pubkey, rfq_url, active, banned, joined_at, updated_at, tx_hash) VALUES (?,?,?,1,0,?,?,?)
         ON CONFLICT (maker) DO UPDATE SET pubkey = excluded.pubkey, rfq_url = excluded.rfq_url, active = 1, updated_at = excluded.updated_at, tx_hash = excluded.tx_hash`,
        ev.maker, ev.pubkey, ev.rfqUrl, raw.closedAt, raw.closedAt, raw.txHash,
      );
      break;
    case "maker_left":
      await x.run(
        "UPDATE open_makers SET active = 0, banned = CASE WHEN ? = 1 THEN 1 ELSE banned END, updated_at = ? WHERE maker = ?",
        ev.banned ? 1 : 0, raw.closedAt, ev.maker,
      );
      break;
    case "tokens":
      await x.run(
        `INSERT INTO option_tokens (instrument, kind, leg1, leg2, long_token, short_token, underlying, expiry, created_ledger, created_at, tx_hash)
         VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (instrument) DO NOTHING`,
        instrumentKey(ev.instrument), ev.instrument.type, ev.instrument.legs[0], ev.instrument.legs[1] ?? null, ev.long, ev.short,
        ev.underlying, ev.expiry, raw.ledger, raw.closedAt, raw.txHash,
      );
      break;
    case "tokenized": {
      await x.run("UPDATE positions SET status = 'tokenized' WHERE id = ?", ev.positionId.toString());
      await addPoolCollateral(x, instrumentKey(ev.instrument), ev.collateral);
      break;
    }
    case "exit":
      await x.run(
        `INSERT INTO early_exits (event_id, maker, taker, instrument, side, size, premium, collateral, nonce, at, tx_hash)
         VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
        raw.id, ev.maker, ev.taker, instrumentKey(ev.instrument), ev.side, ev.size.toString(), ev.premium.toString(),
        ev.collateral.toString(), ev.nonce.toString(), raw.closedAt, raw.txHash,
      );
      break;
    case "redeem":
      await x.run(
        `INSERT INTO redemptions (event_id, holder, instrument, leg, amount, payout, token, muxed_id, to_vault, at, tx_hash)
         VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
        raw.id, ev.holder, instrumentKey(ev.instrument), ev.leg, ev.amount.toString(), ev.payout.toString(), ev.token,
        ev.muxedId === null ? null : ev.muxedId.toString(), ev.toVault ? 1 : 0, raw.closedAt, raw.txHash,
      );
      // every decrease of a pool's collateral is a redemption (incl. a maker's netted pairs)
      await addPoolCollateral(x, instrumentKey(ev.instrument), -ev.payout);
      break;
    case "token_move": {
      const kind = ev.from === null ? "mint" : ev.to === null ? "burn" : "transfer";
      await x.run(
        `INSERT INTO token_moves (event_id, token, kind, from_addr, to_addr, muxed_id, amount, ledger, at, tx_hash)
         VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
        raw.id, raw.contractId, kind, ev.from, ev.to, ev.muxedId === null ? null : ev.muxedId.toString(), ev.amount.toString(),
        raw.ledger, raw.closedAt, raw.txHash,
      );
      if (ev.from) await addTokenBalance(x, raw.contractId, ev.from, -ev.amount, raw.closedAt);
      if (ev.to) await addTokenBalance(x, raw.contractId, ev.to, ev.amount, raw.closedAt);
      break;
    }
    case "maker_funds":
      await x.run(
        "INSERT INTO maker_balances (maker, token, balance, updated_at) VALUES (?,?,?,?) ON CONFLICT (maker, token) DO UPDATE SET balance = excluded.balance, updated_at = excluded.updated_at",
        ev.maker, ev.token, ev.balance.toString(), raw.closedAt,
      );
      break;
  }
}

async function addPoolCollateral(x: Exec, instrument: string, delta: bigint) {
  const r = await x.get<{ collateral: string }>("SELECT collateral FROM option_tokens WHERE instrument = ?", instrument);
  if (!r) return; // tokens event not seen (should not happen: it precedes in the same tx)
  await x.run("UPDATE option_tokens SET collateral = ? WHERE instrument = ?", (BigInt(r.collateral) + delta).toString(), instrument);
}

async function addTokenBalance(x: Exec, token: string, holder: string, delta: bigint, at: string) {
  const r = await x.get<{ balance: string }>("SELECT balance FROM token_balances WHERE token = ? AND holder = ?", token, holder);
  const b = (r ? BigInt(r.balance) : 0n) + delta;
  await x.run(
    "INSERT INTO token_balances (token, holder, balance, updated_at) VALUES (?,?,?,?) ON CONFLICT (token, holder) DO UPDATE SET balance = excluded.balance, updated_at = excluded.updated_at",
    token, holder, b.toString(), at,
  );
}

/** Postgres schema name for one market deployment (a testnet reset starts a clean history, as with one SQLite file per market). */
export const schemaFor = (market: string) => `idx_${market.slice(0, 12).toLowerCase()}`;

/** INDEXER_STORE=postgres (DATABASE_URL) on Aiven; SQLite at `sqlitePath` otherwise. */
export async function openStore(kind: string, market: string, sqlitePath: string): Promise<Store> {
  if (kind === "sqlite") return new SqliteStore(sqlitePath);
  if (kind === "postgres") {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("INDEXER_STORE=postgres needs DATABASE_URL");
    return PgStore.open(await connectPg(url, { schema: schemaFor(market) }));
  }
  throw new Error(`INDEXER_STORE=${kind}: use sqlite or postgres`);
}
