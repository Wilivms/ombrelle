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
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : d;
};
const BASE = arg("--base", process.env.GATEWAY_URL ?? "https://merry-measured-bulldog.eur-1.aiven.app").replace(/\/$/, "");
const OUT = join(ROOT, arg("--out", "docs/data/snapshot.json"));
const MAX_BYTES = 300 * 1024;
const EXPLORER = "https://stellar.expert/explorer/testnet/tx/";

async function get(path: string): Promise<any> {
  const r = await fetch(BASE + path, { headers: { "user-agent": "ombrelle-snapshot" }, signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`${path} → ${r.status}`);
  return r.json();
}
/** A stable pseudonym: accounts in policies are not personal, but the snapshot never needs them in clear. */
const anon = (a: string) => `acct_${createHash("sha256").update(a).digest("hex").slice(0, 10)}`;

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

// agent fills: tx hash → the RFQ it ran (winner + every quote per candidate series)
const rfqByTx = new Map<string, any>();
for (const p of policies.policies ?? []) {
  const { decisions } = await get(`/api/agent/policies/${p.id}/decisions?limit=500`);
  for (const d of decisions ?? []) {
    if (d.kind === "fill" && d.tx) {
      rfqByTx.set(d.tx, {
        why: d.chosen?.why_maker ?? null,
        winner: d.chosen ? { maker: d.chosen.maker, premium: d.chosen.premium, series: d.chosen.series, strike: d.chosen.strike, expiry: d.chosen.expiry } : null,
        candidates: (d.alternatives ?? []).map((a: any) => ({ series: a.series, strike: a.strike, expiry: a.expiry, quotes: a.quotes, dropped: a.dropped })),
        agent_reason: d.reason,
      });
    }
  }
}

const snapshot = {
  about: "Ombrelle — options venue on Stellar testnet. Point-in-time export from the public gateway; every tx hash opens on stellar.expert.",
  exported_at: new Date().toISOString(),
  source: BASE,
  explorer: EXPLORER,
  network: "testnet",
  contracts: {
    market: dep.market,
    oracle_guard: dep.oracle_guard,
    policy_market_limits: dep.policy_market_limits,
    policy_transfer_to: dep.policy_transfer_to,
    usdc: dep.usdc,
    xlm: dep.xlm,
    custodian_smart_account: custodian.smart_account,
  },
  status: {
    ok: status.ok,
    services: Object.fromEntries(Object.entries<any>(status.services).map(([k, v]) => [k, { ok: v.ok }])),
    makers_online: status.makers_online,
    next_expiry: status.next_expiry,
    runway: { target: status.runway?.target, ok: status.runway?.ok, days_to_target: status.runway?.days_to_target, manual_refills: status.runway?.manual_refills },
  },
  stats,
  settlements: (settlements.settlements ?? []).map((s: any) => ({
    asset: s.asset, expiry: s.expiry_iso, price: s.price, rule: s.rule,
    sources: s.used.map((u: any) => ({ source: u.source, price: u.price, ts: u.ts })),
    rejected: s.rejected.map((u: any) => ({ source: u.source, price: u.price, ts: u.ts })),
    settled_at: s.settled_at, tx_hash: s.tx_hash,
  })),
  makers: (makers.makers ?? []).map((m: any) => ({
    id: m.id, name: m.name, address: m.address, enabled: m.enabled, strategy: m.strategy?.summary,
    registered_on_chain: m.on_chain?.registered, vault: m.vault, fills: m.fills, premium_volume_usdc: m.premium_volume_usdc, last_fill_at: m.last_fill_at,
  })),
  fills: (positions.positions ?? []).map((p: any) => ({
    position: p.id, instrument: p.instrument, legs: p.legs.map((l: any) => ({ series: l.id, kind: l.kind, strike: l.strike })),
    asset: p.asset, expiry: p.expiry_iso, size: p.size, premium: p.premium, taker_side: p.taker_side,
    maker: p.maker, collateral: `${p.collateral} ${p.collateral_token}`, status: p.status,
    payouts: p.status === "claimed" ? { holder: p.holder_payout, writer: p.writer_payout, token: p.payout_token, claim_tx: p.claim_tx } : null,
    opened_at: p.opened_at, tx_hash: p.open_tx,
    rfq: rfqByTx.get(p.open_tx) ?? { note: "direct fill: only the signed winning quote is on chain" },
  })),
  agent_policies: (policies.policies ?? [])
    .filter((p: any) => p.status === "active")
    .map((p: any) => ({
      account: anon(p.account), strategy: p.strategy, asset: p.asset, size: p.size,
      put_strike_pct: p.put_strike_pct, call_strike_pct: p.call_strike_pct,
      from: new Date(p.start * 1000).toISOString(), until: new Date(p.end * 1000).toISOString(),
      // the sentence the user typed is kept out: free text could carry personal details
    })),
  custodian_payouts: payouts,
};

const text = JSON.stringify(snapshot, null, 1) + "\n";
const bytes = Buffer.byteLength(text);
if (bytes > MAX_BYTES) throw new Error(`snapshot is ${bytes} bytes (> ${MAX_BYTES}); lower the limits`);
for (const re of [/S[A-Z2-7]{55}/, /sk-ant-/, /aivenv1/i, /avnadmin:/]) if (re.test(text)) throw new Error(`snapshot matches a secret pattern ${re}`);
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, text);
console.log(`${OUT.replace(ROOT + "/", "")}: ${(bytes / 1024).toFixed(1)} KB, ${snapshot.settlements.length} settlements, ${snapshot.fills.length} fills (${[...rfqByTx.keys()].length} with competing quotes), ${snapshot.agent_policies.length} active policies`);
