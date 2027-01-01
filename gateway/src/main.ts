// Ombrelle public gateway (see app.ts for the routes).
//
//   node gateway/src/main.ts          # local: proxies the pm2 services on localhost
//   Aiven: gateway/Containerfile, env INDEXER_URL, AGENT_URL, KEEPER_URL, MAKER_URLS, INTERNAL_TOKEN,
//          CHANNELS_API_KEY (secret), GATEWAY_FEE_SECRET (secret), TREASURY_SECRET (secret, faucet), ALLOWED_ORIGINS, DATABASE_URL,
//          HOSTED_URL (hosted makers), MAKER_GRANTS_PER_DAY, FAUCET_DAILY_CAP (grants per UTC day, default 200)
import { seriesChecker } from "./series.ts";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { loadDeployment, loadEnv, log, ROOT } from "../../shared/src/chain.ts";
import { connectPg, databaseUrl, Kv } from "../../shared/src/db.ts";
import { liveAggregator, loadMakerConfig } from "../../shared/src/makers.ts";
import { chainVaultReader, HealthProbe, indexerOpenList, vaultCheck } from "../../shared/src/openmakers.ts";
import { quoteFromJson, quoteToJson, sideName, simulateRaw } from "../../shared/src/quote.ts";
import { fillInvocation, verifyQuote, type RfqResponse } from "../../shared/src/rfq.ts";
import { computeRunway, feePayerObservation, friendbotTopUp, gatherRunway, keeperFunding, needsTopUp, needsUsdcSwap, sacBalanceReader, treasuryAlert, TREASURY_ALERT_USDC, type AccountsFile, type TopUpRecord, type KeeperFunding, type Runway } from "../../shared/src/runway.ts";
import { hostFn, prepareAuth, submitChannels, submitDirect, type Invocation } from "../../shared/src/smartaccount.ts";
import { createGateway, decodeInvocation, DEFAULT_ACCOUNT_FNS, DEFAULT_MARKET_FNS } from "./app.ts";
import { MemoryRfqLog, PgRfqLog } from "./rfqlog.ts";
import { createHosted, DEFAULT_GRANT, MakerGrant, MemoryGrantStore, PgGrantStore } from "./hosted.ts";
import { compact as compactCalibration, computeCalibration, gatherCalibration, noetherEquity, noetherHedge, type Asset, type Calibration, type Candle } from "../../shared/src/calibration.ts";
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
const internalToken = process.env.INTERNAL_TOKEN || undefined;
const agentUrl = process.env.AGENT_URL ?? "http://localhost:8784";
const indexerUrl = process.env.INDEXER_URL ?? "http://localhost:8782";
// self-registered makers: discovered from the indexer (join_as_maker events), key + URL re-read from the contract,
// URL fetched under the hostile-URL rules, quotes dropped unless the maker's vault backs them (DECISIONS E18)
const agg = liveAggregator(d.market, feePayerAddress, {
  openList: process.env.OPEN_MAKERS === "0" ? undefined : indexerOpenList(indexerUrl),
  checkOpenQuote: vaultCheck(d.market, feePayerAddress, { usdc: d.usdc, xlm: d.xlm }),
  readVault: chainVaultReader(d.market, feePayerAddress, { usdc: d.usdc, xlm: d.xlm }),
  hostedBase: process.env.HOSTED_URL,
});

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

