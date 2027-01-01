// Gateway: CORS, per-IP rate limits, body limits, proxying (paths, query,
// internal token), relay allow-list and /api/status aggregation, against
// fake upstream services on ephemeral ports.
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { createServer, type Server } from "node:http";
import { Address, Keypair, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import { checkRelay, createGateway, isAccountDeploy, DEFAULT_ACCOUNT_FNS, DEFAULT_MARKET_FNS, type Deps, type GatewayConfig } from "../src/app.ts";
import { sharedKey } from "../src/cache.ts";
import { clientIp, DEFAULT_LIMITS, originMatcher, RateLimiter } from "../src/limits.ts";
import { seriesChecker } from "../src/series.ts";

const MARKET = StrKey.encodeContract(Buffer.alloc(32, 1));
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 2));
const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

async function listen(handler: (req: any, res: any) => void): Promise<string> {
  const s = createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const a = s.address() as any;
  return `http://127.0.0.1:${a.port}`;
}

const seen: { path: string; headers: any; body: string }[] = [];
const echo = (name: string, extra: (path: string) => any = () => ({})) => async (req: any, res: any) => {
  let body = "";
  for await (const c of req) body += c;
  seen.push({ path: `${name}${req.url}`, headers: req.headers, body });
  const url = new URL(req.url, "http://x");
  res.writeHead(url.pathname === "/policies/missing/activate" ? 404 : 200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, from: name, path: url.pathname, query: url.search, ...extra(url.pathname) }));
};

let clock = 1_800_000_000_000;
async function gateway(over: Partial<GatewayConfig> = {}, deps: Partial<Deps> = {}) {
  const indexer = await listen(echo("indexer", (p) => (p === "/settlements" ? { settlements: [{ asset: "XLM", expiry: 1 }] } : p === "/expiries" ? { expiries: [{ asset: "XLM", expiry: 2 }] } : {})));
  const agent = await listen(echo("agent", () => ({ active_policies: 1 })));
  const keeper = await listen(echo("keeper", () => ({
    lifetime: { checked_at: 1_800_000_000, keep_until: 1_801_008_000, balance_xlm: 30_000, rent_per_day_xlm: 1500, runway_days: 20, to_keep_until_xlm: 18_000,
      targets: [{ label: "market code", id: "aa", days_left: 6.5, next_step_days: 3, next_step_cost_xlm: 4500, rent_per_day_xlm: 1500, done: false, last_extension: { tx: "ab", at: 1, fee_xlm: 1, to_ledger: 2 } }] },
  })));
  const maker = await listen(echo("maker", () => ({ degraded: false })));
  const cfg: GatewayConfig = {
    indexerUrl: indexer, agentUrl: agent, keeperUrl: keeper, makerUrls: { ref: maker, down: "http://127.0.0.1:9" },
    internalToken: "tok", market: MARKET, maxBody: 1024, trustProxy: true,
    limits: { read: { capacity: 3, perMinute: 60 }, rfq: { capacity: 2, perMinute: 2 }, write: { capacity: 5, perMinute: 5 }, intent: { capacity: 1, perMinute: 1 }, relay: { capacity: 2, perMinute: 2 } },
    accountFns: DEFAULT_ACCOUNT_FNS, marketFns: DEFAULT_MARKET_FNS, ...over,
  };
  const d: Deps = {
    fetch, now: () => clock, log: () => {},
    rfq: async (r) => ({ winner: { maker_id: "ref" }, echo: r }),
    prepareFill: async () => ({ func: "x", auth: [] }),
    relay: async (_f, _a, inv) => ({ hash: "h", via: "channels", inv }),
    makers: async () => [{ id: "ref", name: "Ref", address: "GREF", rfq_url: maker }, { id: "down", name: "Down", address: "GDOWN", rfq_url: "http://127.0.0.1:9" }],
    runway: () => ({ ok: true, days_to_target: 44 }),
    ...deps,
  };
  return listen(createGateway(cfg, d));
}

