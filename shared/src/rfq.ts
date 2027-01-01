// RFQ client: request a signed quote from one maker, check it locally (digest +
// maker signature + the request it answers), aggregate several makers, and
// build the fill_rfq invocation. The HTTP contract is in docs/MAKERS.md.
import { createPublicKey, verify } from "node:crypto";
import { Address, StrKey } from "@stellar/stellar-sdk";
import { fillArgs, quoteDigest, quoteFromJson, SIDE, TAKER_SIDES, takerPays, type InstrumentType, type Quote, type TakerSide } from "./quote.ts";
import type { Invocation } from "./smartaccount.ts";
import type { Maker } from "./makers.ts";

export const QUOTER_URL = process.env.QUOTER_URL ?? "http://localhost:8783";

/** The smallest size the market contract takes (scripts/deploy.sh, set_params). Under it a signed quote could never be used. */
export const MIN_SIZE = { XLM: 10, BTC: 0.0001 } as const;

export interface RfqRequest {
  instrument: { type: InstrumentType; legs: number[] };
  side: TakerSide; // taker's side
  size: string; // decimal, underlying units
  taker?: string | null;
}

const LEGS: Record<InstrumentType, number> = { Put: 1, CoveredCall: 1, CallSpread: 2, PutSpread: 2 };

/**
 * A stranger's request, checked before any maker sees it: a maker that chokes on it would look broken and be
 * skipped for everybody. Returns the request, or what is wrong with it.
 */
export function parseRfq(b: any): (RfqRequest & { taker: string | null }) | string {
  const { type, legs } = b?.instrument ?? {};
  if (typeof type !== "string" || !Object.hasOwn(LEGS, type)) return `instrument.type must be one of ${Object.keys(LEGS).join(", ")}`;
  const n = LEGS[type as InstrumentType];
  if (!Array.isArray(legs) || legs.length !== n || new Set(legs).size !== n || !legs.every((l) => Number.isInteger(l) && l >= 0 && l <= 0xffffffff))
    return `${type} takes ${n === 1 ? "one series id" : "two different series ids"} in instrument.legs`;
  if (!TAKER_SIDES.includes(b.side)) return `side must be one of ${TAKER_SIDES.join(", ")}`;
  const size = typeof b.size === "number" ? String(b.size) : b.size;
  if (typeof size !== "string" || !/^\d{1,12}(\.\d{1,7})?$/.test(size) || !(Number(size) > 0)) return "size must be a positive decimal with at most 7 decimals";
  const taker = b.taker ?? null;
  if (taker !== null && !(typeof taker === "string" && (StrKey.isValidEd25519PublicKey(taker) || StrKey.isValidContract(taker)))) return "taker must be a G... or C... address";
  return { instrument: { type: type as InstrumentType, legs }, side: b.side, size, taker };
}

export interface RfqResponse {
  quote: Quote;
  signature: Buffer;
  market: string;
  premium: string;
  unitPrice: string;
  pricing: Record<string, unknown>;
  degraded: boolean;
}

export class RfqRejected extends Error {
  readonly reason: string;
  readonly detail: string;
  constructor(reason: string, detail: string) {
    super(`${reason}: ${detail}`);
    this.reason = reason;
    this.detail = detail;
  }
}

