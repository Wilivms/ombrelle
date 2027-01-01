// The loan guard against a small world that follows the contracts' rules: Blend's (health, auctions), the market's
// (fills, settlement) and loan_guard's (what may be sold and repaid). A step the contract would refuse throws here too.
import assert from "node:assert/strict";
import { test } from "node:test";
import { handle, HttpError, type Ctx } from "../src/api.ts";
import { GuardError, GUARD_LIMITS, LoanGuards, type GuardBook, type GuardRecord, type LoanChain } from "../src/loans.ts";
import { GUARD, health, leastPremium, liquidationPrice } from "../../shared/src/loanguard.ts";

const DAY = 86_400;
const T0 = Date.UTC(2026, 11, 26, 14) / 1000;
const expiryAfter = (t: number, days: number) => Math.ceil((t + days * DAY - 8 * 3600) / DAY) * DAY + 8 * 3600;

class World implements LoanChain {
  t = T0;
  price = 0.116;
  xlm = 1000;
  owed = 60;
  usdc = 4;
  liquidating = false;
  settledPrice: number | null = null;
  removed = false;
  makers = true;
  relay = true;
  reads = 0;
  log: string[] = [];
  bidOver = 1.1; // what makers pay, over the intrinsic value
  put: { strike: number; size: number; expiry: number };
  held: number;
  sold = 0;
  earned = 0;
  repaid = 0;
  trigger: number;
  constructor(o: Partial<{ t: number; days: number; strikeOver: number }> = {}) {
    this.t = o.t ?? T0;
    const l = this.asLoan();
    const at = liquidationPrice(l)!;
    const strike = at * (1 + (o.strikeOver ?? GUARD.strikeOver));
    this.put = { strike, size: Math.ceil((GUARD.size * l.debt) / strike), expiry: expiryAfter(this.t, o.days ?? 14) };
    this.held = this.put.size;
    this.trigger = at * GUARD.signedTrigger;
  }
  asLoan = () => ({ pool: "P", owed: this.owed, price: this.price, xlm: this.xlm, weight: 0.75, debt: this.owed / 0.95, other: 0, debts: [{ asset: "USDC", amount: this.owed, factor: 0.95 }] });
  health = () => health(this.asLoan(), this.price);
  now = () => this.t;
  payout = () => (this.settledPrice === null ? 0 : Math.max(0, this.put.strike - this.settledPrice) * (this.put.size - this.sold));
  async guardRule() {
    this.reads++;
    if (this.removed) return "absent" as const;
    return { series: 7, strike: this.put.strike, expiry: this.put.expiry, maxSize: this.put.size, trigger: this.trigger, sold: this.sold, earned: this.earned, repaid: this.repaid, available: this.earned + this.payout() - this.repaid };
  }
  guardProblem = async (_a: string, rule: number) => (rule === 1 ? null : "this rule is not a loan guard");
  loan = async () => (this.owed > 0 ? { ...this.asLoan(), liquidating: this.liquidating } : null);
  holdings = async () => ({ held: this.held, usdc: this.usdc });
  poolPrice = async () => this.price;
  settled = async () => this.settledPrice;
  async quote(req: any): Promise<any> {
    const size = Number(req.size);
    if (!this.makers) return { quotes: [], winner: null, dropped: [], why: "" };
    const premium = (Math.max(0, this.put.strike - this.price) * this.bidOver + 0.0002) * size;
    return { quotes: [], dropped: [], why: "", winner: { premium: premium.toFixed(7), makerName: "Mistral", size } };
  }
  async sellCover(_a: string, _r: number, q: any) {
    if (!this.relay) throw new Error("relay down");
    assert.ok(this.price <= this.trigger, "PriceAboveTrigger");
    assert.ok(q.size <= this.put.size - this.sold + 1e-9 && q.size <= this.held + 1e-9 && q.size >= 10, `size ${q.size}`);
    assert.ok(Number(q.premium) >= leastPremium(this.put.strike, this.price, q.size) - 1e-6, "PremiumTooLow");
    this.sold += q.size; this.held -= q.size; this.earned += Number(q.premium); this.usdc += Number(q.premium);
    this.log.push("sell");
    return { hash: `s${this.log.length}`, via: "x" };
  }
  failRepay = false;
  async repayLoan(_a: string, _r: number, usdc: number, close: boolean) {
    if (!this.relay || this.failRepay) throw new Error("relay down");
    assert.ok(usdc <= this.earned + this.payout() - this.repaid + 1e-6, "MoreThanEarned");
    assert.ok(usdc <= this.usdc + 1e-9, "balance");
    const paid = Math.min(usdc, this.owed);
    if (this.liquidating) {
      assert.ok(close, "AuctionInProgress");
      assert.ok(health({ ...this.asLoan(), debt: (this.owed - paid) / 0.95 }, this.price) >= 1.00001, "InvalidHf");
      this.liquidating = false;
    } else assert.ok(!close, "no auction to delete");
    this.owed = this.owed - paid < 1e-6 ? 0 : this.owed - paid;
    this.usdc -= paid; this.repaid += usdc;
    this.log.push(close ? "repay+close" : "repay");
    return { hash: `r${this.log.length}`, via: "x" };
  }
  /** 08:00 UTC: the market settles, the keeper pays the holder */
  settle(price: number) {
    this.t = this.put.expiry + 300;
    this.price = this.settledPrice = price;
    this.usdc += Math.max(0, this.put.strike - price) * this.held;
    this.held = 0;
  }
}
const memory = (): GuardBook & { saved: GuardRecord[] } => ({ saved: [], load: async function () { return structuredClone(this.saved); }, save: async function (x) { this.saved = x; } });
const start = async (w = new World(), book = memory()) => {
  const guards = await LoanGuards.open(w, book);
  return { w, book, guards, g: await guards.add("CA", 1) };
};
const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);

