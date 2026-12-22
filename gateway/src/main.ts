// Ombrelle public gateway (see app.ts for the routes).
//
//   node gateway/src/main.ts          # local: proxies the pm2 services on localhost
//   Aiven: gateway/Containerfile, env INDEXER_URL, AGENT_URL, KEEPER_URL, MAKER_URLS, INTERNAL_TOKEN,
//          CHANNELS_API_KEY (secret), GATEWAY_FEE_SECRET (secret), TREASURY_SECRET (secret, faucet), ALLOWED_ORIGINS, DATABASE_URL,
//          FAUCET_DAILY_CAP (grants per UTC day, default 200)
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { loadDeployment, loadEnv, log, ROOT } from "../../shared/src/chain.ts";
import { connectPg, databaseUrl, Kv } from "../../shared/src/db.ts";
import { liveAggregator, loadMakerConfig } from "../../shared/src/makers.ts";
import { quoteFromJson, quoteToJson, sideName, simulateRaw } from "../../shared/src/quote.ts";
import { fillInvocation, verifyQuote, type RfqResponse } from "../../shared/src/rfq.ts";
import { computeRunway, friendbotTopUp, gatherRunway, needsTopUp, needsUsdcSwap, sacBalanceReader, type AccountsFile, type Runway } from "../../shared/src/runway.ts";
import { hostFn, prepareAuth, submitChannels, submitDirect, type Invocation } from "../../shared/src/smartaccount.ts";
import { createGateway, decodeInvocation, DEFAULT_ACCOUNT_FNS, DEFAULT_MARKET_FNS } from "./app.ts";
import { MemoryRfqLog, PgRfqLog } from "./rfqlog.ts";
import { compact as compactCalibration, computeCalibration, gatherCalibration, noetherHedge, type Asset, type Calibration, type Candle } from "../../shared/src/calibration.ts";
import { nativeToScVal, scValToNative } from "@stellar/stellar-sdk";
import { DEFAULT_FAUCET, Faucet, MemoryFaucetStore, PgFaucetStore, type FaucetConfig } from "./faucet.ts";
import { prepareWalletTx, submitWalletTx, swapXlmToUsdc, treasuryChain, trustlineXdr, USDC_ASSET_ID } from "./treasury.ts";
import { Horizon } from "@stellar/stellar-sdk";
import { HORIZON } from "../../shared/src/runway.ts";

loadEnv();
const PORT = Number(process.env.PORT ?? process.env.GATEWAY_PORT ?? 8790);
const HOST = process.env.HOST ?? "127.0.0.1";
const d = loadDeployment();
const accounts: AccountsFile = JSON.parse(readFileSync(join(ROOT, "deployments", "testnet-accounts.json"), "utf8"));
const feePayerAddress = accounts.fee_payers.find((f) => f.id === "gateway")!.address;
const feePayer = process.env.GATEWAY_FEE_SECRET ? Keypair.fromSecret(process.env.GATEWAY_FEE_SECRET) : null;
if (feePayer && feePayer.publicKey() !== feePayerAddress) throw new Error("GATEWAY_FEE_SECRET does not match the gateway fee payer in deployments/testnet-accounts.json");

const makerCfg = loadMakerConfig(); // MAKER_URLS overrides the localhost endpoints
const makerUrls = Object.fromEntries(makerCfg.map((m) => [m.id, m.rfq_url]));
const agg = liveAggregator(d.market, feePayerAddress);
const internalToken = process.env.INTERNAL_TOKEN || undefined;
const agentUrl = process.env.AGENT_URL ?? "http://localhost:8784";
const indexerUrl = process.env.INDEXER_URL ?? "http://localhost:8782";

// ------------------------------------------------------------------ runway (refreshed every 6 h, top-ups at most daily)
const db = databaseUrl() ? await connectPg(databaseUrl()!, { max: 2 }) : null;
const kv = db ? await Kv.open(db, "runway") : null;

