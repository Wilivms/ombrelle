// Chain side of the faucet and of the classic-wallet transaction endpoints.
//
// The faucet treasury (identity ombrelle-treasury, TREASURY_SECRET on Aiven)
// holds testnet XLM and Circle testnet USDC. XLM comes from friendbot (runway
// top-up), USDC from a strict-send path payment XLM -> USDC on the testnet DEX,
// both automatic, so the faucet needs no refill by hand.
import { Account, Asset, type FeeBumpTransaction, Horizon, Keypair, Operation, rpc, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { Contract, PASSPHRASE, rpcServer } from "../../shared/src/chain.ts";
import { HORIZON } from "../../shared/src/runway.ts";
import { declaredResourceFee, feeBump, hostFn, SimulationError, zeroFeeTx } from "../../shared/src/smartaccount.ts";
import { decodeInvocation } from "./app.ts";
import { batcher, inTurn } from "./batch.ts";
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
  try {
    return (await server.submitTransaction(tx)).hash;
  } catch (e: any) {
    if (refused(e)) throw e;
    // no answer in time: it may still land, until its 60 s are over. Paying again without looking could pay twice
    const hash = Buffer.from(tx.hash()).toString("hex");
    for (let i = 0; i < 23; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      const seen = await fetch(`${HORIZON}/transactions/${hash}`, { signal: AbortSignal.timeout(10_000) }).then((x) => (x.ok ? (x.json() as Promise<{ successful: boolean }>) : null), () => null);
      if (seen) {
        if (seen.successful) return hash;
        throw new Error(`transaction ${hash} failed`);
      }
    }
    throw e;
  }
}
/** Horizon answered that the transaction is invalid or failed, with its result codes. */
const refused = (e: any) => Boolean(e?.response?.data?.extras?.result_codes);

/** Every transaction of the treasury account, whoever asks: faucet, makers' grants, the USDC swap. */
const treasuryTurn = inTurn();

export function treasuryChain(kp: Keypair, usdcSac: string, xlmSac: string, horizon = HORIZON): FaucetChain {
  const server = new Horizon.Server(horizon);
  const pay = batcher<any>(treasuryTurn, (ops) => submitClassic(server, kp, ops), refused);
  const sacTransfer = (token: string, to: string, x: number) =>
    treasuryTurn(async () => {
      const c = await Contract.connect(token, {}, kp);
      const r = await c.send("transfer", { from: kp.publicKey(), to, amount: BigInt(Math.round(x * 1e7)) });
      if (!r.hash) throw new Error("transfer produced no transaction");
      return r.hash;
    });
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
      return pay(create ? Operation.createAccount({ destination: to, startingBalance: amount(x) }) : Operation.payment({ destination: to, asset: Asset.native(), amount: amount(x) }));
    },
    async sendUsdc(to, x) {
      if (to.startsWith("C")) return sacTransfer(usdcSac, to, x);
      return pay(Operation.payment({ destination: to, asset: USDC_ASSET, amount: amount(x) }));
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
  const swap = Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: amount(xlm), destination: kp.publicKey(), destAsset: USDC_ASSET, destMin: amount(min), path });
  const hash = await treasuryTurn(() => submitClassic(server, kp, [swap]));
  return { hash, usdc_min: min };
}

/**
 * Classic wallets: a market call as a full transaction with the wallet as source (it signs the envelope, not auth
 * entries). Its own fee is 0: the gateway pays in a fee-bump when the signed transaction comes back (submitWalletTx).
 */
export async function prepareWalletTx(source: string, funcB64: string) {
  const server = rpcServer();
  const inv = decodeInvocation(funcB64);
  const acct = await server.getAccount(source).catch(() => {
    throw Object.assign(new Error(`account ${source} not found: fund it first (POST /api/faucet)`), { status: 400 });
  });
  const start = acct.sequenceNumber();
  // simulated without auth: the source account's signature authorises the call, so the entries are source credentials
  const call = (auth: any[]) => Operation.invokeHostFunction({ func: hostFn(inv), auth });
  const raw = new TransactionBuilder(new Account(source, start), { fee: "1000000", networkPassphrase: PASSPHRASE }).addOperation(call([])).setTimeout(300).build();
  const sim = await server.simulateTransaction(raw);
  if (rpc.Api.isSimulationError(sim)) {
    const err = new SimulationError(sim.error, (sim as any).events);
    throw Object.assign(new Error(err.message), { status: 400 });
  }
  const tx = zeroFeeTx(new Account(source, start), call(sim.result!.auth), sim, 300);
  return {
    xdr: tx.toXDR(),
    fee_stroops: "0",
    sponsored_fee_xlm: Number(declaredResourceFee(tx)) / 1e7,
    network_passphrase: PASSPHRASE,
    fn: inv.fn,
    note: "sign with the wallet (signTransaction), then POST /api/tx/submit { xdr }; the gateway pays the network fee",
  };
}

/** Most one sponsored transaction may cost the gateway (a fill went from 0.4 to 620 XLM and back on 2026-12-22, unused rent is refunded). */
const MAX_SPONSORED_XLM = 4000;

/** Submit a signed transaction and wait for the result. One with a zero fee is wrapped in a fee-bump paid by `payer`. */
export async function submitWalletTx(tx: Transaction, payer: Keypair | null) {
  const server = rpcServer();
  let out: Transaction | FeeBumpTransaction = tx;
  if (tx.fee === "0") {
    if (!payer) throw Object.assign(new Error("fee sponsoring is not configured on this gateway"), { status: 400 });
    const xlm = Number(declaredResourceFee(tx)) / 1e7;
    if (xlm > MAX_SPONSORED_XLM) throw Object.assign(new Error(`the network fee is ${xlm.toFixed(0)} XLM, over the ${MAX_SPONSORED_XLM} XLM this gateway pays`), { status: 400 });
    out = feeBump(tx, payer);
  }
  const sent = await server.sendTransaction(out);
  if (sent.status === "ERROR") {
    const code = (sent as any).errorResult?.result?.type ?? "rejected";
    throw Object.assign(new Error(`transaction rejected: ${code}`), { status: 400 });
  }
  const res = await server.pollTransaction(sent.hash, { attempts: 30 });
  return { hash: sent.hash, status: res.status };
}
