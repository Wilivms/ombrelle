import assert from "node:assert/strict";
import { test } from "node:test";
import { expiryEvent } from "../src/calendar.ts";

test("an expiry becomes a calendar event with a reminder the day before", () => {
  const ics = expiryEvent(
    { id: "ab", title: "Sell 1,000 XLM; or better", details: "one\ntwo", expiry: Date.UTC(2026, 11, 28, 8) / 1000 },
    0,
  );
  assert.match(ics, /DTSTART:20261228T080000Z\r\nDTEND:20261228T081500Z/);
  assert.match(ics, /SUMMARY:Sell 1\\,000 XLM\\; or better/);
  assert.match(ics, /DESCRIPTION:one\\ntwo/);
  assert.match(ics, /TRIGGER:-P1D/);
  assert.ok(ics.split("\r\n").every((l) => !l.includes("\n")));
});