// ------------------------------------------------------------------ hosted makers (gateway/src/hosted.ts)
const hostedUrl = process.env.HOSTED_URL?.replace(/\/+$/, "");
const ours = new Set<string>([...(accounts.test_hosted_makers ?? []), ...(accounts.self_registered_makers ?? [])].map((m) => m.address));
const readUsdc = async (contract: string, fn: string, args: xdr.ScVal[]) => BigInt(scValToNative(await simulateRaw(contract, fn, args, feePayerAddress)) ?? 0);
const jsonCall = async (base: string, method: "GET" | "POST", path: string, body?: unknown) => {
  const r = await fetch(base + path, {
    method, headers: { "content-type": "application/json", ...(internalToken ? { "x-ombrelle-internal": internalToken } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(method === "POST" ? 60_000 : 10_000),
  });
  return { status: r.status, body: await r.json().catch(() => null) as any };
};
const usdcOf = (a: string) => readUsdc(d.usdc, "balance", [new Address(a).toScVal()]).catch(() => 0n); // a wallet with no trustline has none
const hosted = hostedUrl
  ? createHosted({
      market: d.market, usdc: d.usdc, ours, rfqLog, now: () => Math.floor(Date.now() / 1000),
      service: (method, path, body) => jsonCall(hostedUrl, method, path, body),
      agent: (path, body) => jsonCall(agentUrl, "POST", path, body),
      async onChain(owner) {
        const who = new Address(owner).toScVal();
        const [key, url, bond, vault, balance] = await Promise.all([
          simulateRaw(d.market, "maker_key", [who], feePayerAddress).then(scValToNative), simulateRaw(d.market, "maker_url", [who], feePayerAddress).then(scValToNative),
          readUsdc(d.market, "maker_bond", [who]), readUsdc(d.market, "maker_balance", [who, new Address(d.usdc).toScVal()]), usdcOf(owner),
        ]);
        return { key: key ? Buffer.from(key).toString("hex") : null, url: url ? String(url) : null, bond, vault, balance };
      },
      async prepare(inv) {
        const { auth, latest } = await prepareAuth(inv, feePayerAddress).catch((e) => { throw Object.assign(new Error(String(e?.message ?? e)), { status: 400 }); });
        return { func: hostFn(inv).toXDR("base64"), auth: auth.map((a) => a.toXDR("base64")), latest_ledger: latest };
      },
      grant: treasury
        ? new MakerGrant({ ...DEFAULT_GRANT, perDay: Number(process.env.MAKER_GRANTS_PER_DAY ?? DEFAULT_GRANT.perDay) }, db ? await PgGrantStore.open(db) : new MemoryGrantStore(),
            treasuryChain(treasury, d.usdc, d.xlm).sendUsdc, async () => Number(await usdcOf(treasuryAddress!)) / 1e7, () => Math.floor(Date.now() / 1000))
        : undefined,
    })
  : undefined;
const NOETHER_MARKET = "CBHHWFAYLB3SXJCE232DC6WNSK74IBEOROAGCI2AFBA2H5NQOH2KYKNN";
const noetherReader = {
  read: async (c: string, fn: string, args: any[]) => scValToNative(await simulateRaw(c, fn, args, feePayerAddress)),
  toAddressArg: (a: string) => new Address(a).toScVal(),
  toU64Arg: (n: number) => nativeToScVal(BigInt(n), { type: "u64" }),
};
let runway: Runway | null = null;
let memTopUps: Record<string, TopUpRecord> = {};
async function refreshRunway() {
  try {
    const snaps: { balance: number; at: number }[] = (await kv?.get<any[]>("noether_snapshots")) ?? [];
    const now = Math.floor(Date.now() / 1000);
    const before = snaps.filter((s) => now - s.at >= 20 * 3600).at(-1);
    const obs = await gatherRunway({
      accounts, usdc: d.usdc, xlm: d.xlm, indexerUrl, agentUrl,
      agentHeaders: internalToken ? { "x-ombrelle-internal": internalToken } : undefined,
      makers: [...makerCfg.map((m) => ({ id: m.id, name: m.name, address: m.address })), ...(accounts.self_registered_makers ?? [])],
      balance: sacBalanceReader(simulateRaw, feePayerAddress),
      noetherBefore: before,
      faucet: await faucetStore.sentSince(now - 3 * 86_400).then((x) => ({
        sent72h: { xlm: x.xlm_parts * faucetCfg.xlm, usdc: x.usdc_parts * faucetCfg.usdc },
        capPerDay: { xlm: faucetCfg.dailyCap * faucetCfg.xlm, usdc: faucetCfg.dailyCap * faucetCfg.usdc },
      })),
      now,
    });
    // margin moved into a hedge isn't spent: count it, or every new hedge looks like a leak
    if (obs.noether && obs.noether.balance !== null)
      obs.noether.balance = await noetherEquity({ address: obs.noether.address, market: NOETHER_MARKET, ...noetherReader }).then((x) => obs.noether!.balance! + x.equity, () => null);
    // last automatic top-up per address: a failed one turns the row from "auto" into "short" (needs a human)
    const topUpLog: Record<string, TopUpRecord> = (await kv?.get<Record<string, TopUpRecord>>("top_up_log")) ?? memTopUps;
    runway = computeRunway({ ...obs, topUps: topUpLog });
    if (kv && obs.noether?.balance !== null && obs.noether?.balance !== undefined) {
      await kv.set("noether_snapshots", [...snaps.filter((s) => now - s.at < 10 * 86_400), { balance: obs.noether.balance, at: now }]);
    }
    const tops: Record<string, number> = (await kv?.get<Record<string, number>>("top_ups")) ?? {};
    for (const r of needsTopUp(runway)) {
      if (r.id === "keeper") continue; // sized from the live rent, hourly: refillKeeper()
      // fee payers at most daily; the faucet treasury and the keeper (it pays code/instance rent,
      // ~4k XLM/day at the 2026-12 testnet rent, DECISIONS E12/E14) every 6 h. One friendbot run = ~10 000 XLM.
      const every = r.kind === "faucet_treasury" ? 6 * 3600 - 60 : 86_400;
      if (now - (tops[r.account] ?? 0) < every) continue;
      try {
        const t = await friendbotTopUp(r.account);
        tops[r.account] = now;
        topUpLog[r.account] = { at: new Date().toISOString(), id: r.id, ok: true, tx: t.hash, xlm: t.amount_xlm };
        log("info", "friendbot top-up", { account: r.id, address: r.account, xlm: t.amount_xlm, tx: t.hash });
      } catch (e: any) {
        topUpLog[r.account] = { at: new Date().toISOString(), id: r.id, ok: false, error: String(e?.message ?? e).slice(0, 120) };
        log("alert", "friendbot top-up failed", { account: r.id, error: String(e?.message ?? e).slice(0, 200) });
      }
    }
    memTopUps = topUpLog;
    await kv?.set("top_up_log", topUpLog);
    runway = { ...computeRunway({ ...obs, topUps: topUpLog }), top_ups: Object.values(topUpLog) } as Runway;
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

// Every 10 minutes, not with the runway: at its daily cap the faucet can send 5,000 USDC between two runway checks.
let treasuryState: { usdc: number; alert_under_usdc: number; alert: string | null; checked_at: string } | null = null;
async function checkTreasury() {
  if (!treasuryAddress) return;
  try {
    const usdc = Number(await readUsdc(d.usdc, "balance", [new Address(treasuryAddress).toScVal()])) / 1e7;
    const xlm = usdc < TREASURY_ALERT_USDC ? Number(await readUsdc(d.xlm, "balance", [new Address(treasuryAddress).toScVal()]).catch(() => -1n)) / 1e7 : -1;
    const alert = treasuryAlert({ address: treasuryAddress, usdc, xlm: xlm < 0 ? null : xlm });
    treasuryState = { usdc, alert_under_usdc: TREASURY_ALERT_USDC, alert, checked_at: new Date().toISOString() };
    if (alert) log("alert", "faucet treasury low", { usdc, what_to_do: alert });
  } catch (e: any) {
    log("warn", "treasury check failed", { error: String(e?.message ?? e).slice(0, 200) }); // the last state stays, with its date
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
              market: NOETHER_MARKET, maker: "reference", ...noetherReader,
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

// Sponsored fees come from the gateway's account. At the peak rent of 2026-12-22 one friendbot run (~10 000 XLM) covered
// about 20 trades, so it is topped up as it drains, not once a day.
const SPONSOR_LOW_XLM = 12_000; // three trades at the most one may cost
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

// The keeper pays contract rent (code + instance TTL steps, DECISIONS E12). Testnet rent moves daily, so its
// top-ups are sized every hour from the live rent in its lifetime report and the fees it paid over 72 h
// (shared/src/runway.ts keeperFunding): 7 days of burn + the next step, at most 4 friendbot runs a pass.
const keeperAddress = accounts.fee_payers.find((f) => f.id === "keeper")?.address;
let keeperFundingState: (KeeperFunding & { checked_at: string; top_ups: { at: string; tx: string; xlm: number }[] }) | null = null;
async function refillKeeper() {
  if (!keeperAddress) return;
  try {
    const h: any = await fetch(`${process.env.KEEPER_URL ?? "http://localhost:8781"}/health`, { signal: AbortSignal.timeout(10_000) }).then((r) => r.json());
    const lt = h?.lifetime;
    if (!lt) return;
    const obs = await feePayerObservation(keeperAddress, Math.floor(Date.now() / 1000));
    const nextStep = Math.max(0, ...lt.targets.filter((t: any) => !t.done).map((t: any) => Number(t.next_step_cost_xlm ?? 0)));
    const plan = keeperFunding({ balance: obs.xlm ?? 0, rentPerDay: Number(lt.rent_per_day_xlm ?? 0), fees72h: obs.fees72h, nextStepXlm: nextStep });
    const tops: { at: string; tx: string; xlm: number }[] = [];
    for (let i = 0; i < plan.runs; i++) {
      try {
        const t = await friendbotTopUp(keeperAddress);
        tops.push({ at: new Date().toISOString(), tx: t.hash, xlm: t.amount_xlm });
        log("info", "keeper top-up", { xlm: t.amount_xlm, tx: t.hash, run: i + 1, of: plan.runs, target_xlm: plan.target_xlm, burn_per_day_xlm: plan.burn_per_day_xlm });
      } catch (e: any) {
        log("alert", "keeper top-up failed", { error: String(e?.message ?? e).slice(0, 200) });
        break;
      }
      await new Promise((r) => setTimeout(r, 10_000)); // friendbot rate limit
    }
    if (plan.alert) log("alert", "keeper runway low", { ...plan });
    keeperFundingState = { ...plan, checked_at: new Date().toISOString(), top_ups: [...tops, ...(keeperFundingState?.top_ups ?? [])].slice(0, 20) };
  } catch (e: any) {
    log("warn", "keeper funding check failed", { error: String(e?.message ?? e).slice(0, 200) });
  }
}

// Listed series, from the indexer (gateway/src/series.ts).
const seriesLive = seriesChecker(async () => {
  const r = await fetch(`${indexerUrl}/series?status=live&include_test=1&limit=1000`, { signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw new Error(`indexer ${r.status}`);
  return ((await r.json()) as { series: { id: number; expiry: number; asset: "XLM" | "BTC" }[] }).series;
});

const openHealth = new HealthProbe();

const toInvocation = (funcB64: string): Invocation => decodeInvocation(funcB64);

const handler = createGateway(
  {
    indexerUrl, agentUrl, keeperUrl: process.env.KEEPER_URL ?? "http://localhost:8781", makerUrls, internalToken, market: d.market,
    maxBody: Number(process.env.MAX_BODY_BYTES ?? 32_768), trustProxy: process.env.TRUST_PROXY === "1", allowedOrigins: process.env.ALLOWED_ORIGINS,
    accountFns: DEFAULT_ACCOUNT_FNS, loanPool: d.loan_pool, marketFns: DEFAULT_MARKET_FNS, usdcAsset: USDC_ASSET_ID,
  },
  {
    fetch,
    now: () => Date.now(),
    log: (event, fields) => log("info", event, fields),
    makers: async () => makerCfg,
    async openMakers() {
      const reg = await agg.registry();
      const now = Date.now();
      const iso = (t: number | null | undefined) => (t ? new Date(t).toISOString() : null);
      return Promise.all(reg.makers.filter((m) => m.open).map(async (m) => {
        const h = agg.health.get(m.id);
        // it answered an RFQ lately, or, when nobody asked for one, its /health answers
        const recent = !!h?.lastOkAt && now - h.lastOkAt < 15 * 60_000;
        return {
          id: m.id, name: m.name, address: m.address, rfq_url: m.rfq_url, hosted: m.hosted, ours: ours.has(m.address),
          online: !(h && h.downUntil > now) && (recent || (!!m.rfq_url && (await openHealth.up(m.rfq_url)))),
          last_ok_at: iso(h?.lastOkAt), failures: h?.failures ?? 0, cooling_down_until: h && h.downUntil > now ? iso(h.downUntil) : null, last_error: h?.failures ? h.lastError : null, // an error it has recovered from is not its state
        };
      }));
    },
    runway: () => (runway ? { ...runway, keeper_funding: keeperFundingState, faucet_treasury: treasuryState } : { pending: true, note: "first computation running", keeper_funding: keeperFundingState, faucet_treasury: treasuryState }),
    faucet,
    hosted,
    rfqLog,
    calibration: () => calibration,
    trustlineXdr: (address) => trustlineXdr(new Horizon.Server(HORIZON), address),
    prepareTx: prepareWalletTx,
    submitTx: (tx) => submitWalletTx(tx, feePayer),
    seriesLive, seriesAsset: seriesLive.asset,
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

// keeps the makers' list warm, so no visitor's request waits for it
setInterval(() => void agg.registry().catch(() => {}), 60_000).unref();
createServer((req, res) => void handler(req, res)).listen(PORT, HOST, () => log("info", "gateway", { url: `http://${HOST}:${PORT}`, market: d.market, makers: Object.keys(makerUrls), store: kv ? "postgres" : "memory", faucet: faucet ? treasuryAddress : "disabled (no TREASURY_SECRET)" }));
setInterval(() => void refillSponsor(), 60_000);
void refillKeeper();
setInterval(() => void refillKeeper(), 3600 * 1000);
void checkTreasury();
setInterval(() => void checkTreasury(), 600_000);
await refreshRunway();
setInterval(() => void refreshRunway(), 6 * 3600 * 1000);
void refreshCalibration();
setInterval(() => void refreshCalibration(), 6 * 3600 * 1000);
