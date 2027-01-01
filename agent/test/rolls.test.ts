// Four weeks of rolls for several policies sharing one smart account (and so
// one on-chain market rule and its rolling 7-day size window), against a
// simulated chain that enforces the window like contracts/ombrelle_policy/
// market_limits (#12 SizePerPeriodExceeded). Regression for the live bug of
// 2026-12-21: two XLM put policies rolled 1-day puts and were rejected every
// 5 minutes once the shared 5,000 XLM weekly cap was used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backoff, LIST_UNTIL, oneAtATime, runPolicy } from "../src/executor.ts";
import { LEDGER_SECS, ROLL_MIN_TENOR, ruleCaps, type SeriesInfo } from "../src/planner.ts";
import type { InstalledLimits, Policy } from "../src/policy.ts";
import { ROUTINE_KEPT, Store } from "../src/store.ts";
import type { Chain, Rules } from "../src/chainio.ts";
import { explain, rankQuotes } from "../../shared/src/rfq.ts";
import { SimulationError } from "../../shared/src/smartaccount.ts";

const DAY = 86400;
const START = Date.UTC(2026, 11, 23, 0, 0, 0) / 1000;
const STEP = 15 * 60; // agent cycle (5 min live; 15 min keeps the test fast)
const PERIOD_LEDGERS = 7 * 17_280;
const SPOT = { XLM: 0.113, BTC: 45_000 } as const;

class SimChain implements Chain {
  t = START;
  history: { ledger: number; asset: "XLM" | "BTC"; size: number; premium: number }[] = [];
  open: { id: string; instrument: "Put" | "CoveredCall"; asset: "XLM" | "BTC"; expiry: number; size: number; takerSide: "buy" | "sell"; strike: number; openTx: string }[] = [];
  rejections = 0;
  maxUsed = 0;
  readonly limits: Omit<InstalledLimits, "history" | "latestLedger">;
  constructor(limits: Omit<InstalledLimits, "history" | "latestLedger">) {
    this.limits = limits;
  }
  now() {
    return this.t;
  }
  ledger() {
    return Math.floor(this.t / LEDGER_SECS);
  }
  async strikeTick() {
    return 0.005;
  }
  async spot(a: "XLM" | "BTC") {
    return SPOT[a];
  }
  async balances() {
    return { XLM: 10_000, USDC: 500 };
  }
  async ruleState(): Promise<"present" | "absent"> {
    return "present";
  }
  async ruleName(_account?: string, _rule?: number): Promise<string | null> {
    return null;
  }
  async installed() {
    return { ...this.limits, history: this.history.map((h) => ({ ...h })), latestLedger: this.ledger() };
  }
  /** the keeper's grid: the next 5 daily 08:00 expiries, puts and calls around spot */
  grid(asset: "XLM" | "BTC"): SeriesInfo[] {
    const first = Math.floor(this.t / DAY) * DAY + 8 * 3600;
    const exps = [0, 1, 2, 3, 4, 5].map((i) => first + i * DAY).filter((e) => e - this.t >= 3600).slice(0, 5);
    const out: SeriesInfo[] = [];
    let id = 0;
    for (const e of exps) for (const k of [0.8, 0.85, 0.9, 0.95, 1, 1.05, 1.1, 1.15]) for (const kind of ["put", "call"] as const)
      out.push({ id: (asset === "BTC" ? 5e9 : 0) + ++id + e, asset, kind, strike: +(SPOT[asset] * k).toFixed(7), expiry: e });
    return out;
  }
  async series(a: "XLM" | "BTC") {
    return this.grid(a);
  }
  async positions() {
    return this.open.filter((p) => p.expiry > this.t);
  }
  async modelValue() {
    return 0; // no price floor in the roll simulations
  }
  async quote(req: any) {
    const s = [...this.grid("XLM"), ...this.grid("BTC")].find((x) => x.id === req.instrument.legs[0])!;
    const days = (s.expiry - this.t) / DAY;
    const premium = (0.0004 * Number(req.size) * SPOT[s.asset] * Math.sqrt(days)).toFixed(7);
    const q = { quote: { nonce: 1n, size: 0n, maker: "GREF", premium: BigInt(Math.round(Number(premium) * 1e7)), validUntil: 1 } as any,
      signature: Buffer.alloc(64), market: "C", premium, unitPrice: "0", pricing: {}, degraded: false, makerId: "ref", makerName: "Ref", latencyMs: 1,
      _s: s, _size: Number(req.size), _side: req.side } as any;
    const ranked = rankQuotes([q], req.side);
    return { quotes: ranked, winner: ranked[0], dropped: [], why: explain(req.side, ranked, []) };
  }
  async fill(_account: string, _r: Rules, q: any) {
    const s: SeriesInfo = q._s;
    const now = this.ledger();
    const used = this.history.filter((h) => h.asset === s.asset && h.ledger + this.limits.periodLedgers > now).reduce((a, h) => a + h.size, 0);
    const cap = this.limits.assets.find((a) => a.asset === s.asset)!.maxSizePerPeriod;
    if (used + q._size > cap + 1e-9) {
      this.rejections++;
      const e = new SimulationError("HostError: Error(Contract, #12)");
      e.errors = [{ contract: "CPOLICY", code: 12 }];
      throw e;
    }
    this.maxUsed = Math.max(this.maxUsed, (used + q._size) / cap);
    const buy = q._side === "buy";
    this.history.push({ ledger: now, asset: s.asset, size: q._size, premium: buy ? Number(q.premium) : 0 });
    const id = `p${this.open.length}`;
    this.open.push({ id, instrument: buy ? "Put" : "CoveredCall", asset: s.asset, expiry: s.expiry, size: q._size, takerSide: buy ? "buy" : "sell", strike: s.strike, openTx: `tx${id}` });
    return { hash: `tx${id}`, status: "SUCCESS", via: "channels" };
  }
}

