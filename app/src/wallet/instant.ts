/**
 * A throwaway testnet account made in the browser, for trying the site without a passkey or an extension. Its key stays in
 * this browser and signs without asking. Like any classic wallet, it signs zero-fee transactions and the gateway pays.
 */
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { post, submit } from "../api.ts";
import { PASSPHRASE } from "../config.ts";
import { landed } from "./chain.ts";
import type { Wallet } from "./types.ts";

const KEY = "ombrelle.instant";

export function create(): Wallet {
  const key = Keypair.random();
  try {
    localStorage.setItem(KEY, key.secret());
  } catch {
    // private mode: the account lasts until the tab closes
  }
  return wallet(key);
}
export function restore(): Wallet | null {
  const secret = localStorage.getItem(KEY);
  return secret ? wallet(Keypair.fromSecret(secret)) : null;
}

function wallet(key: Keypair): Wallet {
  const address = key.publicKey();
  const signAndSubmit = async (xdr: string) => {
    const tx = TransactionBuilder.fromXDR(xdr, PASSPHRASE);
    tx.sign(key);
    return (await landed(await submit("/api/tx/submit", { xdr: tx.toXDR() }))).hash;
  };
  return {
    kind: "instant",
    address,
    async send(prepared, progress) {
      const tx = await post<{ xdr: string }>("/api/tx/prepare", { source: address, func: prepared.func });
      progress("Sending the trade");
      return signAndSubmit(tx.xdr);
    },
    async fund(progress) {
      progress("Creating your test account");
      const first = await post("/api/faucet", { address });
      if (!first.usdc.trustline?.xdr) return;
      progress("Adding test USDC");
      await signAndSubmit(first.usdc.trustline.xdr);
      await post("/api/faucet", { address });
    },
    async disconnect() {
      localStorage.removeItem(KEY);
    },
  };
}
