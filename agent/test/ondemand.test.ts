// The floor holds until the date the user asked for (DECISIONS E21): every end date, the listing caps, and what the
// executor does with a floor to a date. The keeper's side (fixing, settling, paying a date it never listed) is in
// keeper/test/keeper.test.ts.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { DAY, EXPIRY_TIME_OF_DAY, gridExpiries, LONG_LADDERS, LONG_TENOR_SECS, DEFAULT_LADDERS, MAX_HORIZON_SECS, strikeLadder } from "../../shared/src/grid.ts";
import { explain, rankQuotes } from "../../shared/src/rfq.ts";
import { handle, type Ctx } from "../src/api.ts";
import type { Chain, Rules } from "../src/chainio.ts";
import { LIST_UNTIL, runPolicy } from "../src/executor.ts";
import type { IntentModel } from "../src/llm.ts";
import { fileBook, memoryBook, OnDemand, ON_DEMAND_LIMITS, strikeOnTick, type Lister, type ListingBook } from "../src/ondemand.ts";
import type { SeriesInfo } from "../src/planner.ts";
import { FRESH_RETRY } from "../src/pricing.ts";
import { Store } from "../src/store.ts";

FRESH_RETRY.ms = 1;
type Asset = "XLM" | "BTC";
const SPOT = { XLM: 0.1137, BTC: 46_812.37 };
const TICK = { XLM: 0.005, BTC: 500 };
const iso = (t: number) => new Date(t * 1000).toISOString();
const dayOf = (t: number) => iso(t).slice(0, 10);
const LAST_DAY = Math.floor(LIST_UNTIL / DAY) * DAY + EXPIRY_TIME_OF_DAY; // the last listable expiry, 26 Feb
/** the (possibly faked) clock, held far enough from the end of the run for a date to be left to ask for */
const NOW = Math.min(Math.floor(Date.now() / 1000), LAST_DAY - 5 * DAY);

