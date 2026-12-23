// Contract lifetime (E12): the keeper extends code + instance entries in short
// steps, never past keepUntil, refuses an overpriced step, and publishes days
// left, next-step cost and runway. Simulated day by day through 2027-02-28.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_LIFETIME, horizonXlm, LEDGER_SECS, lifetimePass, type LifetimeChain, type Target } from "../src/lifetime.ts";
import { DEFAULT_CONFIG, emptyState, Keeper } from "../src/core.ts";
import { FakeChain, FakePyth } from "./fake-chain.ts";

const DAY = 86_400;
const DL = DAY / LEDGER_SECS;
const T0 = Date.UTC(2026, 11, 22, 15, 0, 0) / 1000;

class FakeLifetime implements LifetimeChain {
  t = T0;
  live = new Map<string, number | null>();
  /** XLM per day of extension, per entry */
  rate = new Map<string, number>();
  balance = 50_000;
  paid: { id: string; to: number; fee: number }[] = [];
  ledger() {
    return Math.floor(this.t / LEDGER_SECS);
  }
  id(t: Target) {
    return t.kind === "code" ? t.wasmHash! : t.contract!;
  }
  async latestLedger() {
    return this.ledger();
  }
  async liveUntil(t: Target) {
    const v = this.live.get(this.id(t));
    return v === undefined ? null : v;
  }
  async extendCost(t: Target, to: number) {
    const cur = this.live.get(this.id(t)) ?? this.ledger();
    return (Math.max(this.ledger() + to - cur, 0) / DL) * (this.rate.get(this.id(t)) ?? 1);
  }
  async extend(t: Target, to: number) {
    const fee = await this.extendCost(t, to);
    this.balance -= fee;
    this.live.set(this.id(t), Math.max(this.live.get(this.id(t)) ?? 0, this.ledger() + to));
    this.paid.push({ id: this.id(t), to, fee });
    return { hash: `h${this.paid.length}`, feeXlm: fee };
  }
  async balanceXlm() {
    return this.balance;
  }
}

const TARGETS: Target[] = [
  { label: "market code", kind: "code", wasmHash: "aa" },
  { label: "market instance", kind: "instance", contract: "CMARKET" },
  { label: "policy code", kind: "code", wasmHash: "bb" },
  { label: "old code", kind: "code", wasmHash: "cc" },
];

function fake() {
  const c = new FakeLifetime();
  c.live.set("aa", c.ledger() + 7 * DL); // fresh upload: 7 days
  c.rate.set("aa", 1500);
  c.live.set("CMARKET", c.ledger() + 2 * DL);
  c.rate.set("CMARKET", 2);
  c.live.set("bb", c.ledger() + 83 * DL); // just past keepUntil (2027-03-15 is 82.4 days after T0)
  c.rate.set("bb", 400);
  c.live.set("cc", null); // archived
  return c;
}

test("one pass: extend under minDays, nothing past keepUntil, archived flagged, runway published", async () => {
  const c = fake();
  const logs: string[] = [];
  const r = await lifetimePass(c, TARGETS, DEFAULT_LIFETIME, T0, (l, m) => logs.push(`${l} ${m}`));
  const by = (l: string) => r.targets.find((t) => t.label === l)!;
  // instance had 2 days < minDays 4: extended to 4 + 3 = 7 days
  assert.equal(by("market instance").days_left, 7);
  assert.ok(by("market instance").last_extension?.tx);
  // code had 7 days: not paid now, next step (3 days) priced at 3 x 1500
  assert.equal(by("market code").days_left, 7);
  assert.equal(by("market code").last_extension, undefined);
  assert.equal(by("market code").next_step_cost_xlm, 4500);
  assert.equal(by("market code").rent_per_day_xlm, 1500);
  assert.equal(by("policy code").done, true);
  assert.equal(by("policy code").next_step_cost_xlm, 0);
  assert.match(by("old code").alert!, /archived/);
  assert.ok(logs.some((l) => l.startsWith("alert")));
  assert.equal(r.rent_per_day_xlm, 1502);
  assert.equal(r.runway_days, Math.round((r.balance_xlm! / 1502) * 10) / 10);
  // to keep the market code alive to keepUntil at 1,500 XLM/day from 7 days left
  const daysToKeep = (DEFAULT_LIFETIME.keepUntil - T0) / DAY;
  assert.ok(Math.abs(r.to_keep_until_xlm - (1500 * (daysToKeep - 7) + 2 * (daysToKeep - 7))) < 20);
});