// ------------------------------------------------------------------ faucet (treasury key on the gateway only)
const treasuryAddress = accounts.faucet_treasury?.address;
const treasury = process.env.TREASURY_SECRET ? Keypair.fromSecret(process.env.TREASURY_SECRET) : null;
if (treasury && treasury.publicKey() !== treasuryAddress) throw new Error("TREASURY_SECRET does not match faucet_treasury in deployments/testnet-accounts.json");
const faucetCfg: FaucetConfig = { ...DEFAULT_FAUCET, dailyCap: Number(process.env.FAUCET_DAILY_CAP ?? DEFAULT_FAUCET.dailyCap) };
const faucetStore = db ? await PgFaucetStore.open(db) : new MemoryFaucetStore();
const rfqLog = db ? await PgRfqLog.open(db) : new MemoryRfqLog();
const faucet = treasury ? new Faucet(faucetCfg, faucetStore, treasuryChain(treasury, d.usdc, d.xlm), () => Math.floor(Date.now() / 1000)) : undefined;
let runway: Runway | null = null;
async function refreshRunway() {
  try {
    const snaps: { balance: number; at: number }[] = (await kv?.get<any[]>("noether_snapshots")) ?? [];
    const now = Math.floor(Date.now() / 1000);
    const before = snaps.filter((s) => now - s.at >= 20 * 3600).at(-1);
    const obs = await gatherRunway({
      accounts, usdc: d.usdc, xlm: d.xlm, indexerUrl, agentUrl,
      agentHeaders: internalToken ? { "x-ombrelle-internal": internalToken } : undefined,
      makers: makerCfg.map((m) => ({ id: m.id, name: m.name, address: m.address })),
      balance: sacBalanceReader(simulateRaw, feePayerAddress),
      noetherBefore: before,
      faucet: await faucetStore.sentSince(now - 3 * 86_400).then((x) => ({
        sent72h: { xlm: x.xlm_parts * faucetCfg.xlm, usdc: x.usdc_parts * faucetCfg.usdc },
        capPerDay: { xlm: faucetCfg.dailyCap * faucetCfg.xlm, usdc: faucetCfg.dailyCap * faucetCfg.usdc },
      })),
      now,
    });
    runway = computeRunway(obs);
    if (kv && obs.noether?.balance !== null && obs.noether?.balance !== undefined) {
      await kv.set("noether_snapshots", [...snaps.filter((s) => now - s.at < 10 * 86_400), { balance: obs.noether.balance, at: now }]);
    }
    const tops: Record<string, number> = (await kv?.get<Record<string, number>>("top_ups")) ?? {};
    for (const r of needsTopUp(runway)) {
      // fee payers at most daily; the faucet treasury and the keeper (it pays code/instance rent,
      // ~4k XLM/day at the 2026-12 testnet rent, DECISIONS E12/E14) every 6 h. One friendbot run = ~10 000 XLM.
      const every = r.kind === "faucet_treasury" || r.id === "keeper" ? 6 * 3600 - 60 : 86_400;
      if (now - (tops[r.account] ?? 0) < every) continue;
      try {
        const t = await friendbotTopUp(r.account);
        tops[r.account] = now;
        log("info", "friendbot top-up", { account: r.id, address: r.account, xlm: t.amount_xlm, tx: t.hash });
      } catch (e: any) {
        log("alert", "friendbot top-up failed", { account: r.id, error: String(e?.message ?? e).slice(0, 200) });
      }
    }
    const swap = needsUsdcSwap(runway);
    if (swap && treasury && now - (tops["treasury_usdc"] ?? 0) >= 6 * 3600 - 60) {
      try {
        const xlmRow = runway.rows.find((x) => x.kind === "faucet_treasury" && x.asset === "XLM");
        const spend = Math.min(2000, Math.max(0, (xlmRow?.balance ?? 0) - 1000)); // keep 1000 XLM for the faucet itself
        if (spend >= 100) {
          const t = await swapXlmToUsdc(treasury, spend);
          tops["treasury_usdc"] = now;
          log("info", "treasury USDC refill (DEX swap)", { xlm: spend, usdc_min: t.usdc_min, tx: t.hash });
        }
      } catch (e: any) {
        log("alert", "treasury USDC swap failed", { error: String(e?.message ?? e).slice(0, 200) });
      }
    }
    await kv?.set("top_ups", tops);
    for (const m of runway.manual_refills) log("alert", "refill by hand", { what: m });
  } catch (e: any) {
    log("warn", "runway refresh failed", { error: String(e?.message ?? e).slice(0, 300) });
  }
}

