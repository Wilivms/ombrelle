// Every RFQ the gateway runs, with every maker's answer: the competing quotes
// are not on chain (only the winning signed quote is, when it is filled), so
// the calibration report (scripts/calibration.ts) reads them from here.
// Takers are stored as a pseudonym, never in clear.
import { createHash } from "node:crypto";
import { migrate, type Db } from "../../shared/src/db.ts";
import type { TakerSide } from "../../shared/src/quote.ts";

export interface RfqRecord {
  ts: number; // unix seconds
  instrument: { type: string; legs: number[] };
  side: TakerSide;
  size: string;
  taker: string | null; // pseudonym
  winner: string | null; // maker id
  quotes: { maker: string; premium: string; unit_price?: string }[];
  dropped: { maker: string; kind: string; reason: string }[];
}

export const pseudonym = (a: string | null | undefined) => (a ? `acct_${createHash("sha256").update(a).digest("hex").slice(0, 10)}` : null);

export interface RfqLog {
  add(r: RfqRecord): Promise<void>;
  since(ts: number, limit: number): Promise<RfqRecord[]>;
}

export class MemoryRfqLog implements RfqLog {
  rows: RfqRecord[] = [];
  async add(r: RfqRecord) {
    this.rows.push(r);
    if (this.rows.length > 20_000) this.rows.shift();
  }
  async since(ts: number, limit: number) {
    return this.rows.filter((r) => r.ts >= ts).slice(-limit);
  }
}

export class PgRfqLog implements RfqLog {
  private db: Db;
  private constructor(db: Db) {
    this.db = db;
  }
  static async open(db: Db) {
    await migrate(db, "rfq_log", [
      { name: "001_rfq_log", sql: "CREATE TABLE IF NOT EXISTS rfq_log (id BIGSERIAL PRIMARY KEY, ts BIGINT NOT NULL, r JSONB NOT NULL); CREATE INDEX IF NOT EXISTS rfq_log_ts ON rfq_log (ts)" },
    ]);
    return new PgRfqLog(db);
  }
  async add(r: RfqRecord) {
    await this.db.run("INSERT INTO rfq_log (ts, r) VALUES (?, ?::jsonb)", [r.ts, JSON.stringify(r)]);
  }
  async since(ts: number, limit: number) {
    const rows = await this.db.query<{ r: any }>("SELECT r FROM (SELECT id, r FROM rfq_log WHERE ts >= ? ORDER BY id DESC LIMIT ?) x ORDER BY id", [ts, limit]);
    return rows.map((x) => (typeof x.r === "string" ? JSON.parse(x.r) : x.r));
  }
}

/** The gateway's RFQ response → a log record. */
export function toRecord(req: { instrument: any; side: TakerSide; size: string; taker: string | null }, res: any, ts: number): RfqRecord {
  return {
    ts,
    instrument: { type: req.instrument.type, legs: (req.instrument.legs ?? []).map(Number) },
    side: req.side,
    size: String(req.size),
    taker: pseudonym(req.taker),
    winner: res?.winner?.maker_id ?? null,
    quotes: (res?.quotes ?? []).map((q: any) => ({ maker: q.maker_id, premium: String(q.premium), unit_price: q.unit_price === undefined ? undefined : String(q.unit_price) })),
    dropped: (res?.dropped ?? []).map((d: any) => ({ maker: d.makerId ?? d.maker_id ?? d.makerName ?? "?", kind: String(d.kind ?? ""), reason: String(d.reason ?? "").slice(0, 160) })),
  };
}
