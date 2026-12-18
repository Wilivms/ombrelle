// Rebuild the indexer from chain events alone into a fresh database, then
// compare row counts (and a few content checks) with a reference database.
// This proves the indexer holds no state the chain can't give back (within
// the RPC's event retention, ~7 days, which covers this deployment).
//
//   node scripts/indexer-rebuild.ts                        # fresh PGlite (in memory) vs the local SQLite DB
//   node scripts/indexer-rebuild.ts --target postgres      # fresh schema on DATABASE_URL (dropped afterwards)
//   node scripts/indexer-rebuild.ts --against postgres     # compare with the live Postgres schema instead of SQLite
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { loadDeployment, loadEnv, ROOT, rpcServer } from "../shared/src/chain.ts";
import { connectPg, fromPglite } from "../shared/src/db.ts";
import { ingestOnce } from "../indexer/src/ingest.ts";
import { PgStore, schemaFor, SqliteStore, TABLES, type Store } from "../indexer/src/store.ts";

loadEnv();
const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : d;
};
const target = arg("--target", "pglite");
const against = arg("--against", "sqlite");
const d = loadDeployment();

async function fresh(): Promise<{ store: Store; cleanup: () => Promise<void> }> {
  if (target === "pglite") {
    const store = await PgStore.open(await fromPglite(new PGlite({ parsers: { 20: (v: string) => Number(v) } }), "idx_rebuild"));
    return { store, cleanup: async () => {} };
  }
  if (target === "postgres") {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("--target postgres needs DATABASE_URL");
    const schema = `idx_rebuild_${Date.now().toString(36)}`;
    const db = await connectPg(url, { schema });
    const store = await PgStore.open(db);
    return {
      store,
      cleanup: async () => {
        await db.exec(`DROP SCHEMA ${schema} CASCADE`);
        await store.close();
      },
    };
  }
  throw new Error("--target pglite|postgres");
}

async function reference(): Promise<Store> {
  if (against === "sqlite") return new SqliteStore(join(ROOT, "indexer", "data", `indexer-${d.market}.sqlite`));
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("--against postgres needs DATABASE_URL");
  return PgStore.open(await connectPg(url, { schema: schemaFor(d.market) }));
}

const t0 = Date.now();
const { store, cleanup } = await fresh();
await store.setMeta({ market: d.market, oracle_guard: d.oracle_guard, cursor: null, last_ledger: 0 });
const server = rpcServer();
let applied = 0;
let latest = 0;
for (;;) {
  const r = await ingestOnce(server, store, [d.market, d.oracle_guard]);
  applied += r.applied;
  latest = r.latestLedger;
  if (r.seen < 200 && r.cursorLedger >= r.latestLedger - 2) break;
}
const ref = await reference();
const a = await store.counts();
const b = await ref.counts();
// the reference keeps ingesting while we compare: events newer than our last ledger are not a mismatch
const refUpTo = async (table: string) => {
  if (table !== "events") return b[table];
  return Number((await ref.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE ledger <= ?", latest))?.n ?? 0);
};
const rows: { table: string; rebuilt: number; reference: number; ok: boolean }[] = [];
for (const t of TABLES) {
  const r = await refUpTo(t);
  rows.push({ table: t, rebuilt: a[t], reference: r, ok: a[t] === r || (t !== "events" && Math.abs(a[t] - r) <= 1) });
}
// content: every settlement price and every claimed position's payout must match
const diff: string[] = [];
for (const s of await store.all<any>("SELECT underlying, expiry, price_14, tx_hash FROM settlements ORDER BY expiry, underlying")) {
  const o = await ref.get<any>("SELECT price_14, tx_hash FROM settlements WHERE underlying = ? AND expiry = ?", s.underlying, s.expiry);
  if (!o || o.price_14 !== s.price_14 || o.tx_hash !== s.tx_hash) diff.push(`settlement ${s.underlying}:${s.expiry}`);
}
for (const p of await store.all<any>("SELECT id, status, holder_payout, writer_payout FROM positions ORDER BY idn")) {
  const o = await ref.get<any>("SELECT status, holder_payout, writer_payout FROM positions WHERE id = ?", p.id);
  if (!o || o.status !== p.status || o.holder_payout !== p.holder_payout || o.writer_payout !== p.writer_payout) diff.push(`position ${p.id}`);
}
console.table(rows);
console.log(JSON.stringify({ target, against, applied, latest_ledger: latest, seconds: Math.round((Date.now() - t0) / 1000), content_mismatches: diff }));
await cleanup();
await ref.close();
const ok = rows.every((r) => r.ok) && diff.length === 0;
console.log(ok ? "REBUILD OK: the chain alone reproduces the indexer" : "REBUILD MISMATCH");
process.exit(ok ? 0 : 1);
