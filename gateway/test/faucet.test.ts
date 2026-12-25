// Faucet (limits, two-step USDC for classic accounts, smart accounts, daily cap,
// concurrency, Postgres store), the classic-wallet submit checks, and the
// faucet treasury's runway rows. The clock comes from FAKE_DAY when the date
// tests run (scripts/date-test.sh), so every day through 2027-02-28 is covered.
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { createServer, type Server } from "node:http";
import { Account, Asset, Keypair, Operation, StrKey, TransactionBuilder, Networks, Address, xdr } from "@stellar/stellar-sdk";
import { Faucet, FaucetError, MemoryFaucetStore, PgFaucetStore, DEFAULT_FAUCET, type FaucetChain, type FaucetStore } from "../src/faucet.ts";
import { checkSubmit, createGateway, DEFAULT_ACCOUNT_FNS, DEFAULT_MARKET_FNS, HttpError } from "../src/app.ts";
import { computeRunway, needsTopUp, needsUsdcSwap, treasuryAlert } from "../../shared/src/runway.ts";

const DAY = 86_400;
const T0 = Math.floor(Date.parse(`${process.env.FAKE_DAY ?? new Date().toISOString().slice(0, 10)}T00:00:00Z`) / 1000) + 3600;
const MARKET = StrKey.encodeContract(Buffer.alloc(32, 7));
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const USDC_ID = `USDC:${USDC_ISSUER}`;

function fakeChain(accounts: Record<string, { exists: boolean; usdcTrustline: boolean }> = {}) {
  const sent: { kind: string; to: string; amount: number; create?: boolean }[] = [];
  let n = 0;
  const chain: FaucetChain = {
    async account(a) {
      await new Promise((r) => setTimeout(r, 5));
      return accounts[a] ?? { exists: false, usdcTrustline: false };
    },
    async sendXlm(to, amount, create) {
      sent.push({ kind: "xlm", to, amount, create });
      accounts[to] = { exists: true, usdcTrustline: accounts[to]?.usdcTrustline ?? false };
      return `xlm${++n}`;
    },
    async sendUsdc(to, amount) {
      if (to.startsWith("G") && !accounts[to]?.usdcTrustline) throw new Error("op_no_trust");
      sent.push({ kind: "usdc", to, amount });
      return `usdc${++n}`;
    },
    async trustlineXdr(a) {
      return `trust-${a.slice(0, 4)}`;
    },
  };
  return { chain, sent, accounts };
}

function faucet(store: FaucetStore = new MemoryFaucetStore(), cfg = DEFAULT_FAUCET, accounts = {}) {
  let now = T0;
  const f = fakeChain(accounts);
  return { fc: new Faucet(cfg, store, f.chain, () => now), ...f, tick: (s: number) => (now += s), at: () => now };
}

const G = () => Keypair.random().publicKey();
const C = () => StrKey.encodeContract(Keypair.random().rawPublicKey());

test("new classic account: XLM creates it, USDC waits for the trustline, then completes; then 24 h cooldown", async () => {
  const { fc, sent, accounts, tick } = faucet();
  const a = G();
  const r1 = await fc.claim(a, "1.1.1.1");
  assert.deepEqual(sent, [{ kind: "xlm", to: a, amount: 20, create: true }]);
  assert.equal(r1.complete, false);
  assert.equal(r1.usdc.tx, null);
  assert.equal((r1.usdc as any).trustline.xdr, `trust-${a.slice(0, 4)}`);
  // the wallet adds the trustline, then calls again: only USDC goes out
  accounts[a].usdcTrustline = true;
  tick(120);
  const r2 = await fc.claim(a, "1.1.1.1");
  assert.equal(r2.complete, true);
  assert.deepEqual(sent.map((s) => s.kind), ["xlm", "usdc"]);
  assert.equal(r2.usdc.tx, "usdc2");
  await assert.rejects(fc.claim(a, "2.2.2.2"), (e: any) => e instanceof FaucetError && e.status === 429 && e.body.error === "already_claimed");
  tick(DAY - 200);
  await assert.rejects(fc.claim(a, "2.2.2.2"), /already_claimed/);
  tick(100); // 24 h after the first call
  const r3 = await fc.claim(a, "2.2.2.2");
  assert.equal(r3.complete, true);
  assert.equal(sent.filter((s) => s.kind === "xlm").at(-1)!.create, false, "existing account: payment, not create");
});