// the shared demo account's policies (agent /policies, 2026-12-22)
const POLICIES: Policy[] = [
  { strategy: "protective_put", asset: "XLM", size: 1500, putStrikePct: 0.9, callStrikePct: null, start: START, end: START + 40 * DAY, maxPremiumPerWeek: 1.77, sentence: "protect 1500 of my XLM" },
  { strategy: "protective_put", asset: "XLM", size: 1250, putStrikePct: 0.9, callStrikePct: null, start: START, end: START + 70 * DAY, maxPremiumPerWeek: 1.42, sentence: "protect half my XLM until March" },
  { strategy: "covered_call_weekly", asset: "XLM", size: 1000, putStrikePct: null, callStrikePct: 1.05, start: START, end: START + 40 * DAY, maxPremiumPerWeek: 1.13, sentence: "covered call every week" },
  { strategy: "protective_put", asset: "BTC", size: 0.002, putStrikePct: 0.9, callStrikePct: null, start: START, end: START + 40 * DAY, maxPremiumPerWeek: 1, sentence: "hedge 0.002 BTC" },
];

const END = Date.UTC(2027, 1, 28, 23, 59) / 1000;
async function simulate(caps: ReturnType<typeof ruleCaps>, weeks?: number) {
  backoff.clear();
  const chain = new SimChain({
    allowedTrades: 1 | 8, assets: caps.assets.map((a) => ({ asset: a.asset, maxSizePerFill: a.maxSizePerFill, maxSizePerPeriod: a.maxSizePerPeriod })),
    maxPremiumPerFill: 20, maxPremiumPerPeriod: caps.maxPremiumPerPeriod, periodLedgers: PERIOD_LEDGERS, maxExpiry: START + 80 * DAY,
  });
  const store = await Store.open(mkdtempSync(join(tmpdir(), "rolls-")));
  const recs = POLICIES.map((p) => store.update(store.create({ account: "CACCOUNT", rules: { market: 1, usdc: 2, xlm: 3 }, sentence: p.sentence, message: "", model: "test", draft: {} as any, policy: p }).id, { status: "active" }));
  const covered = POLICIES.map(() => 0);
  const active = POLICIES.map(() => 0);
  let steps = 0;
  const until = weeks ? START + weeks * 7 * DAY : END; // default: every day through 2027-02-28
  for (; chain.t < until; chain.t += STEP, steps++) {
    // a policy is "covered" when its own fills give it full size at this instant
    for (const r of recs) await runPolicy(chain, store, r);
    POLICIES.forEach((p, i) => {
      // coverage counts while the policy runs and something can still be listed (its last day may end on an expiry)
      if (chain.t >= Math.min(p.end, LIST_UNTIL) - DAY) return;
      active[i]++;
      const mine = chain.open.filter((o) => o.asset === p.asset && o.expiry > chain.t && (p.strategy === "covered_call_weekly" ? o.instrument === "CoveredCall" : o.instrument === "Put"));
      if (mine.reduce((a, o) => a + o.size, 0) >= (p.strategy === "covered_call_weekly" ? p.size : POLICIES.filter((q) => q.asset === p.asset && q.strategy === "protective_put" && chain.t < q.end - DAY).reduce((a, q) => a + q.size, 0)) - 1e-9) covered[i]++;
    });
  }
  const fills = recs.map((r) => store.decisions(r.id, 100_000).filter((d) => d.kind === "fill"));
  return { chain, store, recs, fills, coverage: covered.map((c, i) => c / Math.max(1, active[i])) };
}