export async function requestQuote(req: RfqRequest, url = QUOTER_URL, signal?: AbortSignal): Promise<RfqResponse> {
  const r = await fetch(`${url}/rfq`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req), signal: signal ?? AbortSignal.timeout(15_000) });
  const text = await r.text();
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    j = undefined;
  }
  if (r.status === 422 && j?.detail?.error) throw new RfqRejected(j.detail.error, j.detail.detail);
  // the maker is up and says the request is wrong (JSON or not): that must never put it on cooldown
  if (r.status === 422 || r.status === 400) throw new RfqRejected("bad_request", (j === undefined ? text : JSON.stringify(j)).slice(0, 160));
  if (j === undefined) throw new Error(`quoter ${r.status}: not JSON`);
  if (!r.ok) throw new Error(`quoter ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
  return {
    quote: quoteFromJson(j.quote),
    signature: Buffer.from(j.signature, "hex"),
    market: j.market,
    ...signedPrices(quoteFromJson(j.quote)),
    pricing: j.pricing,
    degraded: j.degraded,
  };
}

/** A 7-decimal amount (stroops) as a decimal string, e.g. 900000000n -> "90.0000000". */
export function fixed7(v: bigint): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  return `${neg ? "-" : ""}${a / 10_000_000n}.${(a % 10_000_000n).toString().padStart(7, "0")}`;
}

/**
 * The premium and the unit price (USDC per unit of underlying, rounded down) of
 * what the maker SIGNED. The `premium` / `unit_price` fields of a maker's JSON
 * are never shown or used: a maker could sign 90 USDC and display 1.
 */
export function signedPrices(q: Quote): { premium: string; unitPrice: string } {
  return { premium: fixed7(q.premium), unitPrice: q.size > 0n ? fixed7((q.premium * 10_000_000n) / q.size) : "0.0000000" };
}

/** ed25519 through node's own crypto: the SDK's JavaScript version costs 1 ms of CPU per quote, this one 0.04. */
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const signedBy = (key: Buffer, digest: Buffer, signature: Buffer) =>
  verify(null, digest, createPublicKey({ key: Buffer.concat([ED25519_SPKI, key]), format: "der", type: "spki" }), signature);

export class QuoteInvalid extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`quote check failed: ${problems.join(", ")}`);
    this.problems = problems;
  }
}

/** Throws QuoteInvalid unless the quote answers `req`, targets `market`, is signed by `makerKey` (32-byte ed25519) and, if given, names `maker`. */
export function verifyQuote(res: RfqResponse, req: RfqRequest, market: string, makerKey: Buffer, nowSecs = Date.now() / 1000, maker?: string) {
  const q = res.quote;
  const problems: string[] = [];
  if (maker && q.maker !== maker) problems.push("maker");
  if (res.market !== market) problems.push("market");
  if (q.instrument.type !== req.instrument.type || q.instrument.legs.join() !== req.instrument.legs.join()) problems.push("instrument");
  if (q.side !== SIDE[req.side]) problems.push("side");
  if (q.size !== BigInt(Math.round(Number(req.size) * 1e7))) problems.push("size");
  if ((q.taker ?? null) !== (req.taker ?? null)) problems.push("taker");
  if (q.validUntil <= nowSecs) problems.push("expired");
  let sigOk = false;
  try {
    sigOk = signedBy(makerKey, quoteDigest(market, q), res.signature);
  } catch {
    sigOk = false;
  }
  if (!sigOk) problems.push("signature");
  if (problems.length) throw new QuoteInvalid(problems);
}

// --- multi-maker aggregation ----------------------------------------------

export interface MakerQuote extends RfqResponse {
  makerId: string;
  makerName: string;
  latencyMs: number;
}

export interface Dropped {
  makerId: string;
  makerName: string;
  /** timeout | unavailable | cooling_down | rejected | invalid */
  kind: "timeout" | "unavailable" | "cooling_down" | "rejected" | "invalid";
  reason: string;
}

export interface Aggregate {
  /** valid quotes, best first for the taker */
  quotes: MakerQuote[];
  winner: MakerQuote | null;
  dropped: Dropped[];
  /** one line: who won and why, against whom */
  why: string;
}

export type FetchQuote = (req: RfqRequest, url: string, signal: AbortSignal) => Promise<RfqResponse>;

export interface AggregatorOptions {
  market: string;
  makers: () => Maker[] | Promise<Maker[]>;
  timeoutMs?: number; // per maker, default 1500
  cooldownMs?: number; // a maker that timed out / failed / sent an invalid quote is skipped this long, default 30 s
  fetchQuote?: FetchQuote;
  /** self-registered makers (Maker.open): hostile-URL fetch (openmakers.ts requestQuoteSafe) */
  fetchOpenQuote?: FetchQuote;
  /** self-registered makers: can the maker's vault back this quote? null = yes, else the reason */
  checkOpenQuote?: (m: Maker, res: RfqResponse) => Promise<string | null>;
  /** self-registered makers that run their own program: asked per request (random among the healthy ones), default 4 */
  maxOpenPerRequest?: number;
  /** makers whose program we host: their own places, so however many there are they never take the others', default 4 */
  maxHostedPerRequest?: number;
  /** self-registered makers: the cooldown doubles per consecutive failure up to this, default 15 min */
  maxCooldownMs?: number;
  /** self-registered makers: a timeout is forgiven after this many good answers and this long without one (DECISIONS E27) */
  forgiveAfterAnswers?: number;
  forgiveAfterMs?: number;
  now?: () => number; // ms
  random?: () => number;
}

/** 4 decimals, or all 7 when that would read as zero. */
const fmt = (x: bigint) => (Number(x) / 1e7).toFixed(x < 1000n ? 7 : 4);

/**
 * Best first for the taker: a buyer wants the lowest premium, a seller the
 * highest. Ties go to the quote valid longer (more time to fill), then to the
 * maker id in alphabetical order, so the order never depends on arrival time.
 */
export function rankQuotes<T extends { quote: { premium: bigint; validUntil: number }; makerId: string }>(quotes: T[], side: TakerSide): T[] {
  return [...quotes].sort((a, b) => {
    const d = takerPays(side) ? a.quote.premium - b.quote.premium : b.quote.premium - a.quote.premium;
    if (d !== 0n) return d < 0n ? -1 : 1;
    if (a.quote.validUntil !== b.quote.validUntil) return b.quote.validUntil - a.quote.validUntil;
    return a.makerId < b.makerId ? -1 : a.makerId > b.makerId ? 1 : 0;
  });
}

export class RfqAggregator {
  readonly opts: Required<Omit<AggregatorOptions, "makers" | "market" | "fetchOpenQuote" | "checkOpenQuote">> & Pick<AggregatorOptions, "makers" | "market" | "fetchOpenQuote" | "checkOpenQuote">;
  /** makerId -> health */
  readonly health = new Map<string, { downUntil: number; failures: number; lastError: string | null; lastOkAt: number | null }>();
  /** self-registered makers' timeouts: good answers since the last one, unforgiven ones in a row, end of the wait */
  private slow = new Map<string, { answers: number; strikes: number; until: number; last: number }>();

  constructor(opts: AggregatorOptions) {
    this.opts = {
      timeoutMs: 1500,
      cooldownMs: 30_000,
      fetchQuote: (req, url, signal) => requestQuote(req, url, signal),
      maxOpenPerRequest: 4,
      maxHostedPerRequest: 4,
      maxCooldownMs: 15 * 60_000,
      forgiveAfterAnswers: 20,
      forgiveAfterMs: 60_000,
      now: () => Date.now(),
      random: Math.random,
      ...opts,
    };
  }

  private mark(id: string, ok: boolean, err?: string, open = false) {
    const now = this.opts.now();
    const h = this.health.get(id) ?? { downUntil: 0, failures: 0, lastError: null, lastOkAt: null };
    if (ok) {
      const s = open ? this.slowOf(id) : null;
      if (s && ++s.answers >= this.opts.forgiveAfterAnswers) s.strikes = 0;
      Object.assign(h, { downUntil: s?.until ?? 0, failures: 0, lastOkAt: now }); // one good answer doesn't end a timeout's wait
    } else {
      const failures = h.failures + 1;
      // a self-registered maker's cooldown doubles per consecutive failure
      const wait = open ? Math.min(this.opts.cooldownMs * 2 ** Math.min(failures - 1, 20), this.opts.maxCooldownMs) : this.opts.cooldownMs;
      Object.assign(h, { failures, lastError: err ?? null, downUntil: now + wait });
    }
    this.health.set(id, h);
  }

  private slowOf(id: string) {
    const s = this.slow.get(id) ?? { answers: this.opts.forgiveAfterAnswers, strikes: 0, until: 0, last: -1 };
    this.slow.set(id, s);
    return s;
  }

  /**
   * A self-registered maker timed out: the one failure that keeps a visitor waiting. An isolated one costs the maker
   * nothing. Otherwise it waits twice the base cooldown, doubling until it has given a run of good answers again.
   * Requests already in flight when a timeout was counted are the same slow moment, not new ones.
   */
  private timedOut(id: string, askedAt: number) {
    const now = this.opts.now(), s = this.slowOf(id);
    const h = this.health.get(id) ?? { downUntil: 0, failures: 0, lastError: null, lastOkAt: null };
    if (askedAt > s.last) {
      const forgiven = s.answers >= this.opts.forgiveAfterAnswers && now - s.until >= this.opts.forgiveAfterMs;
      s.until = forgiven ? now : now + Math.min(this.opts.cooldownMs * 2 ** Math.min(++s.strikes, 20), this.opts.maxCooldownMs);
      Object.assign(s, { answers: 0, last: now });
    }
    Object.assign(h, { failures: h.failures + 1, lastError: "timeout", downUntil: Math.max(h.downUntil, s.until) });
    this.health.set(id, h);
  }

  /** The team's makers, plus a random pick of the healthy self-registered ones: separate places for hosted makers (DECISIONS E26). */
  private pick(makers: Maker[], t0: number): Maker[] {
    const own = makers.filter((m) => !m.open);
    const open = makers.filter((m) => m.open && !((this.health.get(m.id)?.downUntil ?? 0) > t0));
    for (let i = open.length - 1; i > 0; i--) {
      const j = Math.floor(this.opts.random() * (i + 1));
      [open[i], open[j]] = [open[j], open[i]];
    }
    return [...own, ...open.filter((m) => !m.hosted).slice(0, this.opts.maxOpenPerRequest), ...open.filter((m) => m.hosted).slice(0, this.opts.maxHostedPerRequest)];
  }

  /** Fan the request out to every healthy maker in parallel; return the valid quotes ranked, and why the rest were dropped. */
  async request(req: RfqRequest): Promise<Aggregate> {
    const t0 = this.opts.now();
    const makers = this.pick((await this.opts.makers()).filter((m) => m.enabled !== false), t0);
    const dropped: Dropped[] = [];
    const quotes: MakerQuote[] = [];
    const down = (m: Maker) => (this.health.get(m.id)?.downUntil ?? 0) > t0;
    // a slow moment can hit every team maker at once: rather than leave the taker without a price, ask them again
    const own = makers.filter((m) => !m.open);
    const askAnyway = own.length > 0 && own.every(down);
    await Promise.all(
      makers.map(async (m) => {
        const h = this.health.get(m.id);
        if (h && down(m) && !(askAnyway && !m.open)) {
          dropped.push({ makerId: m.id, makerName: m.name, kind: "cooling_down", reason: `skipped until ${new Date(h.downUntil).toISOString()} after: ${h.lastError}` });
          return;
        }
        const ac = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, rej) => {
          // if this process was held up, the answer may be waiting unread: read what has arrived before giving up
          timer = setTimeout(() => setImmediate(() => {
            rej(new TimeoutError()); // settle first, then cancel the request
            ac.abort();
          }), this.opts.timeoutMs);
        });
        const start = this.opts.now();
        let checking = false;
        try {
          if (m.open && !this.opts.fetchOpenQuote) throw new Error("self-registered makers need fetchOpenQuote");
          const get = m.open ? this.opts.fetchOpenQuote! : this.opts.fetchQuote;
          const res = await Promise.race([get(req, m.rfq_url, ac.signal), timeout]);
          const nowS = this.opts.now() / 1000;
          verifyQuote(res, req, this.opts.market, m.pubkey, nowS, m.address);
          if (m.open && this.opts.checkOpenQuote) {
            checking = true; // our own read of the maker's vault: inside the time limit too, or it would hold everyone's quotes
            const why = await Promise.race([this.opts.checkOpenQuote(m, res), timeout]);
            if (why) throw new QuoteInvalid([`unbacked: ${why}`]);
          }
          // shown and ranked from the signed quote only, whatever the fetcher returned
          quotes.push({ ...res, ...signedPrices(res.quote), makerId: m.id, makerName: m.name, latencyMs: Math.round(this.opts.now() - start) });
          this.mark(m.id, true, undefined, m.open);
        } catch (e) {
          if (e instanceof RfqRejected) {
            // a priced "no" is a healthy answer
            dropped.push({ makerId: m.id, makerName: m.name, kind: "rejected", reason: `${e.reason}: ${e.detail}` });
            this.mark(m.id, true, undefined, m.open);
          } else if (e instanceof QuoteInvalid) {
            dropped.push({ makerId: m.id, makerName: m.name, kind: "invalid", reason: e.problems.join(", ") });
            // a self-registered maker sending anything invalid cools down
            const serious = m.open || e.problems.some((p) => p === "signature" || p === "maker" || p === "market");
            this.mark(m.id, !serious, `invalid quote: ${e.problems.join(", ")}`, m.open);
          } else if (e instanceof TimeoutError) {
            dropped.push({ makerId: m.id, makerName: m.name, kind: "timeout", reason: checking ? "vault not checked in time" : `no answer within ${this.opts.timeoutMs} ms` });
            if (checking) return; // a slow read on our side is not the maker's fault
            if (m.open) this.timedOut(m.id, start);
            else this.mark(m.id, false, "timeout");
          } else {
            const msg = String((e as Error)?.message ?? e).slice(0, 160);
            dropped.push({ makerId: m.id, makerName: m.name, kind: "unavailable", reason: checking ? `vault not checked: ${msg}` : msg });
            if (!checking) this.mark(m.id, false, msg, m.open); // our RPC failed, not the maker
          }
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    const ranked = rankQuotes(quotes, req.side);
    dropped.sort((a, b) => (a.makerId < b.makerId ? -1 : 1));
    return { quotes: ranked, winner: ranked[0] ?? null, dropped, why: explain(req.side, ranked, dropped) };
  }
}

class TimeoutError extends Error {
  constructor() {
    super("timeout");
  }
}

export function explain(side: TakerSide, ranked: MakerQuote[], dropped: Dropped[]): string {
  const drops = dropped.length ? `; dropped: ${dropped.map((d) => `${d.makerName} (${d.kind}${d.kind === "rejected" ? ` ${d.reason.split(":")[0]}` : ""})`).join(", ")}` : "";
  if (!ranked.length) return `no valid quote${drops}`;
  const [w, ...rest] = ranked;
  const what = takerPays(side) ? "lowest premium" : "highest premium";
  const tie = rest.length && rest[0].quote.premium === w.quote.premium ? " (tie broken by longer validity, then maker id)" : "";
  const vs = rest.length ? ` vs ${rest.map((r) => `${r.makerName} ${fmt(r.quote.premium)}`).join(", ")}` : " (only valid quote)";
  return `${w.makerName} won: ${what} ${fmt(w.quote.premium)} USDC of ${ranked.length} valid quote(s)${vs}${tie}${drops}`;
}

export const fillInvocation = (market: string, taker: string, res: RfqResponse): Invocation => ({
  contract: market,
  fn: "fill_rfq",
  args: fillArgs(new Address(taker).toString(), res.quote, res.signature),
});
