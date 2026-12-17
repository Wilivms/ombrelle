import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair } from "@stellar/stellar-sdk";
import { muxedStrkey, parseMuxed } from "../src/muxed.ts";

const C = "CCACJR3B67DZZAPRMCI6ZHH375QXUREQV2AHFR25PALXJ4RWF5XJHKYD";

test("W... round trip, including id 0 and u64::MAX, and the SDK parses it", () => {
  for (const id of [0n, 1n, 42n, 0xffff_ffff_ffff_ffffn]) {
    const w = muxedStrkey(C, id);
    assert.ok(w.startsWith("W"));
    assert.deepEqual(parseMuxed(w), { address: C, id });
    assert.equal(Address.fromString(w).toString(), w);
    assert.equal(Address.fromString(w).type, "muxedContract");
  }
  // value verified on testnet (tx 62da7d25…): demo smart account + id 42
  assert.equal(muxedStrkey(C, 42), "WCACJR3B67DZZAPRMCI6ZHH375QXUREQV2AHFR25PALXJ4RWF5XJGAAAAAAAAAAAFLJFM");
});

test("M... for accounts, plain addresses have no id, bad input throws", () => {
  const g = Keypair.random().publicKey();
  const m = muxedStrkey(g, 7);
  assert.ok(m.startsWith("M"));
  assert.deepEqual(parseMuxed(m), { address: g, id: 7n });
  assert.deepEqual(parseMuxed(C), { address: C, id: null });
  assert.throws(() => muxedStrkey(C, -1n));
  assert.throws(() => muxedStrkey(C, 2n ** 64n));
  assert.throws(() => parseMuxed("nope"));
});
