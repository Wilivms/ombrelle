import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { FixtureModel } from "../src/llm.ts";
import { accountRuleLimits, coverageProblems, PolicyRejected, validateDraft, type InstalledLimits, type Policy } from "../src/policy.ts";
import { pickBest, plan, ROLL_MIN_TENOR, type SeriesInfo } from "../src/planner.ts";
import { LIST_UNTIL, LISTING_WAIT, migrateToFixed, refloor, runPolicy, setTotal } from "../src/executor.ts";
import { gridExpiries } from "../../shared/src/grid.ts";
import { Store, type Decision } from "../src/store.ts";
import { restate } from "../src/restate.ts";
import { handle, HttpError, type Ctx } from "../src/api.ts";
import type { Chain, Rules } from "../src/chainio.ts";
import { heldPositions } from "../src/chainio.ts";
import { explain, rankQuotes } from "../../shared/src/rfq.ts";
import { SimulationError } from "../../shared/src/smartaccount.ts";
import { CTX, SENTENCES } from "./sentences.ts";

const FIX = new URL("./fixtures/", import.meta.url).pathname;
const model = new FixtureModel(readdirSync(FIX).map((f) => join(FIX, f)));
const T0 = Date.UTC(2026, 11, 17, 1, 0, 0) / 1000; // fixtures were recorded on 2026-12-17
const DAY = 86400;

// ------------------------------------------------------------- fixtures + validation
test("recorded intents: policies, clarification and refusals", async () => {
  const d = async (k: keyof typeof SENTENCES) => (await model.parse(SENTENCES[k])).intent;
  assert.equal((await d("protect_half_until_march")).decision, "policy");
  assert.equal((await d("covered_call_weekly")).policy?.strategy, "covered_call_weekly");
  assert.equal((await d("collar_two_weeks")).policy?.strategy, "collar");
  assert.equal((await d("french_budget")).policy?.max_premium_per_week_usdc, 3);
  assert.equal((await d("vague")).decision, "clarify");
  for (const k of ["leverage", "withdraw", "btc_units"] as const) {
    const i = await d(k);
    assert.equal(i.decision, "refuse", k);
    assert.equal(i.policy, null);
  }
});

test("drafts are validated in code, not trusted", async () => {
  const half = (await model.parse(SENTENCES.protect_half_until_march)).intent.policy!;
  const p = validateDraft(half, CTX.holdings, 0.113, T0, "x");
  assert.equal(p.size, 1000);
  assert.equal(p.putStrikePct, 0.9);
  assert.equal(new Date(p.end * 1000).toISOString(), "2027-03-01T23:59:59.000Z");
  assert.ok(p.maxPremiumPerWeek > 0 && p.maxPremiumPerWeek <= CTX.holdings.USDC);
  const cc = validateDraft((await model.parse(SENTENCES.covered_call_weekly)).intent.policy!, CTX.holdings, 0.113, T0, "x");
  assert.equal(cc.callStrikePct, 1.1);
  assert.equal(cc.putStrikePct, null);

  assert.throws(() => validateDraft({ ...half, size_mode: "units", size_value: 1.5 }, CTX.holdings, 0.113, T0, "x"), /smallest option is 10 XLM/);
  const bad = (over: object) => assert.throws(() => validateDraft({ ...half, ...over }, CTX.holdings, 0.113, T0, "x"), PolicyRejected);
  bad({ strategy: "covered_call_weekly", asset: "BTC", size_mode: "units", size_value: 0.1 }); // covered calls are XLM only
  bad({ size_value: 1.5 }); // fraction > 1
  bad({ end_date: "2026-12-01" }); // in the past
  bad({ end_date: "2027-12-31" }); // too long
  bad({ put_strike_pct: 0.5 }); // too far OTM
  bad({ strategy: "covered_call_weekly", size_mode: "units", size_value: 5000 }); // more XLM than held
  bad({ max_premium_per_week_usdc: 500 }); // budget above USDC held
});

const INSTALLED: InstalledLimits = {
  allowedTrades: 1 | 8, assets: [{ asset: "XLM", maxSizePerFill: 2000, maxSizePerPeriod: 5000 }],
  maxPremiumPerFill: 20, maxPremiumPerPeriod: 50, periodLedgers: 120960, maxExpiry: T0 + 30 * DAY,
};

test("activation needs the on-chain rule to cover the policy", async () => {
  const collar = validateDraft((await model.parse(SENTENCES.collar_two_weeks)).intent.policy!, CTX.holdings, 0.113, T0, "x");
  assert.deepEqual(coverageProblems(collar, INSTALLED), []);
  assert.match(coverageProblems(collar, { ...INSTALLED, allowedTrades: 1 }).join(), /sell_covered_call/);
  assert.match(coverageProblems(collar, { ...INSTALLED, assets: [] }).join(), /XLM/);
});

// ------------------------------------------------------------------- planner
// real (faketime-shifted) clock, held at 5 days before the last listable expiry: in the last days of the run
// (scripts/date-test.sh goes to 2027-02-28) nothing can be bought any more, which the end-of-run test checks itself
const LAST_CLOCK = LIST_UNTIL - 5 * DAY;
const now = () => Math.min(Date.now() / 1000, LAST_CLOCK);
const expiries = (t: number) => {
  const first = Math.floor(t / DAY) * DAY + 8 * 3600;
  return [0, 1, 2, 3, 4, 5].map((i) => first + i * DAY).filter((e) => e - t >= 3600).slice(0, 5);
};
/** the keeper's real grid: next 5 days, next 4 Fridays, month-end Fridays, nothing after the run end */
const longExpiries = (t: number) => gridExpiries(t, { dailies: 5, weeklies: 4, until: LIST_UNTIL });
function grid(t: number, spot = 0.113, long = false): SeriesInfo[] {
  let id = 1;
  return (long ? longExpiries(t) : expiries(t)).flatMap((e) =>
    [-3, -2, -1, 0, 1, 2, 3].flatMap((i) =>
      (["call", "put"] as const).map((kind) => ({ id: id++, asset: "XLM" as const, kind, strike: Math.round((spot + i * 0.005) * 1e4) / 1e4, expiry: e })),
    ),
  );
}
const policy = (o: Partial<Policy> = {}): Policy => ({
  strategy: "protective_put", asset: "XLM", size: 1000, putStrikePct: 0.9, callStrikePct: null, start: now(), end: now() + 30 * DAY,
  maxPremiumPerWeek: 5, sentence: "", ...o,
});

test("planner: puts at or below the protection level, within tenor and limits", () => {
  const t = now();
  const series = grid(t);
  const pl = plan({ policy: policy(), now: t, spot: 0.113, series, positions: [], maxExpiry: t + 3 * DAY, maxSizePerFill: 600, xlmFree: 2500 });
  assert.equal(pl.legs.length, 1);
  const leg = pl.legs[0];
  assert.equal(leg.size, 600); // capped per fill
  assert.ok(leg.candidates.length >= 1);
  for (const c of leg.candidates) {
    assert.equal(c.kind, "put");
    assert.ok(c.strike <= 0.113 * 0.9 + 1e-12);
    assert.ok(c.expiry >= t + 12 * 3600 && c.expiry <= t + 3 * DAY);
    // the highest such strike for that expiry
    assert.ok(!series.some((s) => s.expiry === c.expiry && s.kind === "put" && s.strike > c.strike && s.strike <= 0.113 * 0.9 + 1e-12));
  }
});

