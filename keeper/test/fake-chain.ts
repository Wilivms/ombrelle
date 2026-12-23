// In-memory Chain that mirrors the contracts' rules closely enough to test
// the keeper's scheduling: grid checks, fixing window, finalize delay, Pyth
// window, claims.
import { DAY, EXPIRY_TIME_OF_DAY, MAX_HORIZON_SECS } from "../../shared/src/grid.ts";
import type { Chain, PositionInfo, PythSource, Series, TokenPoolInfo } from "../src/core.ts";

export class ContractErr extends Error {
  constructor(name: string) {
    super(name);
    this.name = name;
  }
}

export class FakeChain implements Chain {
  now = 0;
  isAlive = true;
  spots: Record<number, bigint> = { 0: 11_000_000_000_000n, 1: 4_400_000_000_000_000_000n };
  seriesList: Series[] = [];
  positions = new Map<bigint, { u: number; t: number; status: number; holder?: string; writer?: string; ins?: number }>();
  /** option tokens: off until enableTokens() */
  tokensOn = false;
  /** per instrument id: token balances [long, short] per holder */
  pools = new Map<number, Map<string, [bigint, bigint]>>();
  /** holders the indexer reports (e.g. after a transfer) */
  indexerHolders: string[] = [];
  /** holders whose redemption fails (no trustline) */
  failingHolders = new Set<string>();
  fixings = new Map<string, number[]>(); // record times
  pyth = new Map<string, number>();
  settled = new Map<string, number>(); // settle time
  calls: string[] = [];
  /** if set, settlement fails until this time (delayed-settlement fallback) */
  fixingUnavailableUntil = 0;