test("a step priced over maxStepXlm is not paid (alert instead)", async () => {
  const c = fake();
  c.live.set("aa", c.ledger() + 1 * DL);
  c.rate.set("aa", 30_000);
  const logs: string[] = [];
  const r = await lifetimePass(c, TARGETS.slice(0, 1), DEFAULT_LIFETIME, T0, (l, m) => logs.push(`${l} ${m}`));
  assert.equal(c.paid.length, 0);
  assert.match(r.targets[0].alert!, /not paid/);
  assert.ok(logs.some((l) => l.includes("too expensive")));
});

test("every day through 2027-02-28: entries never drop under 3 days, never paid past keepUntil", async () => {
  const c = fake();
  c.live.delete("cc");
  c.balance = 200_000; // ~1,500 XLM/day for the market code from Dec 29 to Mar 15
  const chain = new FakeChain();
  const k = new Keeper(chain, new FakePyth(chain), DEFAULT_CONFIG, emptyState(), () => {});
  k.lifetime = { chain: c, targets: async () => TARGETS.slice(0, 3), cfg: DEFAULT_LIFETIME };
  const keepLedger = Math.floor(DEFAULT_LIFETIME.keepUntil / LEDGER_SECS);
  for (let t = T0; t <= Date.UTC(2027, 1, 28, 23) / 1000; t += 6 * 3600) {
    c.t = t;
    chain.now = t;
    await k.tick(t);
    for (const id of ["aa", "CMARKET", "bb"]) {
      const left = (c.live.get(id)! - c.ledger()) / DL;
      assert.ok(left >= 3 - 1e-9, `${id} ${left.toFixed(2)} days left on ${new Date(t * 1000).toISOString()}`);
      assert.ok(c.live.get(id)! <= Math.max(keepLedger + DL + 1, c.ledger() + 60 * DL), `${id} extended past keepUntil`);
    }
  }
  // the report is in the keeper state (-> /health -> /api/status)
  assert.ok(k.state.lifetime && k.state.lifetime.targets.length === 3);
  // short steps: each payment adds at most stepDays + a day
  for (const p of c.paid) assert.ok(p.to <= (DEFAULT_LIFETIME.minDays + DEFAULT_LIFETIME.stepDays) * DL);
  // what it cost the market code: from Dec 29 (7 fresh days) to the end of the run plus the last step, x 1,500
  const spent = c.paid.filter((p) => p.id === "aa").reduce((a, p) => a + p.fee, 0);
  const days = (Date.UTC(2027, 1, 28, 23) / 1000 - (T0 + 7 * DAY)) / DAY;
  assert.ok(spent > 1500 * days && spent < 1500 * (days + 8), `market code rent ${spent}`);
});

test("keeper short of XLM: hourly retries, the step is paid within the hour of a top-up, nothing runs out", async () => {
  const c = fake();
  c.live.delete("cc");
  c.live.set("aa", c.ledger() + 3.5 * DL); // due now
  c.balance = 100; // cannot pay
  const chain = new FakeChain();
  const k = new Keeper(chain, new FakePyth(chain), DEFAULT_CONFIG, emptyState(), () => {});
  k.lifetime = { chain: c, targets: async () => TARGETS.slice(0, 1), cfg: DEFAULT_LIFETIME };
  let t = T0;
  const at = async (dt: number) => { t += dt; c.t = t; chain.now = t; await k.tick(t); };
  await at(0);
  assert.equal(c.paid.length, 0);
  assert.match(k.state.lifetime!.targets[0].alert!, /balance too low/);
  await at(6 * 3600); // the gateway's 6-hourly friendbot top-up lands
  c.balance = 20_000;
  await at(3600);
  assert.equal(c.paid.length, 1, "paid within the hour, not the next day");
  assert.ok((c.live.get("aa")! - c.ledger()) / DL > 6);
  assert.equal(k.state.lifetime!.targets[0].alert ?? null, null);
});