/** The market as the contract sees it, the keeper's real grid, an indexer that can lag, and two makers. */
class Market implements Chain, Lister {
  t: number;
  spots = { ...SPOT };
  all: SeriesInfo[] = [];
  /** ids the indexer doesn't show yet */
  hidden = new Set<number>();
  listCalls: string[] = [];
  listFails: Error | null = null;
  /** a listing takes this long (ms) */
  listMs = 0;
  /** the makers don't know a new series for this many asks */
  makersLag = 0;
  fills: { series: SeriesInfo; size: number; premium: number }[] = [];
  held: any[] = [];
  constructor(t = NOW) {
    this.t = t;
    for (const asset of ["XLM", "BTC"] as const) this.keeperLists(asset);
  }
  keeperLists(asset: Asset) {
    const spot7 = BigInt(Math.round(this.spots[asset] * 1e7));
    for (const e of gridExpiries(this.t, { until: LIST_UNTIL })) {
      const near = e - this.t <= LONG_TENOR_SECS;
      // a Friday was first listed weeks ahead, on the long ladder, and those strikes stay when it comes near
      const ladders = [...(near ? [DEFAULT_LADDERS] : []), ...(!near || new Date(e * 1000).getUTCDay() === 5 ? [LONG_LADDERS] : [])];
      const strikes = new Set(ladders.flatMap((l) => strikeLadder(spot7, l[asset]).map((k) => Number(k) / 1e7)));
      for (const kind of ["call", "put"] as const) for (const k of strikes) this.add(asset, kind, k, e);
    }
  }
  add(asset: Asset, kind: "call" | "put", strike: number, expiry: number) {
    const s = { id: this.all.length + 1, asset, kind, strike, expiry };
    this.all.push(s);
    return s;
  }
  now = () => this.t;
  async spot(a: Asset) {
    return this.spots[a];
  }
  async strikeTick(a: Asset) {
    return TICK[a];
  }
  async balances() {
    return { XLM: 2500, USDC: 5000 };
  }
  async ruleName() {
    return null;
  }
  async ruleState() {
    return "present" as const;
  }
  async installed() {
    return { allowedTrades: 9, assets: [{ asset: "XLM" as const, maxSizePerFill: 1e6, maxSizePerPeriod: 1e6 }, { asset: "BTC" as const, maxSizePerFill: 10, maxSizePerPeriod: 10 }],
      maxPremiumPerFill: 5000, maxPremiumPerPeriod: 5000, periodLedgers: 2e6, maxExpiry: this.t + 100 * DAY };
  }
  async series(a: Asset) {
    return this.all.filter((s) => s.asset === a && s.expiry > this.t && !this.hidden.has(s.id));
  }
  async positions() {
    return this.held;
  }
  async modelValue(): Promise<number> {
    throw new Error("not used");
  }
  async quote(req: any) {
    const s = this.all.find((x) => x.id === req.instrument.legs[0])!;
    if (this.makersLag > 0) {
      this.makersLag--;
      const dropped = [{ makerId: "a", makerName: "A", kind: "rejected" as const, reason: "unknown_series: series" }];
      return { quotes: [], winner: null, dropped, why: explain(req.side, [], dropped) };
    }
    const unit = this.spots[s.asset] * 0.02 * Math.sqrt((s.expiry - this.t) / DAY / 10);
    const quotes = [["a", 1], ["b", 1.1]].map(([id, k]) => {
      const premium = (Number(k) * unit * Number(req.size)).toFixed(7);
      return { quote: { nonce: 1n, size: 0n, maker: `G${id}`, premium: BigInt(Math.round(Number(premium) * 1e7)), validUntil: 1 }, premium, makerId: id, makerName: String(id).toUpperCase(), _s: s, _size: Number(req.size) } as any;
    });
    const ranked = rankQuotes(quotes, req.side);
    return { quotes: ranked, winner: ranked[0], dropped: [], why: explain(req.side, ranked, []) };
  }
  async fill(_a: string, _r: Rules, q: any) {
    this.fills.push({ series: q._s, size: q._size, premium: Number(q.premium) });
    const hash = `tx${this.fills.length}`;
    this.held.push({ id: hash, instrument: "Put", asset: q._s.asset, expiry: q._s.expiry, size: q._size, takerSide: "buy", strike: q._s.strike, openTx: hash });
    return { hash, status: "SUCCESS", via: "test" };
  }
  /** list_series with the contract's rules */
  async listPut(asset: Asset, strike: number, expiry: number) {
    this.listCalls.push(`${asset} ${strike} ${dayOf(expiry)}`);
    if (this.listMs) await new Promise((r) => setTimeout(r, this.listMs));
    if (this.listFails) throw this.listFails;
    if (expiry % DAY !== EXPIRY_TIME_OF_DAY || expiry < this.t + 3600 || expiry > this.t + MAX_HORIZON_SECS) throw new Error("OffGrid / ExpiryOutOfRange");
    if (Math.abs(strike / TICK[asset] - Math.round(strike / TICK[asset])) > 1e-6 || strike * 2 < this.spots[asset] || strike > this.spots[asset] * 2) throw new Error("OffGrid / StrikeOutOfBand");
    const have = this.all.find((s) => s.asset === asset && s.kind === "put" && s.strike === strike && s.expiry === expiry);
    if (have) return { id: have.id, tx: null };
    const s = this.add(asset, "put", strike, expiry);
    this.hidden.add(s.id); // the indexer is a few seconds behind
    return { id: s.id, tx: `list${s.id}` };
  }
}

/** The model's answer for "protect <size> until <end>". */
const modelFor = (asset: Asset, end: string, over: object = {}): IntentModel => ({
  parse: async () => ({
    model: "test", raw: "",
    intent: { decision: "policy", message: "Protecting it.", policy: { strategy: "protective_put", asset, size_mode: "units", size_value: asset === "XLM" ? 1000 : 0.01, put_strike_pct: null, call_strike_pct: null, end_date: end, max_premium_per_week_usdc: null, max_total_premium_usdc: null, ...over } } as any,
  }),
});
async function setup(m = new Market(), limits: Partial<typeof ON_DEMAND_LIMITS> = {}, book: ListingBook = memoryBook()) {
  const store = await Store.open(mkdtempSync(join(tmpdir(), "agent-od-")));
  const onDemand = await OnDemand.open(m, book, m.now, limits);
  const ctx: Ctx = { chain: m, store, model: modelFor("XLM", ""), onDemand, defaults: { account: "CACCOUNT", rules: { market: 1, usdc: 2, xlm: 3 } }, startedAt: "", lastCycle: () => null };
  const intent = async (asset: Asset, end: string, over: object = {}, account?: string): Promise<any> => {
    ctx.model = modelFor(asset, end, over);
    const req = Object.assign(Readable.from([JSON.stringify({ sentence: "x", account })]), { headers: {} }) as unknown as IncomingMessage;
    return (await handle(ctx, "POST", new URL("/intent", "http://x"), req)).body;
  };
  return { m, store, ctx, intent };
}

