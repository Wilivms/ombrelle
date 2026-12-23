// Contract lifetime (DECISIONS E12). Since the December 2026 testnet rent
// spike, extending a contract's code entry can cost hundreds to thousands of
// XLM a day, so no user call (fill, fixing, settlement, claim) extends a code
// or instance entry any more. The keeper does it here, with ExtendFootprintTTL
// operations it pays itself, in short steps:
//
// * once a day it reads every target's live-until ledger;
// * a target with less than `minDays` left is extended to `minDays + stepDays`,
//   never past `keepUntil` (the date the product must stay live to);
// * the cost of the next step is simulated for every target and published,
//   with the daily rent and the keeper's XLM runway (/health -> /api/status);
// * a step whose simulated cost is over `maxStepXlm` is not paid: it raises
//   an alert instead (a bad simulation priced one call at 82,857 XLM).
import { Account, Address, FeeBumpTransaction, Keypair, Operation, rpc, SorobanDataBuilder, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

/** the SDK's RPC client has no deadline by default */
const RPC_TIMEOUT_MS = 30_000;

export const LEDGER_SECS = 5;
const DAY = 86_400;
const DAY_LEDGERS = DAY / LEDGER_SECS;

export interface Target {
  label: string; // e.g. "market code"
  kind: "instance" | "code";
  contract?: string; // instance
  wasmHash?: string; // code (hex)
}

export interface LifetimeChain {
  latestLedger(): Promise<number>;
  /** live-until ledger, null when the entry is missing or archived */
  liveUntil(t: Target): Promise<number | null>;
  /** simulated XLM cost of extending `t` to live `extendTo` ledgers past the current one */
  extendCost(t: Target, extendTo: number): Promise<number>;
  extend(t: Target, extendTo: number): Promise<{ hash: string; feeXlm: number }>;
  /** the keeper's XLM: 0 only when Horizon says the account doesn't exist (404); null when it can't tell */
  balanceXlm(): Promise<number | null>;
}

export interface LifetimeConfig {
  keepUntil: number; // unix seconds
  minDays: number;
  stepDays: number;
  maxStepXlm: number;
  everySecs: number;
  /** price everything, pay nothing (scripts/lifetime.ts without --apply) */
  dryRun?: boolean;
}

export const DEFAULT_LIFETIME: LifetimeConfig = {
  // services run through 2027-02-28 (shared/src/runway.ts TARGET); the last expiry (26 Feb) is kept 14 days after it
  keepUntil: Date.UTC(2027, 2, 15) / 1000,
  minDays: 4,
  stepDays: 3,
  maxStepXlm: 25_000,
  // re-priced hourly: testnet rent moves by 100x in a day, and /api/status shows this report
  everySecs: 3600,
};

export interface TargetStatus {
  label: string;
  kind: "instance" | "code";
  id: string;
  live_until_ledger: number | null;
  days_left: number | null;
  /** days the next step adds, and what it costs now (simulated) */
  next_step_days: number;
  next_step_cost_xlm: number | null;
  rent_per_day_xlm: number | null;
  /** true once the entry lives past keepUntil: nothing more to pay */
  done: boolean;
  last_extension?: { at: number; tx: string; fee_xlm: number; to_ledger: number };
  alert?: string;
}

export interface LifetimeReport {
  checked_at: number;
  keep_until: number;
  /** null: Horizon couldn't tell (an error, not a 404). Never read as 0. */
  balance_xlm: number | null;
  rent_per_day_xlm: number;
  runway_days: number | null;
  /** XLM still needed to keep every target alive to keep_until at today's prices */
  to_keep_until_xlm: number;
  targets: TargetStatus[];
}

const r1 = (x: number) => Math.round(x * 10) / 10;
const r2 = (x: number) => Math.round(x * 100) / 100;

/** Plan + pay for one pass. Pure apart from `chain` and `log`. */
export async function lifetimePass(
  chain: LifetimeChain,
  targets: Target[],
  cfg: LifetimeConfig,
  now: number,
  log: (level: "info" | "warn" | "alert", msg: string, f?: Record<string, unknown>) => void,
  previous?: LifetimeReport,
): Promise<LifetimeReport> {
  const latest = await chain.latestLedger();
  const keepLedgers = Math.ceil((cfg.keepUntil - now) / LEDGER_SECS); // ledgers from now to keepUntil
  const out: TargetStatus[] = [];
  let toKeep = 0;
  for (const t of targets) {
    const id = t.kind === "code" ? t.wasmHash! : t.contract!;
    const prev = previous?.targets.find((x) => x.label === t.label && x.id === id);
    const st: TargetStatus = { label: t.label, kind: t.kind, id, live_until_ledger: null, days_left: null, next_step_days: 0, next_step_cost_xlm: null, rent_per_day_xlm: null, done: false, last_extension: prev?.last_extension };
    out.push(st);
    try {
      let lu = await chain.liveUntil(t);
      if (lu === null) {
        st.alert = "missing or archived: restore it (stellar contract restore) or redeploy";
        log("alert", "lifetime: entry archived", { target: t.label, id });
        continue;
      }
      let left = lu - latest;
      if (left >= keepLedgers) {
        Object.assign(st, { live_until_ledger: lu, days_left: r1(left / DAY_LEDGERS), done: true, next_step_cost_xlm: 0, rent_per_day_xlm: 0 });
        continue;
      }
      // pay a step when under minDays (never past keepUntil + 1 day)
      if (left < cfg.minDays * DAY_LEDGERS && !cfg.dryRun) {
        const to = Math.min((cfg.minDays + cfg.stepDays) * DAY_LEDGERS, keepLedgers + DAY_LEDGERS);
        const cost = await chain.extendCost(t, to);
        if (cost > cfg.maxStepXlm) {
          st.alert = `step to ${r1(to / DAY_LEDGERS)} days priced at ${r2(cost)} XLM (> ${cfg.maxStepXlm}): not paid`;
          log("alert", "lifetime: step too expensive, not paid", { target: t.label, cost_xlm: r2(cost), days: r1(to / DAY_LEDGERS) });
        } else if (((bal) => bal !== null && bal < cost + 50)(await chain.balanceXlm().catch(() => null))) {
          // only a balance we know is short holds a step back; an unknown one lets the step try (the chain refuses it if funds are short)
          st.alert = `keeper balance too low for a ${r2(cost)} XLM step`;
          log("alert", "lifetime: keeper cannot pay the next step", { target: t.label, cost_xlm: r2(cost) });
        } else {
          const r = await chain.extend(t, to);
          st.last_extension = { at: now, tx: r.hash, fee_xlm: r2(r.feeXlm), to_ledger: latest + to };
          log("info", "lifetime: extended", { target: t.label, days: r1(to / DAY_LEDGERS), fee_xlm: r2(r.feeXlm), tx: r.hash });
          lu = latest + to;
          left = to;
        }
      }
      // next step from where the entry lives now, for the dashboard
      const nextTo = Math.min(left + cfg.stepDays * DAY_LEDGERS, keepLedgers + DAY_LEDGERS);
      const stepLedgers = Math.max(nextTo - left, 0);
      const nextCost = stepLedgers > 0 ? await chain.extendCost(t, nextTo) : 0;
      const perDay = stepLedgers > 0 ? nextCost / (stepLedgers / DAY_LEDGERS) : 0;
      Object.assign(st, {
        live_until_ledger: lu, days_left: r1(left / DAY_LEDGERS), next_step_days: r1(stepLedgers / DAY_LEDGERS),
        next_step_cost_xlm: r2(nextCost), rent_per_day_xlm: r2(perDay), done: left >= keepLedgers,
      });
      toKeep += perDay * Math.max(keepLedgers - left, 0) / DAY_LEDGERS;
    } catch (e: any) {
      st.alert = String(e?.message ?? e).slice(0, 200);
      log("warn", "lifetime: target failed", { target: t.label, error: st.alert });
    }
  }
  const balance = await chain.balanceXlm().catch(() => null);
  if (balance === null) log("warn", "lifetime: keeper balance unknown (Horizon error)", {});
  const perDay = out.reduce((a, t) => a + (t.done ? 0 : t.rent_per_day_xlm ?? 0), 0);
  return {
    checked_at: now, keep_until: cfg.keepUntil, balance_xlm: balance === null ? null : r2(balance), rent_per_day_xlm: r2(perDay),
    runway_days: perDay > 0 && balance !== null ? r1(balance / perDay) : null, to_keep_until_xlm: r2(toKeep), targets: out,
  };
}

// ------------------------------------------------------------------ RPC

const persistent = (() => {
  const P: any = (xdr.ContractDataDurability as any).persistent;
  return typeof P === "function" ? P() : P;
})();

export function ledgerKey(t: Target): xdr.LedgerKey {
  if (t.kind === "code") return xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(t.wasmHash!, "hex") }));
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: new Address(t.contract!).toScAddress(), key: xdr.ScVal.scvLedgerKeyContractInstance(), durability: persistent,
  }));
}