  async alive() {
    return this.isAlive;
  }
  async spot(u: number) {
    return this.spots[u];
  }
  async series(id: number) {
    return this.seriesList[id - 1] ?? null;
  }
  async listSeries(u: number, kind: number, strike: bigint, expiry: number) {
    if (expiry % DAY !== EXPIRY_TIME_OF_DAY) throw new ContractErr("OffGrid");
    if (expiry < this.now + 3600 || expiry > this.now + MAX_HORIZON_SECS) throw new ContractErr("ExpiryOutOfRange");
    const spot7 = this.spots[u] / 10_000_000n;
    if (strike * 2n < spot7 || strike > spot7 * 2n) throw new ContractErr("StrikeOutOfBand");
    const existing = this.seriesList.find((s) => s.underlying === u && s.kind === kind && s.strike === strike && s.expiry === expiry);
    if (existing) return { id: existing.id };
    const s = { id: this.seriesList.length + 1, underlying: u, kind, strike, expiry, test: false };
    this.seriesList.push(s);
    this.calls.push(`list ${s.id}`);
    return { id: s.id, hash: "h" };
  }
  /** simulate a user fill */
  addPosition(u: number, t: number, holder?: string, ins = 1): bigint {
    const id = BigInt(this.positions.size + 1);
    this.positions.set(id, { u, t, status: 0, holder, writer: "GMAKER", ins });
    if (this.tokensOn) this.mint(id);
    return id;
  }
  private mint(id: bigint) {
    const p = this.positions.get(id)!;
    p.status = 2;
    const pool = this.pools.get(p.ins!) ?? new Map<string, [bigint, bigint]>();
    const add = (who: string, l: bigint, s: bigint) => {
      const b = pool.get(who) ?? [0n, 0n];
      pool.set(who, [b[0] + l, b[1] + s]);
    };
    add(p.holder ?? "GTAKER", 10n, 0n);
    add(p.writer ?? "GMAKER", 0n, 10n);
    this.pools.set(p.ins!, pool);
  }
  /** a holder moves LONG to someone the keeper only learns about from the indexer */
  transferLong(ins: number, from: string, to: string, amount: bigint) {
    const pool = this.pools.get(ins)!;
    const f = pool.get(from)!;
    pool.set(from, [f[0] - amount, f[1]]);
    const t = pool.get(to) ?? [0n, 0n];
    pool.set(to, [t[0] + amount, t[1]]);
  }
  async expiryPositions(u: number, t: number) {
    return [...this.positions.entries()].filter(([, p]) => p.u === u && p.t === t).map(([id]) => id);
  }
  async position(id: bigint): Promise<PositionInfo> {
    const p = this.positions.get(id)!;
    return { id, status: p.status, holder: p.holder ?? "GTAKER", writer: p.writer ?? "GMAKER", instrument: { tag: "Put", values: [p.ins] }, expiry: p.t };
  }
  async isSettled(u: number, t: number) {
    return this.settled.has(`${u}:${t}`);
  }
  async recordFixing(u: number, t: number) {
    const k = `${u}:${t}`;
    if (this.now < t - 1800 || this.now > t + 86_400) throw new ContractErr("OutsideFixingWindow");
    if (this.settled.has(k)) throw new ContractErr("AlreadyFinalized");
    this.fixings.set(k, [...(this.fixings.get(k) ?? []), this.now]);
    this.calls.push(`fix ${k}`);
    return { added: 1, hash: "h" };
  }
  async submitPyth(u: number, t: number, hex: string) {
    const k = `${u}:${t}`;
    if (hex !== `pyth@${t}`) throw new ContractErr("PythOutOfWindow");
    if (this.settled.has(k)) throw new ContractErr("AlreadyFinalized");
    this.pyth.set(k, this.now);
    this.calls.push(`pyth ${k}`);
    return { hash: "h" };
  }
  async settleExpiry(u: number, t: number) {
    const k = `${u}:${t}`;
    if (this.now < t + 120) throw new ContractErr("TooEarly");
    if (!this.settled.has(k)) {
      if ((this.fixings.get(k) ?? []).length === 0 || this.now < this.fixingUnavailableUntil) throw new ContractErr("FixingUnavailable");
      this.settled.set(k, this.now);
      this.calls.push(`settle ${k}`);
    }
    return { hash: "h", price: 1n, rule: 1 };
  }
  async claim(id: bigint) {
    const p = this.positions.get(id)!;
    if (!this.settled.has(`${p.u}:${p.t}`)) throw new ContractErr("NotExpired");
    if (p.status) throw new ContractErr("AlreadyClaimed");
    p.status = 1;
    this.calls.push(`claim ${id}`);
    return { hash: "h", holder: 1n, writer: 1n };
  }
  async tokensEnabled() {
    return this.tokensOn;
  }
  async tokenPool(ins: any): Promise<TokenPoolInfo | null> {
    const id = ins.values[0];
    return this.pools.has(id) ? { long: `L${id}`, short: `S${id}` } : null;
  }
  async tokenBalances(pool: TokenPoolInfo, holder: string): Promise<[bigint, bigint]> {
    return this.pools.get(Number(pool.long.slice(1)))!.get(holder) ?? [0n, 0n];
  }
  async tokenSupplies(pool: TokenPoolInfo): Promise<[bigint, bigint]> {
    let l = 0n, s = 0n;
    for (const [a, b] of this.pools.get(Number(pool.long.slice(1)))!.values()) {
      l += a;
      s += b;
    }
    return [l, s];
  }
  async tokenHolders() {
    return this.indexerHolders;
  }
  async redeemFor(holder: string, ins: any) {
    const id = ins.values[0];
    const t = [...this.positions.values()].find((p) => p.ins === id)!.t;
    if (!this.settled.has(`${[...this.positions.values()].find((p) => p.ins === id)!.u}:${t}`)) throw new ContractErr("NotExpired");
    if (this.failingHolders.has(holder)) throw new ContractErr("trustline missing");
    const b = this.pools.get(id)!.get(holder) ?? [0n, 0n];
    this.pools.get(id)!.set(holder, [0n, 0n]);
    this.calls.push(`redeem ${holder} ${id}`);
    return { hash: "h", long: b[0], short: b[1] };
  }
  async tokenizePosition(id: bigint) {
    const p = this.positions.get(id)!;
    if (p.status !== 0) throw new ContractErr("PositionTokenized");
    if (this.now >= p.t) throw new ContractErr("SeriesClosed");
    this.mint(id);
    this.calls.push(`tokenize ${id}`);
    return { hash: "h" };
  }
  tokenTtl: unknown[][] = [];
  async extendTokenTtl(ins: unknown[]) {
    this.tokenTtl.push(ins);
    return { hash: "h" };
  }
  ttlRuns = new Set<number>();
  async extendMarketTtl() {
    this.ttlRuns.add(this.now);
    return { hash: "h" };
  }
  async extendGuardTtl() {
    return { hash: "h" };
  }
}

export class FakePyth implements PythSource {
  chain: FakeChain;
  constructor(chain: FakeChain) {
    this.chain = chain;
  }
  enabled(u: number) {
    return u === 1;
  }
  async updateAt(_u: number, t: number) {
    return this.chain.now >= t ? `pyth@${t}` : null;
  }
}
