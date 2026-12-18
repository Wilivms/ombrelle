// Keeper core: one `tick(now)` does everything that is due. All chain access
// goes through the `Chain` interface (real: chain.ts, tests: an in-memory
// fake), and time is passed in, so the logic is tested over simulated days.
import { DAY, DEFAULT_LADDERS, type Ladder, listableExpiries, strikeLadder, underlyingName, type UnderlyingName } from "../../shared/src/grid.ts";

export interface Series {
  id: number;
  underlying: number;
  kind: number; // 0 call, 1 put
  strike: bigint;
  expiry: number;
  test: boolean;
}
export interface PositionInfo {
  id: bigint;
  status: number; // 0 open, 1 claimed
  holder?: string;
  writer?: string;
}
export interface Tx {
  hash?: string;
}
export interface Chain {
  alive(): Promise<boolean>;
  /** spot price, 14 dp */
  spot(u: number): Promise<bigint>;
  /** null once past the last series id */
  series(id: number): Promise<Series | null>;
  listSeries(u: number, kind: number, strike: bigint, expiry: number): Promise<Tx & { id: number }>;
  expiryPositions(u: number, expiry: number): Promise<bigint[]>;
  position(id: bigint): Promise<PositionInfo>;
  isSettled(u: number, expiry: number): Promise<boolean>;
  recordFixing(u: number, expiry: number): Promise<Tx & { added: number }>;
  submitPyth(u: number, expiry: number, updateHex: string): Promise<Tx>;
  settleExpiry(u: number, expiry: number): Promise<Tx & { price: bigint; rule: number }>;
  claim(id: bigint): Promise<Tx & { holder: bigint; writer: bigint }>;
  extendMarketTtl(seriesIds: number[], positionIds: bigint[]): Promise<Tx>;
  extendGuardTtl(u: number, expiries: number[]): Promise<Tx>;
}
export interface PythSource {
  /** hex leEcdsa update at exactly T, or null if not available */
  updateAt(u: number, expiry: number): Promise<string | null>;
  enabled(u: number): boolean;
}

export interface KeeperConfig {
  underlyings: number[];
  /** how many upcoming daily grid expiries to keep listed */
  listExpiries: number;
  /** Max list_series txs per tick, so listing never delays fixings or settlement. */
  listBudgetPerTick: number;
  ladders: Record<UnderlyingName, Ladder>;
  /** oracle_guard parameters (mirrors on-chain config) */
  windowSecs: number;
  finalizeDelaySecs: number;
  extendSecs: number;
  degradedAfterSecs: number;
  /** cadence */
  fixingEverySecs: number;
  lateFixingEverySecs: number;
  listingEverySecs: number;
  ttlEverySecs: number;
  /** keep extending records this long after expiry */
  retentionSecs: number;
  /**
   * Accounts that claim their own positions with claim_to (CAP-84 muxed
   * payouts, e.g. a custodian crediting client ids). The keeper leaves their
   * positions alone for selfClaimGraceSecs after expiry, then claims them
   * with plain `claim` (paid to the account itself) so nothing stays locked.
   */
  selfClaimAccounts: string[];
  selfClaimGraceSecs: number;
}

export const DEFAULT_CONFIG: KeeperConfig = {
  underlyings: [0, 1],
  listExpiries: 5,
  listBudgetPerTick: 12,
  ladders: DEFAULT_LADDERS,
  windowSecs: 1800,
  finalizeDelaySecs: 120,
  extendSecs: 7200,
  degradedAfterSecs: 86_400,
  fixingEverySecs: 300,
  lateFixingEverySecs: 900,
  listingEverySecs: 3600,
  ttlEverySecs: DAY,
  retentionSecs: 60 * DAY,
  selfClaimAccounts: [],
  selfClaimGraceSecs: DAY,
};

export type LogFn = (level: "debug" | "info" | "warn" | "error" | "alert", msg: string, fields?: Record<string, unknown>) => void;

export interface KeeperState {
  nextSeriesId: number;
  series: Record<number, Series>;
  lastListing: number;
  lastTtl: number;
  lastFixing: Record<string, number>;
  pythDone: Record<string, boolean>;
  settled: Record<string, boolean>;
  /** expiries whose positions are all claimed */
  done: Record<string, boolean>;
  failures: Record<string, number>;
}

export const emptyState = (): KeeperState => ({
  nextSeriesId: 1,
  series: {},
  lastListing: 0,
  lastTtl: 0,
  lastFixing: {},
  pythDone: {},
  settled: {},
  done: {},
  failures: {},
});

/** JSON (file or Postgres kv) → KeeperState: strikes are bigints. */
export function reviveState(raw: any): KeeperState {
  if (!raw) return emptyState();
  const s = structuredClone(raw);
  for (const v of Object.values<any>(s.series ?? {})) v.strike = BigInt(v.strike);
  return { ...emptyState(), ...s };
}