test("planner: covered positions are not bought twice; one covered call at a time", () => {
  const t = now();
  const series = grid(t);
  const covered = [{ id: "9", instrument: "Put" as const, asset: "XLM" as const, expiry: t + DAY, size: 1000, takerSide: "buy" as const, strike: 0.1 }];
  assert.equal(plan({ policy: policy(), now: t, spot: 0.113, series, positions: covered, maxExpiry: t + 9 * DAY, maxSizePerFill: 2000, xlmFree: 2500 }).legs.length, 0);
  // expired protection no longer counts: roll
  const expired = [{ ...covered[0], expiry: t - 60 }];
  assert.equal(plan({ policy: policy(), now: t, spot: 0.113, series, positions: expired, maxExpiry: t + 9 * DAY, maxSizePerFill: 2000, xlmFree: 2500 }).legs.length, 1);
  const cc = policy({ strategy: "covered_call_weekly", putStrikePct: null, callStrikePct: 1.05 });
  const legs = plan({ policy: cc, now: t, spot: 0.113, series, positions: [], maxExpiry: t + 9 * DAY, maxSizePerFill: 2000, xlmFree: 2500 }).legs;
  assert.equal(legs[0].side, "sell");
  assert.ok(legs[0].candidates.every((c) => c.kind === "call" && c.strike >= 0.113 * 1.05 - 1e-12));
  const open = [{ id: "8", instrument: "CoveredCall" as const, asset: "XLM" as const, expiry: t + DAY, size: 1000, takerSide: "sell" as const, strike: 0.12 }];
  assert.equal(plan({ policy: cc, now: t, spot: 0.113, series, positions: open, maxExpiry: t + 9 * DAY, maxSizePerFill: 2000, xlmFree: 2500 }).legs.length, 0);
  assert.deepEqual(plan({ policy: policy({ end: t - 1 }), now: t, spot: 0.113, series, positions: [], maxExpiry: t + 9 * DAY, maxSizePerFill: 2000, xlmFree: 2500 }).skipped, ["policy ended"]);
});

test("pickBest: buyer minimises premium per day, seller maximises it", () => {
  const t = now();
  const a = { series: { id: 1, asset: "XLM" as const, kind: "put" as const, strike: 0.1, expiry: t + DAY }, premium: 1 };
  const b = { series: { ...a.series, id: 2, expiry: t + 4 * DAY }, premium: 2 };
  assert.equal(pickBest({ side: "buy", type: "Put", size: 1, candidates: [], reason: "" }, [a, b], t)!.series.id, 2);
  assert.equal(pickBest({ side: "sell", type: "CoveredCall", size: 1, candidates: [], reason: "" }, [a, b], t)!.series.id, 1);
});

// ------------------------------------------------------------------ executor
class FakeChain implements Chain {
  fills: { account: string; series: number; premium: number }[] = [];
  positionsList: any[] = [];
  premiumPerUnit = 0.001;
  failWith: Error | null = null;
  installedLimits = INSTALLED;
  /** list the keeper's long expiries too (Fridays, month-ends), not only the next 5 days */
  long = false;
  spotNow = 0.113;
  lastFilled: SeriesInfo | undefined;
  lastSize = 0;
  now() {
    return now();
  }
  async spot() {
    return this.spotNow;
  }
  async strikeTick() {
    return 0.005;
  }
  async balances() {
    return { XLM: 2500, USDC: 198 };
  }
  async ruleName(_account?: string, _rule?: number): Promise<string | null> {
    return null;
  }
  /** what get_context_rule answers, read by read: "present", "absent" or "down" (RPC error) */
  ruleReads: ("present" | "absent" | "down")[] = [];
  ruleReadCount = 0;
  async ruleState(_account?: string, _rule?: number): Promise<"present" | "absent"> {
    const r = this.ruleReads.length ? this.ruleReads[Math.min(this.ruleReadCount, this.ruleReads.length - 1)] : "present";
    this.ruleReadCount++;
    if (r === "down") throw new Error("getAccount: fetch failed");
    return r;
  }
  async installed() {
    return { ...this.installedLimits, maxExpiry: this.now() + 30 * DAY };
  }
  /** the strike ladder also follows the current spot (the keeper adds strikes around spot every hour; old ones stay) */
  follow = false;
  seriesNow(): SeriesInfo[] {
    const g = grid(this.now(), 0.113, this.long);
    if (!this.follow) return g;
    const have = new Set(g.map((x) => `${x.kind}:${x.strike}:${x.expiry}`));
    return [...g, ...grid(this.now(), this.spotNow, this.long).map((x) => ({ ...x, id: x.id + 100_000 })).filter((x) => !have.has(`${x.kind}:${x.strike}:${x.expiry}`))];
  }
  async series() {
    return this.seriesNow();
  }
  async positions() {
    return this.positionsList;
  }
  /** reference model mid per unit, as a multiple of what the makers quote (1 = Tight's price) */
  modelMultiple = 1;
  async modelValue(_asset: string, series: number) {
    const s = this.seriesNow().find((x) => x.id === series)!;
    return this.modelMultiple * this.premiumPerUnit * Math.sqrt((s.expiry - this.now()) / DAY);
  }
  // two makers: "Wide" quotes 10 % above "Tight"; short expiries are refused by both
  async quote(req: any) {
    const s = this.seriesNow().find((x) => x.id === req.instrument.legs[0])!;
    const makers = [["tight", "Tight", 1.0], ["wide", "Wide", 1.1]] as const;
    if (s.expiry - this.now() < 2 * DAY) {
      const dropped = makers.map(([id, name]) => ({ makerId: id, makerName: name, kind: "rejected" as const, reason: "series_cap: test" }));
      return { quotes: [], winner: null, dropped, why: explain(req.side, [], dropped) };
    }
    const days = (s.expiry - this.now()) / DAY;
    const quotes = makers.map(([id, name, k]) => {
      const premium = (k * this.premiumPerUnit * Number(req.size) * Math.sqrt(days)).toFixed(7);
      return { quote: { nonce: 1n, size: 0n, maker: `G${id.toUpperCase()}`, premium: BigInt(Math.round(Number(premium) * 1e7)), validUntil: 1 } as any,
        signature: Buffer.alloc(64), market: "C", premium, unitPrice: "0", pricing: {}, degraded: false, makerId: id, makerName: name, latencyMs: 1, _series: s.id, _size: req.size } as any;
    });
    const ranked = rankQuotes(quotes, req.side);
    return { quotes: ranked, winner: ranked[0], dropped: [], why: explain(req.side, ranked, []) };
  }
  async fill(account: string, _r: Rules, q: any) {
    if (this.failWith) throw this.failWith;
    this.fills.push({ account, series: q._series, premium: Number(q.premium) });
    this.lastFilled = this.seriesNow().find((x) => x.id === q._series);
    return { hash: `tx${this.fills.length}`.padEnd(64, "0"), status: "SUCCESS", via: "channels" };
  }
}

const RULES = { market: 1, usdc: 2, xlm: 3 };
async function freshStore() {
  return Store.open(mkdtempSync(join(tmpdir(), "agent-")));
}
function activeRecord(store: Store, pol: Policy) {
  const r = store.create({ account: "CACCOUNT", rules: RULES, sentence: "s", message: "m", model: "fixture", draft: {} as any, policy: pol });
  return store.update(r.id, { status: "active" });
}

test("executor: requests every candidate, fills the best affordable quote, logs reasons", async () => {
  const chain = new FakeChain();
  const store = await freshStore();
  const rec = activeRecord(store, policy({ size: 1000, maxPremiumPerWeek: 10 }));
  const ds = await runPolicy(chain, store, rec);
  const fill = ds.find((d) => d.kind === "fill")!;
  assert.ok(fill, JSON.stringify(ds));
  assert.equal(chain.fills.length, 1);
  // every eligible candidate is asked: one protective strike (0.098) per expiry >= 3.5 days out.
  // How many expiries qualify depends on the time of day (scripts/date-test.sh runs 00:10 … 23:55), and near the
  // end of the run nothing past LIST_UNTIL counts (the live keeper never lists it; the fake chain does).
  const eligible = expiries(chain.now()).filter((e) => e >= chain.now() + ROLL_MIN_TENOR && e <= LIST_UNTIL).length;
  assert.ok(eligible >= 1);
  assert.equal(fill.alternatives!.length, eligible);
  // rolls use expiries >= 3.5 days out when listed (the short ones the fake quoter refuses are not even asked)
  assert.ok(fill.alternatives!.every((a) => a.expiry >= chain.now() + ROLL_MIN_TENOR - 1));
  assert.match(fill.reason, /lowest premium per day/);
  // which maker won, and against whom
  assert.equal(fill.chosen!.maker, "Tight");
  assert.match(fill.reason, /maker: Tight won: lowest premium [\d.]+ USDC of 2 valid quote\(s\) vs Wide/);
  const alt = fill.alternatives!.find((a) => a.premium !== null)!;
  assert.deepEqual(alt.quotes!.map((q) => q.maker), ["Tight", "Wide"]);
  // a second cycle right away does not buy again (pending fill counts until indexed)
  const again = await runPolicy(chain, store, rec);
  assert.equal(chain.fills.length, 1);
  assert.ok(again.some((d) => d.kind === "skip"));
});

