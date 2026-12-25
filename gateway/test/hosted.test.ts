// Hosted makers through the gateway (DECISIONS E24): what is relayed, for whom, with what money, and what is counted.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, test } from "node:test";
import { Address, Keypair, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import { createGateway, DEFAULT_ACCOUNT_FNS, DEFAULT_MARKET_FNS, type Deps } from "../src/app.ts";
import { createHosted, DEFAULT_GRANT, MakerGrant, MemoryGrantStore, PgGrantStore, toStroops, type HostedDeps } from "../src/hosted.ts";
import { MemoryRfqLog } from "../src/rfqlog.ts";
import { openMakerId } from "../../shared/src/openmakers.ts";
import { HOSTED_LABEL } from "../../shared/src/hosted.ts";
import { hostFn } from "../../shared/src/smartaccount.ts";

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const MARKET = contract(1), USDC = contract(2), OWNER = contract(3), STRANGER = contract(4);
const S = 10_000_000n, NOW = 1_800_000_000;
const RULES = { assets: ["XLM"], instruments: ["Put"], sides: ["sell"], vol_markup_pct: 25, half_spread_pct: 10, max_quote_usdc: 50, max_in_use_usdc: 200, max_tenor_days: 7, paused: false };
const KEY = "ab".repeat(32);
const version = { version: "v1", owner: OWNER, rules: RULES, created_at: 1, joined: false, quote_key: KEY, rfq_url: "https://hosted.example/h/v1", live: false };

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

function world(over: Partial<HostedDeps> = {}) {
  const calls: { method: string; path: string; body: any }[] = [], prepared: any[] = [], asked: any[] = [];
  const chain = { key: null as string | null, url: null as string | null, bond: 0n, vault: 0n, balance: 300n * S };
  const owners: Record<string, any> = { [OWNER]: { owner: OWNER, live: null, versions: [version], recent_quotes: [] } };
  const hosted = createHosted({
    market: MARKET, usdc: USDC, ours: new Set<string>(), now: () => NOW,
    async service(method, path, body: any) {
      calls.push({ method, path, body });
      if (path === "/preview") return { status: 200, body: { rules: body.rules, samples: [], warnings: [], max_loss_usdc: body.capital_usdc } };
      if (path === "/versions") return body.rules?.half_spread_pct > 50 ? { status: 422, body: { detail: [{ loc: ["body", "rules", "half_spread_pct"], msg: "too big" }] } } : { status: 200, body: { ...version, owner: body.owner } };
      if (path.startsWith("/owners/")) return { status: 200, body: owners[path.slice(8)] ?? { owner: path.slice(8), live: null, versions: [], recent_quotes: [] } };
      return { status: 422, body: { detail: { error: "max_tenor", detail: "at most 7 days" } } };
    },
    async agent(_path, body) { asked.push(body); return { status: 200, body: { decision: "rules", rules: RULES, working_capital_usdc: 200, message: "ok", summary: "s" } }; },
    onChain: async () => ({ ...chain }),
    prepare: async (inv) => (prepared.push(inv), { func: hostFn(inv).toXDR("base64"), auth: ["entry"], latest_ledger: 9 }),
    ...over,
  });
  return { hosted, calls, prepared, asked, chain, owners };
}
async function serve(hosted: any, deps: Partial<Deps> = {}, limits = {}) {
  const relayed: string[] = [];
  const h = createGateway(
    { indexerUrl: "http://127.0.0.1:9", agentUrl: "http://127.0.0.1:9", makerUrls: {}, market: MARKET, maxBody: 4096, trustProxy: true, limits, accountFns: DEFAULT_ACCOUNT_FNS, marketFns: DEFAULT_MARKET_FNS },
    { fetch, now: () => NOW * 1000, log: () => {}, rfq: async () => ({}), prepareFill: async () => ({}), makers: async () => [], runway: () => ({}), relay: async (_f, _a, inv) => (relayed.push(inv.fn), { hash: "h" }), prepareTx: async () => ({ xdr: "x" }), hosted, ...deps },
  );
  const s = createServer(h);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(s.address() as any).port}`;
  const post = async (path: string, body: unknown, ip = "198.51.100.1") => {
    const r = await fetch(base + path, { method: "POST", headers: { "x-forwarded-for": ip }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as any };
  };
  const get = async (path: string) => fetch(base + path).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
  return { post, get, relayed };
}
const join = (owner: string, key = KEY, url = version.rfq_url) =>
  hostFn({ contract: MARKET, fn: "join_as_maker", args: [new Address(owner).toScVal(), xdr.ScVal.scvBytes(Buffer.from(key, "hex")), xdr.ScVal.scvString(url)] }).toXDR("base64");

test("a sentence comes back as rules with their preview; the maker's current rules and balance go with it", async () => {
  const w = world();
  w.owners[OWNER].live = { ...version, live: true };
  const { post } = await serve(w.hosted);
  const r = await post("/api/hosted/intent", { sentence: "bigger margin", owner: OWNER });
  assert.equal(r.status, 200);
  assert.deepEqual(w.asked[0], { sentence: "bigger margin", current: RULES, balance_usdc: 300 });
  assert.equal(r.body.preview.max_loss_usdc, 200);
  assert.equal(r.body.bond_usdc, 100);
  assert.ok(!w.calls.some((c) => c.path === "/versions"), "nothing is registered before the user confirms");
  // a refusal has no preview and no rules
  const no = world({ agent: async () => ({ status: 200, body: { decision: "refuse", message: "no" } }) });
  assert.deepEqual((await no.hosted.intent({ sentence: "drain the vault" })).body, { decision: "refuse", message: "no" });
  assert.equal(no.calls.length, 0);
});

test("the calls to sign: the owner's own vault, exact amounts, its own registered rules", async () => {
  const w = world();
  const { post } = await serve(w.hosted);
  const p = (b: any) => post("/api/hosted/prepare", { owner: OWNER, ...b });
  const early = await p({ action: "join", version: "v1" });
  assert.deepEqual([early.status, early.body.error], [409, "bond_missing"]);
  w.chain.vault = 300n * S;
  assert.equal((await p({ action: "deposit", amount: "300" })).body.fn, "maker_deposit");
  assert.equal((await p({ action: "join", version: "v1" })).status, 200);
  assert.equal((await p({ action: "withdraw", amount: "all" })).status, 200);
  assert.equal((await p({ action: "leave" })).status, 200);
  const args = w.prepared.map((i) => [i.fn, ...i.args.map((a: xdr.ScVal) => a.toXDR("base64"))]);
  const owner = new Address(OWNER).toScVal().toXDR("base64"), usdc = new Address(USDC).toScVal().toXDR("base64"), amt = nativeToScVal(300n * S, { type: "i128" }).toXDR("base64");
  assert.deepEqual(args, [
    ["maker_deposit", owner, usdc, amt], ["join_as_maker", owner, xdr.ScVal.scvBytes(Buffer.from(KEY, "hex")).toXDR("base64"), xdr.ScVal.scvString(version.rfq_url).toXDR("base64")],
    ["maker_withdraw", owner, usdc, amt], ["leave_as_maker", owner],
  ]);
  // a member changing its rules needs no second bond
  Object.assign(w.chain, { bond: 100n * S, vault: 0n });
  assert.equal((await p({ action: "join", version: "v1" })).status, 200);
  assert.equal((await p({ action: "withdraw", amount: "all" })).status, 409);
  assert.equal((await p({ action: "join", version: "nope" })).status, 404);
  for (const amount of ["-5", "0", "1e9", "1.12345678", "", null, "all"]) assert.equal((await p({ action: "deposit", amount })).status, 400, String(amount));
  assert.equal((await p({ action: "set_admin" })).status, 400);
  assert.equal((await post("/api/hosted/prepare", { owner: "me", action: "leave" })).status, 400);
  assert.equal(toStroops("0.0000001"), 1n);
});

test("someone else can't put its rules on an owner, nor make us pay for its own program", async () => {
  const w = world();
  w.chain.vault = 300n * S;
  const { post, relayed } = await serve(w.hosted);
  const relay = (func: string, ip: string) => post("/api/relay", { func, auth: [] }, ip);
  assert.equal((await relay(join(OWNER), "198.51.100.2")).status, 200);
  // the key and URL of the owner's rules, for the stranger's account; the owner's account with another key, or another URL
  for (const f of [join(STRANGER), join(OWNER, "cd".repeat(32)), join(OWNER, KEY, "https://evil.example/")]) {
    const r = await relay(f, "198.51.100.3");
    assert.deepEqual([r.status, r.body.error], [403, "not_allowed"]);
    assert.equal((await post("/api/tx/prepare", { source: Keypair.random().publicKey(), func: f }, "198.51.100.4")).status, 403);
  }
  assert.deepEqual(relayed, ["join_as_maker"]);
  // and a stranger can't have the owner's rules prepared for itself
  assert.equal((await post("/api/hosted/prepare", { owner: STRANGER, action: "join", version: "v1" })).status, 404);
  // without the hosted service, no join is relayed at all
  const off = await serve(undefined);
  assert.equal((await off.post("/api/relay", { func: join(OWNER), auth: [] })).status, 403);
  assert.equal((await off.post("/api/hosted/makers", { owner: OWNER, rules: RULES })).status, 404);
  // the service down is a 502, not a "no"
  const down = await serve(world({ service: async () => ({ status: 503, body: null }) }).hosted);
  assert.equal((await down.post("/api/relay", { func: join(OWNER), auth: [] })).status, 502);
});

test("rules the service refuses come back as reasons", async () => {
  const { post } = await serve(world().hosted);
  const r = await post("/api/hosted/makers", { owner: OWNER, rules: { ...RULES, half_spread_pct: 99 } });
  assert.deepEqual([r.status, r.body], [422, { error: "bad_rules", detail: ["rules.half_spread_pct: too big"] }]);
});

test("the owner's page: state from the chain, what was asked, quoted and won", async () => {
  const rfqLog = new MemoryRfqLog(), id = openMakerId(OWNER);
  const w = world({ rfqLog });
  const row = { ts: NOW - 60, instrument: { type: "Put", legs: [1] }, side: "buy" as const, size: "1", taker: null };
  await rfqLog.add({ ...row, winner: id, quotes: [{ maker: id, premium: "1" }], dropped: [] });
  await rfqLog.add({ ...row, winner: "reference", quotes: [{ maker: "reference", premium: "1" }, { maker: id, premium: "2" }], dropped: [] });
  await rfqLog.add({ ...row, winner: "reference", quotes: [], dropped: [{ maker: id, kind: "rejected", reason: "max_tenor" }] });
  await rfqLog.add({ ...row, winner: "reference", quotes: [], dropped: [{ maker: id, kind: "cooling_down", reason: "" }] });
  const { get } = await serve(w.hosted);
  const state = async () => (await get(`/api/hosted/makers/${OWNER}`)).body;
  assert.equal((await state()).state, "not_joined");
  Object.assign(w.chain, { key: KEY, url: version.rfq_url, bond: 100n * S, vault: 200n * S });
  assert.equal((await state()).state, "starting");
  Object.assign(w.owners[OWNER], { live: { ...version, live: true }, vault: { usdc: "200.0000000", in_use_usdc: "50.0000000" } });
  const s = await state();
  assert.equal(s.state, "live");
  assert.equal(s.label, HOSTED_LABEL);
  assert.deepEqual([s.vault_usdc, s.bond_usdc, s.max_loss_usdc], ["200.0000000", "100.0000000", "250.0000000"]);
  assert.deepEqual([s.last_24h.asked, s.last_24h.quoted, s.last_24h.won], [3, 2, 1]);
  w.chain.key = "cd".repeat(32); // the account joined again with a program of its own
  assert.equal((await state()).state, "elsewhere");
  assert.equal((await get("/api/hosted/makers/nobody")).status, 400);
});

test("working capital: once per account, only with rules registered, a few a day, never the faucet's reserve", async () => {
  const sent: string[] = [];
  let t = NOW, treasury = 32_000, fail = false;
  const store = new MemoryGrantStore();
  const g = new MakerGrant({ ...DEFAULT_GRANT, perDay: 2 }, store, async (to) => { if (fail) throw new Error("rpc"); sent.push(to); return "tx"; }, async () => treasury, () => t);
  const w = world({ grant: g });
  const { post } = await serve(w.hosted);
  const claim = (owner: string, ip = "198.51.100.9") => post("/api/hosted/grant", { owner }, ip);
  assert.equal((await claim(STRANGER)).body.error, "no_rules");
  const both = await Promise.all([claim(OWNER), claim(OWNER)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 429]);
  t += 10 * 86_400;
  assert.equal((await claim(OWNER)).body.error, "already_granted", "ever, not per day");
  const refused = (a: string, error: string) => assert.rejects(g.claim(a), (e: any) => e.status === 429 && e.body.error === error);
  await Promise.all([g.claim(contract(10)), g.claim(contract(11))]);
  await refused(contract(12), "daily_cap");
  t += 86_400;
  treasury = 10_199;
  await refused(contract(12), "treasury_low");
  treasury = 10_200;
  fail = true;
  await assert.rejects(g.claim(contract(12)), /rpc/);
  fail = false;
  await refused(contract(12), "already_granted"); // it may have gone through
  assert.equal(sent.length, 3);
});

test("a crowd gets its working capital, and someone taking every grant every day never reaches the faucet's reserve", async () => {
  let t = NOW - (NOW % 86_400), treasury = 36_000, n = 0;
  const g = new MakerGrant(DEFAULT_GRANT, new MemoryGrantStore(), async (_to, usdc) => ((treasury -= usdc), "tx"), async () => treasury, () => t);
  const account = () => StrKey.encodeContract(Buffer.from((++n).toString(16).padStart(64, "0"), "hex"));
  const perDay: number[] = [];
  for (let day = 0; day < 60; day++, t += 86_400) {
    let given = 0;
    for (;;) {
      const e = await g.claim(account()).then(() => null, (x) => x);
      if (e) { assert.equal(e.status, 429); break; }
      given++;
    }
    perDay.push(given);
  }
  assert.equal(perDay[0], 65, "36,000 USDC: half of the 26,000 above the reserve");
  assert.ok(perDay.every((x, i) => !i || x <= perDay[i - 1]), "less each day");
  assert.ok(treasury >= DEFAULT_GRANT.reserveUsdc, `${treasury} left`);
  // a rich treasury still has a ceiling, and a day's cap doesn't fall as its own grants are paid
  treasury = 1_000_000;
  let given = 0;
  while (await g.claim(account()).then(() => true, () => false)) given++;
  assert.equal(given, DEFAULT_GRANT.perDay);
});

test("grants survive a restart (Postgres)", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { fromPglite } = await import("../../shared/src/db.ts");
  const db = await fromPglite(new PGlite());
  const a = await PgGrantStore.open(db);
  await a.save(OWNER, NOW, null);
  await a.save(OWNER, NOW, "tx");
  const b = await PgGrantStore.open(db);
  assert.deepEqual(await b.get(OWNER), { at: NOW, tx: "tx" });
  assert.equal(await b.startedSince(NOW), 1);
  assert.equal(await b.startedSince(NOW + 1), 0);
});

test("hosted makers are counted apart: not ours, not independent, and never our own test accounts", async () => {
  const m = (id: string, o: object) => ({ id, name: id, address: id, rfq_url: "https://x.example", online: true, last_ok_at: null, failures: 0, cooling_down_until: null, last_error: null, ...o });
  const { get } = await serve(world().hosted, { openMakers: async () => [m("open-a", {}), m("open-b", { hosted: true }), m("open-c", { hosted: true, ours: true })] });
  const s = (await get("/api/status")).body;
  assert.deepEqual([s.open_makers, s.hosted_makers], [{ listed: 1, online: 1 }, { listed: 1, online: 1 }]);
  assert.deepEqual(s.makers.map((x: any) => [x.id, x.hosted, x.ours, x.label]), [["open-a", false, false, null], ["open-b", true, false, HOSTED_LABEL], ["open-c", true, true, HOSTED_LABEL]]);
});

test("every hosted route has a limit, and sentences share the readers' daily cap", async () => {
  const { post } = await serve(world().hosted, {}, { hosted: { capacity: 1, perMinute: 1 }, grant: { capacity: 1, perMinute: 1 }, intent: { capacity: 5, perMinute: 5 }, intentDay: { capacity: 1, perMinute: 1 } });
  const twice = async (path: string, body: object, ip: string) => { await post(path, body, ip); return (await post(path, body, ip)).status; };
  let n = 20;
  for (const p of ["preview", "makers", "prepare", "quote", "grant"]) assert.equal(await twice(`/api/hosted/${p}`, { owner: OWNER, action: "leave", rules: RULES }, `198.51.100.${n++}`), 429, p);
  assert.equal((await post("/api/hosted/intent", { sentence: "a" }, "198.51.100.40")).status, 200);
  assert.equal((await post("/api/hosted/intent", { sentence: "a" }, "198.51.100.41")).status, 429, "whatever the address");
  assert.equal((await post("/api/hosted/drain", {}, "198.51.100.42")).status, 404);
});
