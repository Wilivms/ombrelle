import assert from "node:assert/strict";
import { test } from "node:test";
import { coverPut, coverSize, health, liquidationPrice, typedLoan, type Loan } from "../src/loan.ts";
import type { Series } from "../src/options.ts";

const rand = (lo: number, hi: number) => lo + Math.random() * (hi - lo);
const randomLoan = (): Loan => {
  const [xlm, weight] = [rand(100, 1e6), rand(0.3, 0.9)];
  const debt = xlm * weight * rand(0.02, 0.11);
  return { xlm, weight, debt, other: debt * rand(0, 0.6) };
};
const put = (id: number, strike: number, ask: number): Series => ({
  id,
  asset: "XLM",
  kind: "put",
  strike,
  expiry: 1000,
  delta: 0,
  vol: 1,
  quotes: [{ bid: 0, ask }],
});

test("the loan is exactly at its limit at the liquidation price", () => {
  for (let i = 0; i < 500; i++) {
    const l = randomLoan();
    const at = liquidationPrice(l)!;
    assert.ok(Math.abs(health(l, at) - 1) < 1e-9);
    assert.ok(health(l, at * 0.99) < 1 && health(l, at * 1.01) > 1);
  }
});

test("with the put's payout the loan is healthy at every price, and a smaller put isn't enough", () => {
  for (let i = 0; i < 2000; i++) {
    const l = randomLoan();
    const strike = liquidationPrice(l)! * rand(1, 1.6);
    const size = coverSize(l, strike);
    const after = (at: number, n: number) => health(l, at, n * Math.max(0, strike - at));
    for (const at of [0, 1e-6, rand(0, strike), strike, rand(strike, 1)]) assert.ok(after(at, size) >= 1 - 1e-9, `at ${at}`);
    assert.ok(after(0, size * 0.99) < 1);
  }
});

test("a fall of XLM alone can't liquidate a loan that other collateral covers", () => {
  assert.equal(liquidationPrice({ xlm: 100, weight: 0.75, debt: 10, other: 11 }), null);
  assert.equal(coverPut([put(1, 0.1, 0.001)], 1000, { xlm: 100, weight: 0.75, debt: 10, other: 11 }), null);
});

test("the put chosen is the cheapest one that starts paying before the liquidation", () => {
  const l = typedLoan(10_000, 500); // liquidated at 500 / 0.95 / 7,500 = 0.0702
  assert.ok(Math.abs(liquidationPrice(l)! - 0.0702) < 1e-4);
  const chain = [put(1, 0.065, 0.0001), put(2, 0.08, 0.001), put(3, 0.09, 0.004)];
  const best = coverPut(chain, 1000, l)!;
  assert.equal(best.put.id, 2); // 0.065 is cheaper but pays only once the loan is already lost
  assert.equal(best.size, Math.ceil(500 / 0.95 / 0.08));
  assert.equal(coverPut(chain, 2000, l), null);
});