test("rolls from 2026-12-23 through 2027-02-28 (> 4 weeks) on one account: caps sized from all policies, no #12, continuous protection", async () => {
  const caps = ruleCaps(POLICIES);
  // XLM: (1500 + 1250 + 1000) x 2 rolls + 1500 headroom
  assert.deepEqual(caps.assets.find((a) => a.asset === "XLM"), { asset: "XLM", maxSizePerFill: 1500, maxSizePerPeriod: 9000 });
  const { chain, fills, coverage } = await simulate(caps);
  assert.equal(chain.rejections, 0, "never rejected on-chain");
  assert.ok(chain.maxUsed <= 1);
  // every put roll is at least ROLL_MIN_TENOR long, so a policy has at most 2 fills in any 7-day window
  for (const [i, f] of fills.entries()) {
    // (the last roll before a policy's end, or before the last listable expiry, can be shorter: nothing longer is allowed)
    for (const d of f) if (d.ts + ROLL_MIN_TENOR + DAY < Math.min(POLICIES[i].end, LIST_UNTIL)) assert.ok(d.chosen!.expiry - d.ts >= ROLL_MIN_TENOR - 1, `tenor ${(d.chosen!.expiry - d.ts) / DAY} d`);
    for (const d of f) assert.ok(f.filter((x) => x.ts > d.ts - 7 * DAY && x.ts <= d.ts).length <= 2, f.map((x) => `${new Date(x.ts * 1000).toISOString().slice(5, 16)} ${x.leg!.size}`).join(" | "));
  }
  // a roll every 3.5-5 days over each policy's life (~9-12 in 40 days), and protection is in place except for the minutes between an expiry and the roll
  for (const [i, f] of fills.entries()) {
    const days = (Math.min(POLICIES[i].end, END) - START) / DAY;
    assert.ok(f.length >= Math.floor(days / 5) && f.length <= Math.ceil(days / 3.5) + 2, `policy ${i}: ${f.length} fills in ${days} days`);
  }
  for (const [i, c] of coverage.entries()) assert.ok(c > 0.97, `policy ${i} covered ${(c * 100).toFixed(1)} % of the time`);
});

test("with the old 5,000 XLM cap the agent waits for the window instead of retrying every cycle", async () => {
  const caps = ruleCaps(POLICIES);
  caps.assets = caps.assets.map((a) => (a.asset === "XLM" ? { ...a, maxSizePerPeriod: 5000 } : a));
  const { chain, store, recs } = await simulate(caps, 2);
  assert.equal(chain.rejections, 0, "the budget is read from chain before filling");
  const waits = recs.flatMap((r) => store.decisions(r.id, 100_000)).filter((d) => d.kind === "skip" && /waiting for the on-chain period budget/.test(d.reason));
  assert.ok(waits.length > 0);
  assert.match(waits[0].reason, /next try 20\d\d-/);
});

