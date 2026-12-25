import assert from "node:assert/strict";
import { test } from "node:test";
import { affordable, answerText, onCapital, packOf, toDeposit, trades, type Rules } from "../src/maker.ts";

const rules: Rules = {
  assets: ["XLM"],
  instruments: ["Put"],
  sides: ["sell"],
  vol_markup_pct: 25,
  half_spread_pct: 10,
  max_quote_usdc: 50,
  max_in_use_usdc: 200,
  max_tenor_days: 7,
  paused: false,
};

test("deposit: capital and bond, once", () => {
  assert.equal(toDeposit(200, { vault_usdc: "0.0000000", bond_usdc: "0.0000000" }), 300);
  // the deposit went through and the rules were refused: trying again asks for nothing more
  assert.equal(toDeposit(200, { vault_usdc: "300.0000000", bond_usdc: "0.0000000" }), 0);
  assert.equal(toDeposit(200, { vault_usdc: "120.5000000", bond_usdc: "0" }), 179.5);
  // already a maker: new rules never move money
  assert.equal(toDeposit(500, { vault_usdc: "10", bond_usdc: "100" }), 0);
});

test("on less money, a quote never uses more than there is", () => {
  assert.equal(affordable(100, { vault_usdc: "0" }), 0);
  assert.equal(affordable(140.9, { vault_usdc: "20" }), 60);
  assert.deepEqual(onCapital(rules, 30), { ...rules, max_quote_usdc: 30, max_in_use_usdc: 30 });
  assert.deepEqual(onCapital(rules, 500), rules);
});

test("words and prices", () => {
  assert.equal(trades(rules), "Sells XLM puts");
  assert.equal(
    trades({ ...rules, assets: ["BTC", "XLM"], sides: ["buy", "sell"], instruments: ["Put", "CallSpread"] }),
    "Sells and buys BTC and XLM puts and call spreads",
  );
  const s = packOf({ asset: "XLM", instrument: "Put", side: "sell", strikes: ["0.1150000"], expiry: 1798358400, your_price: "0.0023943", reference_price: "0.0015662" }); // prettier-ignore
  assert.deepEqual([s.what, s.yours, s.reference], ["1,000 XLM put, 0.115", "2.39", "1.57"]);
  const q = { at: 0, instrument: { type: "Put" }, side: "buy", size: "100" };
  assert.equal(answerText({ ...q, premium: "0.0143" }), "0.014 USDC");
  assert.equal(answerText({ ...q, refused: "max_quote" }), "Too big for one quote");
  assert.equal(answerText({ ...q, refused: "something_new" }), "No price");
});