test("end of the run: once the last listable expiry is under 12 h away, the agent buys nothing and says why", async () => {
  const chain = new FakeChain();
  const t = Date.UTC(2027, 1, 26) / 1000; // 26 Feb 00:00 UTC: the 08:00 expiry is the last one the keeper lists
  chain.now = () => t;
  const store = await freshStore();
  const ds = await runPolicy(chain, store, activeRecord(store, policy({ start: t - 30 * DAY, end: t + 3 * DAY })));
  assert.equal(chain.fills.length, 0);
  assert.ok(ds.some((d) => d.kind === "skip" && /no listed put/.test(d.reason)), JSON.stringify(ds));
});

test("executor: weekly budget and on-chain rejection", async () => {
  const chain = new FakeChain();
  chain.premiumPerUnit = 0.01; // 1000 XLM ~ 15+ USDC: over the 5 USDC budget
  const store = await freshStore();
  const ds = await runPolicy(chain, store, activeRecord(store, policy({ maxPremiumPerWeek: 5 })));
  assert.equal(chain.fills.length, 0);
  assert.match(ds.find((d) => d.kind === "no_quote")!.reason, /over budget/);

  const c2 = new FakeChain();
  c2.failWith = new SimulationError("HostError: Error(Contract, #11)", []);
  const s2 = await freshStore();
  const d2 = await runPolicy(c2, s2, activeRecord(s2, policy()));
  assert.equal(d2.find((d) => d.kind === "rejected")!.kind, "rejected");
});

// ----------------------------------------------------------------------- API
function req(body?: unknown): IncomingMessage {
  return Readable.from(body ? [JSON.stringify(body)] : []) as unknown as IncomingMessage;
}
async function apiCtx(chain = new FakeChain()): Promise<Ctx> {
  const store = await freshStore();
  // the API resolves "today" from the chain clock: pin it to the recording date
  chain.now = () => T0;
  return { chain, store, model, defaults: { account: "CACCOUNT", rules: RULES }, startedAt: "", lastCycle: () => null };
}
const call = (ctx: Ctx, method: string, path: string, body?: unknown) => handle(ctx, method, new URL(path, "http://x"), req(body));

test("API: intent -> draft policy -> activate; clarify/refuse pass through", async () => {
  const ctx = await apiCtx();
  const r: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.protect_half_until_march })).body;
  assert.equal(r.decision, "policy");
  assert.equal(r.policy.status, "draft");
  assert.equal(r.policy.size, "1250.0000000"); // half of the 2500 XLM the (fake) account holds
  assert.deepEqual(r.coverage_problems, []);
  assert.deepEqual(((await call(ctx, "GET", "/policies?account=CACCOUNT")).body as any).policies, [], "a visitor's unsigned sentence isn't for everyone");
  const act: any = (await call(ctx, "POST", `/policies/${r.policy.id}/activate`)).body;
  assert.equal(act.status, "active");
  assert.equal(((await call(ctx, "GET", "/policies?account=CACCOUNT")).body as any).policies.length, 1);

  const v: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.vague })).body;
  assert.equal(v.decision, "clarify");
  const w: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.withdraw })).body;
  assert.equal(w.decision, "refuse");
  await assert.rejects(call(ctx, "POST", "/intent", {}), HttpError);
});

test("API: activation refused when the on-chain rule does not cover the policy", async () => {
  const chain = new FakeChain();
  chain.installedLimits = { ...INSTALLED, allowedTrades: 1 }; // buy_put only
  const ctx = await apiCtx(chain);
  const r: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.collar_two_weeks })).body;
  assert.match(r.coverage_problems.join(), /sell_covered_call/);
  await assert.rejects(call(ctx, "POST", `/policies/${r.policy.id}/activate`), (e: HttpError) => e.status === 409);
});

test("API: a new account drafts first, then activate binds the rules its owner signed", async () => {
  const ctx = await apiCtx();
  let kicked = 0;
  Object.assign(ctx, { agentSigner: "GAGENT", onActivated: () => kicked++ });
  const r: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.protect_half_until_march, account: "CNEW" })).body;
  assert.equal(r.decision, "policy");
  assert.equal(r.agent_signer, "GAGENT");
  assert.equal(r.installed_limits, null);
  assert.match(r.coverage_problems.join(), /not installed/);
  const act = (body?: unknown) => call(ctx, "POST", `/policies/${r.policy.id}/activate`, body);
  await assert.rejects(act(), (e: HttpError) => e.status === 409, "no rule on the account yet");
  for (const rules of [{}, { market: 0 }, { market: "1" }, { market: 1, usdc: -7 }]) await assert.rejects(act({ rules }), (e: HttpError) => e.status === 400, JSON.stringify(rules));
  await assert.rejects(act({ rules: { market: 4, usdc: 5 } }), (e: HttpError) => e.status === 409 && (e.body as any).error === "rule_not_for_this_policy");
  (ctx.chain as any).ruleName = async (a: string, id: number) => (a === "CNEW" && id === 4 ? r.rule_name : null);
  const ok: any = (await act({ rules: { market: 4, usdc: 5 } })).body;
  assert.equal(ok.status, "active");
  assert.deepEqual(ok.rules, { market: 4, usdc: 5, xlm: -1 });
  assert.equal(kicked, 1);
  await assert.rejects(act({ rules: { market: 9 } }), (e: HttpError) => e.status === 409, "an active policy keeps its rules");
});

test("held positions: tokenised fills are cover, for what the account still holds of the token", () => {
  const p = (id: string, status: string, size: string, leg: number, taker = "CA") =>
    ({ id, status, size, taker, instrument: "Put", asset: "XLM", expiry: 9, taker_side: "buy", legs: [{ id: leg, strike: "0.1" }], open_tx: "t" + id });
  const rows = [p("5", "tokenized", "100", 7), p("4", "tokenized", "50", 7), p("3", "open", "10", 6), p("2", "claimed", "10", 5), p("1", "tokenized", "10", 8), p("0", "open", "1", 6, "CB")];
  const held = heldPositions(rows, [{ instrument_key: "Put:7", balance: { long: "120.0000000", short: "0" } }], "CA");
  assert.deepEqual(held.map((h) => [h.id, h.size]), [["5", 100], ["4", 20], ["3", 10]]); // 30 of 150 sold back; "1" fully sold
});

test("store: the Postgres backend round-trips policies and decisions (PGlite)", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { fromPglite } = await import("../../shared/src/db.ts");
  const { PgBackend } = await import("../src/store.ts");
  const db = await fromPglite(new PGlite({ parsers: { 20: (v: string) => Number(v) } }));
  const store = await Store.open(await PgBackend.open(db));
  const rec = activeRecord(store, policy({ size: 1000, maxPremiumPerWeek: 10 }));
  store.log({ ts: 1, policy: rec.id, kind: "skip", reason: "first" });
  store.log({ ts: 2, policy: rec.id, kind: "fill", reason: "second", tx: "ab".repeat(32) });
  store.update(rec.id, { status: "paused" });
  await store.flush();
  assert.equal(store.errors, 0);
  // a fresh process (new Store on the same database) sees the same state, in order
  const again = await Store.open(await PgBackend.open(db));
  assert.equal(again.get(rec.id)?.status, "paused");
  assert.deepEqual(again.decisions(rec.id).map((d) => d.reason), ["second", "first"]);
  assert.equal(again.list("CACCOUNT").length, 1);
});

