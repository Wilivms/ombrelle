// Storage behind an interface. Applying an event is idempotent: the raw event
// row (primary key = RPC event id) is inserted first, and derived tables are
// only touched when that insert actually happened, in the same transaction.
import { DatabaseSync } from "node:sqlite";
import type { OmbrelleEvent, RawEvent } from "./decode.ts";
import { muxedStrkey } from "../../shared/src/muxed.ts";

export interface Meta {
  market: string;
  oracle_guard: string;
  cursor: string | null;
  last_ledger: number;
}

export interface Store {
  meta(): Meta | null;
  setMeta(m: Meta): void;
  /** returns false when the event was already applied */
  apply(raw: RawEvent, ev: OmbrelleEvent | null): boolean;
  all<T = any>(sql: string, ...params: (string | number | bigint | null)[]): T[];
  get<T = any>(sql: string, ...params: (string | number | bigint | null)[]): T | undefined;
  close(): void;
}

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

const j = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

export class SqliteStore implements Store {
  db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.db.exec(SCHEMA);
  }
  meta(): Meta | null {
    const rows = this.all<{ k: string; v: string }>("SELECT k, v FROM meta");
    if (rows.length === 0) return null;
    const m = Object.fromEntries(rows.map((r) => [r.k, r.v]));
    return { market: m.market, oracle_guard: m.oracle_guard, cursor: m.cursor || null, last_ledger: Number(m.last_ledger ?? 0) };
  }
  setMeta(m: Meta) {
    const st = this.db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v");
    for (const [k, v] of Object.entries(m)) st.run(k, String(v ?? ""));
  }
  all<T>(sql: string, ...params: any[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }
  get<T>(sql: string, ...params: any[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }
  close() {
    this.db.close();
  }

  apply(raw: RawEvent, ev: OmbrelleEvent | null): boolean {
    this.db.exec("BEGIN");
    try {
      const ins = this.db
        .prepare("INSERT INTO events (id, ledger, closed_at, tx_hash, contract, kind, body) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING")
        .run(raw.id, raw.ledger, raw.closedAt, raw.txHash, raw.contractId, ev?.kind ?? "unknown", j(ev));
      if (ins.changes === 0) {
        this.db.exec("ROLLBACK");
        return false;
      }
      if (ev) this.derive(raw, ev);
      this.db.exec("COMMIT");
      return true;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  private run(sql: string, ...p: any[]) {
    this.db.prepare(sql).run(...p);
  }

  private derive(raw: RawEvent, ev: OmbrelleEvent) {
    switch (ev.kind) {
      case "series":
        this.run(
          "INSERT INTO series (id, underlying, kind, strike, expiry, test, listed_at, tx_hash) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT (id) DO NOTHING",
          ev.id, ev.underlying, ev.optionKind, ev.strike.toString(), ev.expiry, ev.test ? 1 : 0, raw.closedAt, raw.txHash,
        );
        break;
      case "fill": {
        const s = this.get<{ underlying: number; expiry: number; test: number }>("SELECT underlying, expiry, test FROM series WHERE id = ?", ev.instrument.legs[0]);
        const takerBuys = ev.side === 0;
        this.run(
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
        this.run(
          "UPDATE positions SET status = 'claimed', holder_payout = ?, writer_payout = ?, claimed_at = ?, claim_tx = ? WHERE id = ?",
          ev.holderPayout.toString(), ev.writerPayout.toString(), raw.closedAt, raw.txHash, ev.positionId.toString(),
        );
        break;
      case "settled":
        this.run(
          `INSERT INTO settlements (underlying, expiry, price_14, rule, used, rejected, settled_at, tx_hash) VALUES (?,?,?,?,?,?,?,?)
           ON CONFLICT (underlying, expiry) DO UPDATE SET price_14 = excluded.price_14, rule = excluded.rule, used = excluded.used,
             rejected = excluded.rejected, settled_at = excluded.settled_at, tx_hash = excluded.tx_hash`,
          ev.underlying, ev.expiry, ev.price.toString(), ev.rule, j(ev.used), j(ev.rejected), raw.closedAt, raw.txHash,
        );
        break;
      case "settle":
        // market copy; normally in the same tx as the oracle_guard "settled" event (which comes first)
        this.run(
          `INSERT INTO settlements (underlying, expiry, price_14, rule, used, rejected, settled_at, tx_hash, market_price, market_tx)
           VALUES (?,?,?,?,'[]','[]',?,?,?,?) ON CONFLICT (underlying, expiry) DO UPDATE SET market_price = excluded.market_price, market_tx = excluded.market_tx`,
          ev.underlying, ev.expiry, (ev.price * 10_000_000n).toString(), ev.rule, raw.closedAt, raw.txHash, ev.price.toString(), raw.txHash,
        );
        break;
      case "fixing":
        this.run(
          "INSERT INTO fixings (event_id, underlying, expiry, source, price_14, ts, recorded_at, tx_hash) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
          raw.id, ev.underlying, ev.expiry, ev.source, ev.price.toString(), ev.ts, raw.closedAt, raw.txHash,
        );
        break;
      case "muxed_payout":
        this.run(
          "INSERT INTO payouts (position_id, owner, muxed_id, payout_to, amount, token, paid_at, tx_hash) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
          ev.positionId.toString(), ev.owner, ev.muxedId === null ? null : ev.muxedId.toString(),
          ev.muxedId === null ? ev.owner : muxedStrkey(ev.owner, ev.muxedId), ev.amount.toString(), ev.token, raw.closedAt, raw.txHash,
        );
        break;
      case "maker":
        this.run(
          "INSERT INTO makers (maker, pubkey, active, updated_at) VALUES (?,?,?,?) ON CONFLICT (maker) DO UPDATE SET pubkey = excluded.pubkey, active = excluded.active, updated_at = excluded.updated_at",
          ev.maker, ev.pubkey, ev.active ? 1 : 0, raw.closedAt,
        );
        break;
      case "maker_funds":
        this.run(
          "INSERT INTO maker_balances (maker, token, balance, updated_at) VALUES (?,?,?,?) ON CONFLICT (maker, token) DO UPDATE SET balance = excluded.balance, updated_at = excluded.updated_at",
          ev.maker, ev.token, ev.balance.toString(), raw.closedAt,
        );
        break;
    }
  }
}

export function openStore(kind = process.env.INDEXER_STORE ?? "sqlite", path: string): Store {
  if (kind === "sqlite") return new SqliteStore(path);
  throw new Error(`INDEXER_STORE=${kind} is not implemented yet (the Store interface is ready for a Postgres implementation on Aiven)`);
}