test("every end date from tomorrow to 1 March: one put expiring at 08:00 UTC that day at the right strike, and no gap", async () => {
  const unlimited = { perDay: 1e4, perClientDay: 1e4, live: 1e4, liveTotal: 1e5 };
  let onGrid = 0, listed = 0;
  // early and late in the day: tomorrow's 08:00 can be 8 h away
  for (const hour of [0.2, 7.5, 12, 23.9]) {
    const { m, intent } = await setup(new Market(Math.floor(NOW / DAY) * DAY + Math.floor(hour * 3600)), unlimited);
    for (const asset of ["XLM", "BTC"] as const) {
      const strike = strikeOnTick(SPOT[asset], 0.9, TICK[asset]);
      for (let d = Math.floor(m.t / DAY) * DAY + DAY; d <= Date.UTC(2027, 2, 1) / 1000; d += DAY) {
        const at = `${asset} until ${dayOf(d)} asked at ${iso(m.t)}`;
        const r = await intent(asset, dayOf(d));
        const p = r.protection;
        assert.equal(r.decision, "policy", at);
        if (d + EXPIRY_TIME_OF_DAY <= LIST_UNTIL) {
          assert.equal(p.holds_until, d + EXPIRY_TIME_OF_DAY, at);
          assert.equal(Number(p.floor_usd), strike, at);
          assert.equal(p.uncovered, null, at);
          assert.ok(Number(p.total_cost_usdc) > 0, `${at}: quoted before the user signs`);
          assert.equal(p.series, r.listing.series);
          assert.equal(r.policy.floor_until, p.holds_until);
          assert.match(r.message, new RegExp(`held until ${new Date(d * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })} 08:00 UTC by one put`));
          assert.doesNotMatch(r.message, /no floor|further puts|could not add/, at);
          r.listing.status === "reused" ? onGrid++ : (assert.equal(r.listing.status, "listed", at), assert.ok(r.listing.tx), listed++);
        } else {
          // after the last listable day: that day's put at the exact strike, and the days after it said
          assert.equal(p.holds_until, LAST_DAY, at);
          assert.equal(Number(p.floor_usd), strike, at);
          assert.equal(p.uncovered.rule, "not_covered", at);
          assert.equal(p.uncovered.from_iso, iso(LAST_DAY), at);
          assert.equal(p.series, r.listing.series, at);
          assert.equal(r.listing.expiry, LAST_DAY, at);
          assert.notEqual(r.listing.status, "fallback", at);
          assert.match(r.message, /there is no floor: 26 February 2027 is the last expiry listed/, at);
        }
      }
    }
    assert.equal(new Set(m.listCalls).size, m.listCalls.length, "no option is listed twice");
  }
  assert.ok(onGrid > 0 && listed > 0);
});

test("an end after the last listable day: that day's exact strike is listed under the same caps; over one, the listed ladder as before", async () => {
  const march = dayOf(LAST_DAY + 5 * DAY);
  const { m, intent, store } = await setup(new Market(MID), { perDay: 1 });
  const r = await intent("BTC", march);
  assert.deepEqual(m.listCalls, [`BTC 42000 ${dayOf(LAST_DAY)}`]);
  assert.equal(r.listing.status, "listed");
  assert.equal(Number(r.protection.floor_usd), 42_000);
  assert.equal(r.protection.uncovered.rule, "not_covered");
  assert.equal((await intent("BTC", march)).listing.status, "reused");
  // another strike is over the cap: the closest listed one, said with the days that have no floor
  const over = await intent("BTC", march, { put_strike_pct: 0.92 });
  assert.equal(over.listing.status, "fallback");
  assert.equal(over.protection.holds_until, LAST_DAY);
  assert.equal(Number(over.protection.floor_usd), 40_000, "the 5,000 USD ladder");
  assert.match(over.message, /could not add an option at 43,000 USD .*limit of 1 new options a day.*there is no floor/s);
  // the agent buys that put once, holds it, and nothing after the date
  const rec = store.update(r.policy.id, { status: "active" });
  m.hidden.clear();
  for (; m.t < rec.policy.end; m.t += 12 * 3600) await runPolicy(m, store, store.get(rec.id)!);
  assert.deepEqual(m.fills.map((f) => [f.series.strike, f.series.expiry]), [[42_000, LAST_DAY]]);
});

test("strike: the highest tick at or below the level, exact at a tick, no jump from 42,000 to 45,000", () => {
  assert.equal(strikeOnTick(46_812.37, 0.9, 500), 42_000);
  assert.equal(strikeOnTick(0.1137, 0.9, 0.005), 0.1);
  assert.equal(strikeOnTick(50_000, 0.9, 500), 45_000);
  assert.equal(strikeOnTick(0.1, 1, 0.005), 0.1);
  assert.equal(strikeOnTick(0.1, 0.7, 0.005), 0.07);
  assert.equal(strikeOnTick(0.004, 0.9, 0.005), 0, "nothing on the tick: the caller doesn't list");
});