export class RpcLifetime implements LifetimeChain {
  server: rpc.Server;
  kp: Keypair;
  passphrase: string;
  horizon: string;
  constructor(rpcUrl: string, kp: Keypair, passphrase: string, horizon: string) {
    this.server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://"), timeout: RPC_TIMEOUT_MS });
    this.kp = kp;
    this.passphrase = passphrase;
    this.horizon = horizon;
  }
  async latestLedger() {
    return (await this.server.getLatestLedger()).sequence;
  }
  async liveUntil(t: Target) {
    const r = await this.server.getLedgerEntries(ledgerKey(t));
    return r.entries[0]?.liveUntilLedgerSeq ?? null;
  }
  private async build(t: Target, extendTo: number) {
    const acct = await this.server.getAccount(this.kp.publicKey());
    const tx = new TransactionBuilder(new Account(acct.accountId(), acct.sequenceNumber()), { fee: "1000", networkPassphrase: this.passphrase })
      .setSorobanData(new SorobanDataBuilder().setReadOnly([ledgerKey(t)]).build())
      .addOperation(Operation.extendFootprintTtl({ extendTo }))
      .setTimeout(120)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`extend simulation failed: ${sim.error.slice(0, 200)}`);
    return { tx, sim };
  }
  /**
   * The signed extension. A transaction's own fee is a uint32 (max 429.5 XLM),
   * and one step on a large code entry costs more at the 2026-12 testnet rent:
   * the inner transaction then carries fee 0 and the real resourceFee (int64)
   * in its Soroban data, inside a fee-bump paid by the same account (what the
   * stellar CLI does for large uploads).
   */
  private async signed(t: Target, extendTo: number, sim: rpc.Api.SimulateTransactionSuccessResponse): Promise<Transaction | FeeBumpTransaction> {
    const data = sim.transactionData.build();
    const resourceFee = BigInt((data as any).resourceFee); // stellar-sdk 17.5: XDR structs are plain objects with bigint fields
    const acct = await this.server.getAccount(this.kp.publicKey());
    const source = new Account(acct.accountId(), acct.sequenceNumber());
    const op = Operation.extendFootprintTtl({ extendTo });
    if (resourceFee + 1000n <= 4_294_967_295n) {
      const tx = new TransactionBuilder(source, { fee: "1000", networkPassphrase: this.passphrase }).setSorobanData(data).addOperation(op).setTimeout(120).build();
      tx.sign(this.kp);
      return tx;
    }
    (data as any).resourceFee = 0n;
    const draft = new TransactionBuilder(source, { fee: "0", networkPassphrase: this.passphrase }).setSorobanData(data).addOperation(op).setTimeout(120).build();
    const env = draft.toEnvelope();
    const body: any = (env as any).v1.tx;
    body.ext.sorobanData.resourceFee = resourceFee;
    body.fee = 0;
    const inner = new Transaction(env, this.passphrase);
    inner.sign(this.kp);
    const bump = TransactionBuilder.buildFeeBumpTransaction(this.kp, "1000", inner, this.passphrase);
    bump.sign(this.kp);
    return bump;
  }
  async extendCost(t: Target, extendTo: number) {
    const { sim } = await this.build(t, extendTo);
    return Number((sim as any).minResourceFee) / 1e7;
  }
  async extend(t: Target, extendTo: number) {
    // a busy network answers TRY_AGAIN_LATER or never includes the tx (poll NOT_FOUND):
    // rebuild (fresh sequence and simulation) and resend, up to 3 times
    let res: any;
    let sent: any;
    let built: any;
    for (let attempt = 1; ; attempt++) {
      const { sim } = await this.build(t, extendTo);
      built = await this.signed(t, extendTo, sim as rpc.Api.SimulateTransactionSuccessResponse);
      sent = await this.server.sendTransaction(built);
      if (sent.status === "ERROR") throw new Error(`extend send failed: ${JSON.stringify(sent.errorResult ?? sent).slice(0, 200)}`);
      res = sent.status === "TRY_AGAIN_LATER" ? { status: "TRY_AGAIN_LATER" } : await this.server.pollTransaction(sent.hash, { attempts: 60 });
      if (res.status === "SUCCESS" || attempt >= 3 || (res.status !== "NOT_FOUND" && res.status !== "TRY_AGAIN_LATER")) break;
      await new Promise((r) => setTimeout(r, 5000));
    }
    if (res.status !== "SUCCESS") throw new Error(`extend ${sent.hash} ${res.status}`);
    // feeCharged is a method on some SDK builds and a plain Int64 on others (stellar-sdk 17.5: the latter)
    const fc = res.resultXdr?.feeCharged;
    const charged = typeof fc === "function" ? fc.call(res.resultXdr) : fc;
    const fee = Number(charged?.toString?.() ?? built.fee) / 1e7;
    return { hash: sent.hash, feeXlm: fee };
  }
  async balanceXlm(): Promise<number | null> {
    return horizonXlm(this.horizon, this.kp.publicKey());
  }
}