test("smart account (C...): XLM and USDC in one call, no trustline", async () => {
  const { fc, sent } = faucet();
  const c = C();
  const r = await fc.claim(c, "1.1.1.1");
  assert.equal(r.complete, true);
  assert.deepEqual(sent.map((s) => [s.kind, s.to]), [["xlm", c], ["usdc", c]]);
});

test("addresses: muxed, secret keys and garbage are refused", async () => {
  const { fc, sent } = faucet();
  const kp = Keypair.random();
  const muxed = StrKey.encodeMed25519PublicKey(Buffer.concat([kp.rawPublicKey(), Buffer.alloc(8, 1)]));
  for (const bad of [muxed, kp.secret(), "hello", ""]) {
    await assert.rejects(fc.claim(bad, "1.1.1.1"), (e: any) => e.status === 400 && e.body.error === "bad_address", bad.slice(0, 4));
  }
  assert.equal(sent.length, 0);
});

test("daily cap: grants per UTC day, reset at midnight", async () => {
  const { fc, tick, at } = faucet(new MemoryFaucetStore(), { ...DEFAULT_FAUCET, dailyCap: 3 });
  for (let i = 0; i < 3; i++) await fc.claim(C(), "1.1.1.1");
  await assert.rejects(fc.claim(C(), "1.1.1.1"), (e: any) => e.status === 429 && e.body.error === "daily_cap");
  tick(DAY - (at() % DAY)); // next UTC midnight
  assert.equal((await fc.claim(C(), "1.1.1.1")).complete, true);
});

test("an unfinished grant can be completed even when the daily cap is reached", async () => {
  const { fc, accounts } = faucet(new MemoryFaucetStore(), { ...DEFAULT_FAUCET, dailyCap: 1 });
  const a = G();
  await fc.claim(a, "1.1.1.1"); // XLM only
  accounts[a].usdcTrustline = true;
  assert.equal((await fc.claim(a, "1.1.1.1")).complete, true);
});

test("parallel requests for one address send once", async () => {
  const { fc, sent } = faucet();
  const c = C();
  const rs = await Promise.allSettled([fc.claim(c, "1"), fc.claim(c, "2"), fc.claim(c, "3")]);
  assert.equal(sent.filter((s) => s.kind === "xlm").length, 1);
  assert.equal(sent.filter((s) => s.kind === "usdc").length, 1);
  assert.equal(rs.filter((r) => r.status === "fulfilled").length, 1);
});

test("a failed send leaves the grant open for a retry, without double-sending what went out", async () => {
  const store = new MemoryFaucetStore();
  const { fc, sent, chain } = faucet(store) as any;
  const c = C();
  const orig = chain.sendUsdc;
  chain.sendUsdc = async () => {
    throw new Error("tx_bad_seq");
  };
  await assert.rejects(fc.claim(c, "1"), /tx_bad_seq/);
  chain.sendUsdc = orig;
  const r = await fc.claim(c, "1");
  assert.equal(r.complete, true);
  assert.equal(sent.filter((s: any) => s.kind === "xlm").length, 1);
});

test("PgFaucetStore (PGlite): same limits through Postgres", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { fromPglite } = await import("../../shared/src/db.ts");
  const store = await PgFaucetStore.open(await fromPglite(new PGlite()));
  const { fc, accounts, tick, at } = faucet(store, { ...DEFAULT_FAUCET, dailyCap: 2 });
  const a = G();
  await fc.claim(a, "1.1.1.1");
  const g = await store.latest(a);
  assert.equal(g!.xlm_tx, "xlm1");
  assert.equal(g!.usdc_at, null);
  accounts[a].usdcTrustline = true;
  assert.equal((await fc.claim(a, "1.1.1.1")).complete, true);
  await assert.rejects(fc.claim(a, "1.1.1.1"), /already_claimed/);
  await fc.claim(C(), "1");
  await assert.rejects(fc.claim(C(), "1"), /daily_cap/);
  assert.deepEqual(await store.sentSince(at() - DAY), { grants: 2, xlm_parts: 2, usdc_parts: 2 });
  tick(DAY);
  assert.equal((await fc.claim(a, "1")).complete, true);
});