/** a day with no grid expiry, at least a week out */
const offGrid = (t: number, n = 0) => {
  const g = new Set(gridExpiries(t, { until: LIST_UNTIL }));
  const out: number[] = [];
  for (let e = Math.floor(t / DAY) * DAY + EXPIRY_TIME_OF_DAY + 6 * DAY; e <= LAST_DAY; e += DAY) if (!g.has(e)) out.push(e);
  return out[n];
};
/** these tests need free days ahead: a clock two weeks before the end when the faked day is later */
const MID = Math.min(NOW, LAST_DAY - 20 * DAY);

test("reuse: the same date asked again lists nothing, before and after the indexer shows it, also when asked together", async () => {
  const m = new Market(MID);
  m.listMs = 20;
  const { intent } = await setup(m);
  const end = dayOf(offGrid(MID));
  const [a, b, c] = await Promise.all([intent("XLM", end), intent("XLM", end), intent("XLM", end)]);
  assert.equal(m.listCalls.length, 1);
  assert.deepEqual([a, b, c].map((x) => x.listing.status).sort(), ["listed", "reused", "reused"]);
  assert.equal(new Set([a, b, c].map((x) => x.protection.series)).size, 1);
  assert.equal((await intent("XLM", end)).listing.status, "reused", "the indexer doesn't have it yet");
  m.hidden.clear();
  assert.equal((await intent("XLM", end)).listing.status, "reused");
  assert.equal(m.listCalls.length, 1);
});

test("caps: per account, per day, live, total and queue; over one, the floor falls back to what is listed and the message says so", async () => {
  const fallback = (r: any, why: RegExp) => {
    assert.equal(r.listing.status, "fallback");
    assert.match(r.listing.reason, why);
    assert.match(r.message, /I could not add an option at 0\.1 USD expiring on .* just now \(.*\), so the floor uses the closest one already listed\./);
    assert.ok(r.protection.holds_until < r.listing.expiry, "an expiry that is listed, before the end");
    assert.ok(r.protection.uncovered, "and the days after it are said");
  };
  const end = (i: number) => dayOf(offGrid(MID, i));
  const one = await setup(new Market(MID), { perClientDay: 2 });
  for (const i of [0, 1]) assert.equal((await one.intent("XLM", end(i), {}, "CALICE")).listing.status, "listed");
  fallback(await one.intent("XLM", end(2), {}, "CALICE"), /limit of 2 new options a day per account/);
  assert.equal((await one.intent("XLM", end(0), {}, "CALICE")).listing.status, "reused", "what exists is still used over the cap");
  assert.equal((await one.intent("XLM", end(2), {}, "CBOB")).listing.status, "listed", "someone else is not affected");
  one.m.t += DAY + 60; // a day later the count starts again
  assert.equal((await one.intent("XLM", end(3), {}, "CALICE")).listing.status, "listed");

  // visitors who haven't connected all ask on the demo account: they don't share one account's allowance
  const open = await setup(new Market(MID), { perClientDay: 1 });
  for (const i of [0, 1, 2]) assert.equal((await open.intent("XLM", end(i))).listing.status, "listed", `visitor ${i + 1}`);

  const day = await setup(new Market(MID), { perDay: 1 });
  await day.intent("XLM", end(0), {}, "CALICE");
  fallback(await day.intent("XLM", end(1), {}, "CBOB"), /limit of 1 new options a day/);

  const live = await setup(new Market(MID), { live: 1 });
  await live.intent("XLM", end(0));
  live.m.t += DAY + 60;
  fallback(await live.intent("XLM", end(1)), /too many options are listed/);

  const m = new Market(MID);
  const total = await setup(m, { liveTotal: (await m.series("XLM")).length + (await m.series("BTC")).length });
  fallback(await total.intent("XLM", end(0)), /too many options are listed/);
  assert.equal(m.listCalls.length, 0);

  const slow = new Market(MID);
  slow.listMs = 30;
  const q = await setup(slow, { queue: 1 });
  const rs = await Promise.all([0, 1, 2, 3].map((i) => q.ctx.onDemand!.put("XLM", 0.1, offGrid(MID, i), `c${i}`, [], 0)));
  assert.deepEqual(rs.map((r) => r.status), ["listed", "listed", "fallback", "fallback"], "one in progress, one waiting");
  assert.match(rs[2].reason!, /being listed right now/);
});

