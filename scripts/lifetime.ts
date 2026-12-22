// Contract lifetime report (and payment) from this Mac, with the keeper's own
// logic (keeper/src/lifetime.ts, DECISIONS E12): days left of every code and
// instance entry the product calls, next-step cost at today's rent, XLM needed
// to keep everything alive until --keep-until.
//
//   node scripts/lifetime.ts                                  # report only (testnet)
//   node scripts/lifetime.ts --keep-until 2027-02-05 --apply  # pay the due steps (source: ombrelle-admin)
//   node scripts/lifetime.ts --plan market_wasm=<hex> ...     # price a code hash not deployed yet (upgrade planning)
//   STELLAR_NETWORK=local node scripts/lifetime.ts --apply --min-days 8 --keep-until <iso>   # drill (forces real steps on 7-day entries)
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadDeployment, loadEnv, PASSPHRASE, ROOT, RPC_URL, signer } from "../shared/src/chain.ts";
import { HORIZON } from "../shared/src/runway.ts";
import { DEFAULT_LIFETIME, deploymentTargets, lifetimePass, RpcLifetime } from "../keeper/src/lifetime.ts";

loadEnv();
const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const APPLY = process.argv.includes("--apply");
const keepUntil = arg("--keep-until") ? Date.parse(arg("--keep-until")!) / 1000 : DEFAULT_LIFETIME.keepUntil;
const source = signer(arg("--source") ?? "ombrelle-admin");
const d: any = { ...loadDeployment() };
for (const p of process.argv.filter((a) => /^[a-z_]+=[0-9a-f]{64}$/.test(a))) { const [k, v] = p.split("="); d[k] = v; }
const read = (f: string) => (existsSync(join(ROOT, "deployments", f)) ? JSON.parse(readFileSync(join(ROOT, "deployments", f), "utf8")) : {});
const extra = process.env.STELLAR_NETWORK === "local" ? [] : [
  ...(read("testnet-accounts.json").agent_accounts ?? []).map((a: any) => ({ label: `smart account ${a.id}`, contract: a.address })),
  ...(read("testnet-custodian.json").smart_account ? [{ label: "smart account custodian", contract: read("testnet-custodian.json").smart_account }] : []),
];
const tokens = process.env.INDEXER_URL
  ? ((await fetch(`${process.env.INDEXER_URL}/tokens?include_test=1&limit=1000`).then((r) => r.json()).catch(() => ({}))) as any).tokens?.filter((t: any) => Number(t.expiry) + 4 * 86_400 > Date.now() / 1000).map((t: any) => ({ long: t.long_token, short: t.short_token, label: t.instrument_key })) ?? []
  : [];
const targets = deploymentTargets(d, extra, tokens);
if (d.option_token_wasm && !tokens.length) targets.push({ label: "option_token code", kind: "code", wasmHash: d.option_token_wasm });
const r = await lifetimePass(new RpcLifetime(RPC_URL, source, PASSPHRASE, process.env.STELLAR_NETWORK === "local" ? "http://localhost:8000" : HORIZON), targets,
  { ...DEFAULT_LIFETIME, keepUntil, dryRun: !APPLY, minDays: Number(arg("--min-days") ?? DEFAULT_LIFETIME.minDays), maxStepXlm: Number(arg("--max-step") ?? DEFAULT_LIFETIME.maxStepXlm) }, Math.floor(Date.now() / 1000),
  (level, msg, f) => console.error(level, msg, JSON.stringify(f ?? {})));
console.log(JSON.stringify(r, null, 1));
