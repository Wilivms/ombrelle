import assert from "node:assert/strict";
import { test } from "node:test";
import { keeperFunding } from "../src/runway.ts";

test("keeper top-ups are sized from the live rent and fees, capped per pass", () => {
  // today's numbers: 38k XLM, rent 5,125/day, ~2k/day of other fees, next step 6.8k
  const f = keeperFunding({ balance: 38_000, rentPerDay: 5_125, fees72h: 6_000, nextStepXlm: 6_800 });
  assert.equal(f.burn_per_day_xlm, 7125);
  assert.equal(f.target_xlm, 7125 * 7 + 6800);
  assert.equal(f.runs, 2); // (56,675 - 38,000) / 10,000 -> 2
  assert.equal(f.alert, null); // 5.3 days
  // rent doubles: more runs, capped at 4, and an alert under 5 days
  const g = keeperFunding({ balance: 38_000, rentPerDay: 10_250, fees72h: 6_000, nextStepXlm: 13_600 });
  assert.equal(g.runs, 4);
  assert.match(g.alert!, /runway 3\.1 days < 5/);
  // funded: nothing to do
  assert.equal(keeperFunding({ balance: 90_000, rentPerDay: 5_125, fees72h: 6_000, nextStepXlm: 6_800 }).runs, 0);
  // no burn yet: no runway, no alert
  assert.equal(keeperFunding({ balance: 1_000, rentPerDay: 0, fees72h: 0, nextStepXlm: 0 }).runway_days, null);
});
