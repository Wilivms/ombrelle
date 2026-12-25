// Ombrelle indexer: ingests market + oracle_guard events into SQLite (local)
// or Postgres (INDEXER_STORE=postgres + DATABASE_URL, Aiven) and serves the
// read API (docs/api.md).
//
//   node indexer/src/main.ts        # pm2: ecosystem.config.cjs; Aiven: indexer/Containerfile
import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EXPLORER, loadDeployment, loadEnv, log, ROOT, rpcServer } from "../../shared/src/chain.ts";
import type { AccountsFile } from "../../shared/src/runway.ts";
import { handle, type Ctx } from "./api.ts";
import { loadMakerConfig } from "../../shared/src/makers.ts";
import { ingestOnce, ingestTokens } from "./ingest.ts";
import { openStore, type Store } from "./store.ts";

loadEnv();
const PORT = Number(process.env.PORT ?? process.env.INDEXER_PORT ?? 8782);
const STORE_KIND = process.env.INDEXER_STORE ?? "sqlite";
const POLL_MS = Number(process.env.INDEXER_POLL_SECS ?? 5) * 1000;
const DATA = join(ROOT, "indexer", "data");
if (STORE_KIND === "sqlite") mkdirSync(DATA, { recursive: true });

let d = loadDeployment();
let store: Store;
const status = { started_at: new Date().toISOString(), last_ingest: 0, latest_ledger: 0, events_applied: 0, errors: 0, last_error: "" };

/** One database per market deployment, so a testnet reset starts a clean history. */
async function open() {
  await store?.close();
  store = await openStore(STORE_KIND, d.market, join(DATA, `indexer-${d.market}.sqlite`));
  if (!(await store.meta())) await store.setMeta({ market: d.market, oracle_guard: d.oracle_guard, cursor: null, last_ledger: 0 });
  log("info", "store opened", { kind: store.kind, market: d.market, oracle_guard: d.oracle_guard });
}
await open();

const server = rpcServer();
async function poll() {
  try {
    const fresh = loadDeployment();
    if (fresh.market !== d.market || fresh.oracle_guard !== d.oracle_guard) {
      d = fresh;
      await open();
    }
    for (;;) {
      const r = await ingestOnce(server, store, [d.market, d.oracle_guard]);
      status.events_applied += r.applied;
      status.latest_ledger = r.latestLedger;
      if (r.applied) log("info", "ingested", { applied: r.applied, ledger: r.latestLedger });
      if (r.seen < 200 && r.cursorLedger >= r.latestLedger - 2) break; // caught up
    }
    const tk = await ingestTokens(server, store, Math.floor(Date.now() / 1000));
    status.events_applied += tk.applied;
    if (tk.applied) log("info", "ingested token events", { applied: tk.applied });
    status.last_ingest = Math.floor(Date.now() / 1000);
  } catch (e: any) {
    status.errors++;
    status.last_error = String(e?.message ?? e).slice(0, 300);
    log("error", "ingest failed", { error: status.last_error });
  }
  setTimeout(poll, POLL_MS);
}

const accounts: AccountsFile = JSON.parse(readFileSync(join(ROOT, "deployments", "testnet-accounts.json"), "utf8"));
const ctx: Ctx = {
  get store() {
    return store;
  },
  now: () => Math.floor(Date.now() / 1000),
  usdc: d.usdc,
  xlm: d.xlm,
  maker: d.maker,
  makersConfig: (() => {
    let cache: { at: number; v: any[] } | null = null;
    return () => {
      if (!cache || Date.now() - cache.at > 60_000) {
        try {
          cache = { at: Date.now(), v: loadMakerConfig() };
        } catch (e: any) {
          log("warn", "makers.json unreadable", { error: String(e?.message ?? e).slice(0, 200) });
          cache = { at: Date.now(), v: cache?.v ?? [] };
        }
      }
      return cache.v;
    };
  })(),
  hosted: process.env.HOSTED_URL ? { base: process.env.HOSTED_URL, tests: new Set((accounts.test_hosted_makers ?? []).map((m) => m.address)) } : undefined,
  testTakers: new Set((accounts.test_takers ?? []).map((a) => a.address)),
  demoAccounts: new Set((accounts.agent_accounts ?? []).map((a) => a.address)),
  explorer: EXPLORER,
  status: () => ({ ok: Math.floor(Date.now() / 1000) - status.last_ingest < 120, store: store.kind, market: d.market, oracle_guard: d.oracle_guard, ...status }),
};

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  let out;
  try {
    out = req.method === "GET" ? await handle(ctx, url) : { status: 405, body: { error: "GET only" } };
  } catch (e: any) {
    out = { status: 500, body: { error: String(e?.message ?? e).slice(0, 300) } };
  }
  // health answers 503 when ingestion is stale, so the platform's health check restarts the container
  if (url.pathname === "/health" && out.status === 200 && !(out.body as any).ok) out = { ...out, status: 503 };
  res.writeHead(out.status, { "content-type": "application/json", "access-control-allow-origin": "*" });
  res.end(JSON.stringify(out.body, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1));
}).listen(PORT, () => log("info", "indexer api", { url: `http://localhost:${PORT}` }));

await poll();
