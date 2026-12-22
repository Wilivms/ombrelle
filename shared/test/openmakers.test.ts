// Self-registered makers: hostile-URL rules, discovery from chain, vault
// backing, and how the aggregator treats them. No network: DNS and HTTPS are
// injected.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { signQuote, type Quote } from "../src/quote.ts";
import { RfqAggregator, type FetchQuote, type RfqRequest, type RfqResponse } from "../src/rfq.ts";
import type { Maker } from "../src/makers.ts";
import {
  checkMakerUrl, isPublicIp, loadOpenMakers, MAKER_MIN_USDC, openMakerId, openMakerName, requestQuoteSafe, resolvePublic, safeFetchJson,
  UnsafeUrl, vaultShortfall, type SafeFetchOptions,
} from "../src/openmakers.ts";

const MARKET = "CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P";
const NOW = Date.now();
const req: RfqRequest = { instrument: { type: "Put", legs: [25] }, side: "buy", size: "100", taker: null };
const PUBLIC = { address: "93.184.215.14", family: 4 };

test("only globally routable unicast addresses are public", () => {
  for (const ip of ["93.184.215.14", "1.1.1.1", "2606:4700:4700::1111", "8.8.8.8"]) assert.ok(isPublicIp(ip), ip);
  for (const ip of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
    "255.255.255.255", "198.18.0.1", "192.0.2.1", "::1", "::", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "::ffff:7f00:1", "0:0:0:0:0:ffff:a00:1",
    "2002:7f00:1::", "2001:db8::1", "ff02::1", "not-an-ip",
  ]) assert.ok(!isPublicIp(ip), ip);
});

test("maker URLs: https on 443 to a public host name, nothing else", () => {
  assert.equal(checkMakerUrl("https://maker.example/rfq").host, "maker.example");
  assert.equal(checkMakerUrl("https://maker.example:443/q").pathname, "/q");
  for (const bad of [
    "http://maker.example", "https://maker.example:8443", "https://user:pw@maker.example", "https://localhost", "https://intranet",
    "https://api.internal", "https://10.0.0.5", "https://[::1]", "https://169.254.169.254/latest", "ftp://maker.example",
    `https://${"a".repeat(130)}.example`, "not a url",
  ]) assert.throws(() => checkMakerUrl(bad), UnsafeUrl, bad);
});

test("every DNS answer must be public (one private answer is enough to refuse)", async () => {
  const dns = (m: Record<string, string[]>) => async (h: string) => (m[h] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  const r = dns({ "ok.example": ["93.184.215.14"], "mixed.example": ["93.184.215.14", "10.0.0.7"], "v6.example": ["fd12::1"], "none.example": [] });
  assert.deepEqual(await resolvePublic("ok.example", r), PUBLIC);
  await assert.rejects(resolvePublic("mixed.example", r), /10\.0\.0\.7, not a public address/);
  await assert.rejects(resolvePublic("v6.example", r), UnsafeUrl);
  await assert.rejects(resolvePublic("none.example", r), /does not resolve/);
});

type T = NonNullable<SafeFetchOptions["transport"]>;
const ok = (body: unknown, extra: Record<string, string> = {}): ReturnType<T> => Promise.resolve({ status: 200, headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });

test("safeFetchJson connects to the address it checked, and re-checks each redirect", async () => {
  const seen: string[] = [];
  const resolve = async (h: string) => [h === "evil.example" ? { address: "127.0.0.1", family: 4 } : PUBLIC];
  const transport: T = async (u, a) => {
    seen.push(`${u.host}@${a.address}`);
    if (u.pathname === "/hop") return { status: 307, headers: { location: "https://second.example/rfq" }, body: "" };
    if (u.pathname === "/evil") return { status: 308, headers: { location: "https://evil.example/rfq" }, body: "" };
    if (u.pathname === "/plain") return { status: 307, headers: { location: "http://second.example/rfq" }, body: "" };
    if (u.pathname === "/302") return { status: 302, headers: { location: "https://second.example/rfq" }, body: "" };
    if (u.pathname === "/loop") return { status: 307, headers: { location: "/loop" }, body: "" };
    return ok({ hello: u.host });
  };
  assert.deepEqual((await safeFetchJson("https://first.example/hop", {}, { resolve, transport })).json, { hello: "second.example" });
  assert.deepEqual(seen, ["first.example@93.184.215.14", "second.example@93.184.215.14"]);
  await assert.rejects(safeFetchJson("https://first.example/evil", {}, { resolve, transport }), /127\.0\.0\.1, not a public address/);
  assert.ok(!seen.some((s) => s.startsWith("evil.example")), "never connected to the private address");
  await assert.rejects(safeFetchJson("https://first.example/plain", {}, { resolve, transport }), /https only/);
  await assert.rejects(safeFetchJson("https://first.example/302", {}, { resolve, transport }), /307\/308 only/);
  await assert.rejects(safeFetchJson("https://first.example/loop", {}, { resolve, transport }), /too many redirects/);
});

test("safeFetchJson: time limit, size limit, JSON only", async () => {
  const resolve = async () => [PUBLIC];
  const hang: T = (_u, _a, _b, o) => new Promise((_, rej) => o.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  const t0 = Date.now();
  await assert.rejects(safeFetchJson("https://slow.example/rfq", {}, { resolve, transport: hang, timeoutMs: 60 }), /no answer within 60 ms/);
  assert.ok(Date.now() - t0 < 1000);
  const big: T = async () => ({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ x: "a".repeat(20_000) }) });
  await assert.rejects(safeFetchJson("https://big.example/rfq", {}, { resolve, transport: big }), /over 16384 bytes/);
  const html: T = async () => ({ status: 200, headers: { "content-type": "text/html" }, body: "<html>" });
  await assert.rejects(safeFetchJson("https://html.example/rfq", {}, { resolve, transport: html }), /JSON expected/);
  const junk: T = async () => ({ status: 200, headers: { "content-type": "application/json" }, body: "{nope" });
  await assert.rejects(safeFetchJson("https://junk.example/rfq", {}, { resolve, transport: junk }), /invalid JSON/);
  // the real transport is never reached for a refused URL
  await assert.rejects(safeFetchJson("https://127.0.0.1/rfq", {}), /not a public address/);
});

