// One-shot copy of every piece of local service state (this Mac) into
// Postgres (DATABASE_URL), the store the hosted services use. Idempotent: rows
// already present are kept, and documents are only written when missing
// (--force overwrites them).
//
//   DATABASE_URL=... node scripts/migrate-to-postgres.ts                     # everything
//   DATABASE_URL=... node scripts/migrate-to-postgres.ts --only keeper,agent # at cutover, after `pm2 stop keeper agent`
//   DATABASE_URL=... node scripts/migrate-to-postgres.ts --reverse --only keeper,agent,quoter # rollback to the Mac (files saved as .bak first)
//
// What moves:
//   indexer  indexer/data/indexer-<market>.sqlite → schema idx_<market>, every table + the ingest cursor
//   keeper   keeper/data/state.json               → kv (keeper, state)
//   agent    agent/data/policies.json + decisions.jsonl → agent_policies, agent_decisions
//   quoter   quoter/data/noether-positions.json   → kv (maker:reference, noether_positions)
// Logs stay on the Mac: hosted services log to stdout (Aiven console).
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadDeployment, loadEnv, ROOT } from "../shared/src/chain.ts";
import { connectPg, Kv } from "../shared/src/db.ts";
import { PgStore, schemaFor, SqliteStore, TABLES } from "../indexer/src/store.ts";
import { PgBackend, FileBackend } from "../agent/src/store.ts";

loadEnv();
const url = process.env.DATABASE_URL;
if (!url) throw new Error("set DATABASE_URL (Aiven for PostgreSQL service URI)");
const onlyArg = process.argv.indexOf("--only");
const only = new Set(onlyArg > 0 ? process.argv[onlyArg + 1].split(",") : ["indexer", "keeper", "agent", "quoter"]);
const force = process.argv.includes("--force");
const d = loadDeployment();
const report: Record<string, unknown> = {};

// ---------------------------------------------------------------- reverse (rollback to the Mac)
// Postgres → local files for keeper, quoter and agent; each local file is first
// saved as <file>.bak. Run with keeper/agent/reference maker stopped everywhere.
if (process.argv.includes("--reverse")) {
  const db = await connectPg(url);
  const save = (file: string, text: string) => {
    if (existsSync(file)) copyFileSync(file, file + ".bak");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file.replace(ROOT + "/", "");
  };
  if (only.has("keeper")) {
    const st = await (await Kv.open(db, "keeper")).get("state");
    report.keeper = st === undefined ? "nothing in Postgres" : save(join(ROOT, "keeper", "data", "state.json"), JSON.stringify(st, null, 1));
  }
  if (only.has("quoter")) {
    const ids = await (await Kv.open(db, "maker:reference")).get("noether_positions");
    report.quoter = ids === undefined ? "nothing in Postgres" : save(join(ROOT, "quoter", "data", "noether-positions.json"), JSON.stringify(ids));
  }
  if (only.has("agent")) {
    const src = await (await PgBackend.open(db)).load();
    const dir = join(ROOT, "agent", "data");
    report.agent = {
      policies: [src.policies.length, save(join(dir, "policies.json"), JSON.stringify(src.policies, null, 2))],
      decisions: [src.decisions.length, save(join(dir, "decisions.jsonl"), src.decisions.map((x) => JSON.stringify(x)).join("\n") + (src.decisions.length ? "\n" : ""))],
    };
  }
  await db.close();
  console.log(JSON.stringify(report, null, 1));
  process.exit(0);
}

// ---------------------------------------------------------------- indexer
if (only.has("indexer")) {
  const file = join(ROOT, "indexer", "data", `indexer-${d.market}.sqlite`);
  if (!existsSync(file)) report.indexer = "no local SQLite database";
  else {
    const src = new SqliteStore(file);
    const db = await connectPg(url, { schema: schemaFor(d.market) });
    const dst = await PgStore.open(db);
    const before = await dst.counts();
    for (const t of ["meta", ...TABLES]) {
      const rows = await src.all<Record<string, unknown>>(`SELECT * FROM ${t}`);
      if (rows.length === 0) continue;
      const cols = Object.keys(rows[0]);
      const sql = `INSERT INTO ${t} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) ON CONFLICT DO NOTHING`;
      await db.tx(async (x) => {
        for (const r of rows) await x.run(sql, cols.map((c) => r[c] as any));
      });
    }
    const after = await dst.counts();
    const local = await src.counts();
    report.indexer = { schema: schemaFor(d.market), local, postgres_before: before, postgres_after: after, cursor: (await dst.meta())?.cursor, match: TABLES.every((t) => after[t] >= local[t]) };
    await src.close();
    await dst.close();
  }
}

// ---------------------------------------------------------------- keeper + quoter (kv documents)
const kvDb = only.has("keeper") || only.has("quoter") ? await connectPg(url) : null;
async function copyDoc(ns: string, k: string, file: string, name: string) {
  if (!existsSync(file)) return (report[name] = `no ${file.replace(ROOT + "/", "")}`);
  const kv = await Kv.open(kvDb!, ns);
  const existing = await kv.get(k);
  if (existing !== undefined && !force) return (report[name] = { kept: "already in Postgres (use --force to overwrite)" });
  await kv.set(k, JSON.parse(readFileSync(file, "utf8")));
  report[name] = { copied: file.replace(ROOT + "/", ""), to: `kv(${ns}, ${k})` };
}
if (only.has("keeper")) await copyDoc("keeper", "state", join(ROOT, "keeper", "data", "state.json"), "keeper");
if (only.has("quoter")) await copyDoc("maker:reference", "noether_positions", join(ROOT, "quoter", "data", "noether-positions.json"), "quoter");
await kvDb?.close();

// ---------------------------------------------------------------- agent
if (only.has("agent")) {
  const db = await connectPg(url);
  const dst = await PgBackend.open(db);
  const src = await new FileBackend(join(ROOT, "agent", "data")).load();
  const have = await dst.load();
  if ((have.policies.length || have.decisions.length) && !force) {
    report.agent = { kept: `Postgres already has ${have.policies.length} policies / ${have.decisions.length} decisions (use --force to append)` };
  } else {
    for (const p of src.policies) await dst.savePolicy(p);
    for (const x of src.decisions) await dst.appendDecision(x);
    const after = await dst.load();
    report.agent = { policies: [src.policies.length, after.policies.length], decisions: [src.decisions.length, after.decisions.length] };
  }
  await db.close();
}

console.log(JSON.stringify(report, null, 1));
