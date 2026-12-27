import assert from "node:assert/strict";
import { test } from "node:test";
import { xdr } from "@stellar/stellar-sdk";
import { addSignature, keyFrom, signerFor } from "../src/wallet/quantum.ts";

const VERIFIER = "CBP35TDADSDXE3BFCWKXROQCEJFT2UEWML4JWC334EJEFM6FRIOT53DB";
const PASSKEY_VERIFIER = "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F";
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const prf = new Uint8Array(32).fill(3);

test("a passkey always gives the same second key: another one would lock its owner out", async () => {
  const key = await keyFrom(prf);
  assert.equal(hex(key.id), "3aedc0f76dbbb61ebe01981e365c7fbd6703fbba8d1cc77a08e85c9585304b0d");
  assert.notEqual(hex((await keyFrom(new Uint8Array(32).fill(4))).id), hex(key.id));
});

test("the signature data is what contracts/mldsa_verifier expects: the public key, then the signature", async () => {
  const key = await keyFrom(prf);
  const data = key.sign(new Uint8Array(32).fill(7));
  assert.equal(data.length, 1952 + 3309);
  assert.equal(hex(new Uint8Array(await crypto.subtle.digest("SHA-256", data.slice(0, 1952)))), hex(key.id));
});

test("the second signature joins the passkey's, sorted as Soroban sorts a map", async () => {
  const symbol = xdr.ScVal.scvSymbol;
  const entry = (key: xdr.ScVal, val: xdr.ScVal) => new xdr.ScMapEntry({ key, val });
  const passkey = signerFor(PASSKEY_VERIFIER, new Uint8Array(81));
  const payload = xdr.ScVal.scvMap([
    entry(symbol("context_rule_ids"), xdr.ScVal.scvVec([xdr.ScVal.scvU32(0)])),
    entry(symbol("signers"), xdr.ScVal.scvMap([entry(passkey, xdr.ScVal.scvBytes(new Uint8Array([1])))])),
  ]);
  const second = signerFor(VERIFIER, new Uint8Array(32));
  const out = addSignature(payload, second, new Uint8Array([2])) as any;
  assert.equal(out.map[0].toXDR("hex"), (payload as any).map[0].toXDR("hex"));
  const keys = out.map[1].val.map.map((e: any) => e.key.toXDR("hex"));
  assert.deepEqual(keys, [second, passkey].map((k) => k.toXDR("hex")).sort());
  assert.equal((payload as any).map[1].val.map.length, 1, "the entry it was given is left as it was");
});