test("requestQuoteSafe keeps only the quote fields and refuses malformed answers", async () => {
  const kp = Keypair.random();
  const q: Quote = { maker: Keypair.random().publicKey(), instrument: req.instrument, side: 0, size: 1_000_000_000n, premium: 10_000_000n, validUntil: 9e9, nonce: 1n, taker: null, underlying: 0, expiry: 9e9 };
  const body = { quote: { ...q, size: "1000000000", premium: "10000000", nonce: "1" }, signature: signQuote(MARKET, q, kp).toString("hex"), market: MARKET, premium: "1", unit_price: "0.01", pricing: { secret: "x".repeat(10) }, degraded: false };
  const o = { resolve: async () => [PUBLIC], transport: (() => ok(body)) as T };
  const r = await requestQuoteSafe(req, "https://m.example", undefined, o);
  assert.equal(r.quote.premium, 10_000_000n);
  assert.deepEqual(r.pricing, {});
  await assert.rejects(requestQuoteSafe(req, "https://m.example", undefined, { ...o, transport: (() => ok({ ...body, signature: "zz" })) as T }), /malformed/);
});

test("ids and names never carry the maker's free text", () => {
  const a = "GBPKSCWDA7PAXA65ISTAU34QBB2MT7YT7P3ZOQVBIPROXZMNJAWYDKOF";
  assert.equal(openMakerId(a), "open-gbpksdkof");
  assert.equal(openMakerName(a, "https://Quotes.Maker.example/rfq"), "quotes.maker.example (self-registered)");
  assert.equal(openMakerName(a, "garbage"), "GBPKS…DKOF (self-registered)");
});

test("discovery: the indexer says who, the contract says which key and URL", async () => {
  const [a, b, c, d] = [1, 2, 3, 4].map(() => Keypair.random().publicKey());
  const keys: Record<string, Buffer | null> = { [a]: Buffer.alloc(32, 1), [b]: null, [c]: Buffer.alloc(32, 3), [d]: Buffer.alloc(32, 4) };
  const urls: Record<string, string | null> = { [a]: "https://a.example/", [b]: "https://b.example", [c]: "http://c.example", [d]: null };
  const r = await loadOpenMakers({ list: async () => [a, b, c, d].map((address) => ({ address })), readKey: async (x) => keys[x], readUrl: async (x) => urls[x] });
  assert.deepEqual(r.makers.map((m) => [m.address, m.rfq_url, m.open, m.pubkey.equals(Buffer.alloc(32, 1))]), [[a, "https://a.example", true, true]]);
  assert.deepEqual(Object.fromEntries(r.skipped.map((s) => [s.address, s.reason])), { [b]: "no key on chain", [c]: "https only", [d]: "no URL on chain" });
});

