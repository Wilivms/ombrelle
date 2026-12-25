import { test } from "node:test";
import assert from "node:assert/strict";
import { missingEntry } from "../lib/our-accounts.ts";

const accounts = { agent_accounts: [{ address: "DEMO" }], test_takers: [{ address: "OURS" }], test_hosted_makers: [{ address: "MAKER" }] };

test("our-accounts: a new buyer is printed, a listed one and the agent's demo account are not", () => {
  const e = missingEntry("NEW", "wallet-smoke", "test_takers", accounts);
  assert.equal(e.address, "NEW");
  assert.match(e.id, /^wallet-smoke, \d{4}-\d\d-\d\d$/);
  assert.equal(missingEntry("OURS", "x", "test_takers", accounts), null);
  assert.equal(missingEntry("DEMO", "x", "test_takers", accounts), null);
});

test("our-accounts: the two lists are separate, a hosted maker that also buys goes in both", () => {
  assert.equal(missingEntry("MAKER", "x", "test_hosted_makers", accounts), null);
  assert.equal(missingEntry("MAKER", "x", "test_takers", accounts).address, "MAKER");
  assert.equal(missingEntry("OURS", "x", "test_hosted_makers", accounts).address, "OURS");
});
