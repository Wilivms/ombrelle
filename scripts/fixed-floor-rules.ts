// Move the demo smart account's agent rules to fixed-floor budgets (DECISIONS E19).
//
// The demo account's policies share rule A (market_limits) and rule B (transfer_to USDC). Until now both had a
// 7-day window (a weekly budget). A fixed floor pays one premium for the whole period, so both get one window that
// covers the longest policy: rule A's `max_premium_per_period` and rule B's `max_per_period` become totals, enforced
// on-chain. Sizes per period count each policy's fills over that window (accountRuleLimits). Rule C (XLM for
// covered calls) keeps its weekly window; its expiry is pushed like A and B.
//
// Policies are read from the live agent; rolling put policies are counted as the agent migrates them
// (migrateToFixed: total = weekly budget x weeks left). Rule ids stay the same, so every policy keeps working.
// Each rule is first set to expire a few ledgers ahead (the agent key can't use it), its policy is removed and
// re-added with the new limits, and only then is it reopened: a rule is never live without limits.
//
//   node scripts/fixed-floor-rules.ts            # print the plan (dry run)
//   node scripts/fixed-floor-rules.ts --apply    # send it
//   ... --apply --tag=fixed_floor2               # key prefix for the txs in deployments/testnet-agent.json
//
// Removing a policy deletes its fill history, so the new window starts empty: run it right after the operator
// `refloor` (which takes what was already paid off each total), before the agent buys again.
import { nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadDeployment, loadEnv, ROOT, rpcServer, signer, txUrl } from "../shared/src/chain.ts";
import { simulateRaw } from "../shared/src/quote.ts";
import { agentLimitsScVal, prepareAuth, signSmartAccountEntries, submitDirect, transferLimitsScVal, type Invocation } from "../shared/src/smartaccount.ts";
import { accountRuleLimits, type Policy } from "../agent/src/policy.ts";
import { DEFAULT_LIFETIME } from "../keeper/src/lifetime.ts";

loadEnv();
const APPLY = process.argv.includes("--apply");
const TAG = process.argv.find((a) => a.startsWith("--tag="))?.slice(6) || "fixed_floor";
const GATEWAY = process.env.GATEWAY_URL ?? "https://merry-measured-bulldog.eur-1.aiven.app";
const d = loadDeployment() as any;
const OUT = join(ROOT, "deployments", "testnet-agent.json");
const state = JSON.parse(readFileSync(OUT, "utf8"));
const ACCOUNT: string = state.smart_account;
const RULES = { A: state.rules.A_market as number, B: state.rules.B_usdc as number, C: state.rules.C_xlm as number };
const user1 = signer("ombrelle-user1");
const owner = signer("ombrelle-user1-passkey");
const S = 10_000_000;
const WEEK = 7 * 86_400;
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
const big = (x: number) => BigInt(Math.round(x * S));

async function ownerCall(fn: string, args: xdr.ScVal[]) {
  const inv: Invocation = { contract: ACCOUNT, fn, args };
  const { auth, latest } = await prepareAuth(inv, user1.publicKey());
  const signed = await signSmartAccountEntries(auth, ACCOUNT, [owner], [0], latest + 100);
  const r = await submitDirect(inv, signed, user1);
  if (String(r.status) !== "SUCCESS") throw new Error(`${fn}: ${r.status} ${r.hash}`);
  console.log(`${fn}  ${txUrl(r.hash)}`);
  return r.hash;
}

const now = Date.now() / 1000;
const views = (await (await fetch(`${GATEWAY}/api/agent/policies`, { signal: AbortSignal.timeout(20_000) })).json()).policies
  .filter((p: any) => p.account === ACCOUNT && p.status === "active");
const policies: Policy[] = views.map((v: any): Policy => {
  const base: Policy = {
    strategy: v.strategy, asset: v.asset, size: Number(v.size), putStrikePct: v.put_strike_pct, callStrikePct: v.call_strike_pct,
    start: v.start, end: v.end, maxPremiumPerWeek: Number(v.max_premium_per_week), sentence: v.sentence,
  };
  if (v.strategy === "covered_call_weekly") return base;
  if (v.mode === "fixed") return { ...base, mode: "fixed", maxPremiumTotal: Number(v.max_premium_total) };
  // as the agent migrates it (agent/src/executor.ts migrateToFixed)
  const total = Math.round(base.maxPremiumPerWeek * Math.max(1, Math.ceil((base.end - now) / WEEK)) * 100) / 100;
  return { ...base, mode: "fixed", maxPremiumTotal: total, maxPremiumPerWeek: total };
});
const L = accountRuleLimits(policies, now);
const latest = (await rpcServer().getLatestLedger()).sequence;
// rules live a day past the last policy end, never past what the contracts are paid to live to
const validUntilTs = Math.min(Math.max(...policies.map((p) => p.end)) + 2 * 86_400, DEFAULT_LIFETIME.keepUntil);
const validUntil = latest + Math.floor((validUntilTs - now) / 5);

