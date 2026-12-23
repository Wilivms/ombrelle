// Everything the executor reads from or writes to the outside world:
// indexer (series, positions), oracle guard (spot), token + policy contracts
// (balances, installed limits), the makers (multi-maker RFQ through the shared
// aggregator), and the smart account (fill).
import { Address, Keypair, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { loadDeployment, rpcServer, signer, type Deployment } from "../../shared/src/chain.ts";
import { simulateRaw } from "../../shared/src/quote.ts";
import { fillInvocation, RfqRejected, type Aggregate, type RfqRequest, type RfqResponse } from "../../shared/src/rfq.ts";
import { liveAggregator, loadMakerConfig } from "../../shared/src/makers.ts";
import {
  authContexts, entryAddress, prepareAuth, signSmartAccountEntries, submitChannels, submitDirect, toEntry, SimulationError,
} from "../../shared/src/smartaccount.ts";
import type { InstalledLimits } from "./policy.ts";
import type { PositionInfo, SeriesInfo } from "./planner.ts";

export const INDEXER_URL = process.env.INDEXER_URL ?? "http://localhost:8782";
const UNDER = ["XLM", "BTC"] as const;
const S = 1e7;

/** OZ stellar-accounts `SmartAccountError::ContextRuleNotFound` (3000): the only error that means "this rule is gone". */
export const isRuleNotFound = (e: unknown) => /Error\(Contract, #3000\)/.test(String((e as Error)?.message ?? e));

export interface Rules {
  market: number;
  usdc: number;
  xlm: number;
}

/**
 * The account's live positions from the indexer's rows (newest first). A tokenised position counts for what the
 * account still holds of its token (the owner may have sold it back), handed out to the newest fills first.
 */
export function heldPositions(rows: any[], tokens: any[], account: string): (PositionInfo & { openTx: string })[] {
  const left = new Map<string, number>();
  for (const t of tokens) {
    left.set(`${t.instrument_key}:buy`, Number(t.balance?.long ?? 0));
    left.set(`${t.instrument_key}:sell`, Number(t.balance?.short ?? 0));
  }
  const out: (PositionInfo & { openTx: string })[] = [];
  for (const p of rows) {
    if (p.taker !== account || (p.status !== "open" && p.status !== "tokenized")) continue;
    let size = Number(p.size);
    if (p.status === "tokenized") {
      // same key as the indexer's instrument_key (decode.ts instrumentKey: legs joined with ":")
      const key = `${p.instrument}:${p.legs.map((l: any) => l.id).join(":")}:${p.taker_side}`;
      const have = left.get(key) ?? 0;
      size = Math.min(size, have);
      left.set(key, have - size);
      if (size <= 1e-7) continue;
    }
    out.push({ id: p.id, instrument: p.instrument, asset: p.asset, expiry: p.expiry, size, takerSide: p.taker_side, strike: Number(p.legs[0].strike), openTx: p.open_tx });
  }
  return out;
}

export interface Chain {
  now(): number;
  spot(asset: "XLM" | "BTC"): Promise<number>;
  balances(account: string): Promise<{ XLM: number; USDC: number }>;
  installed(account: string, rule: number): Promise<InstalledLimits>;
  /** name of a context rule: the owner signs it with the policy id in it */
  ruleName(account: string, rule: number): Promise<string | null>;
  /** whether a context rule is still on the account; throws when the chain can't be read (never guess "absent") */
  ruleState(account: string, rule: number): Promise<"present" | "absent">;
  series(asset: "XLM" | "BTC"): Promise<SeriesInfo[]>;
  positions(account: string): Promise<(PositionInfo & { openTx: string })[]>;
  /** the reference maker's model value (mid, USDC per unit of the underlying) for a series; throws when unavailable */
  modelValue(asset: "XLM" | "BTC", series: number, expiry: number): Promise<number>;
  /** every maker's verified quote for `req`, ranked; `winner` is the best for the taker */
  quote(req: RfqRequest): Promise<Aggregate>;
  fill(account: string, rules: Rules, q: RfqResponse): Promise<{ hash: string; status: string; via: string }>;
}

/** Every outside call has a deadline: a hung indexer or maker must not stall the executor cycle. */
export const FETCH_TIMEOUT_MS = 10_000;
async function getJson(url: string) {
  const r = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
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

  async ruleName(account: string, rule: number) {
    try {
      const r = scValToNative(await simulateRaw(account, "get_context_rule", [nativeToScVal(rule, { type: "u32" })], this.d.admin));
      return String(r.name);
    } catch {
      return null; // no such rule
    }
  }

  async ruleState(account: string, rule: number): Promise<"present" | "absent"> {
    try {
      await simulateRaw(account, "get_context_rule", [nativeToScVal(rule, { type: "u32" })], this.d.admin);
      return "present";
    } catch (e) {
      if (isRuleNotFound(e)) return "absent";
      throw e; // RPC down, account unreadable...: unknown, not absent
    }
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
    // a fill on an instrument with option tokens is stored as `tokenized`, not `open`: both are live cover
    const [pos, tok] = await Promise.all([
      getJson(`${INDEXER_URL}/positions?account=${account}&limit=1000`),
      getJson(`${INDEXER_URL}/tokens?holder=${account}&status=live&limit=1000`),
    ]);
    return heldPositions(pos.positions, tok.tokens, account);
  }

  quote(req: RfqRequest) {
    return this.rfq.request(req);
  }

  async modelValue(asset: "XLM" | "BTC", series: number, expiry: number) {
    const ref = loadMakerConfig().find((m) => m.id === "reference");
    if (!ref) throw new Error("no reference maker configured");
    const j = await getJson(`${ref.rfq_url.replace(/\/+$/, "")}/surface?asset=${asset}&expiry=${expiry}`);
    const row = (j.series ?? []).find((x: any) => x.series === series);
    if (!row || !(Number(row.mid) > 0)) throw new Error(`reference model has no value for series ${series}`);
    return Number(row.mid);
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
