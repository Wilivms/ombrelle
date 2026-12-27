// Checks the README's on-chain claims against public Stellar testnet endpoints. No key, no .env, read-only.
//   node scripts/verify.ts
// 1. every transaction hash in README.md, docs/PROOF.md and docs/users.md exists on Horizon, successful unless the README says FAILED
// 2. every contract is live, and runs the WASM recorded in deployments/testnet.json
// 3. the hosted services answer, and three makers return quotes signed for this market
// 4. every claim of claims.json holds
import { readFileSync } from "node:fs";
import { Contract, rpc } from "@stellar/stellar-sdk";
import { checkAll } from "./claims.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const HORIZON = "https://horizon-testnet.stellar.org";
const RPC = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
const GATEWAY = process.env.GATEWAY_URL || "https://merry-measured-bulldog.eur-1.aiven.app";
const claims = ["README.md", "docs/PROOF.md", "docs/users.md"].map((f) => readFileSync(ROOT + f, "utf8")).join("\n");
const deployed = JSON.parse(readFileSync(`${ROOT}deployments/testnet.json`, "utf8"));

let failed = 0;
const check = (ok: boolean, text: string) => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${text}`);
};
const json = async (url: string, init?: RequestInit) => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  return { status: res.status, body: await res.json().catch(() => null) };
};

console.log("Transactions in README.md, docs/PROOF.md and docs/users.md");
/** one row per hash: a row that says FAILED must be a rejected transaction, any other a successful one */
const rows = new Map<string, string>();
for (const line of claims.split("\n"))
  for (const [, hash] of line.matchAll(/(?<![0-9a-f])([0-9a-f]{64})(?![0-9a-f])/g)) if (!rows.has(hash)) rows.set(hash, line);
for (const [hash, line] of rows) {
  const { status, body } = await json(`${HORIZON}/transactions/${hash}`);
  const expected = !line.includes("FAILED");
  const what = line.replace(/\[?`[0-9a-f…]+`\]?(\([^)]*\))?/g, "").replace(/[|*]/g, " ").replace(/\s+/g, " ").trim();
  check(status === 200 && body.successful === expected, `${hash.slice(0, 8)}  ${body?.created_at ?? `HTTP ${status}`}  ${what.slice(0, 110)}`);
}

console.log("\nContracts");
const server = new rpc.Server(RPC);
for (const [name, wasm] of [
  ["market", "market_wasm"],
  ["oracle_guard", "oracle_guard_wasm"],
  ["policy_market_limits", "policy_market_limits_wasm"],
  ["policy_transfer_to", "policy_transfer_to_wasm"],
  ["policy_loan_guard", "policy_loan_guard_wasm"],
  ["loan_oracle", "loan_oracle_wasm"],
  ["mldsa_verifier", "mldsa_verifier_wasm"],
]) {
  const { entries } = await server.getLedgerEntries(new Contract(deployed[name]).getFootprint());
  const runs = !!entries[0]?.val.toXDR("hex").includes(deployed[wasm]);
  check(runs, `${name} ${deployed[name]} runs WASM ${deployed[wasm].slice(0, 12)}…`);
}

console.log("\nHosted services");
const { body: status } = await json(`${GATEWAY}/api/status`);
for (const [name, s] of Object.entries<any>(status.services)) check(s.ok, `${name} is up`);
check(status.makers_online === "3/3", `makers online: ${status.makers_online}`);
const { body: series } = await json(`${GATEWAY}/api/indexer/series?asset=XLM&status=live`);
const soon = Date.now() / 1000 + 3 * 3600;
const put = series.series.find((s: any) => s.kind === "put" && s.expiry > soon);
const { body: rfq } = await json(`${GATEWAY}/api/rfq`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ instrument: { type: "Put", legs: [Number(put.id)] }, side: "buy", size: "100" }),
});
check(rfq.quotes?.length > 0, `RFQ on put ${put.strike} ${put.expiry_iso}: ${rfq.quotes?.length ?? 0} signed quotes. ${rfq.why ?? JSON.stringify(rfq)}`);

console.log("\nclaims.json: what we claim, by judging criterion (CLAIMS.md)");
failed += await checkAll();

console.log(failed ? `\n${failed} check(s) failed` : `\nAll checks passed (${rows.size} transactions)`);
process.exit(failed ? 1 : 0);