let ipN = 0;
const freshIp = () => `203.0.113.${++ipN}`;
const call = (base: string, path: string, init: RequestInit & { headers?: Record<string, string> } = {}, ip = freshIp()) =>
  fetch(base + path, { ...init, headers: { "x-forwarded-for": `1.2.3.4, ${ip}`, ...(init.headers ?? {}) } });

test("CORS: Claude artifact origins and localhost are allowed, others get no CORS headers; preflight", async () => {
  const gw = await gateway();
  for (const o of ["https://claude.ai", "https://abc.claude.ai", "https://x-1.claudeusercontent.com", "http://localhost:3000", "https://ombrelle.vercel.app", "https://ombrelle-git-main-blitz-bet.vercel.app"]) {
    const r = await call(gw, "/api/indexer/stats", { headers: { origin: o } });
    assert.equal(r.headers.get("access-control-allow-origin"), o, o);
  }
  const bad = await call(gw, "/api/indexer/stats", { headers: { origin: "https://evil.example" } });
  assert.equal(bad.headers.get("access-control-allow-origin"), null);
  assert.equal((await call(gw, "/api/indexer/stats", { headers: { origin: "https://ombrelle-evil.vercel.app" } })).headers.get("access-control-allow-origin"), null);
  const sneaky = await call(gw, "/api/indexer/stats", { headers: { origin: "https://claude.ai.evil.example" } });
  assert.equal(sneaky.headers.get("access-control-allow-origin"), null);
  const pre = await call(gw, "/api/rfq", { method: "OPTIONS", headers: { origin: "https://abc.claude.ai" } });
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get("access-control-allow-methods")!, /POST/);
  assert.equal((await call(gw, "/api/rfq", { method: "OPTIONS", headers: { origin: "https://evil.example" } })).status, 403);
  // a write from a foreign origin is refused outright
  const w = await call(gw, "/api/rfq", { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: "{}" });
  assert.equal(w.status, 403);
  assert.ok(originMatcher("https://ombrelle.example,https://*.ombrelle.example")("https://app.ombrelle.example"));
});

test("rate limit: per IP and per class, 429 with Retry-After, refills over time", async () => {
  const gw = await gateway();
  const ip = freshIp();
  for (let i = 0; i < 3; i++) assert.equal((await call(gw, "/api/indexer/stats", {}, ip)).status, 200);
  const r = await call(gw, "/api/indexer/stats", {}, ip);
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get("retry-after")) >= 1);
  assert.equal((await call(gw, "/api/indexer/stats", {}, freshIp())).status, 200, "another IP is not affected");
  clock += 60_000; // a minute later the bucket has refilled
  assert.equal((await call(gw, "/api/indexer/stats", {}, ip)).status, 200);
  // the spoofable first X-Forwarded-For entry is ignored: the proxy-added last one counts
  assert.equal(clientIp("6.6.6.6, 10.0.0.7", "127.0.0.1", true), "10.0.0.7");
  assert.equal(clientIp("6.6.6.6", "127.0.0.1", false), "127.0.0.1");
  const rl = new RateLimiter({ x: { capacity: 1, perMinute: 1 } }, () => 0);
  assert.equal(rl.take("x", "a"), null);
  assert.equal(rl.take("x", "a"), 60);
});

test("a crowd behind one address: 60 people open the site in the same minute and nobody is refused", async () => {
  const reads: string[] = [];
  const gw = await gateway({ limits: DEFAULT_LIMITS }, { fetch: ((u: any, i: any) => (reads.push(String(u)), fetch(u, i))) as typeof fetch });
  const ip = freshIp();
  // what the site reads when it opens (measured): the three makers' surfaces for both assets, then the rest
  const page = [...Array(3).keys()].flatMap(() => ["/api/makers/ref/surface?asset=XLM", "/api/makers/ref/surface?asset=BTC"])
    .concat(["/api/indexer/stats", "/api/indexer/settlements?limit=50"], [...Array(14).keys()].map((n) => `/api/indexer/positions?holder=C${n}`));
  for (let i = 0; i < 60; i++) {
    const st = await Promise.all(page.map((p) => call(gw, p, {}, ip).then((r) => (r.arrayBuffer(), r.status))));
    assert.deepEqual([...new Set(st)], [200], `visitor ${i + 1}`);
  }
  const n = (part: string) => reads.filter((u) => u.includes(part)).length;
  assert.equal(n("/surface"), 2, "one maker request per asset serves everyone for a few seconds");
  assert.equal(n("/positions"), 60 * 14, "an account's own data is never served from memory");
  clock += 4001;
  await call(gw, page[0], {}, ip);
  assert.equal(n("/surface"), 3, "then the price is read again");
});

