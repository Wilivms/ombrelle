import { test } from "node:test";
import assert from "node:assert/strict";
import { anon, buildSnapshot, rfqIndex, serialise, MAX_BYTES } from "../snapshot-lib.ts";

const G = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const now = new Date();
const t = Math.floor(now.getTime() / 1000);

function inputs(extra: Partial<any> = {}) {
  const decisions = [
    { kind: "skip", reason: "hedged" },
    { kind: "fill", tx: "aa11", reason: "protect", chosen: { maker: "mistral", premium: 0.13, series: 7, strike: 0.2, expiry: t + 86400, why_maker: "Mistral won" },
      alternatives: [{ series: 7, strike: 0.2, expiry: t + 86400, quotes: [{ maker: "mistral", premium: 0.13 }, { maker: "reference", premium: 0.25 }], dropped: [] }] },
  ];
  return {
    base: "https://gw.example", now,
    dep: { market: "CM", oracle_guard: "CO", policy_market_limits: "CP", policy_transfer_to: "CT", usdc: "CU", xlm: "CX" },
    custodian: { smart_account: "CS" },
    status: { ok: true, services: { indexer: { ok: true, url: "internal" } }, makers_online: 3, next_expiry: t + 3600, runway: { target: "2027-01-31", ok: true, days_to_target: 40, manual_refills: [] } },
    stats: { open_positions: 2 },
    settlements: { settlements: [{ asset: "XLM", expiry_iso: now.toISOString(), price: 0.21, rule: "median", used: [{ source: "chainlink", price: 0.21, ts: t, extra: 1 }], rejected: [], settled_at: t, tx_hash: "bb22" }] },
    makers: { makers: [{ id: "mistral", name: "Mistral", address: G, enabled: true, strategy: { summary: "s" }, on_chain: { registered: true }, vault: {}, fills: 3 }] },
    positions: { positions: [
      { id: 1, instrument: "put", legs: [{ id: 7, kind: "put", strike: 0.2 }], asset: "XLM", expiry_iso: "x", size: 10, premium: 0.13, maker: "mistral", collateral: 2, collateral_token: "USDC", status: "open", open_tx: "aa11" },
      { id: 2, instrument: "put", legs: [], asset: "BTC", status: "claimed", holder_payout: 1, writer_payout: 0, open_tx: "cc33" },
    ] },
    policies: { policies: [{ id: "p1", status: "active", account: G, sentence: "protect my 500 XLM, I'm Alice", start: t, end: t + 86400 * 30 }, { id: "p2", status: "revoked", account: G, start: t, end: t }] },
    payouts: { payouts: [] },
    rfqByTx: rfqIndex([decisions]),
    ...extra,
  };
}

test("fills carry the agent's competing quotes, direct fills say so", () => {
  const s = buildSnapshot(inputs());
  assert.equal(s.fills[0].rfq.winner.maker, "mistral");
  assert.equal(s.fills[0].rfq.candidates[0].quotes.length, 2);
  assert.match(s.fills[1].rfq.note, /direct fill/);
  assert.deepEqual(s.fills[1].payouts, { holder: 1, writer: 0, token: undefined, claim_tx: undefined });
});

test("policies are anonymised, only active ones kept, no free text", () => {
  const s = buildSnapshot(inputs());
  const text = serialise(s);
  assert.equal(s.agent_policies.length, 1);
  assert.equal(s.agent_policies[0].account, anon(G));
  assert.match(s.agent_policies[0].account, /^acct_[0-9a-f]{10}$/);
  assert.ok(!text.includes("Alice"));
  assert.equal(s.agent_policies[0].until, new Date((t + 86400 * 30) * 1000).toISOString());
  assert.equal(s.exported_at, now.toISOString());
  // status keeps only ok flags, not internal URLs
  assert.deepEqual(s.status.services, { indexer: { ok: true } });
  assert.deepEqual(Object.keys(s.settlements[0].sources[0]), ["source", "price", "ts"]);
});

test("serialise refuses secrets and oversize output", () => {
  const secret = "S" + "A".repeat(55);
  assert.throws(() => serialise({ x: secret }), /secret pattern/);
  assert.throws(() => serialise({ x: "sk-ant-abc" }), /secret pattern/);
  assert.throws(() => serialise({ x: "postgres://avnadmin:pw@h" }), /secret pattern/);
  assert.throws(() => serialise({ x: "z".repeat(MAX_BYTES) }), /bytes/);
  // a public G address is fine
  assert.doesNotThrow(() => serialise({ x: G }));
});