test("store: a write the database could not take is retried in order; one it refuses is counted and skipped", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { fromPglite } = await import("../../shared/src/db.ts");
  const { PgBackend } = await import("../src/store.ts");
  const db = await fromPglite(new PGlite({ parsers: { 20: (v: string) => Number(v) } }));
  const pg = await PgBackend.open(db);
  // the connection drops three times: twice before the write, once after it committed
  const drops = ["before", "before", "after"];
  const flaky = {
    kind: "postgres" as const,
    load: () => pg.load(),
    savePolicy: (p: any) => pg.savePolicy(p),
    appendDecision: async (d: any) => {
      const drop = drops.shift();
      if (drop === "before") throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
      await pg.appendDecision(d);
      if (drop === "after") throw Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
    },
  };
  const store = await Store.open(flaky, { retryMs: 1 });
  const rec = activeRecord(store, policy({ size: 1000, maxPremiumPerWeek: 10 }));
  store.log({ ts: 1, policy: rec.id, kind: "fill", reason: "bought", tx: "ab".repeat(32) });
  store.log({ ts: 2, policy: rec.id, kind: "skip", reason: "bad \u0000 data" });
  store.log({ ts: 3, policy: rec.id, kind: "skip", reason: "after" });
  assert.ok(store.unsaved > 0);
  await store.flush();
  assert.deepEqual([store.unsaved, store.errors], [0, 1]);
  const again = await Store.open(await PgBackend.open(db));
  assert.deepEqual(again.decisions(rec.id).map((d) => d.reason), ["after", "bought"]);
});

test("API: a sentence the database can't store is refused before the model sees it", async () => {
  const ctx = await apiCtx();
  for (const sentence of ["protect \u0000 my XLM", "protect \ud800 my XLM"])
    await assert.rejects(call(ctx, "POST", "/intent", { sentence }), (e: HttpError) => e.status === 400 && (e.body as any).error === "bad_characters");
});

test("API: with INTERNAL_TOKEN set, writes need the gateway's header; reads stay open", async () => {
  const ctx = await apiCtx();
  const withHeader = (h: Record<string, string>, body?: unknown) => Object.assign(req(body), { headers: h });
  const prev = process.env.INTERNAL_TOKEN;
  process.env.INTERNAL_TOKEN = "s3cret-token";
  try {
    await assert.rejects(handle(ctx, "POST", new URL("/intent", "http://x"), withHeader({}, { sentence: "x" })), (e: HttpError) => e.status === 403);
    await assert.rejects(handle(ctx, "POST", new URL("/intent", "http://x"), withHeader({ "x-ombrelle-internal": "wrong-token!" }, { sentence: "x" })), (e: HttpError) => e.status === 403);
    const ok: any = await handle(ctx, "POST", new URL("/intent", "http://x"), withHeader({ "x-ombrelle-internal": "s3cret-token" }, { sentence: SENTENCES.vague }));
    assert.equal(ok.body.decision, "clarify");
    assert.equal((await handle(ctx, "GET", new URL("/health", "http://x"), withHeader({}))).status, 200);
  } finally {
    if (prev === undefined) delete process.env.INTERNAL_TOKEN;
    else process.env.INTERNAL_TOKEN = prev;
  }
});

// ------------------------------------------------------------ cancel needs proof
test("API: a stranger's cancel is refused while the policy's rule is on the account; the owner's revoke works", async () => {
  const chain = new FakeChain();
  const ctx = await apiCtx(chain);
  ctx.cancelWait = { tries: 3, ms: 1 };
  const rec = activeRecord(ctx.store, policy());
  // the rule is still installed: whoever sends this, it is not the owner who revoked
  chain.ruleReads = ["present"];
  await assert.rejects(call(ctx, "POST", `/policies/${rec.id}/cancel`), (e: HttpError) => e.status === 409 && (e.body as any).error === "rule_still_installed");
  assert.equal(ctx.store.get(rec.id)!.status, "active");
  // RPC down: unknown is never taken as "removed"
  chain.ruleReads = ["down"];
  await assert.rejects(call(ctx, "POST", `/policies/${rec.id}/cancel`), (e: HttpError) => e.status === 503);
  assert.equal(ctx.store.get(rec.id)!.status, "active");
  // the owner removed the rule; the RPC shows it on the third read (lag): accepted
  chain.ruleReads = ["present", "present", "absent"];
  chain.ruleReadCount = 0;
  const ok: any = (await call(ctx, "POST", `/policies/${rec.id}/cancel`)).body;
  assert.equal(ok.status, "cancelled");
  assert.equal(ctx.store.decisions(rec.id, 1)[0].kind, "cancelled");
  // again: idempotent
  assert.equal(((await call(ctx, "POST", `/policies/${rec.id}/cancel`)).body as any).status, "cancelled");
});

test("API: a draft can't be cancelled, activate only takes drafts, pause/resume are the operator's", async () => {
  const chain = new FakeChain();
  const ctx = await apiCtx(chain);
  const r: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.protect_half_until_march, account: "CNEW" })).body;
  await assert.rejects(call(ctx, "POST", `/policies/${r.policy.id}/cancel`), (e: HttpError) => e.status === 409 && (e.body as any).error === "nothing_to_cancel");
  // the rest runs on today's clock (policy() starts now): resume re-checks the rule's max expiry against the policy's end
  chain.now = () => Date.now() / 1000;
  const rec = activeRecord(ctx.store, policy());
  assert.equal(((await call(ctx, "POST", `/policies/${rec.id}/pause`)).body as any).status, "paused");
  // a paused policy is not resumed by the public activate
  await assert.rejects(call(ctx, "POST", `/policies/${rec.id}/activate`), (e: HttpError) => e.status === 409);
  assert.equal(((await call(ctx, "POST", `/policies/${rec.id}/resume`)).body as any).status, "active");
});

test("executor: a policy whose rule the owner removed is cancelled, not run", async () => {
  const chain = new FakeChain();
  chain.ruleReads = ["absent"];
  const store = await freshStore();
  const rec = activeRecord(store, policy({ size: 1000, maxPremiumPerWeek: 10 }));
  const ds = await runPolicy(chain, store, rec);
  assert.equal(chain.fills.length, 0);
  assert.equal(ds[0].kind, "cancelled");
  assert.equal(store.get(rec.id)!.status, "cancelled");
  // an unreadable rule is not a removal: the policy runs
  const c2 = new FakeChain();
  c2.ruleReads = ["down"];
  const s2 = await freshStore();
  await runPolicy(c2, s2, activeRecord(s2, policy({ size: 1000, maxPremiumPerWeek: 10 })));
  assert.equal(c2.fills.length, 1);
});

// ------------------------------------------------------------ intent prices the draft
test("API: intent prices the draft now and says plainly whether the total budget covers it", async () => {
  const chain = new FakeChain();
  const ctx = await apiCtx(chain);
  chain.premiumPerUnit = 0.02; // expensive, but no budget was stated: the default comes from this quote, so it covers it
  const r: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.protect_half_until_march })).body;
  assert.equal(r.pricing.budget_source, "default");
  assert.equal(r.pricing.covers, true);
  assert.equal(r.pricing.legs[0].maker, "Tight");
  assert.match(r.message, /paid once: the budget covers it/);
  // a stated budget is kept as it is, and the answer says when it does not cover the put
  const s: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.french_budget })).body;
  assert.notEqual(s.pricing.budget_source, "default");
  assert.equal(s.pricing.covers, false);
  assert.ok(Number(s.pricing.total_cost_usdc) > Number(s.pricing.budget_total_usdc));
  assert.match(s.message, /Budget: [\d.,]+ USDC in total\./);
  assert.match(s.message, /does not cover it, so the agent would buy nothing/);
});

test("API: a model message claiming 'no premium cap' is corrected: a default budget applies", async () => {
  const ctx = await apiCtx();
  const r: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.collar_two_weeks })).body;
  assert.equal(r.decision, "policy");
  assert.doesNotMatch(r.message, /no premium cap/i);
  assert.match(r.message, /a total premium budget of [\d.,]+ USDC/);
  assert.equal(r.policy.message, r.message, "the stored policy keeps the corrected message");
  assert.ok(r.pricing.weekly_income_usdc !== null, "the collar's covered call is priced too");
  assert.match(r.message, /Selling the covered call would earn about .* rolled weekly/);
});

