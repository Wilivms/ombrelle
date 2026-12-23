// Fund runway per account: how many days each balance lasts at the current
// burn, and whether it reaches 2027-01-31 (see shared/src/runway.ts).
//
//   node scripts/runway.ts                     # table + manual refills (local indexer/agent)
//   node scripts/runway.ts --json              # the same as JSON (what /api/status embeds)
//   node scripts/runway.ts --top-up            # also tops XLM fee payers up via friendbot
//   INDEXER_URL=https://... AGENT_URL=https://... node scripts/runway.ts   # against the hosted services
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadDeployment, loadEnv, ROOT } from "../shared/src/chain.ts";
import { loadMakerConfig } from "../shared/src/makers.ts";
import { simulateRaw } from "../shared/src/quote.ts";
import { computeRunway, friendbotTopUp, gatherRunway, needsTopUp, sacBalanceReader, type AccountsFile } from "../shared/src/runway.ts";

loadEnv();
const d = loadDeployment();
const accounts: AccountsFile = JSON.parse(readFileSync(join(ROOT, "deployments", "testnet-accounts.json"), "utf8"));
const internal = process.env.INTERNAL_TOKEN ? { "x-ombrelle-internal": process.env.INTERNAL_TOKEN } : undefined;
const obs = await gatherRunway({
  accounts,
  usdc: d.usdc,
  xlm: d.xlm,
  indexerUrl: process.env.INDEXER_URL ?? "http://localhost:8782",
  agentUrl: process.env.AGENT_URL ?? "http://localhost:8784",
  agentHeaders: internal,
  makers: [...loadMakerConfig().map((m) => ({ id: m.id, name: m.name, address: m.address })), ...(accounts.self_registered_makers ?? [])],
  balance: sacBalanceReader(simulateRaw, d.admin),
});
const runway = computeRunway(obs);

if (process.argv.includes("--top-up")) {
  for (const r of needsTopUp(runway)) {
    const t = await friendbotTopUp(r.account);
    console.error(`topped up ${r.id} ${r.account} with ${t.amount_xlm} XLM: tx ${t.hash}`);
  }
}

if (process.argv.includes("--json")) console.log(JSON.stringify(runway, null, 1));
else {
  console.log(`Runway to ${runway.target} (${runway.days_to_target} days from ${runway.computed_at}): ${runway.ok ? "every account reaches it" : "SOME ACCOUNTS FALL SHORT"}`);
  console.table(
    runway.rows.map((r) => ({
      account: r.id, asset: r.asset, balance: r.balance, "burn/day": r.burn_per_day,
      days: r.days === null ? "∞ (no burn)" : r.days, until: r.lasts_until?.slice(0, 10) ?? "-", ok: r.state,
    })),
  );
  for (const r of runway.rows) console.log(`- ${r.id}: ${r.basis}`);
  if (runway.manual_refills.length) {
    console.log("\nRefill by hand:");
    for (const m of runway.manual_refills) console.log(`  * ${m}`);
  }
}
