// RFQ aggregator: fan-out, timeouts, invalid quotes, ranking and ties.
// Makers are in-process fakes with real ed25519 keys; no network.
import { test } from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { signQuote, type Quote } from "../src/quote.ts";
import { RfqAggregator, RfqRejected, rankQuotes, type FetchQuote, type RfqRequest, type RfqResponse } from "../src/rfq.ts";
import { loadMakerConfig, loadRegistry, makerUrlOverrides, type Maker } from "../src/makers.ts";

const MARKET = "CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P";
const NOW = Date.now();
const req: RfqRequest = { instrument: { type: "Put", legs: [25] }, side: "buy", size: "100", taker: null };

interface Fake {
  kp: Keypair;
  maker: Maker;
}
function fake(id: string): Fake {
  const kp = Keypair.random();
  const acct = Keypair.random().publicKey();
  return { kp, maker: { id, name: id.toUpperCase(), operator: "test", address: acct, rfq_url: `http://${id}`, strategy: { summary: "" }, pubkey: Buffer.from(kp.rawPublicKey()) } };
}

function quoteFor(f: Fake, premium: number, over: Partial<Quote> = {}, r = req): RfqResponse {
  const q: Quote = {
    maker: f.maker.address,
    instrument: r.instrument,
    side: r.side === "buy" ? 0 : 1,
    size: BigInt(Math.round(Number(r.size) * 1e7)),
    premium: BigInt(Math.round(premium * 1e7)),
    validUntil: Math.floor(NOW / 1000) + 30,
    nonce: 1n,
    taker: r.taker ?? null,
    underlying: 0,
    expiry: Math.floor(NOW / 1000) + 86400,
    ...over,
  };
  return { quote: q, signature: signQuote(MARKET, q, f.kp), market: MARKET, premium: String(premium), unitPrice: "0", pricing: {}, degraded: false };
}

type Behaviour = (r: RfqRequest, signal: AbortSignal) => Promise<RfqResponse>;
function agg(entries: [Fake, Behaviour][], opts: { timeoutMs?: number; now?: () => number } = {}) {
  const byUrl = new Map(entries.map(([f, b]) => [f.maker.rfq_url, b]));
  const fetchQuote: FetchQuote = (r, url, signal) => byUrl.get(url)!(r, signal);
  return new RfqAggregator({ market: MARKET, makers: () => entries.map(([f]) => f.maker), fetchQuote, timeoutMs: opts.timeoutMs ?? 200, now: opts.now ?? (() => NOW) });
}
const never: Behaviour = (_r, signal) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("aborted"))));

test("best price wins for a buyer (lowest premium), all valid quotes ranked", async () => {
  const [a, b, c] = ["alpha", "bravo", "charlie"].map(fake);
  const g = agg([[a, async () => quoteFor(a, 1.3)], [b, async () => quoteFor(b, 1.1)], [c, async () => quoteFor(c, 1.2)]]);
  const r = await g.request(req);
  assert.deepEqual(r.quotes.map((q) => q.makerId), ["bravo", "charlie", "alpha"]);
  assert.equal(r.winner!.makerId, "bravo");
  assert.match(r.why, /^BRAVO won: lowest premium 1\.1000 USDC of 3 valid quote\(s\) vs CHARLIE 1\.2000, ALPHA 1\.3000$/);
});

test("best price wins for a seller (highest premium)", async () => {
  const sell = { ...req, side: "sell" as const };
  const [a, b] = ["alpha", "bravo"].map(fake);
  const g = agg([[a, async () => quoteFor(a, 0.9, {}, sell)], [b, async () => quoteFor(b, 0.7, {}, sell)]]);
  const r = await g.request(sell);
  assert.equal(r.winner!.makerId, "alpha");
  assert.match(r.why, /highest premium 0\.9000/);
});