test("pricing: no quote at all is 'unknown', not 'covered'", async () => {
  const chain = new FakeChain();
  chain.quote = async () => ({ quotes: [], winner: null, dropped: [], why: "" }) as any;
  const ctx = await apiCtx(chain);
  const r: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.protect_half_until_march })).body;
  assert.equal(r.pricing.covers, null);
  assert.match(r.message, /could not get a price right now/);
});

// ------------------------------------------------------------ covered call price floor
test("executor: a covered call is not sold when every bid is far under the reference model's value", async () => {
  const sell = policy({ strategy: "covered_call_weekly", putStrikePct: null, callStrikePct: 1.05, size: 1000 });
  // the makers' best bid: Wide (sellers take the highest) = 1.1 × Tight; the model says 3 × Tight
  const chain = new FakeChain();
  chain.modelMultiple = 3;
  const store = await freshStore();
  const ds = await runPolicy(chain, store, activeRecord(store, sell));
  assert.equal(chain.fills.length, 0, "no sale at a third of the value");
  const d = ds.find((x) => x.kind === "refused_price")!;
  assert.ok(d, JSON.stringify(ds.map((x) => x.kind)));
  assert.match(d.reason, /not selling, every bid is too low: series \d+: best bid [\d.]+ USDC \(Wide\) is under 70 % of the model value/);
  // a fair bid sells
  const fair = new FakeChain();
  const s2 = await freshStore();
  await runPolicy(fair, s2, activeRecord(s2, sell));
  assert.equal(fair.fills.length, 1);
  // no reference value: no sale either
  const blind = new FakeChain();
  blind.modelValue = async () => {
    throw new Error("reference down");
  };
  const s3 = await freshStore();
  const d3 = await runPolicy(blind, s3, activeRecord(s3, sell));
  assert.equal(blind.fills.length, 0);
  assert.match(d3.find((x) => x.kind === "refused_price")!.reason, /no reference value \(reference down\)/);
});

// ------------------------------------------------------------ fixed floor (DECISIONS E19)
const DEC23 = Date.UTC(2026, 11, 23, 12, 0, 0) / 1000; // the day this was built: the scenario "until March" from today
const MAR1_END = Date.UTC(2027, 2, 1, 23, 59, 59) / 1000;
const FEB26 = Date.UTC(2027, 1, 26, 8, 0, 0) / 1000;

/** a chain whose rule allows a long put and whose positions are the puts it filled */
function longChain(start: number) {
  const chain = new FakeChain();
  chain.long = true;
  let t = start;
  chain.now = () => t;
  chain.installed = async () => ({ ...INSTALLED, maxPremiumPerFill: 50, maxPremiumPerPeriod: 50, periodLedgers: Math.ceil((MAR1_END + 2 * DAY - start) / 5), maxExpiry: MAR1_END + DAY });
  const record = (tx: string) => {
    const s = chain.lastFilled!;
    chain.positionsList.push({ id: `p${chain.positionsList.length}`, instrument: "Put", asset: "XLM", expiry: s.expiry, size: Number(chain.lastSize), takerSide: "buy", strike: s.strike, openTx: tx });
  };
  const fill = chain.fill.bind(chain);
  chain.fill = async (a: string, r: Rules, q: any) => {
    const out = await fill(a, r, q);
    chain.lastSize = Number(q._size ?? 0);
    return out;
  };
  return { chain, setNow: (x: number) => (t = x), record };
}
const fixedPolicy = (o: Partial<Policy> = {}): Policy => policy({ mode: "fixed", size: 1250, start: DEC23, end: MAR1_END, maxPremiumTotal: 20, maxPremiumPerWeek: 20, ...o });

test("fixed floor: a strike missing from the far ladder takes the nearest listed strike above it on the target expiry, never a shorter put", () => {
  // live 2026-12-23: a BTC floor of 42,000 (near ladder, 500 USD steps); far expiries are listed on 5,000 USD steps
  const p = fixedPolicy({ asset: "BTC", size: 0.002, floorStrike: 42000, end: Date.UTC(2027, 0, 10, 23, 59, 59) / 1000, maxPremiumTotal: 3, maxPremiumPerWeek: 3 });
  const dec27 = Date.UTC(2026, 11, 27, 8) / 1000, jan8 = Date.UTC(2027, 0, 8, 8) / 1000;
  const series: SeriesInfo[] = [
    { id: 1, asset: "BTC", kind: "put", strike: 42000, expiry: dec27 },
    { id: 2, asset: "BTC", kind: "put", strike: 40000, expiry: jan8 },
    { id: 3, asset: "BTC", kind: "put", strike: 45000, expiry: jan8 },
    { id: 4, asset: "BTC", kind: "put", strike: 50000, expiry: jan8 },
  ];
  const inp = { policy: p, now: DEC23, spot: 46700, series, positions: [], maxExpiry: p.end + DAY, maxSizePerFill: 0.002, xlmFree: 0 };
  const leg = plan(inp).legs[0];
  assert.equal(leg.candidates[0].id, 3, "8 Jan at 45,000: the floor goes up, never down, and keeps its date");
  assert.match(leg.reason, /at 45000 USD \(floor 42000 USD: the nearest listed strike above it/);
  // the exact strike is taken when the target expiry lists it
  const exact = plan({ ...inp, series: [...series, { id: 5, asset: "BTC", kind: "put", strike: 42000, expiry: jan8 }] }).legs[0];
  assert.equal(exact.candidates[0].id, 5);
  assert.match(exact.reason, /at 42000 USD until 2027-01-08/);
  // a put above the floor already held counts as the floor
  const held = [{ id: "h", instrument: "Put" as const, asset: "BTC" as const, expiry: jan8, size: 0.002, takerSide: "buy" as const, strike: 45000, openTx: "t" }];
  assert.equal(plan({ ...inp, positions: held }).legs.length, 0);
});

test("fixed floor: 'protect half my XLM until March' on 2026-12-23 is a floor in USD held until 26 Feb, with a total cost, and days after it said plainly", async () => {
  const chain = new FakeChain();
  chain.long = true;
  const ctx = await apiCtx(chain);
  chain.now = () => DEC23;
  const r: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.protect_half_until_march })).body;
  assert.equal(r.decision, "policy");
  assert.equal(r.policy.mode, "fixed");
  assert.equal(r.policy.budget_kind, "total");
  const p = r.protection;
  assert.ok(p, "protection is returned");
  assert.equal(p.holds_until_iso, "2027-02-26T08:00:00.000Z");
  assert.equal(Number(p.floor_usd), 0.098, "highest listed put strike at or below 90 % of 0.113");
  assert.equal(Number(p.size), 1250);
  assert.equal(Number(p.protected_value_usd), 122.5);
  assert.ok(Number(p.total_cost_usdc) > 0);
  assert.equal(r.pricing.total_cost_usdc, p.total_cost_usdc);
  assert.equal(r.policy.floor_until_iso, "2027-02-26T08:00:00.000Z");
  assert.equal(Number(r.policy.floor_usd), 0.098);
  // until March = to the end of 1 March: the 3.7 days after 26 Feb have no floor, and the message says so
  assert.equal(p.uncovered.rule, "not_covered");
  assert.equal(p.uncovered.days, "3.7");
  assert.match(r.message, /Floor: 0\.098 USD per XLM .* held until 26 February 2027 08:00 UTC by one put/);
  assert.match(r.message, /there is no floor: 26 February 2027 is the last expiry listed/);
  // the rule to sign: one window over the whole policy, the premium cap is the total
  const L = r.required_limits;
  assert.equal(L.budget.kind, "total");
  assert.equal(L.market_limits.max_premium_per_period, L.budget.total_usdc);
  assert.ok(DEC23 + L.market_limits.period_ledgers * 5 >= MAR1_END + DAY, "the window covers the policy");
  assert.equal(L.usdc_transfer.max_per_period, L.budget.total_usdc);
  // old fields kept for a front end that has not switched yet
  assert.equal(Number(r.policy.max_premium_per_week), L.budget.total_usdc);
  assert.deepEqual(L.trades, ["buy_put"]);
});

