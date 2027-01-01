import assert from "node:assert/strict";
import { test } from "node:test";
import { signed, strike, timeLeft, usd } from "../src/format.ts";
import {
  bestPrice,
  closeValue,
  defaultStrike,
  expiries,
  payoffAt,
  profit,
  readOffers,
  readPositions,
  MIN_SIZE,
  readSize,
  readSurfaces,
  offered,
  withBudget,
  result,
  soldBack,
  strikesFor,
  spreadAsk,
  hasRoom,
  unitPrices,
  farLeg,
  contractLegs,
  type AccountRows,
  type Position,
  type Series,
  spread,
} from "../src/options.ts";

const DAY = 86_400;
const T0 = Date.UTC(2026, 11, 22, 17) / 1000;
let id = 0;
const listed = (kind: "put" | "call", k: number, expiry: number, quotes: [number, number][]): Series => ({
  id: ++id,
  asset: "XLM",
  kind,
  strike: k,
  expiry,
  delta: 0,
  vol: 1,
  quotes: quotes.map(([bid, ask]) => ({ bid, ask })),
});
const E = T0 + 3 * DAY;
const PUTS = [0.095, 0.1, 0.105, 0.11].map((k, i) =>
  listed("put", k, E, [
    [0.001 * i, 0.0011 * (i + 1)],
    [0.0012 * i, 0.001 * (i + 1)],
    [0, 0],
  ]),
);
const CALLS = [0.105, 0.11, 0.115, 0.12].map((k, i) =>
  listed("call", k, E, [
    [0.004 - 0.001 * i, 0.0045 - 0.001 * i],
    [0.0041 - 0.001 * i, 0.0044 - 0.001 * i],
    [0, 0],
  ]),
);

test("best price: a maker with no room left is passed over, unless nobody has room", () => {
  const put = listed("put", 0.11, E, [
    [0.001, 0.0011],
    [0.001, 0.0009],
    [0, 0],
  ]);
  put.quotes[1].askSize = 500; // the cheapest is nearly full
  assert.equal(bestPrice([], put, "protect", 500)!.index, 1);
  assert.equal(bestPrice([], put, "protect", 1000)!.index, 0);
  put.quotes[0].askSize = 0;
  assert.equal(bestPrice([], put, "protect", 1000)!.index, 1); // too large for everyone: still a price to start from
});

test("a maker short of XLM for a covered call still has room for a call spread", () => {
  const calls = CALLS.map((s) => ({ ...s, quotes: s.quotes.map((q) => ({ ...q, askSize: 500, bidSize: 5000 })) }));
  assert.equal(hasRoom(calls, calls[0], "bet", 0, 1000), true);
  assert.equal(hasRoom(calls, calls[0], "bet", 0, 6000), false); // the far leg it would have to hold
});

test("a spread's price carries one margin, not the sum of its legs' (prices read live on 26 December 2026)", () => {
  const own = { bid: 0.0062035, mid: 0.0065303, ask: 0.0068566 };
  const far = { bid: 0.0012321, mid: 0.0013322, ask: 0.0014322 };
  const price = spreadAsk(own, far, 0.01);
  assert.ok(price > own.mid - far.mid && price < own.ask - far.bid);
  assert.ok(Math.abs(price / (own.mid - far.mid) - 1.05) < 0.001); // this maker's margin is 5 % of the value
  assert.equal(spreadAsk(own, far, 0.004), 0.004); // never more than it can pay
  assert.equal(spreadAsk({ bid: 1, ask: 3 }, { bid: 0.5, ask: 1 }, 9), 2.5); // a maker that doesn't publish its value
});

test("best price: lowest ask to buy, highest bid to sell, makers without a price are skipped", () => {
  assert.deepEqual(bestPrice(PUTS, PUTS[1], "protect"), { index: 1, price: 0.002 });
  assert.equal(bestPrice(CALLS, CALLS[0], "earn")!.index, 1);
  assert.equal(unitPrices(PUTS, PUTS[0], "protect")[2], null);
});