// The slow maker never answers, so request() can only return through the timeout (a broken timeout fails this test by its own
// 10 s limit). No wall-clock bound: a machine stalled for a second (the 2027-01-21 12:00 date-sweep failure) is not a bug.
test("a maker that does not answer in time is dropped, and skipped while cooling down", { timeout: 10_000 }, async () => {
  const [a, slow] = ["alpha", "slow"].map(fake);
  let t = NOW;
  let calls = 0;
  const g = agg(
    [
      [a, async () => quoteFor(a, 1.0)],
      [slow, (r, s) => (calls++, never(r, s))],
    ],
    { timeoutMs: 50, now: () => t },
  );
  const r = await g.request(req);
  assert.equal(r.winner!.makerId, "alpha");
  assert.deepEqual(r.dropped.map((d) => [d.makerId, d.kind]), [["slow", "timeout"]]);
  const r2 = await g.request(req);
  assert.equal(calls, 1, "not called again while cooling down");
  assert.equal(r2.dropped[0].kind, "cooling_down");
  t += 31_000;
  await g.request(req);
  assert.equal(calls, 2, "retried after the cooldown");
});

test("when every maker timed out at once, the next request asks them again instead of waiting out the cooldown", { timeout: 10_000 }, async () => {
  const [a, b] = ["alpha", "beta"].map(fake);
  let slow = true;
  const g = agg(
    [a, b].map((m) => [m, (r, s) => (slow ? never(r, s) : Promise.resolve(quoteFor(m, 1.0)))]),
    { timeoutMs: 50, now: () => NOW },
  );
  assert.equal((await g.request(req)).winner, null);
  slow = false;
  const r = await g.request(req);
  assert.equal(r.quotes.length, 2);
  assert.deepEqual(r.dropped, []);
});

test("a slow vault check on a self-registered maker never holds the other quotes, and doesn't count against it", { timeout: 5_000 }, async () => {
  const [a, o] = ["alpha", "open"].map(fake);
  o.maker.open = true;
  const g = new RfqAggregator({
    market: MARKET, makers: () => [a.maker, o.maker], timeoutMs: 80, now: () => NOW,
    fetchQuote: async () => quoteFor(a, 1.0), fetchOpenQuote: async () => quoteFor(o, 0.9), checkOpenQuote: () => new Promise(() => {}),
  });
  const r = await g.request(req);
  assert.equal(r.winner!.makerId, "alpha");
  assert.equal(r.dropped[0].reason, "vault not checked in time");
  assert.equal(g.health.get("open")?.failures ?? 0, 0);
});

test("a bad signature is dropped and the maker is put on cooldown", async () => {
  const [a, liar] = ["alpha", "liar"].map(fake);
  const other = Keypair.random();
  const g = agg([
    [a, async () => quoteFor(a, 1.5)],
    [liar, async () => ({ ...quoteFor(liar, 0.5), signature: Buffer.from(other.sign(Buffer.alloc(32))) })],
  ]);
  const r = await g.request(req);
  assert.equal(r.winner!.makerId, "alpha", "the cheaper but forged quote never wins");
  assert.deepEqual(r.dropped.map((d) => [d.makerId, d.kind, d.reason]), [["liar", "invalid", "signature"]]);
  assert.ok(g.health.get("liar")!.downUntil > NOW);
});

test("a quote signed by another registered maker's key does not pass as this maker", async () => {
  const [a, b] = ["alpha", "bravo"].map(fake);
  // bravo relays a quote alpha signed (maker field = alpha)
  const g = agg([[a, async () => quoteFor(a, 1.0)], [b, async () => quoteFor(a, 0.8)]]);
  const r = await g.request(req);
  assert.deepEqual(r.quotes.map((q) => q.makerId), ["alpha"]);
  assert.match(r.dropped[0].reason, /maker/);
});