test("shared reads: only plain market questions, and a failure is not kept", async () => {
  const key = (p: string) => sharedKey(new URL(p, "http://x"));
  assert.equal(key("/api/indexer/series?status=live&asset=XLM"), key("/api/indexer/series?asset=XLM&status=live"));
  for (const p of ["/api/indexer/positions", "/api/indexer/series?asset=XLM&holder=C1", "/api/agent/policies?account=C1", "/api/indexer/series/7", "/api/rfqs", "/api/makers/ref/health"]) assert.equal(key(p), null, p);
  let up = false;
  const gw = await gateway({}, { fetch: (async () => new Response("{}", { status: up ? 200 : 503 })) as typeof fetch });
  assert.equal((await call(gw, "/api/indexer/stats")).status, 503);
  up = true;
  assert.equal((await call(gw, "/api/indexer/stats")).status, 200);
});

test("the sentence reader has a cap for everyone together, whatever the address", async () => {
  const gw = await gateway({ limits: { intent: { capacity: 9, perMinute: 9 }, intentDay: { capacity: 2, perMinute: 1 } } });
  const ask = () => call(gw, "/api/agent/intent", { method: "POST", body: JSON.stringify({ sentence: "hi" }) }).then((r) => r.status);
  assert.deepEqual([await ask(), await ask(), await ask()], [200, 200, 429]);
});

test("a malformed RFQ stops at the gateway: no maker ever sees it", async () => {
  const seen: any[] = [];
  const gw = await gateway({}, { rfq: async (r) => (seen.push(r), { quotes: [] }), seriesLive: async (legs) => legs.every((l) => l < 100) });
  const good = { instrument: { type: "Put", legs: [7] }, side: "buy", size: "100" };
  const ask = (over: any) => call(gw, "/api/rfq", { method: "POST", body: JSON.stringify({ ...good, ...over }) });
  for (const bad of [
    { instrument: { type: "Put", legs: [] } }, // froze our three makers for 30 s
    { instrument: { type: "Put", legs: [7, 8] } }, { instrument: { type: "CallSpread", legs: [7] } }, { instrument: { type: "CallSpread", legs: [7, 7] } },
    { instrument: { type: "Put", legs: ["7"] } }, { instrument: { type: "Put", legs: [1.5] } }, { instrument: { type: "Put", legs: [-1] } }, { instrument: { type: "Swap", legs: [7] } },
    { size: "1e3" }, { size: "0" }, { size: "0.00000001" }, { size: "NaN" }, { size: "Infinity" }, { size: "0x10" }, { size: "9".repeat(40) }, { size: [5] },
    { taker: "GNOTANADDRESS" }, { taker: 5 },
    { instrument: { type: "Put", legs: [100] } }, // a series that isn't listed, or has expired
  ]) assert.equal((await ask(bad)).status, 400, JSON.stringify(bad));
  assert.equal(seen.length, 0);
  assert.equal((await ask({ size: 100 })).status, 200);
  assert.equal((await ask({ instrument: { type: "CallSpread", legs: [7, 8] }, size: "0.0000001", taker: MARKET })).status, 200);
  assert.deepEqual(seen.map((r) => r.size), ["100", "0.0000001"]);
});