test("a call spread takes the leg two strikes up, whatever strike the ticket shows", () => {
  assert.equal(farLeg(CALLS, 0.105, "bet")!.strike, 0.115);
  assert.equal(farLeg(CALLS, 0.12, "bet"), undefined);
  assert.equal(bestPrice(CALLS, CALLS[3], "bet"), null);
  // each maker's own ask minus its own bid
  assert.ok(Math.abs(unitPrices(CALLS, CALLS[0], "bet")[1]! - (0.0044 - 0.0021)) < 1e-12);
});

test("opening strikes: 5 % under for a floor, 5 % over for income, at the money for a bet", () => {
  assert.equal(defaultStrike(PUTS, "protect", 0.1105), 0.105);
  assert.equal(defaultStrike(CALLS, "earn", 0.1105), 0.115);
  assert.equal(defaultStrike(CALLS, "bet", 0.1105), 0.11);
});

test("profit at expiry: a floor caps the loss, a covered call caps the gain, a spread caps both", () => {
  const o = { size: 1000, spot: 0.11, strike: 0.105, unit: 0.001 };
  assert.ok(Math.abs(profit("protect", 0.05, o) - profit("protect", 0.09, o)) < 1e-9);
  assert.ok(Math.abs(profit("protect", 0.05, o) + 6) < 1e-9);
  assert.equal(profit("earn", 0.2, o), profit("earn", 0.15, o));
  const spread = { ...o, far: 0.115 };
  assert.ok(Math.abs(profit("bet", 0.05, spread) + 1) < 1e-9);
  assert.ok(Math.abs(profit("bet", 0.5, spread) - 9) < 1e-9);
});

const leg = (s: Series) => ({ id: s.id, strike: String(s.strike) });
const fill = (over: object) => ({
  id: "1",
  instrument: "Put",
  asset: "XLM",
  legs: [leg(PUTS[1])],
  expiry: E,
  size: "1000.0000000",
  premium: "2.0000000",
  taker: "ME",
  maker: "GM",
  status: "tokenized",
  collateral: "100",
  open_tx: "aa",
  ...over,
});
const rows = (over: Partial<AccountRows>): AccountRows => ({
  positions: [],
  tokens: [],
  redemptions: [],
  exits: [],
  fixings: new Map(),
  ...over,
});
const read = (r: Partial<AccountRows>) => readPositions("ME", rows(r), () => "Mistral");
const KEY = `Put:${PUTS[1].id}`;

test("positions: held as tokens, sold back, settled; other accounts' fills are not ours", () => {
  const positions = [fill({}), fill({ id: "2", taker: "OTHER" })];
  const [held] = read({ positions, tokens: [{ instrument_key: KEY, balance: { long: "1000", short: "0" } }] });
  assert.deepEqual([held.open, held.tradable, held.size, held.maker], [true, true, 1000, "Mistral"]);

  const exits = [{ taker: "ME", instrument_key: KEY, size: "400", premium: "0.6", tx_hash: "sale" }];
  const [rest, sold] = read({ positions, exits, tokens: [{ instrument_key: KEY, balance: { long: "600" } }] });
  assert.equal(sold.tx, "sale"); // the proof is the sale, not the purchase
  assert.deepEqual([rest.size, sold.size, sold.closedEarly], [600, 400, true]);
  assert.ok(Math.abs(rest.premium - 1.2) < 1e-9 && Math.abs(sold.payout - 0.6) < 1e-9);

  const redemptions = [{ holder: "ME", instrument_key: KEY, leg: "long", amount: "1000", payout: "7.5" }];
  const [settled] = read({ positions, redemptions });
  assert.deepEqual([settled.open, settled.closedEarly, settled.payout], [false, false, 7.5]);
});

test("positions: balances unknown means still held, not vanished", () => {
  assert.equal(read({ positions: [fill({})], tokens: null })[0].open, true);
});

test("a covered call exercised at the fixing counts the XLM given up", () => {
  const call = fill({
    instrument: "CoveredCall",
    status: "claimed",
    collateral: "1000",
    writer_payout: "950",
    legs: [leg(CALLS[1])],
  });
  const [p] = read({ positions: [call], fixings: new Map([[`XLM:${E}`, 0.12]]) });
  assert.ok(Math.abs(p.payout + 6) < 1e-9);
});