test("default budget: with none stated, the total comes from today's quote (+ 25 %), so it covers the put at any volatility the account can pay", async () => {
  // premiumPerUnit scales every quote: ~5 to ~150 USDC for the 1,250 XLM put to 26 Feb (65 days)
  for (const vol of [0.0005, 0.001, 0.003, 0.008, 0.015]) {
    const chain = new FakeChain();
    chain.long = true;
    chain.premiumPerUnit = vol;
    const ctx = await apiCtx(chain);
    chain.now = () => DEC23;
    const r: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.protect_half_until_march })).body;
    const q = Number(r.protection.total_cost_usdc);
    const total = Number(r.pricing.budget_total_usdc);
    assert.equal(r.pricing.budget_source, "default", `vol ${vol}`);
    assert.equal(r.pricing.default_budget.rule, "live_quote");
    assert.equal(r.pricing.covers, true, `vol ${vol}: quote ${q}, budget ${total}`);
    assert.equal(total, Math.ceil(q * 1.25 * 100) / 100, "today's quote plus 25 % (no tail put: 26 Feb is the last listable expiry)");
    assert.ok(total <= 198, "never more than the account's USDC");
    // the rule to sign and the policy carry the same total
    assert.equal(r.required_limits.budget.total_usdc, total);
    assert.equal(r.required_limits.market_limits.max_premium_per_period, total);
    assert.equal(Number(r.policy.max_premium_total), total);
    assert.match(r.message, /set from today's best quote .* plus 25 % in case the price moves/);
    assert.match(r.message, /the budget covers it/);
  }
  // more than the account holds: capped at the balance, and the answer says so
  const poor = new FakeChain();
  poor.long = true;
  poor.premiumPerUnit = 0.03;
  const ctx = await apiCtx(poor);
  poor.now = () => DEC23;
  const r: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.protect_half_until_march })).body;
  assert.equal(r.pricing.default_budget.capped_by_balance, true);
  assert.equal(Number(r.pricing.budget_total_usdc), 198);
  assert.equal(r.pricing.covers, false);
  assert.match(r.message, /The account holds 198\.00 USDC, less than the .* this would need/);
  assert.match(r.message, /more than the account holds: add USDC or protect less/);
});

test("default budget: no maker quotes, the 1 %-a-week rule stays; a stated budget is never changed", async () => {
  const chain = new FakeChain();
  chain.long = true;
  chain.quote = async () => ({ quotes: [], winner: null, dropped: [], why: "no quote" }) as any;
  const ctx = await apiCtx(chain);
  chain.now = () => DEC23;
  const r: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.protect_half_until_march })).body;
  assert.equal(r.pricing.default_budget.rule, "one_percent_week");
  // 1 % of 1,250 × 0.113 a week over the 10 weeks to the end of 1 March
  assert.equal(Number(r.pricing.budget_total_usdc), Math.round(1250 * 0.113 * 0.01 * 10 * 100) / 100);
  assert.match(r.message, /since no maker quoted it just now/);
  // "budget max 3 USDC par semaine": stated, so the live default never applies
  const c2 = new FakeChain();
  c2.long = true;
  c2.premiumPerUnit = 0.008;
  const ctx2 = await apiCtx(c2);
  const s: any = (await call(ctx2, "POST", "/intent", { sentence: SENTENCES.french_budget })).body;
  assert.equal(s.pricing.budget_source, "stated_weekly");
  assert.equal(s.pricing.default_budget ?? null, null);
  assert.equal(Number(s.pricing.budget_total_usdc), 3 * Math.ceil((s.policy.end - s.policy.start) / (7 * DAY)));
});

test("operator budget: a fixed floor's off-chain total can be raised, never below what was paid; it then buys", async () => {
  const { chain, setNow } = longChain(DEC23);
  chain.premiumPerUnit = 0.003;
  const store = await freshStore();
  const rec = activeRecord(store, fixedPolicy({ floorStrike: 0.098, maxPremiumTotal: 5, maxPremiumPerWeek: 5 }));
  setNow(DEC23);
  const before = await runPolicy(chain, store, rec);
  assert.ok(before.some((d) => d.kind === "no_quote" && /over budget/.test(d.reason)));
  assert.throws(() => setTotal(store, rec.id, -1, DEC23, "t"));
  setTotal(store, rec.id, 60, DEC23, "demo: cover the floor at today's price");
  assert.equal(store.get(rec.id)!.policy.maxPremiumTotal, 60);
  assert.equal(store.get(rec.id)!.policy.floorStrike, 0.098, "strike unchanged");
  const after = await runPolicy(chain, store, store.get(rec.id)!);
  const fill = after.find((d) => d.kind === "fill")!;
  assert.ok(fill, JSON.stringify(after));
  assert.throws(() => setTotal(store, rec.id, fill.chosen!.premium - 0.01, DEC23, "t"), /already paid/);
});

test("floor_until: set from the floor put the policy holds, also after a refloor cleared it", async () => {
  const { chain, setNow, record } = longChain(DEC23);
  const store = await freshStore();
  const rec = activeRecord(store, fixedPolicy({ floorStrike: 0.098 })); // as after a refloor: strike kept, no expiry
  setNow(DEC23);
  const ds = await runPolicy(chain, store, rec);
  const fill = ds.find((d) => d.kind === "fill")!;
  assert.ok(fill, JSON.stringify(ds));
  record(fill.tx!);
  await runPolicy(chain, store, store.get(rec.id)!);
  assert.equal(store.get(rec.id)!.policy.floorExpiry, fill.chosen!.expiry);
  assert.equal(chain.fills.length, 1);
});

test("message rebuilt from the policy (operator): the floor, the put held, the budget paid and the days with no floor; sentence kept", async () => {
  const { chain, setNow, record } = longChain(DEC23);
  const store = await freshStore();
  const rec = activeRecord(store, fixedPolicy({ floorStrike: 0.098 }));
  store.update(rec.id, { message: "I'll buy puts on half your XLM, rolled daily until 2027-03-01. No premium budget set." });
  setNow(DEC23);
  const fill = (await runPolicy(chain, store, rec)).find((d) => d.kind === "fill")!;
  record(fill.tx!);
  await runPolicy(chain, store, store.get(rec.id)!);
  const ctx: Ctx = { chain, store, model, defaults: { account: "CACCOUNT", rules: RULES }, startedAt: "", lastCycle: () => null };
  const r: any = (await call(ctx, "POST", `/policies/${rec.id}/message`, { reason: "test" })).body;
  assert.equal(r.sentence, "s", "the owner's sentence is not touched");
  assert.equal(r.floor_until_iso, "2027-02-26T08:00:00.000Z");
  assert.match(r.message, /fixed floor of 0\.098 USD per XLM \(122\.50 USD in all\)/);
  assert.match(r.message, /held until 26 February 2027 08:00 UTC by one put bought on 23 December 2026 for \d+\.\d\d USDC/);
  assert.match(r.message, new RegExp(`Budget: 20\\.00 USDC in total for the puts; ${fill.chosen!.premium.toFixed(2)} USDC paid`));
  assert.match(r.message, /From 26 February 2027 08:00 UTC to the end date \(3\.7 days\) there is no floor: 26 February 2027 is the last expiry listed/);
  assert.doesNotMatch(r.message, /rolled|daily|no premium/i);
  assert.equal(store.decisions(rec.id, 50).filter((d) => d.kind === "migrated" && /message rebuilt/.test(d.reason)).length, 1);
  await call(ctx, "POST", `/policies/${rec.id}/message`, {});
  assert.equal(store.decisions(rec.id, 50).filter((d) => d.kind === "migrated").length, 1, "nothing logged when the message is already current");
});