test("an RFQ still goes through when the series list can't be read", async () => {
  const gw = await gateway({}, { seriesLive: async () => { throw new Error("indexer down"); } });
  assert.equal((await call(gw, "/api/rfq", { method: "POST", body: JSON.stringify({ instrument: { type: "Put", legs: [7] }, side: "buy", size: "1" }) })).status, 200);
});

test("body limit: 413 over maxBody, 400 on bad JSON or bad shape", async () => {
  const gw = await gateway();
  const big = JSON.stringify({ instrument: { type: "Put", legs: [1] }, side: "buy", size: "1", pad: "x".repeat(2000) });
  assert.equal((await call(gw, "/api/rfq", { method: "POST", headers: { "content-type": "application/json" }, body: big })).status, 413);
  assert.equal((await call(gw, "/api/rfq", { method: "POST", body: "{nope" })).status, 400);
  assert.equal((await call(gw, "/api/rfq", { method: "POST", body: JSON.stringify({ side: "buy" }) })).status, 400);
  for (const side of ["sell_long", "buy_back"])
    assert.equal((await call(gw, "/api/rfq", { method: "POST", body: JSON.stringify({ instrument: { type: "Put", legs: [7] }, side, size: 100 }) })).status, 200, side);
  assert.equal((await call(gw, "/api/rfq", { method: "POST", body: JSON.stringify({ instrument: { type: "Put", legs: [7] }, side: "redeem", size: 100 }) })).status, 400);
  const ok = await call(gw, "/api/rfq", { method: "POST", body: JSON.stringify({ instrument: { type: "Put", legs: [7] }, side: "buy", size: 100 }) });
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).echo, { instrument: { type: "Put", legs: [7] }, side: "buy", size: "100", taker: null });
});

test("proxying: indexer paths + query, maker read paths, agent with the internal token; unknown paths 404", async () => {
  const gw = await gateway();
  const r: any = await (await call(gw, "/api/indexer/positions?account=GABC&limit=5")).json();
  assert.equal(r.path, "/positions");
  assert.equal(r.query, "?account=GABC&limit=5");
  assert.equal((await call(gw, "/api/indexer/admin")).status, 404, "only the read API is proxied");
  assert.equal(((await (await call(gw, "/api/makers/ref/book")).json()) as any).path, "/book");
  assert.equal((await call(gw, "/api/makers/ref/rfq")).status, 404, "maker writes go through /api/rfq");
  assert.equal((await call(gw, "/api/makers/nobody/health")).status, 404);
  seen.length = 0;
  const intent = await call(gw, "/api/agent/intent", { method: "POST", body: JSON.stringify({ sentence: "protect half my XLM" }) });
  assert.equal(intent.status, 200);
  const fwd = seen.find((s) => s.path === "agent/intent")!;
  assert.equal(fwd.headers["x-ombrelle-internal"], "tok");
  // the agent's daily listing caps are per client: a pseudonym of the IP, never what the caller sends
  assert.deepEqual(JSON.parse(fwd.body), { sentence: "protect half my XLM" });
  assert.equal((await call(gw, "/api/agent/policies/p1/cancel", { method: "POST" })).status, 200);
  // a policy id is public: pausing or resuming someone else's policy is not offered to the public
  for (const a of ["pause", "resume", "refloor", "budget", "message"]) assert.equal((await call(gw, `/api/agent/policies/p1/${a}`, { method: "POST" })).status, 404, a);
  assert.equal((await call(gw, "/api/agent/policies/missing/activate", { method: "POST", body: JSON.stringify({ rules: { market: 1 } }) })).status, 404, "upstream status passes through");
  // the demo account's drafts need no signature: a visitor must not start one, with a sentence everybody then reads
  assert.equal((await call(gw, "/api/agent/policies/p1/activate", { method: "POST" })).status, 403);
  assert.equal((await call(gw, "/api/agent/policies/p1/run", { method: "POST" })).status, 404, "forcing a cycle is not public");
  assert.equal((await call(gw, "/api/agent/policies/p1/decisions?limit=3")).status, 200);
  assert.equal((await call(gw, "/nothing")).status, 404);
  assert.equal((await call(gw, "/api/indexer/stats", { method: "DELETE" })).status, 405);
});

