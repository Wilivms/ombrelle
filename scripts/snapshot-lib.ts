// Pure parts of scripts/export-snapshot.ts: turning gateway responses into the
// snapshot, and the guards it must pass. Kept apart so tests run them offline.
import { createHash } from "node:crypto";

export const MAX_BYTES = 300 * 1024;
export const EXPLORER = "https://stellar.expert/explorer/testnet/tx/";
export const SECRET_PATTERNS = [/S[A-Z2-7]{55}/, /sk-ant-/, /aivenv1/i, /avnadmin:/];

/** A stable pseudonym: accounts in policies are not personal, but the snapshot never needs them in clear. */
export const anon = (a: string) => `acct_${createHash("sha256").update(a).digest("hex").slice(0, 10)}`;

/** agent decisions → fill tx hash → the RFQ it ran (winner + every quote per candidate series) */
export function rfqIndex(decisionLists: any[][]): Map<string, any> {
  const rfqByTx = new Map<string, any>();
  for (const decisions of decisionLists) {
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
  return rfqByTx;
}

export interface SnapshotInputs {
  base: string; dep: any; custodian: any; status: any; stats: any; settlements: any; makers: any;
  positions: any; policies: any; payouts: any; rfqByTx: Map<string, any>; now: Date;
}

export function buildSnapshot(i: SnapshotInputs) {
  const { dep, custodian, status, stats, settlements, makers, positions, policies, payouts, rfqByTx } = i;
  return {
    about: "Ombrelle — options venue on Stellar testnet. Point-in-time export from the public gateway; every tx hash opens on stellar.expert.",
    exported_at: i.now.toISOString(),
    source: i.base,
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
}

/** Serialise and check: throws when the snapshot is too large or carries anything shaped like a secret. */
export function serialise(snapshot: unknown): string {
  const text = JSON.stringify(snapshot, null, 1) + "\n";
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_BYTES) throw new Error(`snapshot is ${bytes} bytes (> ${MAX_BYTES}); lower the limits`);
  for (const re of SECRET_PATTERNS) if (re.test(text)) throw new Error(`snapshot matches a secret pattern ${re}`);
  return text;
}