// ------------------------------------------------------------------ calibration (every 6 h; candle history kept in Postgres)
const calKv = db ? await Kv.open(db, "calibration") : null;
let memCandles: Record<Asset, Candle[]> | undefined;
let calibration: { full: Calibration; compact: ReturnType<typeof compactCalibration> } | null = null;
async function refreshCalibration() {
  try {
    const inputs = await gatherCalibration({
      indexer: indexerUrl,
      agent: { base: agentUrl, headers: internalToken ? { "x-ombrelle-internal": internalToken } : undefined },
      gatewayRfqs: () => rfqLog.since(0, 5000),
      referenceModel: makerUrls.reference ? `${makerUrls.reference.replace(/\/$/, "")}/model` : undefined,
      candleCache: {
        get: async () => (calKv ? await calKv.get<Record<Asset, Candle[]>>("candles") : memCandles),
        set: async (v) => (calKv ? calKv.set("candles", v) : void (memCandles = v)),
      },
      hedge: accounts.noether
        ? () =>
            noetherHedge({
              address: accounts.noether!.address, asset: { code: "USDC", issuer: "GCKIUOTK3NWD33ONH7TQERCSLECXLWQMA377HSJR4E2MV7KPQFAQLOLN" },
              market: "CBHHWFAYLB3SXJCE232DC6WNSK74IBEOROAGCI2AFBA2H5NQOH2KYKNN", maker: "reference",
              read: async (c, fn, args) => scValToNative(await simulateRaw(c, fn, args, feePayerAddress)),
              toAddressArg: (a) => new Address(a).toScVal(),
              toU64Arg: (n) => nativeToScVal(BigInt(n), { type: "u64" }),
            })
        : undefined,
    });
    const full = computeCalibration(inputs);
    calibration = { full, compact: compactCalibration(full) };
    log("info", "calibration refreshed", { fills: full.fills.length, rfqs: full.rfq.rfqs });
  } catch (e: any) {
    log("warn", "calibration refresh failed", { error: String(e?.message ?? e).slice(0, 300) });
  }
}

// ------------------------------------------------------------------ chain-facing deps
/** Our own submissions share one account: one at a time, so their sequence numbers don't collide. */
let submitting: Promise<unknown> = Promise.resolve();
const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
  const run = submitting.then(work, work);
  submitting = run.catch(() => {});
  return run;
};

// Sponsored fees come from the gateway's account. At the 2026-12 testnet rent one friendbot run (~10 000 XLM) covers
// about 20 trades, so it is topped up as it drains, not once a day.
const SPONSOR_LOW_XLM = 6000;
const SPONSOR_TOP_UPS_PER_DAY = 48;
const sponsorTopUps: number[] = [];
async function refillSponsor() {
  if (!feePayer) return;
  const now = Date.now();
  while (sponsorTopUps.length && now - sponsorTopUps[0] > 86_400_000) sponsorTopUps.shift();
  if (sponsorTopUps.length >= SPONSOR_TOP_UPS_PER_DAY) return;
  try {
    const acct = await new Horizon.Server(HORIZON).loadAccount(feePayer.publicKey());
    if (Number(acct.balances.find((b: any) => b.asset_type === "native")?.balance ?? 0) >= SPONSOR_LOW_XLM) return;
    const t = await friendbotTopUp(feePayer.publicKey());
    sponsorTopUps.push(now);
    log("info", "sponsor top-up", { xlm: t.amount_xlm, tx: t.hash });
  } catch (e: any) {
    log("alert", "sponsor top-up failed", { error: String(e?.message ?? e).slice(0, 200) });
  }
}

const toInvocation = (funcB64: string): Invocation => decodeInvocation(funcB64);