test("intent is limited harder than reads (one LLM call per token)", async () => {
  const gw = await gateway();
  const ip = freshIp();
  const post = () => call(gw, "/api/agent/intent", { method: "POST", body: JSON.stringify({ sentence: "x" }) }, ip);
  assert.equal((await post()).status, 200);
  assert.equal((await post()).status, 429);
});

const invokeB64 = (contract: string, fn: string) =>
  xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args: [nativeToScVal(1, { type: "u64" })] }),
  ).toXDR("base64");

test("relay: only market fills/claims and smart-account rule management are relayed", async () => {
  const cfg = { market: MARKET, marketFns: DEFAULT_MARKET_FNS, accountFns: DEFAULT_ACCOUNT_FNS };
  assert.deepEqual(checkRelay(invokeB64(MARKET, "fill_rfq"), cfg), { contract: MARKET, fn: "fill_rfq" });
  assert.deepEqual(checkRelay(invokeB64(ACCOUNT, "remove_context_rule"), cfg), { contract: ACCOUNT, fn: "remove_context_rule" });
  assert.throws(() => checkRelay(invokeB64(MARKET, "set_admin"), cfg), /HTTP 403/);
  for (const fn of ["redeem_long", "redeem_short", "redeem_pair", "tokenize_position"]) assert.equal(checkRelay(invokeB64(MARKET, fn), cfg).fn, fn);
  assert.throws(() => checkRelay(invokeB64(MARKET, "redeem_for"), cfg), /HTTP 403/, "the keeper pays for redeem_for itself");
  assert.throws(() => checkRelay(invokeB64(ACCOUNT, "transfer"), cfg), /HTTP 403/);
  assert.throws(() => checkRelay("AAAA", cfg), /HTTP 400/);
  const gw = await gateway();
  const ok = await call(gw, "/api/relay", { method: "POST", body: JSON.stringify({ func: invokeB64(MARKET, "claim"), auth: [] }) });
  assert.equal(ok.status, 200);
  assert.deepEqual(((await ok.json()) as any).inv, { contract: MARKET, fn: "claim" });
  const no = await call(gw, "/api/relay", { method: "POST", body: JSON.stringify({ func: invokeB64(StrKey.encodeContract(Buffer.alloc(32, 9)), "transfer"), auth: [] }) });
  assert.equal(no.status, 403);
  assert.equal((await call(gw, "/api/relay", { method: "POST", body: JSON.stringify({ func: 1 }) })).status, 400);
});

test("/api/status aggregates health, last settlement, next expiry, makers online and runway; a dead maker shows offline", async () => {
  const gw = await gateway();
  const s: any = await (await call(gw, "/api/status")).json();
  assert.equal(s.services.indexer.ok, true);
  assert.equal(s.services.keeper.ok, true);
  assert.equal(s.services.agent.active_policies, 1);
  assert.equal(s.makers_online, "1/2");
  assert.deepEqual(s.makers.map((m: any) => [m.id, m.online]), [["ref", true], ["down", false]]);
  assert.deepEqual(s.last_settlement, { asset: "XLM", expiry: 1 });
  assert.deepEqual(s.next_expiry, { asset: "XLM", expiry: 2 });
  assert.equal(s.runway.days_to_target, 44);
  // contract lifetime from the keeper: days left, next step cost, runway (E12)
  assert.deepEqual(s.lifetime.contracts[0], { label: "market code", id: "aa", days_left: 6.5, next_step_days: 3, next_step_cost_xlm: 4500, rent_per_day_xlm: 1500, done: false, last_extension_tx: "ab", alert: null });
  assert.equal(s.lifetime.runway_days, 20);
  assert.equal(s.ok, true);
  assert.deepEqual(s.checks, { indexer: true, maker_online: true, live_series: true, fee_payer: "unknown" });
  // ok = "a judge can trade now": a keeper down or a runway short (with automatic top-ups) doesn't make it false
  const gw2 = await gateway({ keeperUrl: "http://127.0.0.1:9" }, { runway: () => ({ ok: false, rows: [{ kind: "fee_payer", id: "gateway", balance: 16_000 }] }) });
  const s2: any = await (await call(gw2, "/api/status")).json();
  assert.equal(s2.services.keeper.ok, false);
  assert.equal(s2.services_ok, false);
  assert.equal(s2.checks.fee_payer, true);
  assert.equal(s2.ok, true);
  assert.equal(s2.runway.ok, false, "runway is reported, apart");
  // a gateway that can't pay fees, or no live series, is not ok
  const gw3 = await gateway({}, { runway: () => ({ rows: [{ kind: "fee_payer", id: "gateway", balance: 3 }] }) });
  assert.equal(((await (await call(gw3, "/api/status")).json()) as any).ok, false);
});