test("spread keys follow the indexer (legs joined by a colon)", () => {
  const spread = fill({ instrument: "CallSpread", legs: [leg(CALLS[0]), leg(CALLS[2])] });
  const key = `CallSpread:${CALLS[0].id}:${CALLS[2].id}`;
  assert.equal(read({ positions: [spread], tokens: [{ instrument_key: key, balance: { long: "1000" } }] })[0].open, true);
});

test("closing value: best bid for what you hold, best ask for what you sold", () => {
  const p = { strategy: "protect", legs: [PUTS[2].id], size: 1000, premium: 3 } as Position;
  assert.deepEqual(closeValue(p, PUTS), { value: 2.4, maker: 1 });
  const c = { strategy: "earn", legs: [CALLS[0].id], size: 100, premium: 0.5 } as Position;
  assert.ok(Math.abs(result(c, closeValue(c, CALLS)!) - (0.5 - 0.44)) < 1e-9);
  assert.equal(closeValue({ ...p, legs: [99_999] }, PUTS), null);
});

test("every day through 2027-01-31: with daily expiries listed there is always something to trade", () => {
  for (let now = T0; now < Date.UTC(2027, 1, 1) / 1000; now += 6 * 3600 + 137) {
    const first = Math.ceil((now - 8 * 3600) / DAY) * DAY + 8 * 3600;
    const series = Array.from({ length: 5 }, (_, d) =>
      (["put", "call"] as const).flatMap((kind) =>
        [0.1, 0.105, 0.11].map((k) => listed(kind, k, first + d * DAY, [[0.001, 0.002]])),
      ),
    ).flat();
    const dates = expiries(series, "XLM", now);
    assert.ok(dates.length >= 4 && dates[0] > now, new Date(now * 1000).toISOString());
    assert.ok(defaultStrike(strikesFor(series, "XLM", "protect", dates[Math.min(2, dates.length - 1)]), "protect", 0.11));
    assert.match(timeLeft(dates[0], now * 1000), /min|h/);
  }
});

test("numbers", () => {
  assert.deepEqual([strike("XLM", 0.105), strike("XLM", 0.1125), strike("BTC", 44000)], ["0.105", "0.1125", "44,000"]);
  assert.deepEqual([usd(1234.5), usd(1.234), usd(0.0123), usd(0.0012)], ["1,235", "1.23", "0.012", "0.0012"]);
  assert.deepEqual([signed(-0.5), signed(2), signed(0.00001)], ["−0.500", "+2.00", "0.00"]);
  assert.equal(timeLeft(T0, T0 * 1000 + 1), "at the fixing");
});

test("ledger: a fill is sold back once its taker's later sales cover it, oldest first", () => {
  const at = (h: number) => `2026-12-22T${String(h).padStart(2, "0")}:00:00Z`;
  const positions = [
    fill({ id: "3", opened_at: at(12) }),
    fill({ id: "2", opened_at: at(10), taker: "OTHER" }),
    fill({ id: "1", opened_at: at(9) }),
  ];
  const sale = (size: string, h: number) => ({ taker: "ME", instrument_key: KEY, size, at: at(h) });
  assert.deepEqual([...soldBack(positions, [])], []);
  assert.deepEqual([...soldBack(positions, [sale("1000", 11)])], ["1"]);
  assert.deepEqual([...soldBack(positions, [sale("999", 11)])], []);
  assert.deepEqual([...soldBack(positions, [sale("1000", 11), sale("1000", 13)])], ["1", "3"]);
  assert.deepEqual([...soldBack(positions, [sale("1000", 8)])], []); // before any of these fills
});

test("payoff at the fixing: put, call spread and put spread, capped at the width", () => {
  const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
  close(payoffAt("Put", [0.105], 1000, 0.1), 5);
  close(payoffAt("Put", [0.105], 1000, 0.11), 0);
  close(payoffAt("CallSpread", [0.11, 0.12], 1000, 0.113), 3);
  close(payoffAt("CallSpread", [0.11, 0.12], 1000, 0.2), 10);
  close(payoffAt("PutSpread", [0.1, 0.11], 1000, 0.05), 10);
});

