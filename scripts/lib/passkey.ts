// A passkey in software, for scripts: a P-256 key that answers with real WebAuthn assertions (authenticator data and
// client data), checked on-chain by the same verifier as a browser's passkey. Only the fingerprint prompt is missing.
import { createHash, generateKeyPairSync, randomBytes, sign as ecdsa, type KeyObject } from "node:crypto";
import { spawnSync } from "node:child_process";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { Address, authorizeEntry, Networks, xdr } from "@stellar/stellar-sdk";
import { authDigest, entryAddress, SAK, struct, toEntry } from "../../shared/src/smartaccount.ts";

const N = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551"); // P-256 order
const RP = "ombrelle.vercel.app";
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest();
const vec = (xs: xdr.ScVal[]) => xdr.ScVal.scvVec(xs);

/** A second, quantum-safe key as the site makes it (app/src/wallet/quantum.ts), from a random seed instead of a passkey. */
export class SecondKey {
  private key = ml_dsa65.keygen(randomBytes(32));
  private verifier: string;
  /** `verifier`: contracts/mldsa_verifier */
  constructor(verifier: string) {
    this.verifier = verifier;
  }
  get signer(): xdr.ScVal {
    return vec([xdr.ScVal.scvSymbol("External"), new Address(this.verifier).toScVal(), xdr.ScVal.scvBytes(sha(Buffer.from(this.key.publicKey)))]);
  }
  sign(digest: Buffer): xdr.ScVal {
    const signature = ml_dsa65.sign(digest, this.key.secretKey, { context: Buffer.from("ombrelle/mldsa65/v1"), extraEntropy: false });
    return xdr.ScVal.scvBytes(Buffer.concat([this.key.publicKey, signature]));
  }
}

export class Passkey {
  private key: KeyObject;
  /** what the account stores: the public key, then the credential id */
  readonly keyData: Buffer;
  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const { x, y } = publicKey.export({ format: "jwk" });
    this.key = privateKey;
    this.keyData = Buffer.concat([Buffer.from([4]), Buffer.from(x!, "base64url"), Buffer.from(y!, "base64url"), randomBytes(16)]);
  }
  private assertion(challenge: Buffer): xdr.ScVal {
    const authenticatorData = Buffer.concat([sha(RP), Buffer.from([0x05]), Buffer.alloc(4)]); // user present and verified
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: challenge.toString("base64url"), origin: `https://${RP}`, crossOrigin: false }));
    const sig = ecdsa("sha256", Buffer.concat([authenticatorData, sha(clientData)]), { key: this.key, dsaEncoding: "ieee-p1363" });
    const s = BigInt(`0x${sig.subarray(32).toString("hex")}`);
    const low = Buffer.from((s > N / 2n ? N - s : s).toString(16).padStart(64, "0"), "hex"); // the host refuses a high s
    return struct({ authenticator_data: xdr.ScVal.scvBytes(authenticatorData), client_data: xdr.ScVal.scvBytes(clientData), signature: xdr.ScVal.scvBytes(Buffer.concat([sig.subarray(0, 32), low])) });
  }
  /** A new smart account owned by this passkey (the audited account code the site deploys). `payer`: a CLI identity. */
  deploy(payer: string): string {
    const signers = JSON.stringify([{ External: [SAK.webauthnVerifier, this.keyData.toString("hex")] }]);
    const r = spawnSync("stellar", ["contract", "deploy", "--network", "testnet", "--source", payer, "--wasm-hash", SAK.accountWasmHash, "--", "--signers", signers, "--policies", "{}"], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`deploy failed: ${r.stderr.slice(-300)}`);
    return r.stdout.trim().split("\n").at(-1)!;
  }
  /** Sign the entries that act for `account`, under the owner's own rule (id 0) for every call they cover, with `second` too if given. */
  async sign(auth: string[], account: string, validUntil: number, second?: SecondKey): Promise<string[]> {
    const signer = vec([xdr.ScVal.scvSymbol("External"), new Address(SAK.webauthnVerifier).toScVal(), xdr.ScVal.scvBytes(this.keyData)]);
    const calls = (i: any): number => 1 + i.subInvocations.reduce((n: number, s: any) => n + calls(s), 0);
    return Promise.all(auth.map(async (b64) => {
      const entry = toEntry(b64);
      if (entryAddress(entry) !== account) return b64;
      const rules = Array(calls((entry as any).rootInvocation)).fill(0) as number[];
      const signed = await authorizeEntry(entry, async (_: unknown, payload: Uint8Array) => {
        const digest = authDigest(account, Buffer.from(payload), rules);
        const signatures = [new xdr.ScMapEntry({ key: signer, val: xdr.ScVal.scvBytes(this.assertion(digest).toXDR()) })];
        if (second) signatures.push(new xdr.ScMapEntry({ key: second.signer, val: second.sign(digest) }));
        signatures.sort((a, b) => Buffer.compare(a.key.toXDR(), b.key.toXDR())); // as Soroban sorts a map
        return { signatureScVal: struct({ signers: xdr.ScVal.scvMap(signatures), context_rule_ids: vec(rules.map((r) => xdr.ScVal.scvU32(r))) }), address: account };
      }, validUntil, Networks.TESTNET, account);
      return signed.toXDR("base64");
    }));
  }
}
