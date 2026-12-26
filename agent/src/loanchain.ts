// What the loan guard (loans.ts) reads from and sends to the chain.
import { Address, type Keypair, nativeToScVal, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { rpcServer, type Deployment } from "../../shared/src/chain.ts";
import { simulateRaw } from "../../shared/src/quote.ts";
import { fillInvocation, type RfqResponse } from "../../shared/src/rfq.ts";
import { poolLoan, type Call } from "../../shared/src/blendpool.ts";
import {
  authContexts, BLEND_REQUEST, blendSubmit, entryAddress, type Invocation, prepareAuth, SAK, signSmartAccountEntries, SimulationError, submitChannels, submitDirect, toEntry,
} from "../../shared/src/smartaccount.ts";
import { isRuleNotFound } from "./chainio.ts";
import type { GuardRule, LoanChain } from "./loans.ts";

const S = 1e7;
const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
const addr = (a: string) => new Address(a).toScVal();
const vec = (v: xdr.ScVal[]) => xdr.ScVal.scvVec(v);
const sym = (s: string) => xdr.ScVal.scvSymbol(s);

export class LiveLoanChain implements LoanChain {
  private d: Deployment;
  private agent: Keypair;
  readonly quote: LoanChain["quote"];
  /** option tokens of a series never change once created */
  private longs = new Map<number, string>();

  constructor(d: Deployment, agent: Keypair, quote: LoanChain["quote"]) {
    this.d = d;
    this.agent = agent;
    this.quote = quote;
  }
  now = () => Date.now() / 1000;
  private read = async (contract: string, fn: string, args: xdr.ScVal[] = []) => scValToNative(await simulateRaw(contract, fn, args, this.d.admin));
  private blend: Call = (contract, fn, arg) =>
    this.read(contract, fn, !arg ? [] : "address" in arg ? [addr(arg.address)] : [vec([sym("Stellar"), addr(arg.asset)])]);

  async guardRule(account: string, rule: number): Promise<GuardRule | "absent"> {
    const args = [addr(account), u32(rule)];
    try {
      const [s, available] = await Promise.all([this.read(this.d.policy_loan_guard, "state", args), this.read(this.d.policy_loan_guard, "available", args)]);
      const p = s.params;
      return {
        series: Number(p.series), strike: Number(p.strike) / S, expiry: Number(p.expiry), maxSize: Number(p.max_size) / S, trigger: Number(p.trigger_price) / S,
        sold: Number(s.sold) / S, earned: Number(s.earned) / S, repaid: Number(s.repaid) / S, available: Number(available) / S,
      };
    } catch (e) {
      // NotInstalled: the owner removed the rule, which removes this. Anything else is unknown, never "absent"
      if (/Error\(Contract, #1\)/.test(String((e as Error)?.message))) return "absent";
      throw e;
    }
  }

  async guardProblem(account: string, rule: number): Promise<string | null> {
    if (!StrKey.isValidContract(account)) return "the account is not a smart account";
    let r: any;
    try {
      r = await this.read(account, "get_context_rule", [u32(rule)]);
    } catch (e) {
      if (isRuleNotFound(e)) return "this rule is not on the account";
      throw e;
    }
    if (r.policies?.length !== 1 || r.policies[0] !== this.d.policy_loan_guard) return "this rule is not a loan guard";
    const mine = Buffer.from(this.agent.rawPublicKey());
    const signers: any[] = r.signers ?? [];
    if (!signers.some((s) => s[0] === "External" && s[1] === SAK.ed25519Verifier && Buffer.from(s[2]).equals(mine))) return "the rule names another agent";
    const { params: p } = await this.read(this.d.policy_loan_guard, "state", [addr(account), u32(rule)]);
    for (const [k, want] of [["market", this.d.market], ["oracle", this.d.oracle_guard], ["pool", this.d.loan_pool], ["usdc", this.d.usdc]] as const)
      if (p[k] !== want) return `the rule names another ${k}`;
    const s = await this.read(this.d.market, "series", [u32(Number(p.series))]);
    // (kind: 1 = put, underlying: 0 = XLM)
    if (Number(s.kind) !== 1 || Number(s.underlying) !== 0 || s.strike !== p.strike || s.expiry !== p.expiry) return "the rule doesn't describe the put it names";
    if (this.now() >= Number(p.expiry)) return "its put has expired";
    return null;
  }

  async loan(account: string) {
    const [l, liquidating] = await Promise.all([
      poolLoan(this.blend, this.d.loan_pool, account, this.d.xlm),
      this.auctionOpen(account),
    ]);
    return l && { ...l, liquidating };
  }
  private async auctionOpen(account: string): Promise<boolean> {
    try {
      await this.read(this.d.loan_pool, "get_auction", [u32(0), addr(account)]);
      return true;
    } catch (e) {
      if (/Error\((WasmVm|Contract|Storage|Value)/.test(String((e as Error)?.message))) return false; // the pool has no such auction
      throw e;
    }
  }
  poolPrice = async () => {
    const [q, decimals] = await Promise.all([this.blend(this.d.loan_oracle, "lastprice", { asset: this.d.xlm }), this.blend(this.d.loan_oracle, "decimals")]);
    if (!q) throw new Error("the pool has no price for XLM");
    return Number(q.price) / 10 ** decimals;
  };
  async holdings(account: string, series: number) {
    let long = this.longs.get(series);
    if (!long) {
      const pool = await this.read(this.d.market, "token_pool", [vec([sym("Put"), u32(series)])]);
      if (pool) this.longs.set(series, (long = pool.long as string));
    }
    const [held, usdc] = await Promise.all([long ? this.read(long, "balance", [addr(account)]) : 0n, this.read(this.d.usdc, "balance", [addr(account)])]);
    return { held: Number(held) / S, usdc: Number(usdc) / S };
  }
  async settled(expiry: number) {
    const s = await this.read(this.d.market, "settlement", [u32(0), nativeToScVal(BigInt(expiry), { type: "u64" })]);
    return s ? Number(s.price) / S : null;
  }

  sellCover = (account: string, rule: number, q: RfqResponse) => this.act(account, rule, fillInvocation(this.d.market, account, q));
  repayLoan = (account: string, rule: number, usdc: number, closeLiquidation: boolean) =>
    this.act(account, rule, blendSubmit(this.d.loan_pool, account, [
      { type: BLEND_REQUEST.repay, address: this.d.usdc, amount: BigInt(Math.round(usdc * S)) },
      ...(closeLiquidation ? [{ type: BLEND_REQUEST.closeLiquidation, address: account, amount: 0n }] : []),
    ]));

  /** Sign as the agent under this one rule, send, and wait until it is on the ledger. */
  private async act(account: string, rule: number, inv: Invocation) {
    const { auth, latest } = await prepareAuth(inv, this.agent.publicKey());
    const entry = auth.map(toEntry).find((a) => entryAddress(a) === account);
    if (!entry) throw new Error("simulation produced no auth entry for the smart account");
    const signed = await signSmartAccountEntries(auth, account, [this.agent], authContexts(entry).map(() => rule), latest + 60);
    let hash: string, via: string;
    try {
      const r = await submitChannels(inv, signed);
      [hash, via] = [r.hash!, "channels"];
    } catch (e) {
      if (e instanceof SimulationError) throw e;
      const r = await submitDirect(inv, signed, this.agent); // the relayer is down or over its cap: the agent pays the fee
      [hash, via] = [r.hash, "direct"];
    }
    const res = await rpcServer().pollTransaction(hash, { attempts: 40, sleepStrategy: () => 1000 });
    if (res.status !== "SUCCESS") throw new Error(`transaction ${hash} ${String(res.status).toLowerCase()}`);
    return { hash, via };
  }
}
