// Protection agent service: HTTP API on :8784 + executor cycle every 5 min.
//   node agent/src/main.ts            (pm2: `agent`)
//   node agent/src/main.ts --once     one executor cycle, then exit
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadEnv, ROOT } from "../../shared/src/chain.ts";
import { serve, type Ctx } from "./api.ts";
import { LiveChain } from "./chainio.ts";
import { runAll } from "./executor.ts";
import { ClaudeIntentModel } from "./llm.ts";
import { Store } from "./store.ts";

loadEnv();
const PORT = Number(process.env.AGENT_PORT ?? 8784);
const EVERY = Number(process.env.AGENT_INTERVAL_SECS ?? 300) * 1000;
const agentDep = JSON.parse(readFileSync(join(ROOT, "deployments", "testnet-agent.json"), "utf8"));
const chain = new LiveChain();
const store = new Store(join(ROOT, "agent", "data"));
let lastCycle: string | null = null;

const cycle = async () => {
  await runAll(chain, store);
  lastCycle = new Date().toISOString();
};

if (process.argv.includes("--once")) {
  await cycle();
  process.exit(0);
}

const ctx: Ctx = {
  chain, store, model: new ClaudeIntentModel(),
  defaults: { account: agentDep.smart_account, rules: { market: agentDep.rules.A_market, usdc: agentDep.rules.B_usdc, xlm: agentDep.rules.C_xlm } },
  startedAt: new Date().toISOString(), lastCycle: () => lastCycle,
};
createServer((req, res) => void serve(ctx, req, res)).listen(PORT, "127.0.0.1", () =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), svc: "agent", kind: "started", port: PORT, interval_s: EVERY / 1000 })),
);
let running = false;
const tick = async () => {
  if (running) return;
  running = true;
  try {
    await cycle();
  } finally {
    running = false;
  }
};
setInterval(() => void tick(), EVERY);
void tick();
