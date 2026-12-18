// Runway: days left per account, against the 2027-01-31 target, from pure observations.
import assert from "node:assert/strict";
import { test } from "node:test";
import { computeRunway, makerNet7d, needsTopUp, TARGET, type Observations } from "../src/runway.ts";

const DAY = 86_400;
const base = (now: number): Observations => ({
  now,
  feePayers: [
    { id: "keeper", address: "GKEEP", role: "keeper", xlm: 10_000, fees72h: 40 }, // 13.3 XLM/day
    { id: "gateway", address: "GGATE", role: "gateway", xlm: 600, fees72h: 60 }, // 20/day → ~30 days
    { id: "gone", address: "GGONE", role: "x", xlm: null, fees72h: 0 },
  ],
  makers: [{ id: "ref", name: "Reference", address: "CREF", vault: { USDC: 100, XLM: 1000 }, net7d: { USDC: -70, XLM: 5 } }], // loses 10 USDC/day
  agentAccounts: [{ id: "demo", address: "CDEMO", role: "user", usdc: 200, weeklyCap: 7, spent7d: 1, activePolicies: 2 }],
  noether: { address: "GHEDGE", balance: 900, before: { balance: 1000, at: now - 2 * DAY } }, // 50/day
});

test("computeRunway: days, target check, actions and manual refills", () => {
  const now = Date.parse("2026-12-18T12:00:00Z") / 1000;
  const r = computeRunway(base(now));
  const by = (id: string, asset?: string) => r.rows.find((x) => x.id === id && (!asset || x.asset === asset))!;
  assert.equal(r.days_to_target, Math.round(((TARGET - now) / DAY) * 10) / 10);
  assert.ok(by("keeper").reaches_target);
  assert.ok(Math.abs(by("keeper").burn_per_day - 13.3333) < 1e-3);
  assert.equal(by("keeper").action, null);
  assert.equal(by("gateway").reaches_target, false);
  assert.match(by("gateway").action!, /friendbot/);
  assert.equal(by("gone").reaches_target, false);
  assert.match(by("gone").action!, /missing/);
  assert.equal(by("ref vault", "USDC").days, 10);
  assert.equal(by("ref vault", "USDC").reaches_target, false);
  assert.equal(by("ref vault", "XLM").days, null, "a vault that gains has no burn");
  assert.ok(by("ref vault", "XLM").reaches_target);
  assert.equal(by("demo").days, 200);
  assert.ok(by("demo").reaches_target);
  assert.equal(by("noether collateral").burn_per_day, 50);
  assert.equal(by("noether collateral").days, 18);
  assert.equal(r.ok, false);
  // fee payers refill themselves; only the others need a human
  assert.equal(r.manual_refills.length, 2);
  assert.ok(r.manual_refills.some((m) => m.startsWith("ref vault (CREF)")));
  assert.ok(r.manual_refills.some((m) => m.startsWith("noether collateral")));
  assert.deepEqual(needsTopUp(r).map((x) => x.id), ["gateway"], "missing accounts are not topped up blindly");
});

test("computeRunway: a fresh Noether snapshot is not a measurement; everything healthy → ok", () => {
  const now = Date.parse("2027-01-10T00:00:00Z") / 1000;
  const o = base(now);
  o.feePayers = [{ id: "keeper", address: "GKEEP", role: "keeper", xlm: 5000, fees72h: 30 }];
  o.makers[0].net7d = { USDC: 3 };
  o.noether = { address: "GHEDGE", balance: 900, before: { balance: 1000, at: now - 3600 } };
  const r = computeRunway(o);
  assert.equal(r.rows.find((x) => x.kind === "noether_collateral")!.burn_per_day, 0);
  assert.ok(r.ok);
  assert.deepEqual(r.manual_refills, []);
  assert.deepEqual(needsTopUp(r), []);
});

test("computeRunway: low balance below 1000 XLM is topped up even when it would last", () => {
  const now = Date.parse("2027-01-30T00:00:00Z") / 1000;
  const o = base(now);
  o.feePayers = [{ id: "agent", address: "GAG", role: "agent", xlm: 900, fees72h: 3 }];
  const r = computeRunway(o);
  assert.ok(r.rows[0].reaches_target);
  assert.deepEqual(needsTopUp(r).map((x) => x.id), ["agent"]);
});

test("computeRunway after the target: days_to_target is 0 and any live account reaches it", () => {
  const r = computeRunway(base(TARGET + DAY));
  assert.equal(r.days_to_target, 0);
  assert.ok(r.rows.filter((x) => x.balance !== null).every((x) => x.reaches_target));
});

test("makerNet7d: premiums and claimed payouts inside the 7-day window", () => {
  const now = Date.parse("2026-12-18T00:00:00Z") / 1000;
  const iso = (d: number) => new Date((now - d * DAY) * 1000).toISOString();
  const positions = [
    { writer: "M", holder: "U", premium: "2", opened_at: iso(1), status: "claimed", claimed_at: iso(0.5), holder_payout: "5", payout_token: "USDC" },
    { writer: "U", holder: "M", premium: "1", opened_at: iso(2), status: "open" },
    { writer: "M", holder: "U", premium: "9", opened_at: iso(10), status: "claimed", claimed_at: iso(8), holder_payout: "4", payout_token: "XLM" }, // outside
    { writer: "M", holder: "U", premium: "0", opened_at: iso(10), status: "claimed", claimed_at: iso(3), holder_payout: "4", payout_token: "XLM" },
  ];
  assert.deepEqual(makerNet7d(positions, "M", now), { USDC: 2 - 5 - 1, XLM: -4 });
  assert.deepEqual(makerNet7d(positions, "U", now), { USDC: -2 + 5 + 1, XLM: 4 });
});
