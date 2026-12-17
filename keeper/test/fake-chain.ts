// In-memory Chain that mirrors the contracts' rules closely enough to test
// the keeper's scheduling: grid checks, fixing window, finalize delay, Pyth
// window, claims.
import { DAY, EXPIRY_TIME_OF_DAY } from "../../shared/src/grid.ts";
import type { Chain, PositionInfo, PythSource, Series } from "../src/core.ts";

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
  positions = new Map<bigint, { u: number; t: number; status: number; holder?: string }>();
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
    if (expiry < this.now + 3600 || expiry > this.now + 35 * DAY) throw new ContractErr("ExpiryOutOfRange");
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
  addPosition(u: number, t: number, holder?: string): bigint {
    const id = BigInt(this.positions.size + 1);
    this.positions.set(id, { u, t, status: 0, holder });
    return id;
  }
  async expiryPositions(u: number, t: number) {
    return [...this.positions.entries()].filter(([, p]) => p.u === u && p.t === t).map(([id]) => id);
  }
  async position(id: bigint): Promise<PositionInfo> {
    const p = this.positions.get(id)!;
    return { id, status: p.status, holder: p.holder ?? "GTAKER", writer: "GMAKER" };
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