test("message rebuilt: a BTC floor held by a higher listed strike, a tail the on-chain limits can't buy, rolling and covered-call wording", async () => {
  const JAN8 = Date.UTC(2027, 0, 8, 8) / 1000, JAN10_END = Date.UTC(2027, 0, 10, 23, 59, 59) / 1000;
  const store = await freshStore();
  const rec = activeRecord(store, fixedPolicy({ asset: "BTC", size: 0.002, floorStrike: 42000, floorExpiry: JAN8, end: JAN10_END, maxPremiumTotal: 3.14, maxPremiumPerWeek: 3.14, fixedSince: DEC23 }));
  const fill = (ts: number, strike: number, expiry: number, premium: number): Decision =>
    ({ ts, policy: rec.id, kind: "fill", reason: "", leg: { side: "buy", type: "Put", size: 0.002 }, chosen: { series: 1, expiry, strike, premium, nonce: "1" }, tx: `t${ts}` });
  const ds = [fill(DEC23 - DAY, 40000, DEC23, 0.04), fill(DEC23 + 600, 45000, JAN8, 2.8867263)];
  const m = restate(rec, ds, LIST_UNTIL, { sizeFits: false, premiumLeft: 0.26 });
  assert.match(m, /fixed floor of 42,000 USD per BTC \(84\.00 USD in all\)/);
  assert.match(m, /held until 8 January 2027 08:00 UTC by one put bought on 23 December 2026 for 2\.89 USDC\. The put is struck at 45,000 USD, above the floor: 42,000 is not listed on that expiry/);
  assert.match(m, /2\.89 USDC paid, 0\.25 USDC left/, "a fill before the policy became fixed is not counted");
  assert.match(m, /From 8 January 2027 08:00 UTC to the end date \(2\.7 days\) there is no floor: the account's on-chain limits leave no room/);
  assert.match(m, /can't verify BTC held elsewhere/);
  assert.match(restate(rec, ds, LIST_UNTIL, { sizeFits: true, premiumLeft: 5 }), /the agent buys a further put at the same strike once a later expiry is listed, up to 10 January 2027, if the 0\.25 USDC left covers it/);
  // a floor to 08:00 UTC on the end date covers it: the hours after are not a gap (DECISIONS E21)
  const JAN15 = Date.UTC(2027, 0, 15, 8) / 1000;
  const short = activeRecord(store, fixedPolicy({ size: 1500, floorStrike: 0.1, floorExpiry: JAN15, end: JAN15 + 16 * 3600 - 1, fixedSince: DEC23 }));
  const sm = restate(short, [{ ...fill(DEC23 + 600, 0.1, JAN15, 6.09), policy: short.id, leg: { side: "buy", type: "Put", size: 1500 } }], LIST_UNTIL);
  assert.match(sm, /held until 15 January 2027 08:00 UTC/);
  assert.doesNotMatch(sm, /no floor/);
  // not bought yet
  assert.match(restate(store.update(rec.id, { policy: { ...rec.policy, floorExpiry: undefined } }), [], LIST_UNTIL), /No put is held yet/);
  // a rolling policy and a covered call say what they do and their weekly budget, never "no premium cap" or "daily"
  const roll = activeRecord(store, policy({ size: 10, maxPremiumPerWeek: 1, end: JAN10_END }));
  const rm = restate(roll, [], LIST_UNTIL);
  assert.match(rm, /Buying puts on 10 XLM at 90 % of the price, each expiring at least 3\.5 days out/);
  assert.match(rm, /Budget: 1\.00 USDC a week/);
  const cc = restate(activeRecord(store, policy({ strategy: "covered_call_weekly", putStrikePct: null, callStrikePct: 1.05, end: JAN10_END })), [], LIST_UNTIL);
  assert.match(cc, /covered call on 1,000 XLM at a strike at least 5 % above the price/);
  for (const x of [rm, cc]) assert.doesNotMatch(x, /daily|no premium/i);
});

test("fixed floor: a stated weekly budget for puts becomes a total over the policy, a stated total is used as is", () => {
  const d = { strategy: "protective_put" as const, asset: "XLM" as const, size_mode: "units" as const, size_value: 1000, put_strike_pct: null, call_strike_pct: null, end_date: "2027-03-01", max_premium_per_week_usdc: 2, max_total_premium_usdc: null };
  const p = validateDraft(d, { XLM: 2500, USDC: 198 }, 0.113, DEC23, "s");
  assert.equal(p.mode, "fixed");
  assert.equal(p.maxPremiumTotal, 2 * 10, "10 weeks from 23 Dec to the end of 1 Mar");
  assert.equal(validateDraft({ ...d, max_premium_per_week_usdc: null, max_total_premium_usdc: 12 }, { XLM: 2500, USDC: 198 }, 0.113, DEC23, "s").maxPremiumTotal, 12);
  assert.throws(() => validateDraft({ ...d, max_total_premium_usdc: 500 }, { XLM: 2500, USDC: 198 }, 0.113, DEC23, "s"), PolicyRejected);
  // covered calls keep a weekly budget field and no fixed mode
  const cc = validateDraft({ ...d, strategy: "covered_call_weekly", call_strike_pct: 1.05 }, { XLM: 2500, USDC: 198 }, 0.113, DEC23, "s");
  assert.equal(cc.mode, undefined);
  assert.equal(cc.maxPremiumPerWeek, 2);
});

test("fixed floor: one put bought once; a slow 40 % fall pays down to the original floor (a rolling policy's floor falls with the price)", async () => {
  const run = async (pol: Policy, long = true) => {
    const { chain, setNow, record } = longChain(DEC23);
    chain.long = long; // the rolling comparison runs on the old grid (next 5 days only), as it did before
    chain.follow = true; // new strikes around the falling spot, like the keeper
    const store = await freshStore();
    const rec = activeRecord(store, pol);
    const s0 = 0.113, sT = s0 * 0.6;
    for (let t = DEC23; t < FEB26; t += DAY / 2) {
      setNow(t);
      chain.spotNow = s0 + ((sT - s0) * (t - DEC23)) / (FEB26 - DEC23); // slow, steady fall
      const before = chain.fills.length;
      await runPolicy(chain, store, store.get(rec.id)!);
      if (chain.fills.length > before) record(store.decisions(rec.id, 5).find((d) => d.kind === "fill")!.tx!);
    }
    return { chain, store, rec, sT };
  };
  const { chain, store, rec, sT } = await run(fixedPolicy());
  assert.equal(chain.fills.length, 1, "exactly one purchase over the whole period");
  const put = chain.positionsList[0];
  assert.equal(put.strike, 0.098);
  assert.equal(put.expiry, FEB26);
  assert.equal(put.size, 1250);
  assert.equal(store.get(rec.id)!.policy.floorStrike, 0.098, "chosen once, kept");
  const paid = chain.fills[0].premium;
  assert.ok(paid <= 20, "within the total budget");
  // at expiry: the XLM is worth sT, the put pays (K - sT) per XLM: together exactly the floor chosen on day one
  const payoff = Math.max(0, put.strike - sT) * put.size;
  assert.ok(Math.abs(sT * 1250 + payoff - 0.098 * 1250) < 1e-9);
  assert.ok(store.decisions(rec.id, 1000).every((d) => d.kind !== "fill" || d.chosen!.strike === 0.098), "the floor was never lowered");

  // the same fall under the old rolling rule: 5-day puts re-struck at 90 % of each new spot
  const rolling = await run(policy({ size: 1250, start: DEC23, end: MAR1_END, maxPremiumPerWeek: 20 }), false);
  const strikes = rolling.chain.positionsList.map((x: any) => x.strike);
  assert.ok(rolling.chain.fills.length > 5, "it rolls");
  assert.ok(Math.min(...strikes) < 0.098 * 0.75, `rolling floor fell to ${Math.min(...strikes)}`);
});

test("fixed floor: over budget buys nothing and never a lower, cheaper strike; a tail put keeps the same strike", async () => {
  const { chain, setNow, record } = longChain(DEC23);
  chain.premiumPerUnit = 0.05; // far over a 1 USDC total
  const store = await freshStore();
  const rec = activeRecord(store, fixedPolicy({ maxPremiumTotal: 1, maxPremiumPerWeek: 1 }));
  const ds = await runPolicy(chain, store, rec);
  assert.equal(chain.fills.length, 0);
  assert.match(ds.find((d) => d.kind === "no_quote")!.reason, /over budget .* the floor is not lowered/);

  // a policy ending after the last expiry listed today (15 Jan, the 4th Friday): once a put expires, the next one is
  // bought at the same strike to the last expiry listed by then, until the end
  const end = Date.UTC(2027, 0, 25, 23, 59, 59) / 1000;
  const c2 = longChain(DEC23);
  const s2 = await freshStore();
  const r2 = activeRecord(s2, fixedPolicy({ end, maxPremiumTotal: 20 }));
  c2.chain.installed = async () => ({ ...INSTALLED, maxPremiumPerFill: 50, maxPremiumPerPeriod: 50, periodLedgers: 2_000_000, maxExpiry: end + DAY });
  for (let t = DEC23; t < end - DAY; t += DAY / 4) {
    c2.setNow(t);
    const before = c2.chain.fills.length;
    await runPolicy(c2.chain, s2, s2.get(r2.id)!);
    if (c2.chain.fills.length > before) c2.record(s2.decisions(r2.id, 5).find((d) => d.kind === "fill")!.tx!);
  }
  const ps = c2.chain.positionsList;
  assert.ok(ps.length >= 2, JSON.stringify(ps));
  assert.equal(ps[0].expiry, Date.UTC(2027, 0, 15, 8) / 1000, "the last expiry listed on 23 Dec");
  for (let i = 1; i < ps.length; i++) {
    assert.equal(ps[i].strike, ps[0].strike, "a tail keeps the floor");
    assert.ok(ps[i].expiry > ps[i - 1].expiry && ps[i].expiry <= end, "one after the other, never past the end");
  }
  assert.equal(ps.at(-1)!.expiry, Date.UTC(2027, 0, 25, 8) / 1000);
  assert.ok(c2.chain.fills.reduce((a, f) => a + f.premium, 0) <= 20, "all within the total budget");
});

test("migration: the demo account's rolling put policies become fixed floors in place; covered calls and other accounts are untouched", async () => {
  const store = await freshStore();
  const demo = activeRecord(store, policy({ size: 1250, start: DEC23 - 5 * DAY, end: MAR1_END, maxPremiumPerWeek: 1.42 }));
  const cc = activeRecord(store, policy({ strategy: "covered_call_weekly", putStrikePct: null, callStrikePct: 1.05, end: DEC23 + 20 * DAY }));
  const other = store.create({ account: "COTHER", rules: RULES, sentence: "s", message: "m", model: "fixture", draft: {} as any, policy: policy({ end: MAR1_END }) });
  store.update(other.id, { status: "active" });
  assert.deepEqual(migrateToFixed(store, "CACCOUNT", DEC23), [demo.id]);
  const p = store.get(demo.id)!.policy;
  assert.equal(p.mode, "fixed");
  assert.equal(p.maxPremiumTotal, Math.round(1.42 * 10 * 100) / 100, "the weekly budget over the 10 weeks left");
  assert.equal(p.fixedSince, DEC23);
  assert.equal(p.floorStrike, undefined, "chosen at the next cycle, then kept");
  assert.equal(store.get(cc.id)!.policy.mode, undefined);
  assert.equal(store.get(other.id)!.policy.mode, undefined);
  assert.deepEqual(migrateToFixed(store, "CACCOUNT", DEC23 + 600), [], "idempotent");
  // the next cycle picks the floor and buys the one put; the old rolling put does not count as the floor
  const { chain, setNow } = longChain(DEC23);
  setNow(DEC23 + 600);
  chain.positionsList.push({ id: "old", instrument: "Put", asset: "XLM", expiry: DEC23 + 3 * DAY, size: 1250, takerSide: "buy", strike: 0.103, openTx: "oldtx" });
  store.log({ ts: DEC23 - DAY, policy: demo.id, kind: "fill", tx: "oldtx", reason: "rolling" } as any);
  const ds = await runPolicy(chain, store, store.get(demo.id)!);
  assert.ok(ds.some((d) => d.kind === "floor"));
  const fill = ds.find((d) => d.kind === "fill")!;
  assert.equal(fill.chosen!.expiry, FEB26);
  assert.equal(fill.chosen!.strike, 0.098);
});

test("account rule: policies sharing one rule get one window over the longest, premium caps add up as totals", () => {
  const pols = [fixedPolicy(), fixedPolicy({ size: 1500, end: Date.UTC(2027, 0, 15, 23, 59, 59) / 1000, maxPremiumTotal: 7 }),
    policy({ strategy: "covered_call_weekly", putStrikePct: null, callStrikePct: 1.05, end: Date.UTC(2027, 0, 14, 23, 59, 59) / 1000 })];
  const L = accountRuleLimits(pols, DEC23);
  assert.equal(L.max_premium_per_period, 27);
  assert.equal(L.max_premium_per_fill, 20);
  assert.ok(DEC23 + L.period_ledgers * 5 >= MAR1_END + DAY);
  // fixed puts: put + tail each; the covered call: one per week left plus one (4 weeks to the end of 14 Jan)
  assert.equal(L.assets[0].max_size_per_period, 1250 * 2 + 1500 * 2 + 1000 * 5);
  assert.equal(L.allowed_trades, 9);
});

test("fixed floor: right after a deploy it waits for the keeper to list the long expiry instead of fixing a short floor", async () => {
  // what happened live on 2026-12-23: the agent migrated the demo floors minutes before the keeper listed the
  // month-end Fridays, and bought puts to 28 Dec
  const { chain, setNow } = longChain(DEC23);
  chain.long = false; // only the next 5 days listed so far
  const store = await freshStore();
  const rec = activeRecord(store, fixedPolicy({ fixedSince: DEC23 }));
  const ds = await runPolicy(chain, store, rec);
  assert.equal(chain.fills.length, 0);
  assert.match(ds[0].reason, /waiting for the keeper to list 2027-02-26T08:00/);
  assert.equal(store.get(rec.id)!.policy.floorStrike, undefined, "nothing fixed while waiting");
  // the keeper lists it: one put to 26 Feb
  chain.long = true;
  setNow(DEC23 + 1800);
  await runPolicy(chain, store, store.get(rec.id)!);
  assert.equal(chain.fills.length, 1);
  assert.equal(chain.lastFilled!.expiry, FEB26);
  // if the listing never comes, it does not wait forever: after LISTING_WAIT it uses what is listed
  const c2 = longChain(DEC23);
  c2.chain.long = false;
  const s2 = await freshStore();
  const r2 = activeRecord(s2, fixedPolicy({ fixedSince: DEC23 }));
  c2.setNow(DEC23 + LISTING_WAIT + 60);
  await runPolicy(c2.chain, s2, r2);
  assert.equal(c2.chain.fills.length, 1);
  assert.ok(c2.chain.lastFilled!.expiry < FEB26);
});

test("refloor (operator): keeps the strike, chooses the expiry again, takes what was paid off the total", async () => {
  const { chain, setNow, record } = longChain(DEC23);
  chain.long = false;
  const store = await freshStore();
  const rec = activeRecord(store, fixedPolicy({ fixedSince: DEC23 - LISTING_WAIT - 60 })); // past the wait: buys short
  await runPolicy(chain, store, rec);
  record(store.decisions(rec.id, 5).find((d) => d.kind === "fill")!.tx!);
  const paid = chain.fills[0].premium;
  assert.ok(chain.lastFilled!.expiry < FEB26);
  chain.long = true;
  setNow(DEC23 + 600);
  const r = refloor(store, rec.id, DEC23 + 600, "test");
  assert.equal(r.policy.floorStrike, 0.098);
  assert.equal(r.policy.floorExpiry, undefined);
  assert.ok(Math.abs(r.policy.maxPremiumTotal! - (20 - paid)) < 1e-6);
  await runPolicy(chain, store, store.get(rec.id)!);
  assert.equal(chain.fills.length, 2, "the short put is no longer the floor: one put to the last listed expiry");
  assert.equal(chain.lastFilled!.expiry, FEB26);
  assert.equal(chain.lastFilled!.strike, 0.098, "same strike");
});