test("offers: only the signed terms count, whatever the maker writes next to them", () => {
  const ask = { instrument: { type: "Put", legs: [1] }, side: "buy" as const, size: "1000", worth: 0.105 };
  const offer = (id: string, signed: number, over: any = {}, shown = signed) => ({
    maker_id: id,
    maker: `${id}.example (self-registered)`,
    premium: String(shown),
    signature: "00",
    quote: {
      maker: `G${id}AAAAAAAAWXYZ`,
      instrument: ask.instrument,
      side: 0,
      size: "10000000000",
      premium: String(signed * 1e7),
      validUntil: 9,
      ...over,
    },
  });
  const read = (...quotes: any[]) => readOffers({ quotes }, ask).map((o) => [o.maker, o.premium]);
  assert.deepEqual(read(offer("open-x", 90, {}, 1), offer("mistral", 2)), [["Mistral", 2], ["Maker Gope…WXYZ", 90]]); // prettier-ignore
  assert.deepEqual(read(offer("open-x", 106)), []); // more than the put can ever pay
  assert.deepEqual(read(offer("a", 1, { size: "10000000" }), offer("b", 1, { side: 1 })), []);
  assert.deepEqual(read(offer("c", 1, { instrument: { type: "Put", legs: [2] } }), offer("d", NaN)), []);
  const sell = readOffers({ quotes: [offer("a", 1, { side: 2 }), offer("b", 2, { side: 2 })] }, { ...ask, side: "sell_long" });
  assert.deepEqual(sell.map((o) => o.premium), [2, 1]); // prettier-ignore
});

test("a size typed by hand: what isn't one is refused, never replaced by the last good one", () => {
  assert.equal(readSize("1,000"), 1000);
  assert.equal(readSize("12,345,678.5"), "1,000,000 at most.");
  assert.equal(readSize("1 000,5"), 1000.5);
  assert.equal(readSize("0,002"), 0.002, "a decimal comma is not a thousands separator");
  assert.equal(readSize("1000,5"), 1000.5);
  for (const raw of ["1,000,5", "1.000,5", "1,2,3"]) assert.equal(readSize(raw), "Enter a size above 0.", raw);
  assert.equal(readSize(" 0.002 "), 0.002);
  assert.equal(readSize("1.23456789"), 1.234568);
  for (const raw of ["", " ", "0", "-5", "abc", "1e-9", "0.00001"]) assert.equal(readSize(raw), "Enter a size above 0.", raw);
  assert.equal(readSize("2000000"), "1,000,000 at most.");
  assert.equal(readSize("1,5", MIN_SIZE.XLM, "XLM"), "The smallest option is 10 XLM.");
  assert.equal(readSize("10", MIN_SIZE.XLM, "XLM"), 10);
});

test("raising the budget rewrites the sentence instead of piling up limits", () => {
  assert.equal(withBudget("Protect half my XLM until March.", "2.40"), "Protect half my XLM until March, max 2.40 USDC in total");
  assert.equal(
    withBudget("Hedge 0.002 BTC until January 31, max 1 USDC a week", "2.40"),
    "Hedge 0.002 BTC until January 31, max 2.40 USDC in total",
  );
  assert.equal(
    withBudget("Protect 10 XLM, up to 0.5 USDC per week, until March", "3.00"),
    "Protect 10 XLM, until March, max 3.00 USDC in total",
  );
});

