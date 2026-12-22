// Resize the demo smart account's agent rule (rule A, market_limits) from the
// policies that actually run on the account, and push rules A/B/C's expiry.
//
// The per-period size cap is shared by every policy on the account. It is set
// to (sum of policy sizes) x ROLLS_PER_PERIOD + the largest size (agent
// planner.ruleCaps): the agent rolls at tenors >= 3.5 days, so a policy fills
// at most twice in the 7-day window. See DECISIONS E11.
//
// The policy is swapped in place so rule ids (stored in each agent policy)
// stay the same. To never leave rule A without limits, the rule is first set
// to expire a few ledgers ahead (the agent key cannot use it), the policy is
// removed and re-added, and only then is the rule reopened.
//
//   node scripts/agent-rule-caps.ts            # print the plan (dry run)
//   node scripts/agent-rule-caps.ts --apply    # send it
import { nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadDeployment, loadEnv, ROOT, rpcServer, signer, txUrl } from "../shared/src/chain.ts";
import { simulateRaw } from "../shared/src/quote.ts";
import { agentLimitsScVal, prepareAuth, signSmartAccountEntries, submitDirect, TRADES, type Invocation } from "../shared/src/smartaccount.ts";
import { ruleCaps } from "../agent/src/planner.ts";

loadEnv();
const APPLY = process.argv.includes("--apply");
const GATEWAY = process.env.GATEWAY_URL ?? "https://merry-measured-bulldog.eur-1.aiven.app";
const VALID_UNTIL_ISO = process.env.VALID_UNTIL ?? "2027-02-03T00:00:00Z"; // policy code TTL (STATUS, 2026-12-22)
const d = loadDeployment() as any;
const OUT = join(ROOT, "deployments", "testnet-agent.json");
const state = JSON.parse(readFileSync(OUT, "utf8"));
const ACCOUNT: string = state.smart_account;
const RULE_A: number = state.rules.A_market;
const user1 = signer("ombrelle-user1");
const owner = signer("ombrelle-user1-passkey");
const S = 10_000_000;
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));

async function ownerCall(fn: string, args: xdr.ScVal[]) {
  const inv: Invocation = { contract: ACCOUNT, fn, args };
  const { auth, latest } = await prepareAuth(inv, user1.publicKey());
  const signed = await signSmartAccountEntries(auth, ACCOUNT, [owner], [0], latest + 100);
  const r = await submitDirect(inv, signed, user1);
  if (String(r.status) !== "SUCCESS") throw new Error(`${fn}: ${r.status} ${r.hash}`);
  console.log(`${fn}  ${txUrl(r.hash)}`);
  return r.hash;
}
const u32 = (n: number) => nativeToScVal(n, { type: "u32" });

const pols = (await (await fetch(`${GATEWAY}/api/agent/policies`)).json()).policies
  .filter((p: any) => p.account === ACCOUNT && p.status === "active");
const caps = ruleCaps(pols.map((p: any) => ({ asset: p.asset, size: Number(p.size), maxPremiumPerWeek: Number(p.max_premium_per_week) })));
const cur = scValToNative(await simulateRaw(d.policy_market_limits, "state", [nativeToScVal(ACCOUNT, { type: "address" }), u32(RULE_A)], d.admin));
const rule = scValToNative(await simulateRaw(ACCOUNT, "get_context_rule", [u32(RULE_A)], d.admin));
const latest = (await rpcServer().getLatestLedger()).sequence;
const validUntil = latest + Math.floor((Date.parse(VALID_UNTIL_ISO) / 1000 - Date.now() / 1000) / 5);
const maxExpiry = Math.max(...pols.map((p: any) => p.end)) + 86_400;
const limits = {
  allowedTrades: Number(cur.limits.allowed_trades) || TRADES.BUY_PUT | TRADES.SELL_COVERED_CALL,
  assets: caps.assets.map((a) => ({ underlying: a.asset === "XLM" ? 0 : 1, maxSizePerFill: BigInt(Math.round(a.maxSizePerFill * S)), maxSizePerPeriod: BigInt(Math.round(a.maxSizePerPeriod * S)) })),
  // premium caps stay as installed (they were never the binding limit); the agent checks the shared on-chain sum
  maxPremiumPerFill: BigInt(cur.limits.max_premium_per_fill),
  maxPremiumPerPeriod: BigInt(cur.limits.max_premium_per_period),
  periodLedgers: Number(cur.limits.period_ledgers),
  maxExpiry,
};
const plan = {
  account: ACCOUNT, rule: RULE_A, policies: pols.map((p: any) => `${p.id.slice(0, 8)} ${p.strategy} ${p.asset} ${p.size}`),
  before: { assets: cur.limits.assets.map((a: any) => ({ underlying: a.underlying, per_fill: Number(a.max_size_per_fill) / S, per_period: Number(a.max_size_per_period) / S })), max_expiry: new Date(Number(cur.limits.max_expiry) * 1000).toISOString(), valid_until: rule.valid_until },
  after: { assets: caps.assets, max_expiry: new Date(maxExpiry * 1000).toISOString(), valid_until: validUntil, valid_until_iso: VALID_UNTIL_ISO },
};
console.log(JSON.stringify(plan, null, 1));
if (!APPLY) process.exit(0);

const policyId = Number(rule.policy_ids[rule.policies.indexOf(d.policy_market_limits)]);
const txs: Record<string, string> = {};
// 1. close rule A for a few ledgers, 2. swap the policy, 3. reopen A and push B/C
txs.close_rule_a = await ownerCall("update_context_rule_valid_until", [u32(RULE_A), u32((await rpcServer().getLatestLedger()).sequence + 2)]);
await sleep(15);
txs.remove_policy = await ownerCall("remove_policy", [u32(RULE_A), u32(policyId)]);
txs.add_policy = await ownerCall("add_policy", [u32(RULE_A), nativeToScVal(d.policy_market_limits, { type: "address" }), agentLimitsScVal(limits)]);
for (const [k, id] of Object.entries(state.rules) as [string, number][]) txs[`valid_until_${k}`] = await ownerCall("update_context_rule_valid_until", [u32(id), u32(validUntil)]);
state.limits = {
  ...state.limits,
  xlm_per_fill: caps.assets.find((a) => a.asset === "XLM")?.maxSizePerFill, xlm_per_week: caps.assets.find((a) => a.asset === "XLM")?.maxSizePerPeriod,
  btc_per_fill: caps.assets.find((a) => a.asset === "BTC")?.maxSizePerFill, btc_per_week: caps.assets.find((a) => a.asset === "BTC")?.maxSizePerPeriod,
  max_expiry: maxExpiry, valid_until_ledger: validUntil, resized_at: new Date().toISOString(),
};
state.txs = { ...state.txs, ...Object.fromEntries(Object.entries(txs).map(([k, v]) => [`resize_${k}`, v])) };
writeFileSync(OUT, JSON.stringify(state, null, 2) + "\n");
const after = scValToNative(await simulateRaw(d.policy_market_limits, "state", [nativeToScVal(ACCOUNT, { type: "address" }), u32(RULE_A)], d.admin));
console.log("installed:", JSON.stringify(after.limits, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
