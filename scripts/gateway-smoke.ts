// Smoke test of a running gateway, from the outside, the way a browser uses it.
//
//   node --env-file=.env scripts/gateway-smoke.ts [--base URL] [--fill IDENTITY] [--series N] [--size X]
//
// Read path: /health, /api/status, /api/indexer/stats, /api/makers, an RFQ.
// With --fill: /api/fill/prepare → sign the auth entries locally with the CLI
// identity (the key never leaves this machine) → /api/relay. A real testnet fill.
import { authorizeEntry, Networks, rpc, xdr } from "@stellar/stellar-sdk";
import { signer } from "../shared/src/chain.ts";
import { entryAddress } from "../shared/src/smartaccount.ts";
import { printAccountToAdd } from "./lib/our-accounts.ts";

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : d;
};
const base = (arg("--base", process.env.GATEWAY_URL ?? "http://127.0.0.1:8790") as string).replace(/\/$/, "");
const identity = arg("--fill");
const origin = "https://claude.ai";

async function call(path: string, body?: unknown) {
  const t = Date.now();
  const r = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { origin, "content-type": "application/json", "user-agent": "ombrelle-smoke" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const j: any = await r.json().catch(() => null);
  const cors = r.headers.get("access-control-allow-origin");
  console.log(`${r.status} ${path.padEnd(28)} ${String(Date.now() - t).padStart(5)} ms  cors=${cors === origin ? "ok" : cors}`);
  if (!r.ok) throw new Error(`${path} → ${r.status} ${JSON.stringify(j).slice(0, 400)}`);
  return j;
}

await call("/health");
const status = await call("/api/status");
console.log(`   ok=${status.ok} makers_online=${status.makers_online} next_expiry=${status.next_expiry?.expiry_iso} runway_ok=${status.runway?.ok}`);
for (const [k, v] of Object.entries<any>(status.services)) console.log(`   ${k}: ${v.ok ? "up" : "DOWN"}`);
const stats = await call("/api/indexer/stats");
console.log(`   ${JSON.stringify(stats).slice(0, 200)}`);
await call("/api/makers");

let seriesId = Number(arg("--series", "0"));
if (!seriesId) {
  const { series } = await call("/api/indexer/series?asset=XLM&status=live");
  const now = Date.now() / 1000;
  const s = series.filter((x: any) => x.kind === "put" && x.asset === "XLM" && x.expiry > now + 6 * 3600 && !x.test).sort((a: any, b: any) => a.expiry - b.expiry || Number(a.strike) - Number(b.strike))[0];
  seriesId = s.id;
}
const kp = identity ? signer(identity) : null;
const rfq = await call("/api/rfq", { instrument: { type: "Put", legs: [seriesId] }, side: "buy", size: arg("--size", "10"), taker: kp?.publicKey() ?? null });
console.log(`   ${rfq.why}`);
if (!kp) process.exit(0);
printAccountToAdd(kp.publicKey(), "gateway-smoke");

const w = rfq.winner;
const prep = await call("/api/fill/prepare", { taker: kp.publicKey(), quote: w.quote, signature: w.signature });
const until = prep.latest_ledger + 60;
const signed = await Promise.all(
  prep.auth.map(async (a: string) => {
    const e = xdr.SorobanAuthorizationEntry.fromXDR(a, "base64");
    // only the taker's own entries are signed here; source-account entries need nothing
    return entryAddress(e) === kp.publicKey() ? (await authorizeEntry(e, kp, until, Networks.TESTNET)).toXDR("base64") : a;
  }),
);
const sent = await call("/api/relay", { func: prep.func, auth: signed });
console.log(`   relayed via ${sent.via}: ${sent.hash} (${sent.status})`);
const server = new rpc.Server(process.env.RPC_URL ?? "https://soroban-testnet.stellar.org");
for (let i = 0; i < 30; i++) {
  const t = await server.getTransaction(sent.hash);
  if (t.status === "SUCCESS") {
    console.log(`   SUCCESS in ledger ${t.ledger}`);
    process.exit(0);
  }
  if (t.status === "FAILED") throw new Error(`fill failed on chain: ${sent.hash}`);
  await new Promise((r) => setTimeout(r, 2000));
}
throw new Error("fill not confirmed in 60 s");
