// Ombrelle keeper (plain bot): lists the grid, records fixings, submits the
// BTC Pyth update at T, settles, claims, extends TTLs, and alerts.
//
//   node keeper/src/main.ts            # loop (pm2: keeper/ecosystem.config.cjs)
//   node keeper/src/main.ts --once     # one tick
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadEnv, log, ROOT, signer } from "../../shared/src/chain.ts";
import { DEFAULT_CONFIG, emptyState, Keeper, type KeeperState } from "./core.ts";
import { PythLazer, RpcChain } from "./chain.ts";

loadEnv();
const DATA = join(ROOT, "keeper", "data");
const STATE = join(DATA, "state.json");
const TICK_MS = Number(process.env.KEEPER_TICK_SECS ?? 60) * 1000;
const PORT = Number(process.env.KEEPER_PORT ?? 8781);

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 1);
function loadState(): KeeperState {
  if (!existsSync(STATE)) return emptyState();
  const s = JSON.parse(readFileSync(STATE, "utf8"));
  for (const v of Object.values<any>(s.series)) v.strike = BigInt(v.strike);
  return { ...emptyState(), ...s };
}
function saveState(s: KeeperState) {
  mkdirSync(DATA, { recursive: true });
  writeFileSync(STATE + ".tmp", json(s));
  renameSync(STATE + ".tmp", STATE);
}

async function alert(msg: string, fields: Record<string, unknown>) {
  log("alert", msg, fields);
  const url = process.env.ALERT_WEBHOOK_URL;
  if (url) await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: json({ text: `ombrelle keeper: ${msg}`, ...fields }) }).catch(() => {});
}

// accounts that claim their own payouts with claim_to (deployments/testnet-custodian.json)
function selfClaimAccounts(): string[] {
  const f = join(ROOT, "deployments", "testnet-custodian.json");
  if (!existsSync(f)) return [];
  const c = JSON.parse(readFileSync(f, "utf8"));
  return c.smart_account ? [c.smart_account] : [];
}

const chain = new RpcChain(signer("ombrelle-keeper", "KEEPER_SECRET"));
await chain.connect();
const keeper = new Keeper(chain, new PythLazer(), { ...DEFAULT_CONFIG, selfClaimAccounts: selfClaimAccounts() }, loadState(), (level, msg, fields = {}) =>
  level === "alert" ? void alert(msg, fields) : log(level, msg, fields),
);
keeper.lastTick = Math.floor(Date.now() / 1000); // health counts from start
log("info", "keeper started", { keeper: chain.kp.publicKey(), market: chain.d.market, oracle_guard: chain.d.oracle_guard, pyth: new PythLazer().enabled(1) });

async function tick() {
  const now = Math.floor(Date.now() / 1000);
  try {
    await keeper.tick(now);
  } catch (e: any) {
    log("error", "tick failed", { error: String(e?.message ?? e) });
  }
  saveState(keeper.state);
}

if (process.argv.includes("--once")) {
  await tick();
} else {
  createServer((req, res) => {
    const age = Math.floor(Date.now() / 1000) - keeper.lastTick;
    const ok = keeper.healthy && age < (3 * TICK_MS) / 1000 + 600;
    res.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
    res.end(json({ ok, last_tick_age_s: age, healthy: keeper.healthy, series_known: Object.keys(keeper.state.series).length, failures: keeper.state.failures, market: chain.d.market }));
  }).listen(PORT, () => log("info", "health endpoint", { url: `http://localhost:${PORT}/health` }));
  // ticks never overlap: the next one is scheduled after the previous finishes
  const loop = async () => {
    await tick();
    setTimeout(loop, TICK_MS);
  };
  await loop();
}
