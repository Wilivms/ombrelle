// Pricing calibration report, rerunnable: docs/calibration.md + docs/data/calibration.json.
//
//   node scripts/calibration.ts [--base https://merry-measured-bulldog.eur-1.aiven.app]
//
// Inputs (all public): fills, settlements and makers (indexer, through the
// gateway), the gateway's RFQ log and the agent's RFQ records, Kraken
// 15-minute candles (cached in docs/data/candles.json so history older than
// Kraken's 7.5-day window survives reruns), the reference maker's SVI fit
// against Deribit, and the Noether hedge account (Horizon + chain).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Address, nativeToScVal, scValToNative } from "@stellar/stellar-sdk";
import { ROOT } from "../shared/src/chain.ts";
import { compact, computeCalibration, gatherCalibration, noetherHedge, type Calibration } from "../shared/src/calibration.ts";
import { simulateRaw } from "../shared/src/quote.ts";

const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : d;
};
const BASE = arg("--base", process.env.GATEWAY_URL ?? "https://merry-measured-bulldog.eur-1.aiven.app").replace(/\/$/, "");
const DATA = join(ROOT, "docs", "data");
const CANDLES = join(DATA, "candles.json");
const accounts = JSON.parse(readFileSync(join(ROOT, "deployments", "testnet-accounts.json"), "utf8"));
const NOETHER_MARKET = "CBHHWFAYLB3SXJCE232DC6WNSK74IBEOROAGCI2AFBA2H5NQOH2KYKNN";
const NOETHER_USDC = { code: "USDC", issuer: "GCKIUOTK3NWD33ONH7TQERCSLECXLWQMA377HSJR4E2MV7KPQFAQLOLN" };

const inputs = await gatherCalibration({
  indexer: `${BASE}/api/indexer`,
  agent: { base: `${BASE}/api/agent` },
  gatewayRfqs: async () => (await (await fetch(`${BASE}/api/rfqs?since=0&limit=5000`)).json().catch(() => ({ rfqs: [] }))).rfqs ?? [],
  referenceModel: `${BASE}/api/makers/reference/model`,
  candleCache: {
    get: async () => (existsSync(CANDLES) ? JSON.parse(readFileSync(CANDLES, "utf8")) : undefined),
    set: async (v) => {
      mkdirSync(DATA, { recursive: true });
      writeFileSync(CANDLES, JSON.stringify(v) + "\n");
    },
  },
  hedge: () =>
    noetherHedge({
      address: accounts.noether.address, asset: NOETHER_USDC, market: NOETHER_MARKET, maker: "reference",
      read: async (c, fn, args) => scValToNative(await simulateRaw(c, fn, args, accounts.noether.address)),
      toAddressArg: (a) => new Address(a).toScVal(),
      toU64Arg: (n) => nativeToScVal(BigInt(n), { type: "u64" }),
    }),
});
const report = computeCalibration(inputs);
mkdirSync(DATA, { recursive: true });
writeFileSync(join(DATA, "calibration.json"), JSON.stringify(report, null, 1) + "\n");
writeFileSync(join(ROOT, "docs", "calibration.md"), markdown(report));
console.log(JSON.stringify(compact(report), null, 1));

