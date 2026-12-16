// Run under faketime by scripts/date-test.sh for every day to 2027-01-29.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY, EXPIRY_TIME_OF_DAY, listableExpiries, nextExpiry } from "../../shared/src/grid.ts";

const now = Math.floor(Date.now() / 1000);

test("clock is the faked date when FAKE_DAY is set", () => {
  if (process.env.FAKE_DAY) assert.equal(new Date(now * 1000).toISOString().slice(0, 10), process.env.FAKE_DAY);
});

test("next expiry is 08:00 UTC, at least 1 h ahead, within a day and an hour", () => {
  const t = nextExpiry(now);
  assert.equal(t % DAY, EXPIRY_TIME_OF_DAY);
  assert.ok(t >= now + 3600);
  assert.ok(t <= now + DAY + 3600);
});

test("listable expiries are daily, contiguous and within the 35-day horizon", () => {
  const xs = listableExpiries(now);
  assert.ok(xs.length >= 34 && xs.length <= 35, `got ${xs.length}`);
  xs.forEach((t, i) => i && assert.equal(t - xs[i - 1], DAY));
  assert.ok(xs.at(-1) <= now + 35 * DAY);
});

test("an expiry less than an hour away is skipped", () => {
  const t = nextExpiry(now);
  assert.equal(nextExpiry(t - 1800), t + DAY);
});