test("a slow fall: small sales keep the loan above its limit, and never use the user's own money", async () => {
  const { w, guards, g } = await start();
  const own = w.usdc;
  for (; w.price > 0.075; w.price *= 0.997) {
    w.t += 300;
    await guards.pass();
    assert.ok(w.health() > GUARD.trigger - 0.004, `health ${w.health()} at ${w.price}`);
    assert.ok(w.usdc >= own - 1e-6);
  }
  assert.ok(g.events.filter((e) => e.kind === "sold").length > 3);
  assert.ok(w.held > 0, "some cover is left for the rest of the fall");
  near(w.repaid, w.earned, 1e-5);
});

test("a crash through the limit in one step is caught, even with a liquidation already open", async () => {
  for (const open of [false, true]) {
    const { w, guards, g } = await start();
    w.price = liquidationPrice(w.asLoan())! * 0.93;
    w.liquidating = open;
    assert.ok(w.health() < 1);
    await guards.pass();
    assert.deepEqual(w.log, ["sell", open ? "repay+close" : "repay"]);
    assert.ok(w.health() >= GUARD.target - 1e-3, `${w.health()}`);
    assert.equal(w.liquidating, false);
    assert.equal(g.status, "active");
  }
});

test("a healthy loan: nothing is sold, and it costs one price a minute", async () => {
  const { w, guards, g } = await start();
  w.price = 0.13;
  await guards.pass();
  const reads = w.reads;
  for (let i = 0; i < 9; i++) ((w.t += 60), await guards.pass());
  assert.equal(w.reads, reads);
  near(g.health!, w.health());
  w.t += GUARD_LIMITS.fullReadEvery;
  await guards.pass();
  assert.equal(w.reads, reads + 1); // the owner may have borrowed more
  assert.deepEqual(w.log, []);
});

test("at expiry the payout repays the loan, whatever the price, and the guard ends", async () => {
  for (const price of [0.02, 0.06, 0.08]) {
    const { w, guards, g } = await start();
    w.t = w.put.expiry + 60;
    w.price = price;
    await guards.pass();
    assert.equal(g.status, "active"); // not settled yet
    w.settle(price);
    await guards.pass();
    assert.equal(w.log.at(-1), "repay");
    assert.ok(w.owed === 0 || w.health() >= 1);
    assert.equal(g.status, "ended");
    assert.ok(w.usdc >= 4 - 1e-6);
  }
  const { w, guards, g } = await start();
  w.settle(0.15);
  await guards.pass();
  assert.deepEqual([g.status, w.log.length], ["ended", 0]);
});

test("the owner sold the put himself: its payout is not counted, his money stays his", async () => {
  const { w, guards, g } = await start();
  w.held = 0;
  w.usdc = 50;
  w.t += 700;
  await guards.pass();
  w.settle(0.05);
  await guards.pass();
  assert.deepEqual([w.usdc, w.log.length, g.status], [50, 0, "ended"]);
});

test("a repayment that fails after a sale is done at the next pass, after a restart too", async () => {
  const { w, book, guards } = await start();
  w.price = liquidationPrice(w.asLoan())! * 1.005;
  w.failRepay = true;
  await guards.pass();
  assert.deepEqual(w.log, ["sell"]);
  w.failRepay = false;
  w.price *= 1.2; // even if the price came back
  const again = await LoanGuards.open(w, book);
  await again.pass();
  assert.deepEqual(w.log, ["sell", "repay"]);
  near(w.repaid, w.earned, 1e-6);
});