const key = (u: number, t: number) => `${u}:${t}`;

export class Keeper {
  chain: Chain;
  pyth: PythSource;
  cfg: KeeperConfig;
  state: KeeperState;
  log: LogFn;
  lastTick = 0;
  healthy = true;
  constructor(chain: Chain, pyth: PythSource, cfg: KeeperConfig, state: KeeperState, log: LogFn) {
    this.chain = chain;
    this.pyth = pyth;
    this.cfg = cfg;
    this.state = state;
    this.log = log;
  }

  async tick(now: number): Promise<void> {
    if (!(await this.chain.alive())) {
      this.healthy = false;
      this.log("alert", "contracts not found: testnet reset? run scripts/deploy.sh", {});
      return;
    }
    this.healthy = true;
    await this.step("sync", () => this.syncSeries());
    // settlement work first: listing can take minutes on a fresh deployment
    await this.step("expiries", () => this.processExpiries(now));
    if (now - this.state.lastListing >= this.cfg.listingEverySecs) {
      await this.step("listing", () => this.listGrid(now));
    }
    if (now - this.state.lastTtl >= this.cfg.ttlEverySecs) {
      await this.step("ttl", () => this.extendTtl(now));
    }
    this.lastTick = now;
  }

  /** Run a step; failures are logged and counted, never fatal. */
  private async step(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      this.state.failures[name] = 0;
    } catch (e: any) {
      const n = (this.state.failures[name] ?? 0) + 1;
      this.state.failures[name] = n;
      this.log(n >= 5 ? "alert" : "error", `${name} failed`, { error: String(e?.message ?? e).slice(0, 500), consecutive: n });
    }
  }

  async syncSeries() {
    for (;;) {
      const s = await this.chain.series(this.state.nextSeriesId);
      if (!s) return;
      this.state.series[s.id] = s;
      this.state.nextSeriesId = s.id + 1;
    }
  }

  /** Keep the next N daily expiries listed with a strike ladder around spot, calls and puts. */
  async listGrid(now: number) {
    const expiries = listableExpiries(now).slice(0, this.cfg.listExpiries);
    const have = new Set(Object.values(this.state.series).filter((s) => !s.test).map((s) => `${s.underlying}:${s.kind}:${s.strike}:${s.expiry}`));
    let budget = this.cfg.listBudgetPerTick;
    for (const u of this.cfg.underlyings) {
      const spot7 = (await this.chain.spot(u)) / 10_000_000n;
      const strikes = strikeLadder(spot7, this.cfg.ladders[underlyingName(u)]);
      for (const t of expiries)
        for (const kind of [0, 1])
          for (const k of strikes) {
            if (have.has(`${u}:${kind}:${k}:${t}`)) continue;
            if (budget-- <= 0) return; // continue next tick; lastListing not advanced
            try {
              const r = await this.chain.listSeries(u, kind, k, t);
              this.state.series[r.id] = { id: r.id, underlying: u, kind, strike: k, expiry: t, test: false };
              this.state.nextSeriesId = Math.max(this.state.nextSeriesId, r.id + 1);
              this.log("info", "listed", { series: r.id, asset: underlyingName(u), kind: kind ? "put" : "call", strike: k, expiry: t, tx: r.hash });
            } catch (e: any) {
              // StrikeOutOfBand / ExpiryOutOfRange can happen when spot moves mid-run
              this.log("warn", "list failed", { asset: underlyingName(u), strike: k, expiry: t, error: String(e?.message ?? e).slice(0, 200) });
            }
          }
    }
    this.state.lastListing = now;
  }

  /** Distinct (underlying, expiry) pairs with series, test series included. */
  expiries(): { u: number; t: number }[] {
    const seen = new Map<string, { u: number; t: number }>();
    for (const s of Object.values(this.state.series)) seen.set(key(s.underlying, s.expiry), { u: s.underlying, t: s.expiry });
    return [...seen.values()].sort((a, b) => a.t - b.t || a.u - b.u);
  }

  async processExpiries(now: number) {
    for (const { u, t } of this.expiries()) {
      const k = key(u, t);
      if (this.state.done[k] || now < t - this.cfg.windowSecs) continue;
      await this.step(`expiry ${k}`, () => this.processExpiry(u, t, now));
    }
  }

  async processExpiry(u: number, t: number, now: number) {
    const k = key(u, t);
    const positions = await this.chain.expiryPositions(u, t);
    if (positions.length === 0) {
      // nothing to settle; once fills are closed there never will be
      if (now > t) this.state.done[k] = true;
      return;
    }
    if (!this.state.settled[k] && (await this.chain.isSettled(u, t))) this.state.settled[k] = true;
    if (!this.state.settled[k]) {
      await this.fixings(u, t, now);
      if (this.pyth.enabled(u) && !this.state.pythDone[k] && now >= t + 5 && now <= t + this.cfg.extendSecs) await this.submitPyth(u, t);
      if (now >= t + this.cfg.finalizeDelaySecs) await this.settle(u, t, now);
    }
    if (this.state.settled[k]) await this.claimAll(u, t, positions, now);
  }

  async fixings(u: number, t: number, now: number) {
    const k = key(u, t);
    if (now > t + this.cfg.degradedAfterSecs + 3600) return;
    const every = now <= t + this.cfg.extendSecs ? this.cfg.fixingEverySecs : this.cfg.lateFixingEverySecs;
    if (now - (this.state.lastFixing[k] ?? 0) < every) return;
    try {
      const r = await this.chain.recordFixing(u, t);
      this.log("info", "record_fixing", { asset: underlyingName(u), expiry: t, added: r.added, tx: r.hash });
    } catch (e: any) {
      if (e?.name === "AlreadyFinalized") this.state.settled[k] = true;
      else this.log("warn", "record_fixing failed", { asset: underlyingName(u), expiry: t, error: String(e?.message ?? e).slice(0, 200) });
    }
    this.state.lastFixing[k] = now;
  }

  async submitPyth(u: number, t: number) {
    const k = key(u, t);
    const hex = await this.pyth.updateAt(u, t);
    if (!hex) return this.log("warn", "pyth update not available yet", { asset: underlyingName(u), expiry: t });
    try {
      const r = await this.chain.submitPyth(u, t, hex);
      this.log("info", "submit_pyth", { asset: underlyingName(u), expiry: t, tx: r.hash });
      this.state.pythDone[k] = true;
    } catch (e: any) {
      if (e?.name === "AlreadyFinalized") this.state.pythDone[k] = true;
      this.log("warn", "submit_pyth failed", { asset: underlyingName(u), expiry: t, error: String(e?.message ?? e).slice(0, 200) });
    }
  }

  async settle(u: number, t: number, now: number) {
    const k = key(u, t);
    try {
      const r = await this.chain.settleExpiry(u, t);
      this.state.settled[k] = true;
      this.log("info", "settled", { asset: underlyingName(u), expiry: t, price: r.price, rule: r.rule, tx: r.hash });
    } catch (e: any) {
      const late = now - t;
      // FixingUnavailable = delayed settlement: keep recording and retry
      this.log(late > 6 * 3600 ? "alert" : "warn", "settlement delayed", { asset: underlyingName(u), expiry: t, late_s: late, error: String(e?.message ?? e).slice(0, 200) });
    }
  }

  async claimAll(u: number, t: number, positions: bigint[], now: number) {
    const k = key(u, t);
    let open = 0;
    const self = new Set(this.cfg.selfClaimAccounts);
    for (const id of positions) {
      const p = await this.chain.position(id);
      if (p.status !== 0) continue;
      if ((self.has(p.holder ?? "") || self.has(p.writer ?? "")) && now < t + this.cfg.selfClaimGraceSecs) {
        open++; // the owner claims it with claim_to; fall back to claim after the grace period
        continue;
      }
      try {
        const r = await this.chain.claim(id);
        this.log("info", "claimed", { position: id, holder: r.holder, writer: r.writer, tx: r.hash });
      } catch (e: any) {
        if (e?.name !== "AlreadyClaimed") {
          open++;
          this.log("warn", "claim failed", { position: id, error: String(e?.message ?? e).slice(0, 200) });
        }
      }
    }
    if (open === 0) this.state.done[k] = true;
  }

  /** Extend TTLs of everything still useful: live series, open positions, recent fixings. */
  async extendTtl(now: number) {
    const live = Object.values(this.state.series).filter((s) => s.expiry + this.cfg.retentionSecs > now);
    const seriesIds = live.map((s) => s.id);
    const positions: bigint[] = [];
    for (const { u, t } of this.expiries()) {
      if (t + this.cfg.retentionSecs <= now) continue;
      for (const id of await this.chain.expiryPositions(u, t)) positions.push(id);
    }
    for (let i = 0; i < Math.max(seriesIds.length, positions.length); i += 25) {
      const r = await this.chain.extendMarketTtl(seriesIds.slice(i, i + 25), positions.slice(i, i + 25));
      this.log("info", "extend_ttl market", { series: seriesIds.slice(i, i + 25).length, positions: positions.slice(i, i + 25).length, tx: r.hash });
    }
    for (const u of this.cfg.underlyings) {
      const exps = [...new Set(live.filter((s) => s.underlying === u && s.expiry <= now).map((s) => s.expiry))];
      for (let i = 0; i < exps.length; i += 25) {
        const r = await this.chain.extendGuardTtl(u, exps.slice(i, i + 25));
        this.log("info", "extend_ttl oracle_guard", { asset: underlyingName(u), expiries: exps.slice(i, i + 25).length, tx: r.hash });
      }
    }
    this.state.lastTtl = now;
  }
}