function markdown(c: Calibration): string {
  const pct = (x: number | null) => (x === null ? "–" : `${(x * 100).toFixed(1)} %`);
  const usd = (x: number | null) => (x === null ? "–" : x.toFixed(4));
  const L: string[] = [];
  L.push("# Pricing calibration", "");
  L.push(`_Generated ${c.generated_at} by \`node scripts/calibration.ts\` from public data (period ${c.period.from.slice(0, 16)} → ${c.period.to.slice(0, 16)} UTC). Raw numbers and every fill: [data/calibration.json](data/calibration.json). The gateway serves a compact version at \`GET /api/calibration\`._`, "");
  L.push("## Read this first", "");
  for (const x of c.caveats) L.push(`- ${x}`);
  L.push("", "## Quoted implied vol vs realised vol", "");
  L.push("Implied vol is backed out of each filled premium; realised vol is measured over the same option's life. A positive gap means buyers paid more than the move that followed.", "");
  L.push("IV and RV are compared on settled fills only (same options); the IV of every fill, open ones included, is in the first IV column.", "");
  L.push("| Underlying | Tenor | Fills | IV, all fills | Settled | IV, settled | RV, settled | IV − RV mean | IV − RV median | Premium (USDC) | Payout (USDC) |");
  L.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const v of c.vol) L.push(`| ${v.asset} | ${v.tenor} | ${v.fills} | ${pct(v.mean_implied_vol)} | ${v.settled_with_both} | ${pct(v.settled_implied_vol)} | ${pct(v.settled_realised_vol)} | ${pct(v.mean_iv_minus_rv)} | ${pct(v.median_iv_minus_rv)} | ${usd(v.premium_usdc)} | ${usd(v.payout_usdc)} |`);
  L.push("", "## Quoted premium vs realised payout, per fill", "");
  L.push("| Position | Underlying | Instrument | Strikes | Tenor (d) | Maker | Taker | Premium | Payout | Maker P&L | IV | RV |");
  L.push("|---:|---|---|---|---:|---|---|---:|---:|---:|---:|---:|");
  for (const f of c.fills) L.push(`| ${f.position} | ${f.asset} | ${f.instrument} | ${f.strikes.join("/")} | ${f.tenor_days.toFixed(2)} | ${f.maker} | ${f.taker_side} | ${usd(f.premium_usdc)} | ${usd(f.payout_usdc)} | ${usd(f.maker_pnl_usdc)} | ${pct(f.implied_vol)}${f.iv_note ? "*" : ""} | ${pct(f.realised_vol)} |`);
  L.push("", "`*` no implied vol: see `iv_note` in the JSON (e.g. a premium below the zero-vol value).", "");
  L.push("## Maker P&L", "");
  L.push("Options P&L counts settled fills only (premium kept minus payout when the maker sold, the reverse when it bought). The reference maker's hedge P&L is its Noether account: free balance + open position equity − net deposits, in Noether's test USDC.", "");
  L.push("| Maker | Fills | Settled | Premium sold | Premium bought | Net payouts | Options P&L | Hedge P&L | Total |");
  L.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const m of c.makers) L.push(`| ${m.name} | ${m.fills} | ${m.settled} | ${usd(m.premium_sold_usdc)} | ${usd(m.premium_bought_usdc)} | ${usd(m.payouts_usdc)} | ${usd(m.options_pnl_usdc)} | ${usd(m.hedge_pnl_usdc)} | ${usd(m.total_pnl_usdc)} |`);
  if (c.hedge) L.push("", `Hedge account (${c.hedge.asof}): deposits ${c.hedge.deposits_net_usdc}, free ${c.hedge.free_usdc}, ${c.hedge.open_positions} open position(s) worth ${c.hedge.open_equity_usdc} (${c.hedge.unit}).`);
  L.push("", "## RFQ competition", "");
  L.push(`${c.rfq.rfqs} RFQs with at least one valid quote (${c.rfq.by_source.gateway} through the gateway, ${c.rfq.by_source.agent} by the protection agent), ${c.rfq.with_competition} with two or more. Spread between the best and the worst quote of the same RFQ: median ${pct(c.rfq.spread_between_makers.median)}, mean ${pct(c.rfq.spread_between_makers.mean)}.`, "");
  L.push("| Maker | Quoted | Best quote | Hit rate | Median gap to best | Mean gap to best |");
  L.push("|---|---:|---:|---:|---:|---:|");
  for (const m of c.rfq.makers) L.push(`| ${m.maker} | ${m.quoted} | ${m.best} | ${pct(m.hit_rate)} | ${pct(m.median_gap_to_best)} | ${pct(m.mean_gap_to_best)} |`);
  L.push("", "## BTC: SVI fit error against Deribit", "");
  if (c.svi) {
    L.push(`The reference maker fits one SVI slice per Deribit expiry (up to 45 days). Error is SVI vol minus the Deribit mark vol at each strike, in vol points. Fit as of ${c.svi.asof}; mean RMSE ${c.svi.mean_rmse_vol_pts ?? "–"} vol pts.`, "");
    L.push("| Expiry | ATM vol | Marks | RMSE (vol pts) | Max error (vol pts) |");
    L.push("|---|---:|---:|---:|---:|");
    for (const s of c.svi.slices) L.push(`| ${s.expiry.slice(0, 10)} | ${pct(s.atm_vol)} | ${s.marks ?? "–"} | ${s.rmse_vol_pts ?? "–"} | ${s.max_abs_vol_pts ?? "–"} |`);
  } else L.push("Reference maker model not reachable at generation time.");
  L.push("", "## XLM: no market to fit", "", "There are no listed XLM options anywhere to calibrate against, so XLM is priced from a GARCH(1,1) forecast on Kraken/Coinbase/Binance daily closes plus a parametric smile (`GET /api/makers/reference/model`). The implied-vs-realised table above is its only test: it is the number to watch as days accumulate.", "");
  return L.join("\n");
}