test("no maker, or a bid under the contract's least: nothing is sold, and it says so once", async () => {
  const { w, guards, g } = await start();
  w.price = liquidationPrice(w.asLoan())! * 0.99;
  w.makers = false;
  for (let i = 0; i < 5; i++) ((w.t += 60), await guards.pass());
  assert.equal(g.events.filter((e) => e.kind === "refused").length, 1);
  assert.match(g.saying, /no maker buys/);
  w.makers = true;
  w.bidOver = 0.5;
  await guards.pass();
  assert.match(g.saying, /least the contract accepts/);
  w.bidOver = 1;
  await guards.pass();
  assert.deepEqual(w.log, ["sell", "repay"]);
});

test("the owner takes the rule off: the guard stops for good; a chain that can't be read is not that", async () => {
  const { w, guards, g } = await start();
  const read = w.guardRule;
  w.guardRule = async () => { throw new Error("RPC 503"); };
  w.price = 0.08;
  await guards.pass();
  assert.equal(g.status, "active");
  w.guardRule = read;
  w.removed = true;
  await guards.pass();
  assert.equal(g.status, "cancelled");
  assert.deepEqual(w.log, []);
});

test("asked again about a guard its owner just stopped, the agent looks at once", async () => {
  const { w, guards, g } = await start();
  w.price = 0.13;
  w.removed = true;
  w.t += 60;
  await guards.pass(); // a loan far from its limit isn't read in full every minute
  assert.equal(g.status, "active");
  assert.equal((await guards.add("CA", 1)).status, "cancelled");
});

test("the loan is repaid by its owner: the guard ends and the put stays his", async () => {
  const { w, guards, g } = await start();
  w.owed = 0;
  w.t += 700;
  await guards.pass();
  assert.equal(g.status, "ended");
  assert.equal(w.held, w.put.size);
});

test("random paths: every sale and repayment is one the contract accepts, and the guard saves nearly all", async () => {
  let alone = 0, lost = 0, seed = 20261226;
  const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  const errors: string[] = [];
  for (let n = 0; n < 150; n++) {
    const w = new World();
    const { guards, g } = await start(w);
    const liq = liquidationPrice(w.asLoan())!;
    let bare = false;
    while (w.t < w.put.expiry - 3600) {
      w.t += 3600;
      w.price *= Math.exp((random() + random() + random() - 1.5) * 0.03);
      bare ||= w.price < liq;
      await guards.pass();
      if (w.owed && w.health() < 1) { lost++; break; }
    }
    alone += bare ? 1 : 0;
    errors.push(...g.events.filter((e) => e.kind === "error").map((e) => e.text)); // a step the contracts would refuse
  }
  assert.deepEqual(errors, []);
  assert.ok(alone > 20 && lost <= alone * 0.15, `${lost} of ${alone}`);
});

test("every day until two months after the hackathon: a guard opened that day works to its settlement", async () => {
  for (let d = 0; d < 65; d++) {
    const { w, guards, g } = await start(new World({ t: T0 + d * DAY, days: 7 }));
    w.t += DAY;
    w.price = liquidationPrice(w.asLoan())! * 1.004;
    await guards.pass();
    assert.deepEqual(w.log, ["sell", "repay"]);
    w.settle(w.price * 0.9);
    await guards.pass();
    assert.deepEqual([w.log.length, g.status], [3, "ended"]);
    assert.ok(w.health() >= 1);
  }
});

test("HTTP: a guard is two facts, checked on the chain; a false one is refused", async () => {
  const { w, guards } = await start();
  const ctx = { guards, chain: w, store: null } as unknown as Ctx;
  const post = (body: unknown) => handle(ctx, "POST", new URL("http://x/guards"), Object.assign((async function* () { yield JSON.stringify(body); })(), { headers: {} }) as any);
  assert.equal(((await post({ account: "CA", rule: 1 })).body as any).id, "CA:1"); // known: the same one, not a second
  assert.equal(guards.list().length, 1);
  await assert.rejects(post({ account: "CA", rule: 2 }), (e: any) => e instanceof HttpError && e.status === 409);
  await assert.rejects(post({ account: 5, rule: 1 }), (e: any) => e instanceof HttpError && e.status === 400);
  const list: any = (await handle(ctx, "GET", new URL("http://x/guards?account=CB"), { headers: {} } as any)).body;
  assert.deepEqual(list.guards, []);
  await assert.rejects(guards.add("CA", 3), GuardError);
});

test("the minute's pass and the owner opening the page, together: one sale, not two", async () => {
  const sold: number[] = [];
  for (const together of [false, true]) {
    const { w, guards } = await start();
    const quote = w.quote.bind(w);
    w.quote = async (req: any) => (await new Promise((r) => setTimeout(r, 5)), quote(req)); // both are under way at once
    w.price = liquidationPrice(w.asLoan())! * 1.01;
    w.t += 60;
    await Promise.all(together ? [guards.pass(), guards.add("CA", 1)] : [guards.pass()]);
    sold.push(w.sold);
  }
  assert.ok(sold[0] > 0);
  near(sold[1], sold[0]);
});
