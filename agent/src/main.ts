// Protection agent service: HTTP API on :8784 + executor cycle every 5 min.
//   node agent/src/main.ts            (pm2: `agent`)
//   node agent/src/main.ts --once     one executor cycle, then exit
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadEnv, ROOT } from "../../shared/src/chain.ts";
import { serve, type Ctx } from "./api.ts";
import { LiveChain } from "./chainio.ts";
import { migrateToFixed, oneAtATime, runAll } from "./executor.ts";
import { ClaudeIntentModel } from "./llm.ts";
import { ClaudeMakerIntentModel } from "./makerintent.ts";
import { PgBackend, Store } from "./store.ts";
import { LiveLoanChain } from "./loanchain.ts";
import { fileGuards, kvGuards, LoanGuards } from "./loans.ts";
import { fileBook, kvBook, OnDemand } from "./ondemand.ts";
import { connectPg, databaseUrl, Kv } from "../../shared/src/db.ts";
import { holdLease } from "../../shared/src/lease.ts";

loadEnv();
const PORT = Number(process.env.PORT ?? process.env.AGENT_PORT ?? 8784);
// containers listen on every interface; locally only on loopback
const HOST = process.env.HOST ?? "127.0.0.1";
const EVERY = Number(process.env.AGENT_INTERVAL_SECS ?? 300) * 1000;
const agentDep = JSON.parse(readFileSync(join(ROOT, "deployments", "testnet-agent.json"), "utf8"));
const chain = new LiveChain();
const url = databaseUrl();
const db = url ? await connectPg(url) : null;
// one agent at a time: a second one (e.g. an overlapping redeploy) waits here instead of double-filling
if (db && !process.argv.includes("--once")) await holdLease(url!, "agent", (m, f) => console.log(JSON.stringify({ ts: new Date().toISOString(), svc: "agent", kind: m, ...f })));
const store = await Store.open(db ? await PgBackend.open(db) : join(ROOT, "agent", "data"));
// the demo account's rolling put policies become fixed floors (DECISIONS E19); other accounts keep what they signed
if (process.env.AGENT_MIGRATE_FIXED !== "0") {
  const moved = migrateToFixed(store, agentDep.smart_account, Date.now() / 1000);
  if (moved.length) console.log(JSON.stringify({ ts: new Date().toISOString(), svc: "agent", kind: "migrated_to_fixed", policies: moved }));
}
let lastCycle: string | null = null;

const cycle = async () => {
  await runAll(chain, store);
  lastCycle = new Date().toISOString();
};

if (process.argv.includes("--once")) {
  await cycle();
  await store.flush();
  process.exit(0);
}

const kv = db ? await Kv.open(db, "agent") : null;
const guards = await LoanGuards.open(new LiveLoanChain(chain.d, chain.agent, (r) => chain.quote(r)), kv ? kvGuards(kv) : fileGuards(join(ROOT, "agent", "data", "loan-guards.json")));
const onDemand = await OnDemand.open(chain, kv ? kvBook(kv) : fileBook(join(ROOT, "agent", "data", "on-demand.json")), () => chain.now());
const ctx: Ctx = {
  chain, store, onDemand, guards, model: new ClaudeIntentModel(), makerModel: new ClaudeMakerIntentModel(),
  defaults: { account: agentDep.smart_account, rules: { market: agentDep.rules.A_market, usdc: agentDep.rules.B_usdc, xlm: agentDep.rules.C_xlm } },
  startedAt: new Date().toISOString(), lastCycle: () => lastCycle,
  agentSigner: agentDep.agent_signer, onActivated: () => void tick(),
};
createServer((req, res) => void serve(ctx, req, res)).listen(PORT, HOST, () =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), svc: "agent", kind: "started", port: PORT, interval_s: EVERY / 1000, store: store.backend.kind })),
);
const tick = oneAtATime(cycle, (e) => console.error(JSON.stringify({ ts: new Date().toISOString(), svc: "agent", kind: "cycle_failed", error: String((e as Error)?.message ?? e).slice(0, 200) })));
setInterval(() => void tick(), EVERY);
void tick();

// loans are watched more often: the price a Blend pool reads changes every five minutes (docs/loan-guard.md)
const GUARD_EVERY = Number(process.env.GUARD_INTERVAL_SECS ?? 60) * 1000;
let guarding = false;
const watch = async () => {
  if (guarding) return;
  guarding = true;
  try {
    await guards.pass();
  } catch (e) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), svc: "agent", kind: "guard_pass_failed", error: String((e as Error)?.message ?? e).slice(0, 200) }));
  } finally {
    guarding = false;
  }
};
setInterval(() => void watch(), GUARD_EVERY);
void watch();
