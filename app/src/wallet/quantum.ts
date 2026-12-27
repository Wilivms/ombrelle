/**
 * The second key of a passkey account: ML-DSA-65, a signature that a quantum computer isn't expected to forge (FIPS 204).
 *
 * It is made from the passkey itself, each time it signs (WebAuthn's PRF extension): one Touch ID gives both signatures,
 * nothing is stored, and a synced passkey brings the same key to the owner's other devices. The account keeps the key's
 * SHA-256; contracts/mldsa_verifier checks the signature on-chain. docs/quantum.md says what this protects, and what not.
 */
import { Address, xdr } from "@stellar/stellar-sdk";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

const text = (s: string) => new TextEncoder().encode(s);
/** Same bytes as CONTEXT in contracts/mldsa_verifier. */
const CONTEXT = text("ombrelle/mldsa65/v1");
/** What the passkey is asked to turn into a secret. Changing either line changes every owner's key. */
export const PRF_INPUT = text("ombrelle/mldsa65/v1/prf");
const KEY_INFO = text("ombrelle ML-DSA-65 seed v1");

type Bytes = Uint8Array<ArrayBuffer>;
export const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const sha256 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", b as Bytes));

export interface SecondKey {
  /** SHA-256 of the public key: what the account stores */
  id: Uint8Array;
  /** signature data for the verifier: the public key, then the signature */
  sign(digest: Uint8Array): Uint8Array;
}

/** The key behind one PRF output. The same passkey always gives the same one. */
export async function keyFrom(prf: Uint8Array): Promise<SecondKey> {
  const secret = await crypto.subtle.importKey("raw", prf as Bytes, "HKDF", false, ["deriveBits"]);
  const seed = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: KEY_INFO },
    secret,
    256,
  );
  const { publicKey, secretKey } = ml_dsa65.keygen(new Uint8Array(seed));
  return {
    id: await sha256(publicKey),
    sign(digest) {
      const signature = ml_dsa65.sign(digest, secretKey, { context: CONTEXT, extraEntropy: false });
      const data = new Uint8Array(publicKey.length + signature.length);
      data.set(publicKey);
      data.set(signature, publicKey.length);
      return data;
    },
  };
}

/** The signer, as the smart account stores it. */
export const signerFor = (verifier: string, id: Uint8Array) =>
  xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("External"), new Address(verifier).toScVal(), xdr.ScVal.scvBytes(id as Bytes)]);

/** Add a signature to the ones already in an account's auth payload: `{ context_rule_ids, signers: Map<Signer, Bytes> }`. */
export function addSignature(payload: xdr.ScVal, signer: xdr.ScVal, signature: Uint8Array): xdr.ScVal {
  const entry = (key: xdr.ScVal, val: xdr.ScVal) => new xdr.ScMapEntry({ key, val });
  // Soroban maps are sorted by key: these keys have the same shape and length, so their bytes give the order
  const order = (a: xdr.ScMapEntry, b: xdr.ScMapEntry) => {
    const [x, y] = [a.key.toXDR("hex"), b.key.toXDR("hex")];
    return x < y ? -1 : x > y ? 1 : 0;
  };
  const fields = (payload as any).map as xdr.ScMapEntry[];
  return xdr.ScVal.scvMap(
    fields.map((f) =>
      (f.key as any).sym?.toString() === "signers"
        ? entry(
            f.key,
            xdr.ScVal.scvMap([...(f.val as any).map, entry(signer, xdr.ScVal.scvBytes(signature as Bytes))].sort(order)),
          )
        : f,
    ),
  );
}