test("a resized rule applies on the next cycle (waits are re-read from chain, not remembered)", async () => {
  const caps = ruleCaps(POLICIES);
  caps.assets = caps.assets.map((a) => (a.asset === "XLM" ? { ...a, maxSizePerPeriod: 5000 } : a));
  const { chain, store, recs } = await simulate(caps, 1);
  const before = chain.open.length;
  // the owner reinstalls the rule with the sized cap: history starts empty
  chain.limits.assets.find((a) => a.asset === "XLM")!.maxSizePerPeriod = ruleCaps(POLICIES).assets.find((a) => a.asset === "XLM")!.maxSizePerPeriod;
  chain.history = [];
  for (const r of recs) await runPolicy(chain, store, r);
  assert.ok(chain.open.slice(before).some((o) => o.instrument === "Put" && o.asset === "XLM"), "XLM puts fill right after the resize");
});


test("a policy knows its own trades however long its log is: no second call while the first is open (live bug of 2026-12-28)", async () => {
  // The live agent runs every 5 minutes and logs "still open" each time. It looked for its own fills in its last 1,000
  // log lines only, so after 3.5 days it forgot the call it had sold and sold another on the same expiry.
  const caps = ruleCaps(POLICIES);
  const i = POLICIES.findIndex((p) => p.strategy === "covered_call_weekly");
  const chain = new SimChain({
    allowedTrades: 1 | 8, assets: caps.assets.map((a) => ({ asset: a.asset, maxSizePerFill: a.maxSizePerFill, maxSizePerPeriod: a.maxSizePerPeriod })),
    maxPremiumPerFill: 20, maxPremiumPerPeriod: caps.maxPremiumPerPeriod, periodLedgers: PERIOD_LEDGERS, maxExpiry: START + 80 * DAY,
  });
  const dir = mkdtempSync(join(tmpdir(), "rolls-"));
  const store = await Store.open(dir);
  const rec = store.update(store.create({ account: "CACCOUNT", rules: { market: 1, usdc: 2, xlm: 3 }, sentence: "", message: "", model: "test", draft: {} as any, policy: POLICIES[i] }).id, { status: "active" });
  await runPolicy(chain, store, rec);
  const [first] = store.fills(rec.id);
  assert.ok(first, "a call was sold");
  for (let n = 0; n < 5_000; n++) store.log({ ts: chain.t, policy: rec.id, kind: "skip", reason: "calls: covered call still open" });
  await runPolicy(chain, store, rec);
  assert.equal(store.fills(rec.id).length, 1, "one call at a time");
  assert.ok(store.decisions(rec.id, 1_000_000).length <= 2 * ROUTINE_KEPT + 10, "the log held in memory does not grow for ever");
  // and after a restart
  await store.flush();
  const again = await Store.open(dir);
  await runPolicy(chain, again, again.get(rec.id)!);
  assert.equal(again.fills(rec.id).length, 1, "nor after a restart");
});

test("a policy signed while a cycle runs is served right after it, not five minutes later", async () => {
  const release: (() => void)[] = [];
  let cycles = 0;
  const failures: unknown[] = [];
  const tick = oneAtATime(async () => {
    cycles++;
    await new Promise<void>((r) => release.push(r));
    if (cycles === 2) throw new Error("RPC down");
  }, (e) => failures.push(e));
  const turn = () => new Promise((r) => setImmediate(r));
  const first = tick();
  void tick();
  void tick();
  assert.equal(cycles, 1, "never two at once");
  release.shift()!();
  await turn();
  assert.equal(cycles, 2, "one more for everything asked meanwhile");
  release.shift()!();
  await first;
  assert.equal(failures.length, 1, "a failed cycle is reported");
  void tick();
  assert.equal(cycles, 3, "and does not stop the next ones");
  release.shift()!();
});

test("an unsigned draft is forgotten after a day; what was signed stays", async () => {
  const store = await Store.open(mkdtempSync(join(tmpdir(), "drafts-")));
  const draft = () => store.create({ account: "C", rules: { market: -1, usdc: -1, xlm: -1 }, sentence: "", message: "", model: "", draft: {} as any, policy: POLICIES[0] });
  const [old, signed] = [draft(), draft()];
  store.update(signed.id, { status: "active", created_at: "2026-12-01T00:00:00.000Z" });
  store.update(old.id, { created_at: "2026-12-01T00:00:00.000Z" });
  const recent = draft();
  assert.equal(store.get(old.id), undefined);
  assert.ok(store.get(signed.id) && store.get(recent.id));
});
