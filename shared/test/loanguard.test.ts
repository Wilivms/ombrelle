import assert from "node:assert/strict";
import { test } from "node:test";
import { poolLoan, type Call } from "../src/blendpool.ts";
import { coverSize, GUARD, guardPut, guardStep, health, leastPremium, liquidationPrice, sizeToSell, usdcToReach, type GuardView, type Loan } from "../src/loanguard.ts";

const rand = (lo: number, hi: number) => lo + Math.random() * (hi - lo);
const FACTOR = 0.95;
const loan = (xlm = 1000, usdc = 60): Loan => ({ xlm, weight: 0.75, debt: usdc / FACTOR, other: 0 });
const repaid = (l: Loan, usdc: number): Loan => ({ ...l, debt: l.debt - usdc / FACTOR });

test("repaying what usdcToReach says brings the loan exactly to the target", () => {
  for (let i = 0; i < 2000; i++) {
    const l = loan(rand(10, 1e6), 0);
    l.debt = l.xlm * rand(0.01, 0.2);
    l.other = l.debt * rand(0, 0.5);
    const price = rand(0.02, 0.3);
    const usdc = usdcToReach(l, price, GUARD.target, FACTOR);
    if (usdc === 0) assert.ok(health(l, price) >= GUARD.target - 1e-9);
    else assert.ok(Math.abs(health(repaid(l, usdc), price) - GUARD.target) < 1e-9);
  }
});

test("the guard's put starts paying well before the liquidation, and pays enough at expiry whatever the price", () => {
  for (let i = 0; i < 2000; i++) {
    const l = loan(rand(100, 1e5), rand(5, 5000));
    const at = liquidationPrice(l)!;
    const puts = Array.from({ length: 40 }, (_, n) => ({ strike: at * (0.7 + n * 0.03) }));
    const c = guardPut(puts, l, (p) => p.strike ** 2)!;
    assert.ok(c.put.strike >= at * 1.1 - 1e-9);
    assert.ok(c.size >= GUARD.size * coverSize(l, c.put.strike) && c.size >= GUARD.minSize);
    for (const s of [0, rand(0, at), at, c.put.strike]) assert.ok(health(l, s, c.size * (c.put.strike - s)) >= 1 - 1e-9);
    assert.equal(c.cost, Math.min(...puts.filter((p) => p.strike >= at * 1.1 - 1e-9).map((p) => Math.max(10, Math.ceil(1.5 * coverSize(l, p.strike))) * p.strike ** 2)));
  }
  assert.equal(guardPut([{ strike: 1 }], { ...loan(), other: 1e9 }, () => 1), null); // XLM can't liquidate it
  assert.equal(guardPut([{ strike: 1 }], loan(), () => null), null); // nobody prices it
});

test("a sale leaves nothing too small to trade behind, and never exceeds what there is", () => {
  for (let i = 0; i < 3000; i++) {
    const have = rand(GUARD.minSize, 3000), n = sizeToSell(rand(0, 40), rand(0.001, 0.05), have);
    assert.ok(n > 0 && n <= have);
    assert.ok(n === have || have - n >= GUARD.minSize);
  }
  assert.ok(Math.abs(sizeToSell(1, 0.01, 1000) - 101) < 1e-3);
  assert.equal(sizeToSell(0.001, 0.01, 1000), 10);
  assert.ok(Math.abs(leastPremium(0.1, 0.09, 1000) - 8) < 1e-9);
  assert.equal(leastPremium(0.1, 0.12, 1000), 0);
});

const view = (v: Partial<GuardView> = {}): GuardView => ({
  now: 1000, expiry: 100_000, loan: loan(), owed: 60, factor: FACTOR, price: 0.12, liquidating: false, held: 700, sellable: 700, available: 0, balance: 5, settled: false, ...v,
});
const LIQ = liquidationPrice(loan())!; // 0.0842

