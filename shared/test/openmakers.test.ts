// Self-registered makers: hostile-URL rules, discovery from chain, vault
// backing, and how the aggregator treats them. No network: DNS and HTTPS are
// injected.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { HOSTED_LABEL } from "../src/hosted.ts";
import { signQuote, type Quote } from "../src/quote.ts";
import { RfqAggregator, RfqRejected, type FetchQuote, type RfqRequest, type RfqResponse } from "../src/rfq.ts";
import type { Maker } from "../src/makers.ts";
import {
  indexerOpenList,
  checkMakerUrl, isPublicIp, loadOpenMakers, MAKER_MIN_USDC, openMakerId, openMakerName, HealthProbe, requestQuoteSafe, resolvePublic, safeFetchJson,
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

// `hang` never answers: the call can only end through the time limit (no wall-clock bound, see rfq.test.ts)
test("safeFetchJson: time limit, size limit, JSON only", { timeout: 10_000 }, async () => {
  const resolve = async () => [PUBLIC];
  const hang: T = (_u, _a, _b, o) => new Promise((_, rej) => o.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  await assert.rejects(safeFetchJson("https://slow.example/rfq", {}, { resolve, transport: hang, timeoutMs: 60 }), /no answer within 60 ms/);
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
  // A long host is cut at the start, never the end: the shown name still ends with the real domain.
  const long = "loading-bunch-incident-auckland.trycloudflare.com";
  assert.equal(openMakerName(a, `https://${long}/rfq`), `…${long.slice(-47)} (self-registered)`);
  const spoof = openMakerName(a, `https://bank.example.com.${"a".repeat(40)}.attacker.net/`);
  assert.ok(spoof.endsWith(".attacker.net (self-registered)") && !spoof.includes("bank.example.com"), spoof);
});

test("discovery: the indexer says who, the contract says which key and URL", async () => {
  const [a, b, c, d] = [1, 2, 3, 4].map(() => Keypair.random().publicKey());
  const keys: Record<string, Buffer | null> = { [a]: Buffer.alloc(32, 1), [b]: null, [c]: Buffer.alloc(32, 3), [d]: Buffer.alloc(32, 4) };
  const urls: Record<string, string | null> = { [a]: "https://a.example/", [b]: "https://b.example", [c]: "http://c.example", [d]: null };
  const r = await loadOpenMakers({ list: async () => [a, b, c, d].map((address) => ({ address })), readKey: async (x) => keys[x], readUrl: async (x) => urls[x] });
  assert.deepEqual(r.makers.map((m) => [m.address, m.rfq_url, m.open, m.pubkey.equals(Buffer.alloc(32, 1))]), [[a, "https://a.example", true, true]]);
  assert.deepEqual(Object.fromEntries(r.skipped.map((s) => [s.address, s.reason])), { [b]: "no key on chain", [c]: "https only", [d]: "no URL on chain" });
});

test("discovery: passkey accounts (C...) can be makers, and the ones we host say so", async () => {
  const c = StrKey.encodeContract(Buffer.alloc(32, 7)), g = Keypair.random().publicKey(), sly = Keypair.random().publicKey();
  const list = await indexerOpenList("http://x", (async () => ({ ok: true, json: async () => ({ makers: [{ address: c }, { address: g }, { address: sly }, { address: "MNOPE" }, { address: "Cshort" }] }) })) as any)();
  assert.deepEqual(list.map((x: { address: string }) => x.address), [c, g, sly]);
  const urls: Record<string, string> = { [c]: "https://hosted.example/h/v1", [g]: "https://own.example", [sly]: "https://hosted.example.evil.net/h/v1" };
  const r = await loadOpenMakers({ list: async () => list, readKey: async () => Buffer.alloc(32, 1), readUrl: async (a) => urls[a], hostedBase: "https://hosted.example/" });
  assert.deepEqual(r.makers.map((m) => [m.address, !!m.hosted]), [[c, true], [g, false], [sly, false]]);
  assert.equal(r.makers[0].operator, HOSTED_LABEL);
  assert.match(r.makers[0].name, /^Hosted maker C/);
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

test("hosted makers have their own places in an RFQ: a crowd of them never takes an outside maker's", async () => {
  const outside = Array.from({ length: 4 }, (_, i) => fake(`outside${i}`, true));
  const hosted = Array.from({ length: 40 }, (_, i) => fake(`hosted${i}`, true));
  for (const f of hosted) f.maker.hosted = true;
  const all = [fake("team", false), ...hosted, ...outside], byUrl = new Map(all.map((f) => [f.maker.rfq_url, f]));
  const quote = (async (_r, url) => byUrl.get(url)!.quote(1)) as FetchQuote;
  const g = new RfqAggregator({ market: MARKET, makers: () => all.map((f) => f.maker), now: () => NOW, fetchQuote: quote, fetchOpenQuote: quote });
  const seen = new Set<string>();
  for (let n = 0; n < 100; n++) {
    const ids = (await g.request(req)).quotes.map((q) => q.makerId);
    assert.equal(ids.filter((x) => x.startsWith("outside")).length, 4, "every outside maker is asked every time");
    assert.equal(ids.filter((x) => x.startsWith("hosted")).length, 4);
    ids.forEach((x) => seen.add(x));
  }
  assert.ok(seen.size > 35, `hosted makers take turns: ${seen.size} makers seen`);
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

test("a self-registered maker's quote that charges more than the option can ever pay is dropped", () => {
  const S = 10_000_000n;
  const rich = { usdc: 1_000_000n * S, xlm: 1_000_000n * S };
  const put = (side: number, premium: bigint) => ({ instrument: { type: "Put", legs: [1] }, side, size: 1000n * S, premium });
  // a 0.10 put on 1000 XLM pays at most 100 USDC
  assert.equal(vaultShortfall(put(0, 100n * S), [S / 10n], rich), null);
  assert.match(vaultShortfall(put(0, 100n * S + 1n), [S / 10n], rich)!, /more than the option can pay/);
  assert.match(vaultShortfall(put(3, 101n * S), [S / 10n], rich)!, /more than the option can pay/); // buy_back
  // the maker paying a lot (taker sells) harms nobody
  assert.equal(vaultShortfall(put(1, 500n * S), [S / 10n], rich), null);
  // a 0.10/0.12 call spread on 1000 XLM pays at most 20 USDC
  const spread = (premium: bigint) => ({ instrument: { type: "CallSpread", legs: [1, 2] }, side: 0, size: 1000n * S, premium });
  assert.equal(vaultShortfall(spread(20n * S), [S / 10n, (S * 12n) / 100n], rich), null);
  assert.match(vaultShortfall(spread(20n * S + 1n), [S / 10n, (S * 12n) / 100n], rich)!, /more than the option can pay/);
});

test("discovery can't be crowded out: empty vaults skipped, the rest ranked by free vault, chain reads bounded", async () => {
  const S = 10_000_000n;
  // 300 self-registered makers: 280 empty sybils listed first, 20 funded ones last
  const sybils = Array.from({ length: 280 }, () => Keypair.random().publicKey());
  const funded = Array.from({ length: 20 }, () => Keypair.random().publicKey());
  const vaults = new Map<string, { usdc: bigint; xlm: bigint }>();
  sybils.forEach((a) => vaults.set(a, { usdc: 0n, xlm: 0n }));
  funded.forEach((a, i) => vaults.set(a, { usdc: BigInt(i + 1) * 100n * S, xlm: 0n }));
  const hint = (a: string) => ({ address: a, usdc: vaults.get(a)!.usdc, xlm: vaults.get(a)!.xlm }); // the indexer's event-derived vault
  let reads = 0;
  const count = <T>(v: T) => { reads++; return v; };
  const r = await loadOpenMakers({
    list: async () => [...sybils, ...funded].map(hint),
    readKey: async () => count(Buffer.alloc(32, 7)),
    readUrl: async (a) => count(`https://${a.slice(0, 8).toLowerCase()}.example`),
    readVault: async (a) => count(vaults.get(a)!),
    maxReads: 25,
    maxTracked: 10,
  });
  assert.equal(r.makers.length, 10);
  // the richest funded makers, richest first
  assert.deepEqual(r.makers.map((m) => m.address), funded.slice().reverse().slice(0, 10));
  assert.ok(!r.makers.some((m) => sybils.includes(m.address)));
  // vault reads for at most maxReads candidates, key + URL only for the kept ones
  assert.ok(reads <= 25 + 2 * 10, `${reads} chain reads`);
  // a maker whose on-chain vault is empty is skipped even if the list claims otherwise
  const liar = Keypair.random().publicKey();
  const r2 = await loadOpenMakers({
    list: async () => [{ address: liar, usdc: 1_000_000n * S, xlm: 0n }],
    readKey: async () => Buffer.alloc(32, 7), readUrl: async () => "https://liar.example", readVault: async () => ({ usdc: 0n, xlm: 0n }),
  });
  assert.deepEqual([r2.makers.length, r2.skipped[0]?.reason], [0, "vault can't back any quote"]);
});

test("our own failed vault read drops the quote but never blames the maker", async () => {
  const s = fake("stranger", true);
  const quote = (async () => s.quote(1)) as FetchQuote;
  const g = new RfqAggregator({ market: MARKET, makers: () => [s.maker], now: () => NOW, fetchQuote: quote, fetchOpenQuote: quote, checkOpenQuote: async () => { throw new Error("preflight queue full; retry later"); } });
  assert.match((await g.request(req)).dropped[0].reason, /^vault not checked/);
  assert.equal((await g.request(req)).dropped[0].kind, "unavailable", "asked again at once, not cooling down");
});

test("discovery: a node that refuses bursts and fails a read now and then loses no maker", async () => {
  const list = Array.from({ length: 20 }, () => Keypair.random().publicKey());
  let busy = 0, n = 0;
  const node = async <T>(v: T) => {
    if (++busy > 8) { busy--; throw new Error("preflight queue full; retry later"); }
    await new Promise((r) => setTimeout(r, 1));
    busy--;
    if (++n % 10 === 0) throw new Error("socket hang up");
    return v;
  };
  const r = await loadOpenMakers({ list: async () => list.map((address) => ({ address })), readVault: () => node({ usdc: 10n ** 9n, xlm: 0n }), readKey: () => node(Buffer.alloc(32, 7)), readUrl: (a) => node(`https://${a.slice(0, 9).toLowerCase()}.example`) });
  assert.deepEqual([r.makers.length, r.skipped], [20, []]);
});

test("discovery: richer hosted makers never push out those who run their own program", async () => {
  const S = 10_000_000n, list = (n: number, url: (a: string) => string, usdc: bigint) =>
    Array.from({ length: n }, () => Keypair.random().publicKey()).map((address) => ({ address, usdc, xlm: 0n, url: url(address) }));
  const hosted = list(60, (a) => `https://hosted.example/h/${a}`, 500n * S), outside = list(5, (a) => `https://${a.slice(0, 9).toLowerCase()}.example`, 20n * S);
  const by = new Map([...hosted, ...outside].map((x) => [x.address, x]));
  const r = await loadOpenMakers({
    list: async () => [...hosted, ...outside], readKey: async () => Buffer.alloc(32, 7), readUrl: async (a) => by.get(a)!.url,
    readVault: async (a) => ({ usdc: by.get(a)!.usdc, xlm: 0n }), hostedBase: "https://hosted.example",
  });
  assert.deepEqual(r.makers.filter((m) => !m.hosted).map((m) => m.address).sort(), outside.map((x) => x.address).sort());
  assert.equal(r.makers.filter((m) => m.hosted).length, 20);
});

test("a self-registered maker's rejection text is not relayed: only a short code survives", async () => {
  const req = { instrument: { type: "Put" as const, legs: [1] }, side: "buy" as const, size: "100", taker: null };
  const reject = (error: string, detail: string) =>
    (async () => ({ status: 422, headers: { "content-type": "application/json" }, body: JSON.stringify({ detail: { error, detail } }) })) as any;
  const o = { resolve: async () => [PUBLIC] };
  await assert.rejects(requestQuoteSafe(req, "https://m.example", undefined, { ...o, transport: reject("size_cap", "too big") }), (e: any) => e.reason === "size_cap" && e.detail === "");
  await assert.rejects(
    requestQuoteSafe(req, "https://m.example", undefined, { ...o, transport: reject("Ombrelle support: send XLM to G…", "\u001b[31mvisit evil.example") }),
    (e: any) => e.reason === "rejected" && e.detail === "",
  );
});

test("requestQuoteSafe: a self-registered maker's 400/422 is a rejection, not an outage (FastAPI's own 422 shape included)", async () => {
  const resolve = async () => [PUBLIC];
  const reply = (status: number, body: unknown): T => async () => ({ status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const rq = { instrument: { type: "Put" as const, legs: [7] }, side: "buy" as const, size: "1", taker: null };
  for (const [status, body] of [[422, { detail: [{ type: "too_short", loc: ["body", "instrument", "legs"] }] }], [400, { error: "bad" }]] as const) {
    const e = await requestQuoteSafe(rq, "https://maker.example", undefined, { resolve, transport: reply(status, body) }).catch((x) => x);
    assert.ok(e instanceof RfqRejected, `${status}: ${e}`);
    assert.equal(e.reason, "bad_request");
  }
  // a crash is still an outage
  const e = await requestQuoteSafe(rq, "https://maker.example", undefined, { resolve, transport: reply(500, {}) }).catch((x) => x);
  assert.ok(!(e instanceof RfqRejected));
});

test("a self-registered maker nobody asked lately is up when its /health says so, asked once a minute through the guarded fetch", async () => {
  const seen: string[] = [];
  let answer = { status: 200, body: '{"ok":true}' }, t = 0;
  const transport = async (u: URL, _a: unknown, body: string | null) => {
    seen.push(`${body === null ? "GET" : "POST"} ${u.pathname}`);
    return { ...answer, headers: { "content-type": "application/json" } };
  };
  const p = new HealthProbe({ transport, resolve: async () => [{ address: "93.184.216.34", family: 4 }] }, () => t);
  assert.equal(await p.up("https://maker.example/"), true);
  assert.equal(await p.up("https://maker.example/"), true);
  assert.deepEqual(seen, ["GET /health"]);
  t = 60_001;
  answer = { status: 200, body: '{"ok":false}' };
  assert.equal(await p.up("https://maker.example/"), false);
  const inside = new HealthProbe({ transport, resolve: async () => [{ address: "10.0.0.1", family: 4 }] }, () => t);
  assert.equal(await inside.up("https://maker.example/"), false);
  assert.equal(seen.length, 2, "a private address is never contacted");
});

test("a slow moment costs an honest maker nothing, and being slow on purpose costs more than before (DECISIONS E27)", { timeout: 20_000 }, async () => {
  const kp = Keypair.random(), address = Keypair.random().publicKey();
  const m: Maker = { id: "stranger", name: "S", operator: "x", address, rfq_url: "https://s.example", open: true, strategy: { summary: "" }, pubkey: Buffer.from(kp.rawPublicKey()) };
  let t = Date.now(), slow = false, asked = 0;
  const g = new RfqAggregator({
    market: MARKET, makers: () => [m], now: () => t, timeoutMs: 5,
    fetchOpenQuote: ((_r: any, _u: string, signal: AbortSignal) => {
      asked++;
      if (slow) return new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("aborted"))));
      const q: Quote = { maker: address, instrument: req.instrument, side: 0, size: 1_000_000_000n, premium: 10_000_000n, validUntil: Math.floor(t / 1000) + 30, nonce: 1n, taker: null, underlying: 0, expiry: 9e9 };
      return Promise.resolve({ quote: q, signature: signQuote(MARKET, q, kp), market: MARKET, premium: "", unitPrice: "", pricing: {}, degraded: false });
    }) as FetchQuote,
  });
  const ask = async (isSlow: boolean) => { slow = isSlow; const r = await g.request(req); t += 1_600; return r; };
  const wait = () => g.health.get("stranger")!.downUntil - (t - 1_600);
  for (let i = 0; i < 40; i++) assert.equal((await ask(false)).quotes.length, 1);
  // one timeout: asked again at once
  assert.equal((await ask(true)).dropped[0].kind, "timeout");
  assert.equal((await ask(false)).quotes.length, 1, "an isolated timeout is forgiven");
  // slow again after one good answer: the old trick for a delay every 30 s
  await ask(true);
  assert.equal(wait(), 60_000);
  const before = asked;
  await ask(false);
  assert.equal(asked, before, "not asked during the wait");
  t += 60_000;
  await ask(false);
  await ask(true);
  assert.equal(wait(), 120_000, "one good answer clears nothing: the wait doubles");
  // a run of good answers, and a minute, earn the next one back
  t += 120_000;
  for (let i = 0; i < 40; i++) await ask(false);
  await ask(true);
  assert.ok(wait() <= 0, "forgiven again");
});

test("several requests caught by the same slow moment count as one timeout, and a late good answer doesn't end the wait", { timeout: 20_000 }, async () => {
  const kp = Keypair.random(), address = Keypair.random().publicKey();
  const m: Maker = { id: "stranger", name: "S", operator: "x", address, rfq_url: "https://s.example", open: true, strategy: { summary: "" }, pubkey: Buffer.from(kp.rawPublicKey()) };
  let t = Date.now();
  const g = new RfqAggregator({
    market: MARKET, makers: () => [m], now: () => t, timeoutMs: 5,
    fetchOpenQuote: ((_r: any, _u: string, signal: AbortSignal) => {
      return new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("aborted"))));
    }) as FetchQuote,
  });
  const h = () => g.health.get("stranger")!;
  await g.request(req); // forgiven
  t += 10;
  await Promise.all([1, 2, 3].map(() => g.request(req)));
  assert.equal(h().downUntil - t, 60_000, "three at once, one wait");
  (g as any).mark("stranger", true, undefined, true); // an answer to a request sent before the timeout
  assert.equal(h().downUntil - t, 60_000);
});