test("/api/status: an unreadable indexer shows unknown, not an empty list or null", async () => {
  const gw = await gateway({ indexerUrl: "http://127.0.0.1:9" });
  const s: any = await (await call(gw, "/api/status")).json();
  assert.equal(s.last_settlement, "unknown");
  assert.equal(s.next_expiry, "unknown");
  assert.equal(s.checks.live_series, "unknown");
  assert.equal(s.ok, false);
});

test("self-registered makers: listed apart in /api/makers and /api/status, never proxied, never fail status", async () => {
  const before = seen.length;
  const openMakers = async () => [{
    id: "open-gabcdwxyz", name: "quotes.example (self-registered)", address: "GOPEN", rfq_url: "https://quotes.example/rfq",
    online: false, last_ok_at: null, failures: 2, cooling_down_until: "2027-01-01T00:00:00.000Z", last_error: "timeout",
  }];
  const gw = await gateway({}, { openMakers });
  const m: any = await (await call(gw, "/api/makers")).json();
  assert.deepEqual(m.makers.map((x: any) => [x.id, x.self_registered]), [["ref", false], ["down", false], ["open-gabcdwxyz", true]]);
  assert.equal(m.makers[2].rfq_url, "https://quotes.example/rfq");
  const s: any = await (await call(gw, "/api/status")).json();
  assert.equal(s.makers_online, "1/2", "team makers only");
  assert.deepEqual(s.open_makers, { listed: 1, online: 0 });
  assert.equal(s.ok, true, "an offline stranger does not fail status");
  // the gateway never proxies to a self-registered maker's URL
  assert.equal((await call(gw, "/api/makers/open-gabcdwxyz/health")).status, 404);
  assert.ok(!seen.slice(before).some((x) => x.path.includes("quotes.example")));
});

test("deps errors: a bad quote is a 400, an upstream failure a 502", async () => {
  const gw = await gateway({}, {
    prepareFill: async () => { throw Object.assign(new Error("quote check failed"), { name: "QuoteInvalid", problems: ["signature"] }); },
    rfq: async () => { throw new Error("boom"); },
  });
  const r = await call(gw, "/api/fill/prepare", { method: "POST", body: "{}" });
  assert.equal(r.status, 400);
  assert.deepEqual(((await r.json()) as any).problems, ["signature"]);
  assert.equal((await call(gw, "/api/rfq", { method: "POST", body: JSON.stringify({ instrument: { type: "Put", legs: [1] }, side: "buy", size: 1 }) })).status, 502);
  assert.equal(Keypair.random().publicKey().length, 56);
});

