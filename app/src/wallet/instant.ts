/**
 * A throwaway testnet account made in the browser, for trying the site without a passkey or an extension. Its key stays in
 * this browser and signs without asking. Like any classic wallet, it signs zero-fee transactions and the gateway pays.
 */
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { ApiError, post, submit } from "../api.ts";
import { PASSPHRASE } from "../config.ts";
import { landed } from "./chain.ts";
import type { Progress, Wallet } from "./types.ts";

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

/** Several visitors at the same second can make the faucet stumble. Asking again goes on from where it stopped. */
async function claim(address: string, progress: Progress) {
  for (let left = 3; ; left--) {
    try {
      return await post("/api/faucet", { address });
    } catch (e) {
      if (!left || !(e instanceof ApiError) || (e.status && e.status < 500)) throw e;
      progress("Many visitors right now, asking again");
      await new Promise((r) => setTimeout(r, 1000 + Math.random() * 5000));
    }
  }
}

/** The account of one game on the Play page: apart from the visitor's own, kept until the tab closes. */
const GAME = "ombrelle.play.key";
export function gameAccount(fresh: boolean): Wallet {
  let secret: string | null = null;
  try {
    if (fresh) sessionStorage.removeItem(GAME);
    secret = sessionStorage.getItem(GAME);
    if (!secret) sessionStorage.setItem(GAME, (secret = Keypair.random().secret()));
  } catch {
    // private mode: the game lasts until the page is left
  }
  return wallet(secret ? Keypair.fromSecret(secret) : Keypair.random());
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
      const first = await claim(address, progress);
      if (!first.usdc.trustline?.xdr) return;
      progress("Adding test USDC");
      await signAndSubmit(first.usdc.trustline.xdr);
      await claim(address, progress);
    },
    async disconnect() {
      localStorage.removeItem(KEY);
    },
  };
}
