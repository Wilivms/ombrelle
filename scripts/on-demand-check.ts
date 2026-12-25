// Live check that a floor lasts until the date in the sentence (docs/DECISIONS.md E21), end to end on testnet.
//
// 1. A throwaway smart account (an ed25519 owner key stands in for the passkey), funded by the public faucet,
//    plus some XLM so that there is something to protect.
// 2. For each sentence: POST /intent through the public gateway. The put must expire at 08:00 UTC on the end date.
// 3. The owner signs exactly the limits /intent returned, the policy is activated, and the agent buys the put.
//
//   node scripts/on-demand-check.ts [--base URL] [--xlm 500] "protect 200 XLM until January 20" ["..."]
import { Keypair, nativeToScVal, scValToNative } from "@stellar/stellar-sdk";
import { spawnSync } from "node:child_process";
import { loadDeployment, rpcServer, signer, txUrl } from "../shared/src/chain.ts";
import { printAccountToAdd } from "./lib/our-accounts.ts";
import {
  addContextRuleArgs, agentLimitsScVal, ed25519Signer, prepareAuth, SAK, signSmartAccountEntries, submitDirect, TRADES, transferLimitsScVal, type Invocation,
} from "../shared/src/smartaccount.ts";

const argv = process.argv.slice(2);
const opt = (k: string, def: string) => {
  const i = argv.indexOf(k);
  return i < 0 ? def : argv.splice(i, 2)[1];
};
const BASE = opt("--base", "https://merry-measured-bulldog.eur-1.aiven.app").replace(/\/+$/, "");
const XLM = Number(opt("--xlm", "500"));
const sentences = argv;
if (!sentences.length) throw new Error('usage: node scripts/on-demand-check.ts "protect 200 XLM until January 20" ...');

const d = loadDeployment();
const big = (n: number) => BigInt(Math.round(n * 1e7));
const payer = signer("ombrelle-user1"); // pays the owner's transaction fees and sends the XLM to protect
const owner = Keypair.random(); // stands in for the passkey; thrown away
const say = (msg: string, f: Record<string, unknown> = {}) => console.log(JSON.stringify({ msg, ...f }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api(path: string, body?: unknown) {
  const r = await fetch(BASE + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", "user-agent": "ombrelle-on-demand-check" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  return { status: r.status, body: (await r.json().catch(() => null)) as any };
}

const signers = JSON.stringify([{ External: [SAK.ed25519Verifier, Buffer.from(owner.rawPublicKey()).toString("hex")] }]);
const dep = spawnSync("stellar", ["contract", "deploy", "--network", "testnet", "--source", "ombrelle-user1", "--wasm-hash", SAK.accountWasmHash, "--", "--signers", signers, "--policies", "{}"], { encoding: "utf8" });
if (dep.status !== 0) throw new Error(`deploy failed: ${dep.stderr.slice(-300)}`);
const ACCOUNT = dep.stdout.trim().split("\n").at(-1)!;
printAccountToAdd(ACCOUNT, "on-demand-check");
const fund = await api("/api/faucet", { address: ACCOUNT });
if (fund.status !== 200) throw new Error(`faucet: ${fund.status} ${JSON.stringify(fund.body)}`);
const gift = await submitDirect({
  contract: d.xlm, fn: "transfer",
  args: [nativeToScVal(payer.publicKey(), { type: "address" }), nativeToScVal(ACCOUNT, { type: "address" }), nativeToScVal(big(XLM), { type: "i128" })],
}, [], payer);
if (gift.status !== "SUCCESS") throw new Error(`XLM transfer: ${gift.status} ${gift.hash}`);
say("smart account funded", { account: ACCOUNT, faucet: fund.status, xlm: XLM });

async function addRule(target: string, name: string, validUntil: number, agent: string, policy: string, limits: any) {
  const inv: Invocation = { contract: ACCOUNT, fn: "add_context_rule", args: addContextRuleArgs({ target, name, validUntil, signers: [ed25519Signer(agent)], policies: [[policy, limits]] }) };
  const { auth, latest } = await prepareAuth(inv, payer.publicKey());
  const res = await submitDirect(inv, await signSmartAccountEntries(auth, ACCOUNT, [owner], [0], latest + 100), payer);
  if (res.status !== "SUCCESS") throw new Error(`add_context_rule ${name}: ${res.status} ${res.hash}`);
  return { id: Number((scValToNative((res.result as any).returnValue) as any).id), tx: res.hash };
}

let failed = 0;
for (const sentence of sentences) {
  const t0 = Date.now();
  const { status, body: r } = await api("/api/agent/intent", { sentence, account: ACCOUNT });
  const p = r?.protection;
  say("intent", { sentence, status, seconds: (Date.now() - t0) / 1000, decision: r?.decision, message: r?.message, listing: r?.listing, holds_until: p?.holds_until_iso, uncovered: p?.uncovered, floor_usd: p?.floor_usd, cost: p?.total_cost_usdc });
  if (r?.decision !== "policy" || !r.required_limits?.market_limits) { failed++; continue; }

  const m = r.required_limits.market_limits, u = r.required_limits.usdc_transfer;
  const latest = (await rpcServer().getLatestLedger()).sequence;
  const validUntil = latest + m.period_ledgers + 17_280;
  const market = await addRule(d.market, r.rule_name, validUntil, r.agent_signer, d.policy_market_limits, agentLimitsScVal({
    allowedTrades: m.allowed_trades ?? TRADES.BUY_PUT,
    assets: m.assets.map((a: any) => ({ underlying: a.asset === "XLM" ? 0 : 1, maxSizePerFill: big(a.max_size_per_fill), maxSizePerPeriod: big(a.max_size_per_period) })),
    maxPremiumPerFill: big(m.max_premium_per_fill), maxPremiumPerPeriod: big(m.max_premium_per_period), periodLedgers: m.period_ledgers, maxExpiry: m.max_expiry,
  }));
  const usdc = await addRule(d.usdc, "ombrelle-usdc", validUntil, r.agent_signer, d.policy_transfer_to, transferLimitsScVal({
    to: d.market, maxPerTransfer: big(u.max_per_transfer), maxPerPeriod: big(u.max_per_period), periodLedgers: u.period_ledgers,
  }));
  say("owner signed the limits", { market_rule: txUrl(market.tx), usdc_rule: txUrl(usdc.tx) });

  const id = r.policy.id;
  const act = await api(`/api/agent/policies/${id}/activate`, { rules: { market: market.id, usdc: usdc.id } });
  if (act.status !== 200) { say("activate failed", { status: act.status, body: act.body }); failed++; continue; }
  let fill: any;
  for (let i = 0; i < 20 && !fill; i++) {
    const v = (await api(`/api/agent/policies/${id}`)).body;
    fill = v?.decisions?.find((x: any) => x.tx_hash ?? x.tx);
    if (!fill) { if (i === 19) say("no fill", { policy: id, decisions: v?.decisions?.slice(0, 3) }); await sleep(3_000); }
  }
  if (!fill) { failed++; continue; }
  say("filled", { policy: id, series: p.series, tx: txUrl(fill.tx_hash ?? fill.tx), decision: fill });
}
console.log(JSON.stringify({ ok: failed === 0, account: ACCOUNT, sentences: sentences.length, failed }));
process.exit(failed ? 1 : 0);