test("spread keeps the first and last dates", () => {
  assert.deepEqual(spread([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 5), [1, 3, 6, 8, 10]);
  assert.deepEqual(spread([1, 2], 5), [1, 2]);
});

test("a date the agent listed for one person is not offered to browse", () => {
  const at = 1_800_000_000;
  const row = (asset: "XLM" | "BTC", strike: number, expiry: number) => ({ id: 0, asset, kind: "put", strike, expiry }) as Series;
  const board = (asset: "XLM" | "BTC", expiry: number) => [1, 2, 3].map((k) => row(asset, k, expiry));
  const list = [...board("XLM", at + 90_000), row("XLM", 1, at + 180_000), ...board("BTC", at + 90_000)];
  assert.deepEqual(expiries(list, "BTC", at), [at + 90_000], "BTC has puts only: its dates must still show");
  assert.deepEqual(expiries(list, "XLM", at), [at + 90_000]);
});

test("the makers' real price lists fill the Trade page: puts and calls on XLM, puts only on BTC", () => {
  const at = 1_800_000_000;
  const row = (series: number, kind: string, strike: number) => ({ series, kind, strike, expiry: at + 90_000, vol: 0.6, delta: 0, bid: null, ask: "0.0010000" }); // prettier-ignore
  const surface = (spot: string, kinds: string[]) => ({ spot, series: kinds.flatMap((k, i) => [9, 10, 11].map((x) => row(i * 100 + x, k, x))) }); // prettier-ignore
  const board = (asset: "XLM" | "BTC", kinds: string[]) => readSurfaces([{ i: 0, asset, surface: surface("10", kinds) }, { i: 1, asset, surface: null }]); // prettier-ignore
  for (const [asset, kinds] of [
    ["XLM", ["put", "call"]],
    ["BTC", ["put"]],
  ] as const) {
    const { series, spot } = board(asset, [...kinds]);
    const dates = expiries(series, asset, at);
    assert.equal(dates.length, 1, asset);
    for (const strategy of offered(series, asset).filter((x) => x !== "earn"))
      assert.ok(defaultStrike(strikesFor(series, asset, strategy, dates[0]), strategy, spot[asset]!), `${asset} ${strategy}`);
  }
});

test("BTC: Bet up appears when the makers publish calls, a covered call never does", () => {
  const btc = (kind: "put" | "call") => ({ ...PUTS[0], asset: "BTC" as const, kind });
  assert.deepEqual(offered([btc("put")], "BTC"), ["protect", "fall"]);
  assert.deepEqual(offered([btc("put"), btc("call")], "BTC"), ["protect", "bet", "fall"]);
  assert.deepEqual(offered([], "BTC"), []);
});

test("bet down: a put spread, own strike on the page, lower strike first for the contract", () => {
  const chain = [0.1, 0.105, 0.11, 0.115].map((k, i) => ({ ...PUTS[0], id: 50 + i, strike: k, quotes: [{ bid: 0.001 * (i + 1), ask: 0.001 * (i + 1) + 0.0002 }] })) as Series[]; // prettier-ignore
  const far = farLeg(chain, 0.115, "fall")!;
  assert.equal(far.strike, 0.105);
  assert.equal(farLeg(chain, 0.1, "fall"), undefined, "nothing below the lowest strike");
  assert.deepEqual(contractLegs("fall", [53, far.id]), [far.id, 53]);
  assert.ok(Math.abs(unitPrices(chain, chain[3], "fall")[0]! - (0.0042 - 0.002)) < 1e-12);
  const o = { size: 1000, spot: 0.112, strike: 0.115, far: 0.105, unit: 0.0022 };
  assert.ok(Math.abs(profit("fall", 0.05, o) - 7.8) < 1e-9, "capped at the width");
  assert.ok(Math.abs(profit("fall", 0.2, o) + 2.2) < 1e-9, "loses the premium at most");
  const row = { id: "7", taker: "ME", maker: "M", instrument: "PutSpread", asset: "XLM", expiry: 9e9, size: "1000", premium: "2.2", status: "tokenized", open_tx: "t", legs: [{ id: 51, strike: "0.105" }, { id: 53, strike: "0.115" }] }; // prettier-ignore
  const tokens = [{ instrument_key: "PutSpread:51:53", balance: { long: "1000", short: "0" } }];
  const [p] = readPositions("ME", { positions: [row], tokens, redemptions: [], exits: [], fixings: new Map() }, () => "Mistral");
  assert.deepEqual([p.strategy, p.strikes, p.legs, p.tradable], ["fall", [0.115, 0.105], [53, 51], true]);
  assert.ok(Math.abs(closeValue(p, chain)!.value - (0.004 - 0.0022) * 1000) < 1e-9);
});
