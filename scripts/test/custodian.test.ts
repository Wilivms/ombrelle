import { test } from "node:test";
import assert from "node:assert/strict";
import { CLIENTS, plan } from "../lib/custodian-plan.ts";
import { parseMuxed } from "../../shared/src/muxed.ts";

const CUST = "CCACJR3B67DZZAPRMCI6ZHH375QXUREQV2AHFR25PALXJ4RWF5XJHKYD";
const now = Math.floor(Date.now() / 1000); // faked by scripts/date-test.sh

test("custodian demo plan: expiry from the clock, three floors, W... per client", () => {
  const p = plan(now, 11_800_000_000_000n, CUST); // spot 0.118
  assert.ok(p.expiry % 300 === 0, "on a 5-minute boundary");
  assert.ok(p.expiry - now >= 25 * 60 && p.expiry - now < 30 * 60);
  assert.deepEqual(p.legs.map((l) => l.strike7), [1_203_000n, 1_180_000n, 1_156_000n]);
  for (const [i, l] of p.legs.entries()) {
    assert.ok(l.payoutTo.startsWith("W"));
    assert.deepEqual(parseMuxed(l.payoutTo), { address: CUST, id: CLIENTS[i].id });
  }
  assert.throws(() => plan(now, 11_800_000_000_000n, CUST, 5));
});