const handler = createGateway(
  {
    indexerUrl, agentUrl, keeperUrl: process.env.KEEPER_URL ?? "http://localhost:8781", makerUrls, internalToken, market: d.market,
    maxBody: Number(process.env.MAX_BODY_BYTES ?? 32_768), trustProxy: process.env.TRUST_PROXY === "1", allowedOrigins: process.env.ALLOWED_ORIGINS,
    accountFns: DEFAULT_ACCOUNT_FNS, marketFns: DEFAULT_MARKET_FNS, usdcAsset: USDC_ASSET_ID,
  },
  {
    fetch,
    now: () => Date.now(),
    log: (event, fields) => log("info", event, fields),
    makers: async () => makerCfg,
    runway: () => runway ?? { pending: true, note: "first computation running" },
    faucet,
    rfqLog,
    calibration: () => calibration,
    trustlineXdr: (address) => trustlineXdr(new Horizon.Server(HORIZON), address),
    prepareTx: prepareWalletTx,
    submitTx: (tx) => submitWalletTx(tx, feePayer),
    async rfq(req) {
      const a = await agg.request(req);
      const view = (q: any) => ({
        maker_id: q.makerId, maker: q.makerName, address: q.quote.maker, premium: q.premium, unit_price: q.unitPrice, latency_ms: q.latencyMs,
        valid_until: q.quote.validUntil, quote: quoteToJson(q.quote), signature: q.signature.toString("hex"), degraded: q.degraded,
      });
      return { winner: a.winner ? view(a.winner) : null, quotes: a.quotes.map(view), dropped: a.dropped, why: a.why, market: d.market };
    },
    async prepareFill(b) {
      if (typeof b?.taker !== "string" || !b.quote || typeof b.signature !== "string") throw Object.assign(new Error("{ taker, quote, signature } required"), { status: 400 });
      const q = quoteFromJson(b.quote);
      const reg = await agg.registry();
      const m = reg.makers.find((x) => x.address === q.maker);
      if (!m) throw new Error("quote maker is not a registered maker");
      const res: RfqResponse = { quote: q, signature: Buffer.from(b.signature, "hex"), market: d.market, premium: "", unitPrice: "", pricing: {}, degraded: false };
      const req = { instrument: q.instrument, side: sideName(q.side), size: (Number(q.size) / 1e7).toString(), taker: q.taker };
      verifyQuote(res, req, d.market, m.pubkey, Date.now() / 1000, m.address); // throws QuoteInvalid
      const inv = fillInvocation(d.market, b.taker, res);
      const { auth, latest } = await prepareAuth(inv, feePayerAddress);
      return {
        func: hostFn(inv).toXDR("base64"),
        auth: auth.map((a) => a.toXDR("base64")),
        latest_ledger: latest,
        note: "sign each auth entry for the taker (signature expiration ≈ latest_ledger + 60), then POST /api/relay { func, auth }",
      };
    },
    async relayDeploy(func, authB64) {
      const hf = xdr.HostFunction.fromXDR(func, "base64");
      const auth = authB64.map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, "base64"));
      try {
        const r = await submitChannels(hf, auth);
        return { hash: r.hash, status: r.status, via: "channels" };
      } catch (e: any) {
        if (!feePayer) throw e;
        log("warn", "channels refused, paying the fee ourselves", { error: String(e?.message ?? e).slice(0, 200) });
        const r = await inTurn(() => submitDirect(hf, auth, feePayer));
        return { hash: r.hash, status: r.status, via: "gateway_fee_payer" };
      }
    },
    async relay(func, authB64) {
      const inv = toInvocation(func);
      const auth = authB64.map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, "base64"));
      try {
        const r = await submitChannels(inv, auth);
        return { hash: r.hash, status: r.status, via: "channels" };
      } catch (e: any) {
        if (!feePayer) throw e;
        log("warn", "channels refused, paying the fee ourselves", { error: String(e?.message ?? e).slice(0, 200) });
        const r = await inTurn(() => submitDirect(inv, auth, feePayer));
        return { hash: r.hash, status: r.status, via: "gateway_fee_payer" };
      }
    },
  },
);

createServer((req, res) => void handler(req, res)).listen(PORT, HOST, () => log("info", "gateway", { url: `http://${HOST}:${PORT}`, market: d.market, makers: Object.keys(makerUrls), store: kv ? "postgres" : "memory", faucet: faucet ? treasuryAddress : "disabled (no TREASURY_SECRET)" }));
setInterval(() => void refillSponsor(), 60_000);
await refreshRunway();
setInterval(() => void refreshRunway(), 6 * 3600 * 1000);
void refreshCalibration();
setInterval(() => void refreshCalibration(), 6 * 3600 * 1000);