test("relay: deploys the passkey account WASM only, any other contract creation is refused", async () => {
  const create = (wasm: string) =>
    xdr.HostFunction.hostFunctionTypeCreateContractV2(new xdr.CreateContractArgsV2({
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({ address: new Address(ACCOUNT).toScAddress(), salt: Buffer.alloc(32, 3) as any })),
      executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(wasm, "hex") as any), constructorArgs: [],
    })).toXDR("base64");
  const good = create("c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1"), bad = create("ab".repeat(32));
  assert.equal(isAccountDeploy(good), true);
  assert.equal(isAccountDeploy(bad), false);
  assert.equal(isAccountDeploy("nope"), false);
  const gw = await gateway({}, { relayDeploy: async () => ({ hash: "deployed" }) });
  const post = (func: string) => call(gw, "/api/relay", { method: "POST", body: JSON.stringify({ func, auth: [] }) });
  assert.deepEqual(await (await post(good)).json(), { success: true, hash: "deployed" });
  assert.equal((await post(bad)).status, 403);
});

test("activate forwards the owner's rule ids to the agent; option-token reads are proxied", async () => {
  const gw = await gateway();
  seen.length = 0;
  assert.equal((await call(gw, "/api/agent/policies/p1/activate", { method: "POST", body: JSON.stringify({ rules: { market: 4, usdc: 5 } }) })).status, 200);
  assert.deepEqual(JSON.parse(seen.find((s) => s.path === "agent/policies/p1/activate")!.body), { rules: { market: 4, usdc: 5 } });
  for (const p of ["tokens?holder=CX", "exits", "redemptions?holder=CX"]) assert.equal((await call(gw, `/api/indexer/${p}`)).status, 200, p);
});

test("series check: concurrent misses share one indexer read, a new listing is seen after the gap, expired is refused", async () => {
  let reads = 0, t = 1_000_000_000_000;
  let rows = [{ id: 7, expiry: t / 1000 + 3600 }];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const live = seriesChecker(async () => (reads++, await gate, rows), () => t);
  const burst = Promise.all(Array.from({ length: 20 }, (_, i) => live([100 + i])));
  release();
  assert.deepEqual(await burst, Array(20).fill(false));
  assert.equal(reads, 1);
  assert.equal(await live([7]), true);
  assert.equal(await live([8]), false); // within the gap: no new read
  assert.equal(reads, 1);
  rows = [...rows, { id: 8, expiry: t / 1000 + 3600 }];
  t += 3001;
  assert.equal(await live([8]), true);
  assert.equal(reads, 2);
  t += 3_600_000;
  assert.equal(await live([7]), false);
});

test("the relay pays for a loan on our Blend pool, and for nothing else there", () => {
  const POOL = StrKey.encodeContract(Buffer.alloc(32, 7));
  const cfg = { market: MARKET, marketFns: DEFAULT_MARKET_FNS, accountFns: DEFAULT_ACCOUNT_FNS, loanPool: POOL };
  assert.equal(checkRelay(invokeB64(POOL, "submit"), cfg).fn, "submit");
  for (const fn of ["flash_loan", "new_auction", "set_status", "add_context_rule"]) assert.throws(() => checkRelay(invokeB64(POOL, fn), cfg), /HTTP 403/);
  assert.throws(() => checkRelay(invokeB64(POOL, "submit"), { ...cfg, loanPool: undefined }), /HTTP 403/);
});

test("a size under the contract's minimum never reaches a maker: its signed quote could not be used", async () => {
  const rows = [{ id: 7, expiry: 2e9, asset: "XLM" as const }, { id: 8, expiry: 2e9, asset: "BTC" as const }];
  const live = seriesChecker(async () => rows, () => 1e12);
  let asked = 0;
  const gw = await gateway({}, { seriesLive: live, seriesAsset: live.asset, rfq: async () => (asked++, { winner: null, quotes: [], dropped: [], why: "" }) as any });
  const ask = (leg: number, size: string) => call(gw, "/api/rfq", { method: "POST", body: JSON.stringify({ instrument: { type: "Put", legs: [leg] }, side: "buy", size }) });
  const small = await ask(7, "1.5");
  assert.equal(small.status, 400);
  assert.match(((await small.json()) as any).detail, /smallest option is 10 XLM/);
  assert.equal((await ask(8, "0.00001")).status, 400);
  assert.equal(asked, 0);
  assert.equal((await ask(7, "10")).status, 200);
  assert.equal((await ask(8, "0.0001")).status, 200);
});