test("one step at a time: sell when in danger, repay with what came in, wait otherwise", () => {
  assert.equal(guardStep(view()).do, "wait");
  assert.equal(guardStep(view({ price: LIQ * 1.0101 })).do, "wait");
  const s = guardStep(view({ price: LIQ * 1.0099 }));
  assert.ok(s.do === "sell" && Math.abs(s.usdc - usdcToReach(loan(), LIQ * 1.0099, GUARD.target, FACTOR)) < 1e-9);
  // what the put earned goes to the loan even if the price came back
  assert.deepEqual({ ...guardStep(view({ available: 3 })), why: "" }, { do: "repay", usdc: 3, close: false, why: "" });
  // never more than is owed, nor than is on the account
  assert.equal((guardStep(view({ available: 90, balance: 80 })) as any).usdc, 60);
  assert.equal((guardStep(view({ available: 90, balance: 2 })) as any).usdc, 2);
  assert.equal(guardStep(view({ loan: null, owed: 0 })).do, "end");
  for (const sellable of [0, 1e-9, 9.99]) assert.equal(guardStep(view({ price: LIQ, sellable })).do, "wait");
  assert.equal(guardStep(view({ price: LIQ, now: 99_950 })).do, "wait"); // the market takes no trade in the last minute
});

test("a liquidation in progress: repay only when that closes it", () => {
  const price = LIQ * 0.99;
  const need = usdcToReach(loan(), price, 1.0002, FACTOR);
  const enough = guardStep(view({ price, liquidating: true, available: need * 1.01 }));
  assert.ok(enough.do === "repay" && enough.close);
  assert.equal(guardStep(view({ price, liquidating: true, available: need * 0.5 })).do, "sell"); // Blend would refuse the repayment: sell more first
  // healthy again by price alone: Blend still blocks the loan until someone closes the auction
  assert.equal(guardStep(view({ price: LIQ * 1.2, liquidating: true })).do, "sell");
});

test("at expiry: wait for the settlement, then for the payout, then repay, then stop", () => {
  const after = { now: 100_001, price: LIQ * 0.9 };
  assert.equal(guardStep(view(after)).do, "wait");
  assert.equal(guardStep(view({ ...after, settled: true, available: 12 })).do, "wait"); // counted by the contract, not on the account yet
  assert.deepEqual({ ...guardStep(view({ ...after, settled: true, available: 12, held: 0, balance: 17 })), why: "" }, { do: "repay", usdc: 12, close: false, why: "" });
  assert.equal(guardStep(view({ ...after, settled: true, held: 0 })).do, "end");
});

test("a loan is read from Blend's own numbers", async () => {
  const [XLM, USDC] = ["XLM", "USDC"];
  const answers: Record<string, any> = {
    get_positions: { liabilities: { 0: 60_0000000n }, collateral: { 1: 900_0000000n } }, get_config: { oracle: "O" }, get_reserve_list: [USDC, XLM], decimals: 14,
  };
  const reserves: Record<string, any> = {
    XLM: { config: { decimals: 7, c_factor: 7_500_000, l_factor: 7_500_000 }, data: { b_rate: 1_100_000_000_000n, d_rate: 1n } },
    USDC: { config: { decimals: 7, c_factor: 9_500_000, l_factor: 9_500_000 }, data: { b_rate: 1n, d_rate: 1_050_000_000_000n } },
  };
  const call: Call = async (_c, fn, arg: any) =>
    fn === "get_reserve" ? reserves[arg.address] : fn === "lastprice" ? { price: arg.asset === XLM ? 12_000_000_000_000n : 100_000_000_000_000n } : answers[fn];
  const l = (await poolLoan(call, "P", "A", XLM))!;
  assert.ok(Math.abs(l.xlm - 990) < 1e-6 && Math.abs(l.weight - 0.75) < 1e-12 && Math.abs(l.price - 0.12) < 1e-12);
  assert.ok(Math.abs(l.debts[0].amount - 63) < 1e-6 && l.debts[0].factor === 0.95 && Math.abs(l.debt - 63 / 0.95) < 1e-6);
  answers.get_positions = { liabilities: {}, collateral: { 1: 1n } };
  assert.equal(await poolLoan(call, "P", "A", XLM), null);
});