test("caps survive a restart, count failed attempts, and nothing is sent when the record can't be saved", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "agent-od-")), "on-demand.json");
  const m = new Market(MID);
  const put = (o: OnDemand, i: number) => o.put("XLM", 0.1, offGrid(MID, i), "c", [], 0);
  const a = await OnDemand.open(m, fileBook(path), m.now, { perDay: 2 });
  await put(a, 0);
  m.listFails = new Error("RPC down");
  const failed = await put(a, 1);
  assert.equal(failed.status, "fallback");
  assert.doesNotMatch(failed.reason!, /RPC/, "the internal error stays in the log");
  m.listFails = null;
  const b = await OnDemand.open(m, fileBook(path), m.now, { perDay: 2 });
  assert.deepEqual(b.usage(), { today: 2, live: 1, clients: 1, busiest_client: 2 });
  assert.equal((await put(b, 2)).status, "fallback");
  assert.equal((await put(b, 0)).status, "reused");
  const calls = m.listCalls.length;
  const c = await OnDemand.open(m, { load: async () => [], save: async () => { throw new Error("db down"); } }, m.now);
  assert.equal((await put(c, 3)).status, "fallback");
  assert.equal(m.listCalls.length, calls);
});

test("a failed listing falls back to today's behaviour; makers a ledger behind are asked again", async () => {
  const m = new Market(MID);
  const { intent } = await setup(m);
  m.listFails = new Error("not confirmed in 9000 ms");
  const r = await intent("XLM", dayOf(offGrid(MID)));
  assert.equal(r.listing.status, "fallback");
  assert.match(r.message, /the network did not confirm the new option in time/);
  assert.equal(r.protection.uncovered.rule, "tail_put");
  m.listFails = null;
  m.makersLag = 2;
  const again = await intent("XLM", dayOf(offGrid(MID, 1)));
  assert.equal(again.listing.status, "listed");
  assert.ok(Number(again.protection.total_cost_usdc) > 0);
});

test("covered calls list nothing; a collar lists only its put", async () => {
  const { m, intent } = await setup(new Market(MID));
  const end = dayOf(offGrid(MID));
  assert.equal((await intent("XLM", end, { strategy: "covered_call_weekly" })).listing, null);
  assert.equal(m.listCalls.length, 0);
  assert.equal((await intent("XLM", end, { strategy: "collar" })).listing.status, "listed");
  assert.equal(m.listCalls.length, 1);
});

test("executor: a floor to a date buys that one put, waits for it rather than buy another, and nothing after the date", async () => {
  const m = new Market(MID);
  const { intent, store } = await setup(m);
  const D = offGrid(MID);
  const r = await intent("BTC", dayOf(D));
  const rec = store.update(r.policy.id, { status: "active" });
  // a higher strike exists on that date and shorter puts at the same strike: neither replaces it
  m.add("BTC", "put", 45_000, D);
  let ds = await runPolicy(m, store, rec);
  assert.equal(m.fills.length, 0);
  assert.match(ds.find((d) => d.kind === "skip")!.reason, /the 42000 USD put to .* is not in the indexer yet; nothing else is bought instead/);
  m.hidden.clear();
  ds = await runPolicy(m, store, store.get(rec.id)!);
  assert.equal(m.fills.length, 1, JSON.stringify(ds));
  assert.deepEqual([m.fills[0].series.expiry, m.fills[0].series.strike, m.fills[0].size], [D, 42_000, 0.01]);
  // every 6 hours to the end of the policy: held, then the date is reached; never a second put, whatever is listed
  for (; m.t < rec.policy.end; m.t += 6 * 3600) {
    m.keeperLists("BTC");
    ds = await runPolicy(m, store, store.get(rec.id)!);
  }
  assert.equal(m.fills.length, 1);
  assert.match(ds.find((d) => d.kind === "skip")!.reason, /the floor's date .* is reached/);
  assert.equal(store.get(rec.id)!.policy.floorExpiry, D);
});

test("executor: signed too late or with a rule that ends before the date, it buys nothing and says why", async () => {
  const m = new Market(MID);
  const { intent, store } = await setup(m);
  const D = offGrid(MID);
  const rec = store.update((await intent("XLM", dayOf(D))).policy.id, { status: "active" });
  m.hidden.clear();
  const limits = await m.installed();
  m.installed = async () => ({ ...limits, maxExpiry: D - DAY });
  assert.match((await runPolicy(m, store, rec)).at(-1)!.reason, /on-chain rule only allows expiries to/);
  m.installed = async () => limits;
  m.t = D - 3600;
  assert.match((await runPolicy(m, store, rec)).at(-1)!.reason, /less than 2 h to the floor's date/);
  assert.equal(m.fills.length, 0);
});