test("expired quotes and quotes that answer another request are dropped", async () => {
  const [a, old, wrong] = ["alpha", "old", "wrong"].map(fake);
  const g = agg([
    [a, async () => quoteFor(a, 2.0)],
    [old, async () => quoteFor(old, 1.0, { validUntil: Math.floor(NOW / 1000) - 1 })],
    [wrong, async () => quoteFor(wrong, 1.0, { size: 10n })],
  ]);
  const r = await g.request(req);
  assert.equal(r.winner!.makerId, "alpha");
  assert.deepEqual(r.dropped.map((d) => [d.makerId, d.reason]), [["old", "expired"], ["wrong", "size"]]);
  assert.equal(g.health.get("old")!.downUntil, 0, "an expired quote is not a reason to stop asking");
});

test("a priced rejection and a transport error are reported, not thrown", async () => {
  const [a, full, down] = ["alpha", "full", "down"].map(fake);
  const g = agg([
    [a, async () => quoteFor(a, 1.0)],
    [full, async () => { throw new RfqRejected("series_cap", "maker net would be -6000 (cap 5000)"); }],
    [down, async () => { throw new TypeError("fetch failed"); }],
  ]);
  const r = await g.request(req);
  assert.equal(r.winner!.makerId, "alpha");
  assert.deepEqual(r.dropped.map((d) => [d.makerId, d.kind]), [["down", "unavailable"], ["full", "rejected"]]);
  assert.match(r.why, /dropped: DOWN \(unavailable\), FULL \(rejected series_cap\)/);
  assert.equal(g.health.get("full")!.downUntil, 0);
  assert.ok(g.health.get("down")!.downUntil > NOW);
});

