// Export a point-in-time snapshot of the live venue, read only from the public
// gateway, to docs/data/snapshot.json: something a judge can read without
// running anything, every number traceable to a tx hash on stellar.expert.
//
//   node scripts/export-snapshot.ts [--base https://…] [--out docs/data/snapshot.json]
//
// Contents: stats; the last 20 settlements (each source's price and the
// median); makers; the last 30 fills, with the winning and losing quotes when
// the fill came through the protection agent's RFQ (direct fills only have the
// signed winning quote on chain); active agent policies, anonymised; custodian
// payouts; contract ids; the time of export. No secrets: everything here is
// public on chain or on the public API. Fails if the file would exceed 300 KB.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : d;
};
const BASE = arg("--base", process.env.GATEWAY_URL ?? "https://merry-measured-bulldog.eur-1.aiven.app").replace(/\/$/, "");
const OUT = join(ROOT, arg("--out", "docs/data/snapshot.json"));

import { buildSnapshot, rfqIndex, serialise } from "./snapshot-lib.ts";

async function get(path: string): Promise<any> {
  const r = await fetch(BASE + path, { headers: { "user-agent": "ombrelle-snapshot" }, signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`${path} → ${r.status}`);
  return r.json();
}
const dep = JSON.parse(readFileSync(join(ROOT, "deployments", "testnet.json"), "utf8"));
const custodian = JSON.parse(readFileSync(join(ROOT, "deployments", "testnet-custodian.json"), "utf8"));

const [status, stats, settlements, makers, positions, policies, payouts] = await Promise.all([
  get("/api/status"),
  get("/api/indexer/stats"),
  get("/api/indexer/settlements?limit=20"),
  get("/api/indexer/makers"),
  get("/api/indexer/positions?limit=30"),
  get("/api/agent/policies"),
  get(`/api/indexer/custodians/${custodian.smart_account}/payouts`).catch((e) => ({ error: String(e.message) })),
]);

const decisionLists = [];
for (const p of policies.policies ?? []) decisionLists.push((await get(`/api/agent/policies/${p.id}/decisions?limit=500`)).decisions ?? []);
const rfqByTx = rfqIndex(decisionLists);

const snapshot = buildSnapshot({ base: BASE, dep, custodian, status, stats, settlements, makers, positions, policies, payouts, rfqByTx, now: new Date() });
const text = serialise(snapshot);
const bytes = Buffer.byteLength(text);
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, text);
console.log(`${OUT.replace(ROOT + "/", "")}: ${(bytes / 1024).toFixed(1)} KB, ${snapshot.settlements.length} settlements, ${snapshot.fills.length} fills (${rfqByTx.size} with competing quotes), ${snapshot.agent_policies.length} active policies`);
