// Real Chain implementation over Stellar RPC.
import { Contract, contractExists, GUARD_ERRORS, loadDeployment, MARKET_ERRORS, retry, type Deployment } from "../../shared/src/chain.ts";
import { pythUpdateAt, PYTH_FEEDS } from "../../shared/src/pyth.ts";
import type { Chain, PositionInfo, PythSource, Series, TokenPoolInfo } from "./core.ts";
import type { Keypair } from "@stellar/stellar-sdk";

export class RpcChain implements Chain {
  d: Deployment;
  market!: Contract;
  guard!: Contract;
  kp: Keypair;
  constructor(kp: Keypair) {
    this.kp = kp;
    this.d = loadDeployment();
  }
  async connect() {
    this.d = loadDeployment();
    this.market = await Contract.connect(this.d.market, MARKET_ERRORS, this.kp);
    this.guard = await Contract.connect(this.d.oracle_guard, GUARD_ERRORS, this.kp);
  }
  async alive() {
    const fresh = loadDeployment();
    if (fresh.market !== this.d.market || fresh.oracle_guard !== this.d.oracle_guard || !this.market) await this.connect();
    return (await retry("alive", () => contractExists(this.d.market))) && (await retry("alive", () => contractExists(this.d.oracle_guard)));
  }
  async spot(u: number) {
    return BigInt(await retry("spot", () => this.guard.read("spot", { underlying: u })));
  }
  async series(id: number): Promise<Series | null> {
    try {
      const s: any = await retry("series", () => this.market.read("series", { id }));
      return { id: s.id, underlying: s.underlying, kind: s.kind, strike: BigInt(s.strike), expiry: Number(s.expiry), test: s.test };
    } catch (e: any) {
      if (e?.name === "UnknownSeries") return null;
      throw e;
    }
  }
  async listSeries(u: number, kind: number, strike: bigint, expiry: number) {
    const r = await retry("list_series", () => this.market.send<number>("list_series", { underlying: u, kind, strike, expiry: BigInt(expiry) }));
    return { id: Number(r.result), hash: r.hash };
  }
  async expiryPositions(u: number, expiry: number) {
    const ids: bigint[] = await retry("expiry_positions", () => this.market.read("expiry_positions", { underlying: u, expiry: BigInt(expiry) }));
    return ids.map(BigInt);
  }
  async position(id: bigint): Promise<PositionInfo> {
    const p: any = await retry("position", () => this.market.read("position", { id }));
    return { id: BigInt(p.id), status: p.status, holder: String(p.holder), writer: String(p.writer), instrument: p.instrument, expiry: Number(p.expiry) };
  }
  async isSettled(u: number, expiry: number) {
    const s = await retry("settlement", () => this.market.read("settlement", { underlying: u, expiry: BigInt(expiry) }));
    return s !== undefined && s !== null;
  }
  async recordFixing(u: number, expiry: number) {
    const r = await retry("record_fixing", () => this.guard.send<number>("record_fixing", { underlying: u, expiry: BigInt(expiry) }));
    return { added: Number(r.result), hash: r.hash };
  }
  async submitPyth(u: number, expiry: number, hex: string) {
    const r = await retry("submit_pyth", () => this.guard.send("submit_pyth", { underlying: u, expiry: BigInt(expiry), update: Buffer.from(hex, "hex") }));
    return { hash: r.hash };
  }
  async settleExpiry(u: number, expiry: number) {
    const r: any = await retry("settle_expiry", () => this.market.send("settle_expiry", { underlying: u, expiry: BigInt(expiry) }));
    return { hash: r.hash, price: BigInt(r.result.price), rule: Number(r.result.rule) };
  }
  async claim(id: bigint) {
    const r: any = await retry("claim", () => this.market.send("claim", { position_id: id }));
    return { hash: r.hash, holder: BigInt(r.result[0]), writer: BigInt(r.result[1]) };
  }
  async extendMarketTtl(seriesIds: number[], positionIds: bigint[]) {
    const r = await retry("extend_ttl", () => this.market.send("extend_ttl", { series_ids: seriesIds, position_ids: positionIds }));
    return { hash: r.hash };
  }
  // ------------------------------------------------------ option tokens
  private tokens = new Map<string, Contract>();
  private async token(id: string) {
    let c = this.tokens.get(id);
    if (!c) {
      c = await retry("token spec", () => Contract.connect(id, {}, this.kp));
      this.tokens.set(id, c);
    }
    return c;
  }
  async tokensEnabled() {
    const h = await retry("token_wasm", () => this.market.read("token_wasm"));
    return h !== undefined && h !== null;
  }
  async tokenPool(instrument: unknown): Promise<TokenPoolInfo | null> {
    const p: any = await retry("token_pool", () => this.market.read("token_pool", { instrument }));
    return p ? { long: String(p.long), short: String(p.short) } : null;
  }
  async tokenBalances(pool: TokenPoolInfo, holder: string): Promise<[bigint, bigint]> {
    const [l, s] = await Promise.all([this.token(pool.long), this.token(pool.short)]);
    return [BigInt(await retry("balance", () => l.read("balance", { account: holder }))), BigInt(await retry("balance", () => s.read("balance", { account: holder })))];
  }
  async tokenSupplies(pool: TokenPoolInfo): Promise<[bigint, bigint]> {
    const [l, s] = await Promise.all([this.token(pool.long), this.token(pool.short)]);
    return [BigInt(await retry("total_supply", () => l.read("total_supply"))), BigInt(await retry("total_supply", () => s.read("total_supply")))];
  }
  async tokenHolders(pool: TokenPoolInfo): Promise<string[]> {
    const base = process.env.INDEXER_URL;
    if (!base) return [];
    const r = await fetch(`${base.replace(/\/$/, "")}/tokens/${pool.long}/holders`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return [];
    const j: any = await r.json();
    return [...new Set<string>([...(j.long ?? []), ...(j.short ?? [])].map((h: any) => String(h.holder ?? h)))];
  }
  async redeemFor(holder: string, instrument: unknown) {
    const r: any = await retry("redeem_for", () => this.market.send("redeem_for", { holder, instrument }));
    return { hash: r.hash, long: BigInt(r.result[0]), short: BigInt(r.result[1]) };
  }
  async tokenizePosition(id: bigint) {
    const r = await retry("tokenize_position", () => this.market.send("tokenize_position", { position_id: id }));
    return { hash: r.hash };
  }
  async extendTokenTtl(instruments: unknown[]) {
    const r = await retry("extend_token_ttl", () => this.market.send("extend_token_ttl", { instruments }));
    return { hash: r.hash };
  }
  async extendGuardTtl(u: number, expiries: number[]) {
    const r = await retry("extend_ttl", () => this.guard.send("extend_ttl", { underlying: u, expiries: expiries.map(BigInt) }));
    return { hash: r.hash };
  }
}

export class PythLazer implements PythSource {
  enabled(u: number) {
    return PYTH_FEEDS[u] !== undefined && !!process.env.PYTH_API_KEY;
  }
  async updateAt(u: number, expiry: number) {
    const up = await pythUpdateAt(PYTH_FEEDS[u], expiry);
    return up?.hex ?? null;
  }
}