// ---------------------------------------------------------- classic wallet submit checks
const kp = Keypair.random();
const build = (ops: xdr.Operation[], sign = true) => {
  const b = new TransactionBuilder(new Account(kp.publicKey(), "1"), { fee: "100", networkPassphrase: Networks.TESTNET }).setTimeout(60);
  for (const o of ops) b.addOperation(o);
  const tx = b.build();
  if (sign) tx.sign(kp);
  return tx.toXDR();
};
const hostFunc = (contract: string, fn: string) =>
  xdr.HostFunction.hostFunctionTypeInvokeContract(new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args: [] }));
const invoke = (contract: string, fn: string) => Operation.invokeHostFunction({ func: hostFunc(contract, fn), auth: [] });
const cfg = { market: MARKET, marketFns: DEFAULT_MARKET_FNS, usdcAsset: USDC_ID, networkPassphrase: Networks.TESTNET };

test("checkSubmit: USDC trustline and allow-listed market calls only, signed, one op", () => {
  assert.equal(checkSubmit(build([Operation.changeTrust({ asset: new Asset("USDC", USDC_ISSUER) })]), cfg).kind, "usdc_trustline");
  assert.equal(checkSubmit(build([invoke(MARKET, "fill_rfq")]), cfg).fn, "fill_rfq");
  assert.equal(checkSubmit(build([invoke(MARKET, "claim_to")]), cfg).fn, "claim_to");
  const refused = (b64: string, status: number, re: RegExp) =>
    assert.throws(() => checkSubmit(b64, cfg), (e: any) => e instanceof HttpError && e.status === status && re.test(JSON.stringify(e.body)));
  refused(build([Operation.changeTrust({ asset: new Asset("USDC", Keypair.random().publicKey()) })]), 403, /only a trustline/);
  refused(build([invoke(MARKET, "set_admin")]), 403, /not relayed/);
  refused(build([invoke(StrKey.encodeContract(Buffer.alloc(32, 9)), "transfer")]), 403, /not_allowed/);
  refused(build([Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: "1" })]), 403, /payment/);
  refused(build([invoke(MARKET, "fill_rfq"), invoke(MARKET, "claim")]), 403, /exactly one/);
  refused(build([invoke(MARKET, "fill_rfq")], false), 400, /unsigned/);
  refused(build([Operation.changeTrust({ asset: new Asset("USDC", USDC_ISSUER), source: Keypair.random().publicKey() })]), 403, /transaction source/);
  refused("AAAA", 400, /bad_xdr/);
  // fee bump around an allowed inner transaction
  const inner = TransactionBuilder.fromXDR(build([invoke(MARKET, "fill_rfq")]), Networks.TESTNET) as any;
  const fb = TransactionBuilder.buildFeeBumpTransaction(kp, "200", inner, Networks.TESTNET);
  fb.sign(kp);
  refused(fb.toXDR(), 403, /fee-bump/);
});