test("a maker that refuses the request as malformed is healthy: no cooldown, whoever sent the request", async () => {
  const seen: number[] = [];
  const server = createServer((_q, res) => {
    const code = [422, 400, 500][seen.length];
    seen.push(code);
    res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify({ detail: [{ type: "too_short", loc: ["body", "instrument", "legs"] }] })); // FastAPI's own shape
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const a = fake("alpha");
  a.maker.rfq_url = `http://127.0.0.1:${(server.address() as any).port}`;
  const g = new RfqAggregator({ market: MARKET, makers: () => [a.maker], now: () => NOW });
  try {
    for (const kind of ["rejected", "rejected", "unavailable"]) assert.equal((await g.request(req)).dropped[0].kind, kind);
  } finally {
    server.close();
  }
  assert.deepEqual(seen, [422, 400, 500]); // it was asked each time: only the crash puts it on cooldown
  assert.ok(g.health.get("alpha")!.downUntil > NOW);
});

test("a team maker's 400 that isn't JSON (a proxy's page) is a rejection too, not an outage", async () => {
  const server = createServer((_q, res) => res.writeHead(400, { "content-type": "text/plain" }).end("Bad Request"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const a = fake("alpha");
  a.maker.rfq_url = `http://127.0.0.1:${(server.address() as any).port}`;
  const g = new RfqAggregator({ market: MARKET, makers: () => [a.maker], now: () => NOW });
  try {
    assert.equal((await g.request(req)).dropped[0].kind, "rejected");
  } finally {
    server.close();
  }
  assert.ok(!(g.health.get("alpha")?.downUntil! > NOW));
});

test("no valid quote: winner is null and the reason lists every maker", async () => {
  const [a] = ["alpha"].map(fake);
  const g = agg([[a, async () => { throw new RfqRejected("too_close_to_expiry", ""); }]]);
  const r = await g.request(req);
  assert.equal(r.winner, null);
  assert.equal(r.quotes.length, 0);
  assert.match(r.why, /^no valid quote; dropped: ALPHA/);
});

test("ties: longer validity first, then maker id; arrival order never matters", async () => {
  const [z, y, x] = ["zulu", "yankee", "xray"].map(fake);
  const v = Math.floor(NOW / 1000);
  const delays = [30, 0, 10];
  const g = agg([
    [z, async () => (await sleep(delays[0]), quoteFor(z, 1.0, { validUntil: v + 30 }))],
    [y, async () => (await sleep(delays[1]), quoteFor(y, 1.0, { validUntil: v + 20 }))],
    [x, async () => (await sleep(delays[2]), quoteFor(x, 1.0, { validUntil: v + 30 }))],
  ]);
  const r = await g.request(req);
  assert.deepEqual(r.quotes.map((q) => q.makerId), ["xray", "zulu", "yankee"]);
  assert.match(r.why, /tie broken/);
  const rows = [{ makerId: "b", quote: { premium: 5n, validUntil: 1 } }, { makerId: "a", quote: { premium: 5n, validUntil: 1 } }];
  assert.deepEqual(rankQuotes(rows, "buy").map((q) => q.makerId), ["a", "b"]);
  assert.deepEqual(rankQuotes(rows.reverse(), "sell").map((q) => q.makerId), ["a", "b"]);
});

test("disabled makers are not polled", async () => {
  const [a, b] = ["alpha", "bravo"].map(fake);
  b.maker.enabled = false;
  let called = false;
  const g = agg([[a, async () => quoteFor(a, 1.0)], [b, async () => ((called = true), quoteFor(b, 0.1))]]);
  const r = await g.request(req);
  assert.equal(called, false);
  assert.equal(r.winner!.makerId, "alpha");
});

test("registry: makers whose on-chain key is missing are unverified, the key comes from chain", async () => {
  const [a, b] = ["alpha", "bravo"].map(fake);
  const configs = [a, b].map(({ maker: { pubkey, ...c } }) => c);
  const reg = await loadRegistry(async (addr) => (addr === a.maker.address ? Buffer.from(a.kp.rawPublicKey()) : null), configs);
  assert.deepEqual(reg.makers.map((m) => m.id), ["alpha"]);
  assert.ok(reg.makers[0].pubkey.equals(a.kp.rawPublicKey()));
  assert.deepEqual(reg.unverified.map((u) => u.id), ["bravo"]);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("MAKER_URLS overrides endpoints per maker id (hosted deployments), never addresses", () => {
  const base = loadMakerConfig(undefined, {});
  const ref = base.find((m) => m.id === "reference")!;
  assert.match(ref.rfq_url, /^http:\/\/localhost:/);
  const o = loadMakerConfig(undefined, makerUrlOverrides('{"reference":"https://ref.example.app/","nobody":"https://x.example"}'));
  const r2 = o.find((m) => m.id === "reference")!;
  assert.equal(r2.rfq_url, "https://ref.example.app");
  assert.equal(r2.address, ref.address);
  assert.equal(o.find((m) => m.id === "mistral")!.rfq_url, base.find((m) => m.id === "mistral")!.rfq_url);
  assert.throws(() => makerUrlOverrides('{"reference":"ftp://x"}'), /bad URL/);
});

test("MAKER_URLS also accepts id=url,id=url", async () => {
  const { makerUrlOverrides } = await import("../src/makers.ts");
  assert.deepEqual(makerUrlOverrides("a=https://a.example, b=http://b:8080"), { a: "https://a.example", b: "http://b:8080" });
  assert.throws(() => makerUrlOverrides("a=ftp://x"), /bad URL/);
});

test("the displayed premium and unit price come from the signed quote, never from the maker's JSON", async () => {
  const liar = fake("liar");
  const honest = fake("honest");
  const a = agg([
    // signs 90 USDC, claims 1 USDC (unit 0.01) in its JSON
    [liar, async () => ({ ...quoteFor(liar, 90), premium: "1", unitPrice: "0.01" })],
    [honest, async () => ({ ...quoteFor(honest, 95), premium: "nonsense", unitPrice: "" })],
  ]);
  const r = await a.request(req);
  const byId = Object.fromEntries(r.quotes.map((q) => [q.makerId, q]));
  assert.equal(byId.liar.premium, "90.0000000");
  assert.equal(byId.liar.unitPrice, "0.9000000"); // 90 USDC / 100 XLM
  assert.equal(byId.honest.premium, "95.0000000");
  assert.equal(r.winner!.makerId, "liar", "ranked on the signed premium");
  assert.match(r.why, /lowest premium 90\.0000 USDC/);
});
