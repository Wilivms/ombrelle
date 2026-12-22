// Everything the executor reads from or writes to the outside world:
// indexer (series, positions), oracle guard (spot), token + policy contracts
// (balances, installed limits), the makers (multi-maker RFQ through the shared
// aggregator), and the smart account (fill).
import { Address, Keypair, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { loadDeployment, rpcServer, signer, type Deployment } from "../../shared/src/chain.ts";
import { simulateRaw } from "../../shared/src/quote.ts";
import { fillInvocation, RfqRejected, type Aggregate, type RfqRequest, type RfqResponse } from "../../shared/src/rfq.ts";
import { liveAggregator } from "../../shared/src/makers.ts";
import {
  authContexts, entryAddress, prepareAuth, signSmartAccountEntries, submitChannels, submitDirect, toEntry, SimulationError,
} from "../../shared/src/smartaccount.ts";
import type { InstalledLimits } from "./policy.ts";
import type { PositionInfo, SeriesInfo } from "./planner.ts";

export const INDEXER_URL = process.env.INDEXER_URL ?? "http://localhost:8782";
const UNDER = ["XLM", "BTC"] as const;
const S = 1e7;

export interface Rules {
  market: number;
  usdc: number;
  xlm: number;
}

export interface Chain {
  now(): number;
  spot(asset: "XLM" | "BTC"): Promise<number>;
  balances(account: string): Promise<{ XLM: number; USDC: number }>;
  installed(account: string, rule: number): Promise<InstalledLimits>;
  series(asset: "XLM" | "BTC"): Promise<SeriesInfo[]>;
  positions(account: string): Promise<(PositionInfo & { openTx: string })[]>;
  /** every maker's verified quote for `req`, ranked; `winner` is the best for the taker */
  quote(req: RfqRequest): Promise<Aggregate>;
  fill(account: string, rules: Rules, q: RfqResponse): Promise<{ hash: string; status: string; via: string }>;
}

async function getJson(url: string) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json() as Promise<any>;
}

export class LiveChain implements Chain {
  readonly d: Deployment & Record<string, any>;
  readonly agent: Keypair;
  readonly rfq: ReturnType<typeof liveAggregator>;

  constructor() {
    this.d = loadDeployment() as any;
    this.agent = signer("ombrelle-agent", "AGENT_SECRET");
    this.rfq = liveAggregator(this.d.market, this.d.admin);
  }

  now() {
    return Date.now() / 1000;
  }

  async spot(asset: "XLM" | "BTC") {
    const v = await simulateRaw(this.d.oracle_guard, "spot", [xdr.ScVal.scvU32(UNDER.indexOf(asset))], this.d.admin);
    return Number(scValToNative(v)) / 1e14;
  }

  async balances(account: string) {
    const bal = async (token: string) => Number(scValToNative(await simulateRaw(token, "balance", [new Address(account).toScVal()], this.d.admin))) / S;
    const [XLM, USDC] = await Promise.all([bal(this.d.xlm), bal(this.d.usdc)]);
    return { XLM, USDC };
  }

  async installed(account: string, rule: number): Promise<InstalledLimits> {
    const v = scValToNative(await simulateRaw(this.d.policy_market_limits, "state", [new Address(account).toScVal(), nativeToScVal(rule, { type: "u32" })], this.d.admin));
    const l = v.limits;
    return {
      allowedTrades: Number(l.allowed_trades),
      assets: l.assets.map((a: any) => ({ asset: UNDER[Number(a.underlying)], maxSizePerFill: Number(a.max_size_per_fill) / S, maxSizePerPeriod: Number(a.max_size_per_period) / S })),
      maxPremiumPerFill: Number(l.max_premium_per_fill) / S,
      maxPremiumPerPeriod: Number(l.max_premium_per_period) / S,
      periodLedgers: Number(l.period_ledgers),
      maxExpiry: Number(l.max_expiry),
      history: (v.history ?? []).map((h: any) => ({ ledger: Number(h.ledger), asset: UNDER[Number(h.underlying)], size: Number(h.size) / S, premium: Number(h.premium) / S })),
      latestLedger: (await rpcServer().getLatestLedger()).sequence,
    };
  }

  async series(asset: "XLM" | "BTC"): Promise<SeriesInfo[]> {
    const j = await getJson(`${INDEXER_URL}/series?asset=${asset}&status=live&limit=1000`);
    return j.series.map((s: any) => ({ id: s.id, asset: s.asset, kind: s.kind, strike: Number(s.strike), expiry: s.expiry }));
  }

  async positions(account: string) {
    const j = await getJson(`${INDEXER_URL}/positions?account=${account}&status=open&limit=1000`);
    return j.positions
      .filter((p: any) => p.taker === account)
      .map((p: any) => ({
        id: p.id, instrument: p.instrument, asset: p.asset, expiry: p.expiry, size: Number(p.size),
        takerSide: p.taker_side, strike: Number(p.legs[0].strike), openTx: p.open_tx,
      }));
  }

  quote(req: RfqRequest) {
    return this.rfq.request(req);
  }

  /** fill_rfq as the smart account, authorised by the agent signer under rules A (+B for USDC, +C for XLM). */
  async fill(account: string, rules: Rules, q: RfqResponse) {
    const inv = fillInvocation(this.d.market, account, q);
    const { auth, latest } = await prepareAuth(inv, this.agent.publicKey());
    const entry = auth.map(toEntry).find((a) => entryAddress(a) === account);
    if (!entry) throw new Error("simulation produced no auth entry for the smart account");
    const ruleIds = authContexts(entry).map((c) =>
      c.startsWith(this.d.market) ? rules.market : c.startsWith(this.d.usdc) ? rules.usdc : c.startsWith(this.d.xlm) ? rules.xlm : -1,
    );
    if (ruleIds.includes(-1)) throw new Error(`unexpected auth context: ${authContexts(entry).join(", ")}`);
    const signed = await signSmartAccountEntries(auth, account, [this.agent], ruleIds, latest + 60);
    try {
      const r = await submitChannels(inv, signed);
      return { hash: r.hash!, status: String(r.status), via: "channels" };
    } catch (e) {
      if (e instanceof SimulationError) throw e; // a policy rejection is final
      // relayer down or over its fee cap: the agent pays the fee itself (risk 13)
      const r = await submitDirect(inv, signed, this.agent);
      return { hash: r.hash, status: String(r.status), via: `direct (channels failed: ${String((e as Error).message).slice(0, 120)})` };
    }
  }
}

export { RfqRejected, SimulationError };