// ---------------------------------------------------------- routes
const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));
async function gw(f: Faucet, prepared: any[] = []) {
  const h = createGateway(
    {
      indexerUrl: "http://127.0.0.1:9", agentUrl: "http://127.0.0.1:9", makerUrls: {}, market: MARKET, maxBody: 4096, trustProxy: true,
      limits: { faucet: { capacity: 2, perMinute: 1 / 60 }, write: { capacity: 10, perMinute: 10 }, relay: { capacity: 10, perMinute: 10 } },
      accountFns: DEFAULT_ACCOUNT_FNS, marketFns: DEFAULT_MARKET_FNS, usdcAsset: USDC_ID, networkPassphrase: Networks.TESTNET,
    },
    {
      fetch, now: () => Date.now(), log: () => {}, rfq: async () => ({}), prepareFill: async () => ({}), relay: async () => ({}), makers: async () => [], runway: () => ({}),
      faucet: f,
      trustlineXdr: async (a) => `trust-${a}`,
      prepareTx: async (source, func) => (prepared.push({ source, func }), { xdr: "assembled" }),
      submitTx: async (tx) => ({ hash: Buffer.from(tx.hash()).toString("hex"), status: "SUCCESS" }),
    },
  );
  const s = createServer(h);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${(s.address() as any).port}`;
}
const post = (base: string, path: string, body: unknown, ip = "198.51.100.1") =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify(body) });

test("routes: /api/faucet, per-IP limit, /api/faucet/trustline, /api/tx/prepare and /api/tx/submit", async () => {
  const { fc } = faucet();
  const prepared: any[] = [];
  const base = await gw(fc, prepared);
  const c = C();
  const r = await post(base, "/api/faucet", { address: c });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).complete, true);
  assert.equal((await post(base, "/api/faucet", { address: c })).status, 429); // already claimed (cooldown)
  const limited = await post(base, "/api/faucet", { address: C() }); // third call from this IP within the hour
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.equal((await post(base, "/api/faucet", { address: "M123" }, "198.51.100.2")).status, 400);
  assert.equal((await post(base, "/api/faucet", {}, "198.51.100.3")).status, 400);
  const a = G();
  const t = await post(base, "/api/faucet/trustline", { address: a });
  assert.equal((await t.json()).xdr, `trust-${a}`);
  assert.equal((await post(base, "/api/faucet/trustline", { address: c })).status, 400);
  // prepare: G source + an allow-listed market call only
  const func = hostFunc(MARKET, "fill_rfq").toXDR("base64");
  assert.equal((await post(base, "/api/tx/prepare", { source: a, func })).status, 200);
  assert.deepEqual(prepared, [{ source: a, func }]);
  assert.equal((await post(base, "/api/tx/prepare", { source: c, func })).status, 400);
  const bad = hostFunc(MARKET, "upgrade").toXDR("base64");
  assert.equal((await post(base, "/api/tx/prepare", { source: a, func: bad })).status, 403);
  const sub = await post(base, "/api/tx/submit", { xdr: build([Operation.changeTrust({ asset: new Asset("USDC", USDC_ISSUER) })]) });
  assert.equal(sub.status, 200);
  assert.equal((await sub.json()).kind, "usdc_trustline");
  assert.equal((await post(base, "/api/tx/submit", { xdr: build([invoke(MARKET, "set_paused")]) })).status, 403);
});

// ---------------------------------------------------------- treasury runway
test("runway: faucet treasury rows, friendbot top-up and DEX swap triggers", () => {
  const now = T0;
  const obs = (xlm: number, usdc: number, sentX: number, sentU: number) => ({
    now, feePayers: [], makers: [], agentAccounts: [],
    treasury: { address: "GTREAS", xlm, usdc, sent72h: { xlm: sentX, usdc: sentU }, capPerDay: { xlm: 4000, usdc: 20000 } },
  });
  const quiet = computeRunway(obs(9000, 8000, 60, 300));
  const row = (r: any, asset: string) => r.rows.find((x: any) => x.kind === "faucet_treasury" && x.asset === asset);
  assert.equal(row(quiet, "USDC").burn_per_day, 100);
  assert.equal(row(quiet, "XLM").burn_per_day, 20);
  assert.deepEqual(quiet.manual_refills, [], "the treasury refills itself");
  assert.equal(needsUsdcSwap(quiet), null);
  assert.equal(needsTopUp(quiet).length, 0);
  const busy = computeRunway(obs(2500, 2000, 6000, 30000));
  assert.ok(needsUsdcSwap(busy));
  assert.equal(needsTopUp(busy)[0].kind, "faucet_treasury");
  assert.match(row(busy, "USDC").action, /swap XLM -> USDC/);
  assert.deepEqual(busy.manual_refills, []);
});

test("treasury alert: under 10,000 USDC it says what to do, for the XLM it really has", () => {
  const address = "GTREAS", at = (usdc: number, xlm: number | null) => treasuryAlert({ address, usdc, xlm });
  assert.equal(at(10_000, 0), null);
  assert.match(at(9_999.9, 28_000)!, /holds 9999 USDC, under 10000.*get-usdc\.sh ombrelle-treasury 5000\. If the testnet DEX refuses.*GTREAS/);
  assert.match(at(4_000, 3_500)!, /get-usdc\.sh ombrelle-treasury 2500\./, "never spends the faucet's last 1,000 XLM");
  for (const xlm of [1_200, 0, null]) {
    assert.doesNotMatch(at(4_000, xlm)!, /get-usdc/);
    assert.match(at(4_000, xlm)!, /faucet\.circle\.com \(address GTREAS\)/);
  }
});

// ---------------------------------------------------------- RFQ log
test("RFQ log: every /api/rfq is recorded with each maker's answer, takers pseudonymised; GET /api/rfqs", async () => {
  const { MemoryRfqLog, PgRfqLog, pseudonym } = await import("../src/rfqlog.ts");
  const { PGlite } = await import("@electric-sql/pglite");
  const { fromPglite } = await import("../../shared/src/db.ts");
  for (const log of [new MemoryRfqLog(), await PgRfqLog.open(await fromPglite(new PGlite()))]) {
    const taker = G();
    const h = createGateway(
      { indexerUrl: "http://127.0.0.1:9", agentUrl: "http://127.0.0.1:9", makerUrls: {}, market: MARKET, maxBody: 4096, trustProxy: true, accountFns: [], marketFns: DEFAULT_MARKET_FNS },
      {
        fetch, now: () => T0 * 1000, log: () => {}, prepareFill: async () => ({}), relay: async () => ({}), makers: async () => [], runway: () => ({}),
        rfq: async () => ({
          winner: { maker_id: "mistral" },
          quotes: [{ maker_id: "mistral", premium: "0.0026", unit_price: "0.00026" }, { maker_id: "reference", premium: "0.0032", unit_price: "0.00032" }],
          dropped: [{ makerId: "sirocco", makerName: "Sirocco", kind: "timeout", reason: "no answer within 4000 ms" }],
        }),
        rfqLog: log,
      },
    );
    const s = createServer(h);
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(s.address() as any).port}`;
    const r = await post(base, "/api/rfq", { instrument: { type: "Put", legs: [39] }, side: "buy", size: 10, taker });
    assert.equal(r.status, 200);
    const got = await (await fetch(`${base}/api/rfqs?since=${T0 - 10}`)).json();
    assert.equal(got.rfqs.length, 1);
    const rec = got.rfqs[0];
    assert.equal(rec.winner, "mistral");
    assert.deepEqual(rec.quotes.map((q: any) => q.maker), ["mistral", "reference"]);
    assert.deepEqual(rec.dropped, [{ maker: "sirocco", kind: "timeout", reason: "no answer within 4000 ms" }]);
    assert.equal(rec.taker, pseudonym(taker));
    assert.ok(!JSON.stringify(got).includes(taker), "the taker never appears in clear");
    assert.equal((await (await fetch(`${base}/api/rfqs?since=${T0 + 10}`)).json()).rfqs.length, 0);
  }
});

test("GET /api/calibration: pending until the first computation, then compact or full", async () => {
  let c: any = null;
  const h = createGateway(
    { indexerUrl: "http://127.0.0.1:9", agentUrl: "http://127.0.0.1:9", makerUrls: {}, market: MARKET, maxBody: 4096, trustProxy: true, accountFns: [], marketFns: DEFAULT_MARKET_FNS },
    { fetch, now: () => Date.now(), log: () => {}, rfq: async () => ({}), prepareFill: async () => ({}), relay: async () => ({}), makers: async () => [], runway: () => ({}), calibration: () => c },
  );
  const s = createServer(h);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(s.address() as any).port}`;
  assert.equal((await (await fetch(`${base}/api/calibration`)).json()).pending, true);
  c = { full: { fills: [1, 2] }, compact: { vol: [] } };
  assert.deepEqual(await (await fetch(`${base}/api/calibration`)).json(), { vol: [] });
  assert.deepEqual(await (await fetch(`${base}/api/calibration?full=1`)).json(), { fills: [1, 2] });
});
