// Chain side of the faucet and of the classic-wallet transaction endpoints.
//
// The faucet treasury (identity ombrelle-treasury, TREASURY_SECRET on Aiven)
// holds testnet XLM and Circle testnet USDC. XLM comes from friendbot (runway
// top-up), USDC from a strict-send path payment XLM -> USDC on the testnet DEX,
// both automatic, so the faucet needs no refill by hand.
import { Asset, Horizon, Keypair, Operation, rpc, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { Contract, PASSPHRASE, rpcServer } from "../../shared/src/chain.ts";
import { HORIZON } from "../../shared/src/runway.ts";
import { hostFn, SimulationError } from "../../shared/src/smartaccount.ts";
import { decodeInvocation } from "./app.ts";
import type { FaucetChain } from "./faucet.ts";

export const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const USDC_ASSET = new Asset("USDC", USDC_ISSUER);
export const USDC_ASSET_ID = `USDC:${USDC_ISSUER}`;

const amount = (x: number) => x.toFixed(7);

async function submitClassic(server: Horizon.Server, kp: Keypair, ops: any[]): Promise<string> {
  const acct = await server.loadAccount(kp.publicKey());
  const b = new TransactionBuilder(acct, { fee: "10000", networkPassphrase: PASSPHRASE }).setTimeout(60);
  for (const op of ops) b.addOperation(op);
  const tx = b.build();
  tx.sign(kp);
  const r = await server.submitTransaction(tx);
  return r.hash;
}

export function treasuryChain(kp: Keypair, usdcSac: string, xlmSac: string, horizon = HORIZON): FaucetChain {
  const server = new Horizon.Server(horizon);
  const sacTransfer = async (token: string, to: string, x: number) => {
    const c = await Contract.connect(token, {}, kp);
    const r = await c.send("transfer", { from: kp.publicKey(), to, amount: BigInt(Math.round(x * 1e7)) });
    if (!r.hash) throw new Error("transfer produced no transaction");
    return r.hash;
  };
  return {
    async account(address) {
      try {
        const a = await server.loadAccount(address);
        return { exists: true, usdcTrustline: a.balances.some((b: any) => b.asset_code === "USDC" && b.asset_issuer === USDC_ISSUER) };
      } catch (e: any) {
        if (e?.response?.status === 404 || e?.name === "NotFoundError") return { exists: false, usdcTrustline: false };
        throw e;
      }
    },
    async sendXlm(to, x, create) {
      if (to.startsWith("C")) return sacTransfer(xlmSac, to, x);
      return submitClassic(server, kp, [create ? Operation.createAccount({ destination: to, startingBalance: amount(x) }) : Operation.payment({ destination: to, asset: Asset.native(), amount: amount(x) })]);
    },
    async sendUsdc(to, x) {
      if (to.startsWith("C")) return sacTransfer(usdcSac, to, x);
      return submitClassic(server, kp, [Operation.payment({ destination: to, asset: USDC_ASSET, amount: amount(x) })]);
    },
    trustlineXdr: (address) => trustlineXdr(server, address),
  };
}

/** Unsigned changeTrust(USDC) for `address` (its own sequence number), valid 10 minutes. */
export async function trustlineXdr(server: Horizon.Server, address: string): Promise<string> {
  const acct = await server.loadAccount(address).catch((e: any) => {
    if (e?.response?.status === 404) throw Object.assign(new Error("account does not exist yet: call POST /api/faucet first (it creates it with 20 XLM)"), { status: 400 });
    throw e;
  });
  return new TransactionBuilder(acct, { fee: "10000", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.changeTrust({ asset: USDC_ASSET }))
    .setTimeout(600)
    .build()
    .toXDR();
}

/** Treasury USDC refill: swap `xlm` XLM for USDC on the testnet DEX (best strict-send path, 2 % slippage). */
export async function swapXlmToUsdc(kp: Keypair, xlm: number, horizon = HORIZON): Promise<{ hash: string; usdc_min: number }> {
  const server = new Horizon.Server(horizon);
  const paths = await server.strictSendPaths(Asset.native(), amount(xlm), [USDC_ASSET]).call();
  const best = paths.records.sort((a: any, b: any) => Number(b.destination_amount) - Number(a.destination_amount))[0];
  if (!best) throw new Error("no XLM -> USDC path on the testnet DEX");
  const min = Number(best.destination_amount) * 0.98;
  const path = best.path.map((p: any) => (p.asset_type === "native" ? Asset.native() : new Asset(p.asset_code, p.asset_issuer)));
  const hash = await submitClassic(server, kp, [
    Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: amount(xlm), destination: kp.publicKey(), destAsset: USDC_ASSET, destMin: amount(min), path }),
  ]);
  return { hash, usdc_min: min };
}

/** Classic wallets: a market call as a full transaction with the wallet as source (it signs the envelope, not auth entries). */
export async function prepareWalletTx(source: string, funcB64: string) {
  const server = rpcServer();
  const inv = decodeInvocation(funcB64);
  const acct = await server.getAccount(source).catch(() => {
    throw Object.assign(new Error(`account ${source} not found: fund it first (POST /api/faucet)`), { status: 400 });
  });
  const raw = new TransactionBuilder(acct, { fee: "1000000", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.invokeHostFunction({ func: hostFn(inv), auth: [] }))
    .setTimeout(300)
    .build();
  const sim = await server.simulateTransaction(raw);
  if (rpc.Api.isSimulationError(sim)) {
    const err = new SimulationError(sim.error, (sim as any).events);
    throw Object.assign(new Error(err.message), { status: 400 });
  }
  const tx = rpc.assembleTransaction(raw, sim).build();
  return {
    xdr: tx.toXDR(),
    fee_stroops: tx.fee,
    network_passphrase: PASSPHRASE,
    fn: inv.fn,
    note: "sign with the wallet (signTransaction), then POST /api/tx/submit { xdr }; the fee is paid in XLM by the wallet account",
  };
}

/** Submit a signed transaction through RPC and wait for the result. */
export async function submitWalletTx(tx: Transaction) {
  const server = rpcServer();
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") {
    const code = (sent as any).errorResult?.result?.()?.switch?.()?.name ?? "rejected";
    throw Object.assign(new Error(`transaction rejected: ${code}`), { status: 400 });
  }
  const res = await server.pollTransaction(sent.hash, { attempts: 30 });
  return { hash: sent.hash, status: res.status };
}
