import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { FixtureModel } from "../src/llm.ts";
import { coverageProblems, PolicyRejected, validateDraft, type InstalledLimits, type Policy } from "../src/policy.ts";
import { pickBest, plan, ROLL_MIN_TENOR, type SeriesInfo } from "../src/planner.ts";
import { runPolicy } from "../src/executor.ts";
import { Store } from "../src/store.ts";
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
const now = () => Date.now() / 1000; // real (faketime-shifted) clock
const expiries = (t: number) => {
  const first = Math.floor(t / DAY) * DAY + 8 * 3600;
  return [0, 1, 2, 3, 4, 5].map((i) => first + i * DAY).filter((e) => e - t >= 3600).slice(0, 5);
};
function grid(t: number, spot = 0.113): SeriesInfo[] {
  let id = 1;
  return expiries(t).flatMap((e) =>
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
  now() {
    return Date.now() / 1000;
  }
  async spot() {
    return 0.113;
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
  async series() {
    return grid(this.now());
  }
  async positions() {
    return this.positionsList;
  }
  /** reference model mid per unit, as a multiple of what the makers quote (1 = Tight's price) */
  modelMultiple = 1;
  async modelValue(_asset: string, series: number) {
    const s = grid(this.now()).find((x) => x.id === series)!;
    return this.modelMultiple * this.premiumPerUnit * Math.sqrt((s.expiry - this.now()) / DAY);
  }
  // two makers: "Wide" quotes 10 % above "Tight"; short expiries are refused by both
  async quote(req: any) {
    const s = grid(this.now()).find((x) => x.id === req.instrument.legs[0])!;
    const makers = [["tight", "Tight", 1.0], ["wide", "Wide", 1.1]] as const;
    if (s.expiry - this.now() < 2 * DAY) {
      const dropped = makers.map(([id, name]) => ({ makerId: id, makerName: name, kind: "rejected" as const, reason: "series_cap: test" }));
      return { quotes: [], winner: null, dropped, why: explain(req.side, [], dropped) };
    }
    const days = (s.expiry - this.now()) / DAY;
    const quotes = makers.map(([id, name, k]) => {
      const premium = (k * this.premiumPerUnit * Number(req.size) * Math.sqrt(days)).toFixed(7);
      return { quote: { nonce: 1n, size: 0n, maker: `G${id.toUpperCase()}`, premium: BigInt(Math.round(Number(premium) * 1e7)), validUntil: 1 } as any,
        signature: Buffer.alloc(64), market: "C", premium, unitPrice: "0", pricing: {}, degraded: false, makerId: id, makerName: name, latencyMs: 1, _series: s.id } as any;
    });
    const ranked = rankQuotes(quotes, req.side);
    return { quotes: ranked, winner: ranked[0], dropped: [], why: explain(req.side, ranked, []) };
  }
  async fill(account: string, _r: Rules, q: any) {
    if (this.failWith) throw this.failWith;
    this.fills.push({ account, series: q._series, premium: Number(q.premium) });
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
  // How many expiries qualify depends on the time of day (scripts/date-test.sh runs 00:10 … 23:55).
  const eligible = expiries(chain.now()).filter((e) => e >= chain.now() + ROLL_MIN_TENOR).length;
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
test("API: intent prices the draft now and says plainly whether the budget covers it", async () => {
  const chain = new FakeChain(); // ~1 USDC per 1000 XLM-day^0.5: half of 2500 XLM costs more than the default budget
  const ctx = await apiCtx(chain);
  const r: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.protect_half_until_march })).body;
  assert.equal(r.pricing.budget_source, "default");
  assert.equal(r.pricing.covers, false);
  assert.ok(Number(r.pricing.weekly_cost_usdc) > Number(r.pricing.budget_per_week_usdc));
  assert.equal(r.pricing.legs[0].maker, "Tight");
  assert.match(r.message, /the default \(1 % of the protected value\)/);
  assert.match(r.message, /does not cover it, so the agent would buy nothing/);
  // cheap enough: covered
  chain.premiumPerUnit = 0.00005;
  const ok: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.protect_half_until_march })).body;
  assert.equal(ok.pricing.covers, true);
  assert.match(ok.message, /the budget covers it/);
});

test("API: a model message claiming 'no premium cap' is corrected: a default budget applies", async () => {
  const ctx = await apiCtx();
  const r: any = (await call(ctx, "POST", "/intent", { sentence: SENTENCES.collar_two_weeks })).body;
  assert.equal(r.decision, "policy");
  assert.doesNotMatch(r.message, /no premium cap/i);
  assert.match(r.message, /a weekly premium budget of [\d.,]+ USDC/);
  assert.equal(r.policy.message, r.message, "the stored policy keeps the corrected message");
  assert.ok(r.pricing.weekly_income_usdc !== null, "the collar's covered call is priced too");
  assert.match(r.message, /Selling the covered call would earn about/);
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