/** An account's XLM on Horizon: 0 only on a 404 (no account); null on any other error (5xx, 429, timeout, bad body). */
export async function horizonXlm(horizon: string, address: string, f: typeof fetch = fetch): Promise<number | null> {
  try {
    const r = await f(`${horizon}/accounts/${address}`, { signal: AbortSignal.timeout(15_000) });
    if (r.status === 404) return 0;
    if (!r.ok) return null;
    const j: any = await r.json();
    const native = j?.balances?.find?.((b: any) => b.asset_type === "native")?.balance;
    const n = Number(native);
    return native === undefined || !Number.isFinite(n) ? null : n;
  } catch {
    return null;
  }
}

/** The product's targets from the deployment files (+ live token contracts from the indexer). */
export function deploymentTargets(d: Record<string, any>, extraInstances: { label: string; contract: string }[], tokens: { long: string; short: string; label: string }[]): Target[] {
  const t: Target[] = [];
  const both = (label: string, contract: string | undefined, wasm: string | undefined) => {
    if (contract) t.push({ label: `${label} instance`, kind: "instance", contract });
    if (wasm) t.push({ label: `${label} code`, kind: "code", wasmHash: wasm });
  };
  both("market", d.market, d.market_wasm);
  both("oracle_guard", d.oracle_guard, d.oracle_guard_wasm);
  both("policy market_limits", d.policy_market_limits, d.policy_market_limits_wasm);
  both("policy transfer_to", d.policy_transfer_to, d.policy_transfer_to_wasm);
  if (d.option_token_wasm && tokens.length) t.push({ label: "option_token code", kind: "code", wasmHash: d.option_token_wasm });
  for (const k of tokens) {
    t.push({ label: `${k.label} LONG instance`, kind: "instance", contract: k.long });
    t.push({ label: `${k.label} SHORT instance`, kind: "instance", contract: k.short });
  }
  for (const x of extraInstances) t.push({ label: `${x.label} instance`, kind: "instance", contract: x.contract });
  return t;
}
