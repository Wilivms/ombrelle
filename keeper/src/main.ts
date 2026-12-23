// Ombrelle keeper (plain bot): lists the grid, records fixings, submits the
// BTC Pyth update at T, settles, claims or redeems option tokens, migrates
// open positions to tokens, extends TTLs, and alerts.
//
//   node keeper/src/main.ts            # loop (pm2: ecosystem.config.cjs; Aiven: keeper/Containerfile)
//   node keeper/src/main.ts --once     # one tick
//
// State: keeper/data/state.json locally, or the Postgres kv table when
// DATABASE_URL is set. With Postgres, a lease guarantees a single keeper.
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadEnv, log, ROOT, signer } from "../../shared/src/chain.ts";
import { DEFAULT_CONFIG, emptyState, Keeper, reviveState, type KeeperState } from "./core.ts";
import { PythLazer, RpcChain } from "./chain.ts";
import { DEFAULT_LIFETIME, deploymentTargets, RpcLifetime } from "./lifetime.ts";
import { loadDeployment, PASSPHRASE, RPC_URL } from "../../shared/src/chain.ts";
import { HORIZON } from "../../shared/src/runway.ts";
import { connectPg, databaseUrl, Kv } from "../../shared/src/db.ts";
import { holdLease } from "../../shared/src/lease.ts";

loadEnv();
const DATA = join(ROOT, "keeper", "data");
const STATE = join(DATA, "state.json");
const TICK_MS = Number(process.env.KEEPER_TICK_SECS ?? 60) * 1000;
const PORT = Number(process.env.PORT ?? process.env.KEEPER_PORT ?? 8781);
const DB_URL = databaseUrl();

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 1);

let kv: Kv | null = null;
if (DB_URL) {
  // a second keeper (overlapping redeploy, duplicate app) waits here: fixings and fills are never double-submitted
  if (!process.argv.includes("--once")) await holdLease(DB_URL, "keeper", (m, f) => log("info", m, f));
  kv = await Kv.open(await connectPg(DB_URL, { max: 2 }), "keeper");
}

async function loadState(): Promise<KeeperState> {
  if (kv) return reviveState(await kv.get("state"));
  if (!existsSync(STATE)) return emptyState();
  return reviveState(JSON.parse(readFileSync(STATE, "utf8")));
}
async function saveState(s: KeeperState) {
  if (kv) return kv.set("state", s);
  mkdirSync(DATA, { recursive: true });
  writeFileSync(STATE + ".tmp", json(s));
  renameSync(STATE + ".tmp", STATE);
}

async function alert(msg: string, fields: Record<string, unknown>) {
  log("alert", msg, fields);
  const url = process.env.ALERT_WEBHOOK_URL;
  // a hung webhook must not hold up settlement: 10 s, then give up (the alert is in the log anyway)
  if (url) await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: json({ text: `ombrelle keeper: ${msg}`, ...fields }), signal: AbortSignal.timeout(10_000) }).catch(() => {});
}

// accounts that claim their own payouts with claim_to / redeem to muxed (deployments/testnet-custodian.json)
function selfClaimAccounts(): string[] {
  const f = join(ROOT, "deployments", "testnet-custodian.json");
  if (!existsSync(f)) return [];
  const c = JSON.parse(readFileSync(f, "utf8"));
  return c.smart_account ? [c.smart_account] : [];
}

const chain = new RpcChain(signer("ombrelle-keeper", "KEEPER_SECRET"));
await chain.connect();
const keeper = new Keeper(chain, new PythLazer(), { ...DEFAULT_CONFIG, selfClaimAccounts: selfClaimAccounts() }, await loadState(), (level, msg, fields = {}) =>
  level === "alert" ? void alert(msg, fields) : log(level, msg, fields),
);
keeper.lastTick = Math.floor(Date.now() / 1000); // health counts from start

// contract lifetime: instance + code TTLs of everything the product calls (E12)
function extraInstances(): { label: string; contract: string }[] {
  const out: { label: string; contract: string }[] = [];
  const read = (f: string) => (existsSync(join(ROOT, "deployments", f)) ? JSON.parse(readFileSync(join(ROOT, "deployments", f), "utf8")) : {});
  for (const a of read("testnet-accounts.json").agent_accounts ?? []) out.push({ label: `smart account ${a.id}`, contract: a.address });
  const c = read("testnet-custodian.json").smart_account;
  if (c) out.push({ label: "smart account custodian", contract: c });
  return out;
}
async function liveTokens(): Promise<{ long: string; short: string; label: string }[]> {
  const url = process.env.INDEXER_URL;
  if (!url) return [];
  const j: any = await fetch(`${url}/tokens?include_test=1&limit=1000`, { signal: AbortSignal.timeout(15_000) }).then((r) => r.json()).catch(() => null);
  const now = Math.floor(Date.now() / 1000);
  // keep tokens alive until a few days after expiry (redemptions, custodian grace)
  return (j?.tokens ?? []).filter((t: any) => Number(t.expiry) + 4 * 86_400 > now).map((t: any) => ({ long: t.long_token, short: t.short_token, label: t.instrument_key }));
}
if (process.env.LIFETIME !== "0") {
  keeper.lifetime = {
    chain: new RpcLifetime(RPC_URL, chain.kp, PASSPHRASE, HORIZON),
    targets: async () => deploymentTargets(loadDeployment() as any, extraInstances(), await liveTokens()),
    cfg: {
      ...DEFAULT_LIFETIME,
      keepUntil: process.env.LIFETIME_KEEP_UNTIL ? Date.parse(process.env.LIFETIME_KEEP_UNTIL) / 1000 : DEFAULT_LIFETIME.keepUntil,
      maxStepXlm: Number(process.env.LIFETIME_MAX_STEP_XLM ?? DEFAULT_LIFETIME.maxStepXlm),
      everySecs: Number(process.env.LIFETIME_EVERY_SECS ?? DEFAULT_LIFETIME.everySecs),
    },
  };
}
log("info", "keeper started", { keeper: chain.kp.publicKey(), market: chain.d.market, oracle_guard: chain.d.oracle_guard, pyth: new PythLazer().enabled(1), state: kv ? "postgres" : "file" });

async function tick() {
  const now = Math.floor(Date.now() / 1000);
  try {
    await keeper.tick(now);
  } catch (e: any) {
    log("error", "tick failed", { error: String(e?.message ?? e) });
  }
  try {
    await saveState(keeper.state);
  } catch (e: any) {
    log("error", "state save failed", { error: String(e?.message ?? e).slice(0, 300) });
  }
}

if (process.argv.includes("--once")) {
  await tick();
  process.exit(0);
} else {
  createServer((req, res) => {
    const age = Math.floor(Date.now() / 1000) - keeper.lastTick;
    const ok = keeper.healthy && age < (3 * TICK_MS) / 1000 + 600;
    res.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
    res.end(json({ ok, last_tick_age_s: age, healthy: keeper.healthy, series_known: Object.keys(keeper.state.series).length, failures: keeper.state.failures, market: chain.d.market, lifetime: keeper.state.lifetime ?? null }));
  }).listen(PORT, () => log("info", "health endpoint", { url: `http://localhost:${PORT}/health` }));
  // ticks never overlap: the next one is scheduled after the previous finishes
  const loop = async () => {
    await tick();
    setTimeout(loop, TICK_MS);
  };
  await loop();
}