const read = async (rule: number, policyContract: string) => {
  const r = scValToNative(await simulateRaw(ACCOUNT, "get_context_rule", [u32(rule)], d.admin));
  return { rule: r, policyId: Number(r.policy_ids[r.policies.indexOf(policyContract)]) };
};
const ruleA = await read(RULES.A, d.policy_market_limits);
const ruleB = await read(RULES.B, d.policy_transfer_to);
const curA = scValToNative(await simulateRaw(d.policy_market_limits, "state", [nativeToScVal(ACCOUNT, { type: "address" }), u32(RULES.A)], d.admin));

const marketLimits = {
  allowedTrades: L.allowed_trades,
  assets: L.assets.map((a) => ({ underlying: a.asset === "XLM" ? 0 : 1, maxSizePerFill: big(a.max_size_per_fill), maxSizePerPeriod: big(a.max_size_per_period) })),
  maxPremiumPerFill: big(L.max_premium_per_fill),
  maxPremiumPerPeriod: big(L.max_premium_per_period),
  periodLedgers: L.period_ledgers,
  maxExpiry: L.max_expiry,
};
const usdcLimits = { to: d.market, maxPerTransfer: big(L.usdc_transfer.max_per_transfer), maxPerPeriod: big(L.usdc_transfer.max_per_period), periodLedgers: L.usdc_transfer.period_ledgers };
const plan = {
  account: ACCOUNT,
  policies: policies.map((p) => `${views.find((v: any) => v.end === p.end && v.sentence === p.sentence)?.id.slice(0, 8)} ${p.strategy} ${p.asset} ${p.size} until ${new Date(p.end * 1000).toISOString().slice(0, 10)} ${p.mode === "fixed" ? `total ${p.maxPremiumTotal}` : `weekly ${p.maxPremiumPerWeek}`}`),
  before_A: { period_days: Number(curA.limits.period_ledgers) * 5 / 86_400, premium_per_fill: Number(curA.limits.max_premium_per_fill) / S, premium_per_period: Number(curA.limits.max_premium_per_period) / S, assets: curA.limits.assets.map((a: any) => ({ underlying: a.underlying, per_fill: Number(a.max_size_per_fill) / S, per_period: Number(a.max_size_per_period) / S })) },
  after_A: { period_days: +(L.period_ledgers * 5 / 86_400).toFixed(2), premium_per_fill: L.max_premium_per_fill, premium_total: L.max_premium_per_period, assets: L.assets, max_expiry: new Date(L.max_expiry * 1000).toISOString() },
  after_B: { per_transfer: L.usdc_transfer.max_per_transfer, total: L.usdc_transfer.max_per_period, period_days: +(L.usdc_transfer.period_ledgers * 5 / 86_400).toFixed(2) },
  valid_until: new Date(validUntilTs * 1000).toISOString(), valid_until_ledger: validUntil,
  policy_ids: { A: ruleA.policyId, B: ruleB.policyId },
};
console.log(JSON.stringify(plan, null, 1));
if (!APPLY) process.exit(0);

const txs: Record<string, string> = {};
for (const [k, rule, contract, limits, pid] of [
  ["A", RULES.A, d.policy_market_limits, agentLimitsScVal(marketLimits), ruleA.policyId],
  ["B", RULES.B, d.policy_transfer_to, transferLimitsScVal(usdcLimits), ruleB.policyId],
] as const) {
  txs[`close_${k}`] = await ownerCall("update_context_rule_valid_until", [u32(rule), u32((await rpcServer().getLatestLedger()).sequence + 2)]);
  await sleep(15);
  txs[`remove_policy_${k}`] = await ownerCall("remove_policy", [u32(rule), u32(pid)]);
  txs[`add_policy_${k}`] = await ownerCall("add_policy", [u32(rule), nativeToScVal(contract, { type: "address" }), limits]);
}
for (const [k, rule] of Object.entries(RULES)) txs[`valid_until_${k}`] = await ownerCall("update_context_rule_valid_until", [u32(rule), u32(validUntil)]);
state.limits = {
  ...state.limits,
  kind: "total (one window over the longest policy, DECISIONS E19)",
  period_days: plan.after_A.period_days, premium_per_fill: L.max_premium_per_fill, premium_total: L.max_premium_per_period,
  usdc_per_transfer: L.usdc_transfer.max_per_transfer, usdc_total: L.usdc_transfer.max_per_period,
  assets: L.assets, max_expiry: L.max_expiry, valid_until_ledger: validUntil, resized_at: new Date().toISOString(),
};
state.txs = { ...state.txs, ...Object.fromEntries(Object.entries(txs).map(([k, v]) => [`${TAG}_${k}`, v])) };
writeFileSync(OUT, JSON.stringify(state, null, 2) + "\n");
const after = scValToNative(await simulateRaw(d.policy_market_limits, "state", [nativeToScVal(ACCOUNT, { type: "address" }), u32(RULES.A)], d.admin));
console.log("installed A:", JSON.stringify(after.limits, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
