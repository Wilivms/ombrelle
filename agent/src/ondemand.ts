// On-demand listing (DECISIONS E21): a floor to the date the user asked for needs a put expiring that day, and the
// keeper's grid only has the next days, Fridays and month-ends. `list_series` is permissionless, so the agent lists
// the one missing put. /intent is public, so this is bounded: an option that exists is reused, one strike at most per
// request, and caps per account, per day, on what is live and on the fee. Over a cap or on a failure the caller falls
// back to what is already listed and says why.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Kv } from "../../shared/src/db.ts";
import type { SeriesInfo } from "./planner.ts";

export interface ListingRecord {
  asset: "XLM" | "BTC";
  strike: number;
  expiry: number;
  /** unix time of the attempt: failed ones count too, a transaction may have been paid for */
  at: number;
  /** the smart account the option was listed for */
  client: string;
  series: number | null;
  tx: string | null;
}

export interface ListingBook {
  load(): Promise<ListingRecord[]>;
  save(all: ListingRecord[]): Promise<void>;
}

export const memoryBook = (all: ListingRecord[] = []): ListingBook => ({
  load: async () => structuredClone(all),
  save: async (x) => void (all = structuredClone(x)),
});

export const kvBook = (kv: Kv): ListingBook => ({ load: async () => (await kv.get<ListingRecord[]>("on_demand")) ?? [], save: (x) => kv.set("on_demand", x) });
export const fileBook = (path: string): ListingBook => ({
  load: async () => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : []),
  save: async (x) => writeFileSync(path, JSON.stringify(x, null, 2)),
});

/** Everyone who hasn't connected yet asks on the demo account: one shared client, so the per-account cap skips it. */
export const VISITORS = "visitors";

export const ON_DEMAND_LIMITS = {
  /** listings per 24 h, everyone together */
  perDay: 150,
  /** listings per 24 h for one account (fairness: accounts are free, the other caps are what bounds abuse) */
  perClientDay: 10,
  /** on-demand series live at once */
  live: 300,
  /** live series of every kind: readers ask the indexer for at most 1,000 rows */
  liveTotal: 900,
  /** requests waiting for the one in progress (the listing account sends one transaction at a time) */
  queue: 1,
};

export interface Lister {
  /** list_series; returns the existing id without a transaction when the put is already listed */
  listPut(asset: "XLM" | "BTC", strike: number, expiry: number): Promise<{ id: number; tx: string | null }>;
}

/** What /intent returns as `listing`. */
export interface Listing {
  /** reused: already listed · listed: this request listed it · fallback: not possible now, `reason` says why */
  status: "reused" | "listed" | "fallback";
  expiry: number;
  expiry_iso: string;
  strike_usd: string;
  series: number | null;
  tx: string | null;
  reason: string | null;
}

/** Highest strike on the on-chain tick at or below spot x pct (the contract accepts multiples of the tick only). */
export function strikeOnTick(spot: number, pct: number, tick: number): number {
  const t = Math.round(tick * 1e7);
  return (Math.floor((spot * pct * 1e7 + 1e-3) / t) * t) / 1e7;
}

const DAY = 86_400;
const same = (s: { strike: number; expiry: number }, strike: number, expiry: number) => s.expiry === expiry && Math.abs(s.strike - strike) < 1e-9;

export class OnDemand {
  private readonly lister: Lister;
  private readonly book: ListingBook;
  private readonly now: () => number;
  readonly limits: typeof ON_DEMAND_LIMITS;
  private records: ListingRecord[];
  private inflight = new Map<string, Promise<Listing>>();
  private tail: Promise<unknown> = Promise.resolve();
  private waiting = 0;

  private constructor(lister: Lister, book: ListingBook, now: () => number, limits: typeof ON_DEMAND_LIMITS, records: ListingRecord[]) {
    this.lister = lister;
    this.book = book;
    this.now = now;
    this.limits = limits;
    this.records = records;
  }

  static async open(lister: Lister, book: ListingBook, now: () => number, limits: Partial<typeof ON_DEMAND_LIMITS> = {}) {
    return new OnDemand(lister, book, now, { ...ON_DEMAND_LIMITS, ...limits }, await book.load());
  }

  usage() {
    const now = this.now();
    const per = new Map<string, number>();
    for (const r of this.records) if (r.at > now - DAY) per.set(r.client, (per.get(r.client) ?? 0) + 1);
    return {
      today: this.records.filter((r) => r.at > now - DAY).length,
      live: this.records.filter((r) => r.series !== null && r.expiry > now).length,
      /** how many accounts asked for them, and the most by one (no ids) */
      clients: per.size,
      busiest_client: Math.max(0, ...per.values()),
    };
  }

  /** The put at `strike` on `expiry`, listed if needed. Never throws: a refusal or a failure is a `fallback`. */
  async put(asset: "XLM" | "BTC", strike: number, expiry: number, client: string, listed: SeriesInfo[], liveTotal: number): Promise<Listing> {
    const out = (status: Listing["status"], series: number | null, tx: string | null, reason: string | null): Listing => ({
      status, expiry, expiry_iso: new Date(expiry * 1000).toISOString(), strike_usd: strike.toFixed(7), series, tx, reason,
    });
    const have = listed.find((s) => s.kind === "put" && s.asset === asset && same(s, strike, expiry));
    if (have) return out("reused", have.id, null, null);
    // listed moments ago and not in the indexer's list yet
    const mine = this.records.find((r) => r.asset === asset && r.series !== null && same(r, strike, expiry));
    if (mine) return out("reused", mine.series, null, null);
    const key = `${asset}:${strike}:${expiry}`;
    const running = this.inflight.get(key);
    if (running) return running.then((r) => (r.status === "listed" ? { ...r, status: "reused" as const } : r));

    const now = this.now();
    const L = this.limits;
    const recent = this.records.filter((r) => r.at > now - DAY);
    const reason =
      this.waiting > L.queue ? "other options are being listed right now, ask again in a few seconds"
      : client !== VISITORS && recent.filter((r) => r.client === client).length >= L.perClientDay ? `the limit of ${L.perClientDay} new options a day per account is reached`
      : recent.length >= L.perDay ? `the limit of ${L.perDay} new options a day is reached`
      : this.usage().live >= L.live || liveTotal >= L.liveTotal ? "too many options are listed at the moment"
      : null;
    if (reason) return out("fallback", null, null, reason);

    // counted before it is sent, so requests arriving together can't pass a cap together
    const rec: ListingRecord = { asset, strike, expiry, at: Math.floor(now), client, series: null, tx: null };
    this.records = [...this.records.filter((r) => r.expiry > now || r.at > now - DAY), rec];
    this.waiting++;
    const job = this.tail.then(async () => {
      try {
        await this.book.save(this.records); // the caps must survive a restart: no record, no transaction
        const r = await this.lister.listPut(asset, strike, expiry);
        Object.assign(rec, { series: r.id, tx: r.tx });
        await this.book.save(this.records).catch(() => {});
        return out(r.tx ? "listed" : "reused", r.id, r.tx, null);
      } catch (e) {
        console.error(JSON.stringify({ ts: new Date().toISOString(), svc: "agent", kind: "listing_failed", asset, strike, expiry, error: String((e as Error)?.message ?? e).slice(0, 300) }));
        return out("fallback", null, null, "the network did not confirm the new option in time");
      } finally {
        this.waiting--;
        this.inflight.delete(key);
      }
    });
    this.tail = job;
    this.inflight.set(key, job);
    return job;
  }
}