test("vault backing mirrors the contract: collateral or premium must be in the vault; the 100 USDC bond never blocks a fill", () => {
  const S = 10_000_000n;
  const put = (side: number, premium: bigint) => ({ instrument: { type: "Put", legs: [1] }, side, size: 1000n * S, premium });
  // put 0.10 x 1000 XLM locks 100 USDC
  assert.equal(vaultShortfall(put(0, S), [S / 10n], { usdc: 200n * S, xlm: 0n }), null);
  // a maker that joined with exactly 100 USDC can write it all
  assert.equal(vaultShortfall(put(0, S), [S / 10n], { usdc: MAKER_MIN_USDC, xlm: 0n }), null);
  assert.match(vaultShortfall(put(0, S), [S / 10n], { usdc: MAKER_MIN_USDC - 1n, xlm: 0n })!, /collateral 1000000000 needed/);
  assert.match(vaultShortfall(put(0, S), [S / 10n], { usdc: 50n * S, xlm: 0n })!, /collateral 1000000000 needed/);
  assert.equal(vaultShortfall(put(1, 150n * S), [S / 10n], { usdc: 150n * S, xlm: 0n }), null);
  assert.match(vaultShortfall(put(2, 151n * S), [S / 10n], { usdc: 150n * S, xlm: 0n })!, /premium 1510000000 needed/);
  const cc = { instrument: { type: "CoveredCall", legs: [1] }, side: 0, size: 1000n * S, premium: S };
  assert.equal(vaultShortfall(cc, [S / 10n], { usdc: 0n, xlm: 1000n * S }), null);
  assert.ok(vaultShortfall(cc, [S / 10n], { usdc: 0n, xlm: 999n * S }));
  const spread = { instrument: { type: "CallSpread", legs: [1, 2] }, side: 0, size: 1000n * S, premium: 0n };
  assert.equal(vaultShortfall(spread, [S / 10n, (S * 12n) / 100n], { usdc: 120n * S, xlm: 0n }), null); // locks 20
});

// --- aggregator ---------------------------------------------------------------

function fake(id: string, open: boolean) {
  const kp = Keypair.random();
  const maker: Maker = { id, name: id, operator: "t", address: Keypair.random().publicKey(), rfq_url: `https://${id}.example`, open, strategy: { summary: "" }, pubkey: Buffer.from(kp.rawPublicKey()) };
  const quote = (premium: number): RfqResponse => {
    const q: Quote = { maker: maker.address, instrument: req.instrument, side: 0, size: 1_000_000_000n, premium: BigInt(premium * 1e7), validUntil: Math.floor(NOW / 1000) + 3600, nonce: 1n, taker: null, underlying: 0, expiry: Math.floor(NOW / 1000) + 86400 };
    return { quote: q, signature: signQuote(MARKET, q, kp), market: MARKET, premium: String(premium), unitPrice: "0", pricing: {}, degraded: false };
  };
  return { maker, quote };
}

test("self-registered makers: fetched through the hostile-URL path, at most 4 per request, team always asked", async () => {
  const team = fake("team", false);
  const open = Array.from({ length: 7 }, (_, i) => fake(`open${i}`, true));
  const plain: string[] = [];
  const safe: string[] = [];
  const all = [team, ...open];
  const byUrl = new Map(all.map((f) => [f.maker.rfq_url, f]));
  const g = new RfqAggregator({
    market: MARKET, makers: () => all.map((f) => f.maker), now: () => NOW, random: () => 0.5,
    fetchQuote: (async (_r, url) => (plain.push(url), byUrl.get(url)!.quote(1))) as FetchQuote,
    fetchOpenQuote: (async (_r, url) => (safe.push(url), byUrl.get(url)!.quote(0.9))) as FetchQuote,
  });
  const r = await g.request(req);
  assert.deepEqual(plain, ["https://team.example"]);
  assert.equal(safe.length, 4);
  assert.equal(r.quotes.length, 5);
  assert.ok(r.winner!.makerId.startsWith("open"), "a stranger's better price wins on the merits");
  // without a safe fetcher, self-registered makers are never fetched
  const g2 = new RfqAggregator({ market: MARKET, makers: () => all.map((f) => f.maker), now: () => NOW, fetchQuote: (async (_r: RfqRequest, url: string) => (plain.push(url), byUrl.get(url)!.quote(1))) as FetchQuote });
  const r2 = await g2.request(req);
  assert.equal(r2.quotes.length, 1);
  assert.ok(r2.dropped.every((d) => /fetchOpenQuote/.test(d.reason)));
});

test("self-registered makers: unbacked quotes are dropped, and the cooldown doubles", async () => {
  const s = fake("stranger", true);
  let t = NOW;
  let fails = true;
  const g = new RfqAggregator({
    market: MARKET, makers: () => [s.maker], now: () => t,
    fetchQuote: (async () => { throw new Error("team path used"); }) as FetchQuote,
    fetchOpenQuote: (async () => { if (fails) throw new Error("boom"); return s.quote(1); }) as FetchQuote,
    checkOpenQuote: async () => "vault holds 0",
  });
  await g.request(req);
  assert.equal(g.health.get("stranger")!.downUntil - t, 30_000);
  t += 30_001;
  await g.request(req);
  assert.equal(g.health.get("stranger")!.downUntil - t, 60_000);
  t += 10_000;
  const skipped = await g.request(req);
  assert.equal(skipped.dropped.length, 0, "cooling down: not even asked (not counted against the cap)");
  t += 60_000;
  fails = false;
  const r = await g.request(req);
  assert.equal(r.quotes.length, 0);
  assert.deepEqual(r.dropped.map((d) => [d.kind, d.reason]), [["invalid", "unbacked: vault holds 0"]]);
  assert.equal(g.health.get("stranger")!.failures, 3);
});