test("the rent in the report is at most an hour old: a price drop shows within the hour", async () => {
  const c = fake();
  c.live.delete("cc");
  c.rate.set("aa", 5876); // yesterday's spike
  const chain = new FakeChain();
  const k = new Keeper(chain, new FakePyth(chain), DEFAULT_CONFIG, emptyState(), () => {});
  k.lifetime = { chain: c, targets: async () => TARGETS.slice(0, 1), cfg: DEFAULT_LIFETIME };
  let t = T0;
  const at = async (dt: number) => { t += dt; c.t = t; chain.now = t; await k.tick(t); };
  await at(0);
  assert.equal(Math.round(k.state.lifetime!.targets[0].rent_per_day_xlm!), 5876);
  c.rate.set("aa", 7);
  await at(3600);
  assert.equal(Math.round(k.state.lifetime!.targets[0].rent_per_day_xlm!), 7);
  assert.equal(k.state.lifetime!.checked_at, t);
});

test("an upgrade (new code hash) is picked up within 10 minutes, not at the next daily pass", async () => {
  const c = fake();
  c.live.delete("cc");
  c.live.set("dd", c.ledger() + 7 * DL); // the new market code, fresh upload
  c.rate.set("dd", 1500);
  const chain = new FakeChain();
  const k = new Keeper(chain, new FakePyth(chain), DEFAULT_CONFIG, emptyState(), () => {});
  let targets: Target[] = TARGETS.slice(0, 3);
  k.lifetime = { chain: c, targets: async () => targets, cfg: DEFAULT_LIFETIME };
  let t = T0;
  const at = async (dt: number) => { t += dt; c.t = t; chain.now = t; await k.tick(t); };
  await at(0);
  assert.ok(!k.state.lifetime!.targets.some((x) => x.id === "dd"));
  targets = [{ label: "market code", kind: "code", wasmHash: "dd" }, ...TARGETS.slice(1, 3)];
  await at(601);
  const dd = k.state.lifetime!.targets.find((x) => x.id === "dd");
  assert.ok(dd, "new code hash in the report");
  assert.equal(Math.round(dd!.days_left!), 7);
});

test("Horizon balance: only a 404 is 0; a 5xx, a 429, a timeout or a bad body is unknown (null)", async () => {
  const reply = (status: number, body: unknown = {}): typeof fetch => (async () => new Response(JSON.stringify(body), { status })) as any;
  const ok = { balances: [{ asset_type: "credit_alphanum4", balance: "5" }, { asset_type: "native", balance: "1234.5000000" }] };
  assert.equal(await horizonXlm("h", "G", reply(200, ok)), 1234.5);
  assert.equal(await horizonXlm("h", "G", reply(404)), 0);
  for (const s of [500, 502, 503, 429, 400]) assert.equal(await horizonXlm("h", "G", reply(s)), null, String(s));
  assert.equal(await horizonXlm("h", "G", reply(200, { balances: [] })), null);
  assert.equal(await horizonXlm("h", "G", (async () => { throw new Error("timeout"); }) as any), null);
});

test("an unknown keeper balance neither blocks a due step nor reads as 0", async () => {
  for (const unknown of [async () => null, async () => { throw new Error("horizon 503"); }]) {
    const c = fake();
    c.live.set("CMARKET", c.ledger() + 1 * DL); // due
    (c as any).balanceXlm = unknown;
    const logs: string[] = [];
    const r = await lifetimePass(c, TARGETS.slice(1, 2), DEFAULT_LIFETIME, T0, (l, m) => logs.push(`${l} ${m}`));
    assert.equal(c.paid.length, 1, "the due step is paid");
    assert.equal(r.targets[0].alert, undefined);
    assert.ok(!logs.some((l) => /cannot pay/.test(l)));
    assert.equal(r.balance_xlm, null);
    assert.equal(r.runway_days, null);
  }
  // a known short balance still holds the step back
  const c = fake();
  c.live.set("CMARKET", c.ledger() + 1 * DL);
  c.balance = 1;
  const r = await lifetimePass(c, TARGETS.slice(1, 2), DEFAULT_LIFETIME, T0, () => {});
  assert.equal(c.paid.length, 0);
  assert.match(r.targets[0].alert!, /too low/);
});
