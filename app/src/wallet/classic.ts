/** Classic wallets (Varial, the former Freighter, xBull, Albedo, Lobstr…) through Stellar Wallets Kit. The wallet signs a zero-fee transaction; the gateway pays the network fee. */
import { StellarWalletsKit } from "@creit.tech/stellar-wallets-kit/sdk";
import { defaultModules } from "@creit.tech/stellar-wallets-kit/modules/utils";
import { Networks } from "@creit.tech/stellar-wallets-kit/types";
import { post } from "../api.ts";
import { PASSPHRASE } from "../config.ts";
import { confirmed } from "./chain.ts";
import type { Wallet } from "./types.ts";

StellarWalletsKit.init({ modules: defaultModules(), network: Networks.TESTNET });

export async function connect(): Promise<{ wallet: Wallet; module: string }> {
  const { address } = await StellarWalletsKit.authModal();
  return { wallet: wallet(address), module: StellarWalletsKit.selectedModule.productId };
}
export function restore(address: string, module: string): Wallet {
  StellarWalletsKit.setWallet(module);
  return wallet(address);
}

function wallet(address: string): Wallet {
  /** the wallet signs, the gateway checks and submits */
  const signAndSubmit = async (xdr: string) => {
    const { signedTxXdr } = await StellarWalletsKit.signTransaction(xdr, { networkPassphrase: PASSPHRASE, address });
    const { hash } = await post<{ hash: string }>("/api/tx/submit", { xdr: signedTxXdr });
    return confirmed(hash);
  };
  return {
    kind: "classic",
    address,
    async send(prepared, progress) {
      const tx = await post<{ xdr: string }>("/api/tx/prepare", { source: address, func: prepared.func });
      progress("Waiting for your wallet");
      return signAndSubmit(tx.xdr);
    },
    async fund(progress) {
      progress("Sending you test funds");
      const first = await post("/api/faucet", { address });
      if (!first.usdc.trustline?.xdr) return;
      progress("Sign in your wallet to accept USDC");
      await signAndSubmit(first.usdc.trustline.xdr);
      progress("Sending you test USDC");
      await post("/api/faucet", { address });
    },
    disconnect: () => StellarWalletsKit.disconnect(),
  };
}
