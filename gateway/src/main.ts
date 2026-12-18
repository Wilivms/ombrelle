// Ombrelle public gateway (see app.ts for the routes).
//
//   node gateway/src/main.ts          # local: proxies the pm2 services on localhost
//   Aiven: gateway/Containerfile, env INDEXER_URL, AGENT_URL, KEEPER_URL, MAKER_URLS, INTERNAL_TOKEN,
//          CHANNELS_API_KEY (secret), GATEWAY_FEE_SECRET (secret), ALLOWED_ORIGINS, DATABASE_URL
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { loadDeployment, loadEnv, log, ROOT } from "../../shared/src/chain.ts";
import { connectPg, databaseUrl, Kv } from "../../shared/src/db.ts";
import { liveAggregator, loadMakerConfig } from "../../shared/src/makers.ts";
import { quoteFromJson, quoteToJson, simulateRaw } from "../../shared/src/quote.ts";
import { fillInvocation, verifyQuote, type RfqResponse } from "../../shared/src/rfq.ts";
import { computeRunway, friendbotTopUp, gatherRunway, needsTopUp, sacBalanceReader, type AccountsFile, type Runway } from "../../shared/src/runway.ts";
import { hostFn, prepareAuth, submitChannels, submitDirect, type Invocation } from "../../shared/src/smartaccount.ts";
import { createGateway, decodeInvocation, DEFAULT_ACCOUNT_FNS, DEFAULT_MARKET_FNS } from "./app.ts";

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
      now,
    });
    runway = computeRunway(obs);
    if (kv && obs.noether?.balance !== null && obs.noether?.balance !== undefined) {
      await kv.set("noether_snapshots", [...snaps.filter((s) => now - s.at < 10 * 86_400), { balance: obs.noether.balance, at: now }]);
    }
    const tops: Record<string, number> = (await kv?.get<Record<string, number>>("top_ups")) ?? {};
    for (const r of needsTopUp(runway)) {
      if (now - (tops[r.account] ?? 0) < 86_400) continue;
      try {
        const t = await friendbotTopUp(r.account);
        tops[r.account] = now;
        log("info", "friendbot top-up", { account: r.id, address: r.account, xlm: t.amount_xlm, tx: t.hash });
      } catch (e: any) {
        log("alert", "friendbot top-up failed", { account: r.id, error: String(e?.message ?? e).slice(0, 200) });
      }
    }
    await kv?.set("top_ups", tops);
    for (const m of runway.manual_refills) log("alert", "refill by hand", { what: m });
  } catch (e: any) {
    log("warn", "runway refresh failed", { error: String(e?.message ?? e).slice(0, 300) });
  }
}

// ------------------------------------------------------------------ chain-facing deps
const toInvocation = (funcB64: string): Invocation => decodeInvocation(funcB64);

const handler = createGateway(
  {
    indexerUrl, agentUrl, keeperUrl: process.env.KEEPER_URL ?? "http://localhost:8781", makerUrls, internalToken, market: d.market,
    maxBody: Number(process.env.MAX_BODY_BYTES ?? 32_768), trustProxy: process.env.TRUST_PROXY === "1", allowedOrigins: process.env.ALLOWED_ORIGINS,
    accountFns: DEFAULT_ACCOUNT_FNS, marketFns: DEFAULT_MARKET_FNS,
  },
  {
    fetch,
    now: () => Date.now(),
    log: (event, fields) => log("info", event, fields),
    makers: async () => makerCfg,
    runway: () => runway ?? { pending: true, note: "first computation running" },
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
      const req = { instrument: q.instrument, side: q.side === 0 ? ("buy" as const) : ("sell" as const), size: (Number(q.size) / 1e7).toString(), taker: q.taker };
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
    async relay(func, authB64) {
      const inv = toInvocation(func);
      const auth = authB64.map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, "base64"));
      try {
        const r = await submitChannels(inv, auth);
        return { hash: r.hash, status: r.status, via: "channels" };
      } catch (e: any) {
        if (!feePayer) throw e;
        log("warn", "channels refused, paying the fee ourselves", { error: String(e?.message ?? e).slice(0, 200) });
        const r = await submitDirect(inv, auth, feePayer);
        return { hash: r.hash, status: r.status, via: "gateway_fee_payer" };
      }
    },
  },
);

createServer((req, res) => void handler(req, res)).listen(PORT, HOST, () => log("info", "gateway", { url: `http://${HOST}:${PORT}`, market: d.market, makers: Object.keys(makerUrls), store: kv ? "postgres" : "memory" }));
await refreshRunway();
setInterval(() => void refreshRunway(), 6 * 3600 * 1000);
