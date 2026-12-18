// Judge faucet: 20 XLM + 100 test USDC from a dedicated treasury account.
//
// Limits: one grant per address per 24 h, a global cap of grants per UTC day,
// and the gateway's per-IP rate limit (class "faucet"). A grant has two parts
// that can complete separately: XLM goes out at once (creating a new G
// account), USDC needs a USDC trustline on a classic account, so the first
// call returns the trustline transaction for the wallet to sign and a second
// call within 24 h completes the grant. Smart accounts (C...) need no
// trustline: both parts are SAC transfers.
import { StrKey } from "@stellar/stellar-sdk";
import { migrate, type Db } from "../../shared/src/db.ts";

export interface FaucetConfig {
  xlm: number; // per grant
  usdc: number; // per grant
  dailyCap: number; // grants started per UTC day, all addresses
  cooldownSecs: number; // per address
}
export const DEFAULT_FAUCET: FaucetConfig = { xlm: 20, usdc: 100, dailyCap: 200, cooldownSecs: 86_400 };

export interface Grant {
  address: string;
  started_at: number; // unix seconds
  ip: string;
  xlm_tx: string | null;
  xlm_at: number | null;
  usdc_tx: string | null;
  usdc_at: number | null;
}

export interface FaucetStore {
  latest(address: string): Promise<Grant | null>;
  save(g: Grant): Promise<void>; // insert or update (address, started_at)
  startedSince(since: number): Promise<number>;
  /** amounts sent since `since` (for the treasury runway) */
  sentSince(since: number): Promise<{ grants: number; xlm_parts: number; usdc_parts: number }>;
}

export interface FaucetChain {
  /** classic account: exists? has a USDC trustline? (contracts: always exists, no trustline needed) */
  account(address: string): Promise<{ exists: boolean; usdcTrustline: boolean }>;
  sendXlm(to: string, amount: number, create: boolean): Promise<string>;
  sendUsdc(to: string, amount: number): Promise<string>;
  /** unsigned changeTrust(USDC) transaction, source = the address */
  trustlineXdr(address: string): Promise<string>;
}

export class FaucetError extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) {
    super(String(body.error));
    this.status = status;
    this.body = body;
  }
}

export const isClassic = (a: string) => StrKey.isValidEd25519PublicKey(a);
export const isContract = (a: string) => StrKey.isValidContract(a);

export class Faucet {
  private cfg: FaucetConfig;
  private store: FaucetStore;
  private chain: FaucetChain;
  private now: () => number; // unix seconds
  private locks = new Map<string, Promise<unknown>>();
  constructor(cfg: FaucetConfig, store: FaucetStore, chain: FaucetChain, now: () => number) {
    this.cfg = cfg;
    this.store = store;
    this.chain = chain;
    this.now = now;
  }

  /** One request at a time per address, so parallel calls can't double-send. */
  claim(address: string, ip: string) {
    const prev = this.locks.get(address) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => this.claimLocked(address, ip));
    this.locks.set(address, run);
    void run.finally(() => {
      if (this.locks.get(address) === run) this.locks.delete(address);
    }).catch(() => {});
    return run;
  }

  private async claimLocked(address: string, ip: string) {
    const classic = isClassic(address);
    if (!classic && !isContract(address))
      throw new FaucetError(400, { error: "bad_address", detail: "a G... account or a C... smart account (muxed M... addresses are not accepted)" });
    const now = this.now();
    let g = await this.store.latest(address);
    if (g && now - g.started_at < this.cfg.cooldownSecs) {
      if (g.xlm_at && g.usdc_at) {
        throw new FaucetError(429, { error: "already_claimed", next_claim_at: new Date((g.started_at + this.cfg.cooldownSecs) * 1000).toISOString(), grant: view(g) });
      }
    } else {
      const dayStart = now - (now % 86_400);
      if ((await this.store.startedSince(dayStart)) >= this.cfg.dailyCap)
        throw new FaucetError(429, { error: "daily_cap", detail: `the faucet hands out ${this.cfg.dailyCap} grants per UTC day`, retry_at: new Date((dayStart + 86_400) * 1000).toISOString() });
      g = { address, started_at: now, ip, xlm_tx: null, xlm_at: null, usdc_tx: null, usdc_at: null };
      await this.store.save(g);
    }
    const acct = classic ? await this.chain.account(address) : { exists: true, usdcTrustline: true };
    if (!g.xlm_at) {
      g.xlm_tx = await this.chain.sendXlm(address, this.cfg.xlm, classic && !acct.exists);
      g.xlm_at = this.now();
      await this.store.save(g);
    }
    let trustline: { needed: true; xdr: string; next: string } | null = null;
    if (!g.usdc_at) {
      if (classic && !acct.usdcTrustline) {
        trustline = {
          needed: true,
          xdr: await this.chain.trustlineXdr(address),
          next: "sign this changeTrust transaction with the wallet, submit it (POST /api/tx/submit), then call POST /api/faucet again to receive the USDC",
        };
      } else {
        g.usdc_tx = await this.chain.sendUsdc(address, this.cfg.usdc);
        g.usdc_at = this.now();
        await this.store.save(g);
      }
    }
    return {
      ...view(g),
      xlm: { amount: this.cfg.xlm, tx: g.xlm_tx },
      usdc: g.usdc_at ? { amount: this.cfg.usdc, tx: g.usdc_tx } : { amount: this.cfg.usdc, tx: null, trustline },
      next_claim_at: new Date((g.started_at + this.cfg.cooldownSecs) * 1000).toISOString(),
    };
  }
}

const view = (g: Grant) => ({
  address: g.address,
  started_at: new Date(g.started_at * 1000).toISOString(),
  complete: Boolean(g.xlm_at && g.usdc_at),
});

// ------------------------------------------------------------------ stores

export class MemoryFaucetStore implements FaucetStore {
  rows: Grant[] = [];
  async latest(address: string) {
    return this.rows.filter((r) => r.address === address).sort((a, b) => b.started_at - a.started_at)[0] ?? null;
  }
  async save(g: Grant) {
    const i = this.rows.findIndex((r) => r.address === g.address && r.started_at === g.started_at);
    if (i >= 0) this.rows[i] = { ...g };
    else this.rows.push({ ...g });
  }
  async startedSince(since: number) {
    return this.rows.filter((r) => r.started_at >= since).length;
  }
  async sentSince(since: number) {
    return {
      grants: this.rows.filter((r) => r.started_at >= since).length,
      xlm_parts: this.rows.filter((r) => (r.xlm_at ?? 0) >= since).length,
      usdc_parts: this.rows.filter((r) => (r.usdc_at ?? 0) >= since).length,
    };
  }
}

export const FAUCET_MIGRATIONS = [
  {
    name: "001_faucet_grants",
    sql: `CREATE TABLE IF NOT EXISTS faucet_grants (
      address TEXT NOT NULL, started_at BIGINT NOT NULL, ip TEXT NOT NULL,
      xlm_tx TEXT, xlm_at BIGINT, usdc_tx TEXT, usdc_at BIGINT,
      PRIMARY KEY (address, started_at));
      CREATE INDEX IF NOT EXISTS faucet_grants_started ON faucet_grants (started_at)`,
  },
];

export class PgFaucetStore implements FaucetStore {
  private db: Db;
  private constructor(db: Db) {
    this.db = db;
  }
  static async open(db: Db) {
    await migrate(db, "faucet", FAUCET_MIGRATIONS);
    return new PgFaucetStore(db);
  }
  async latest(address: string) {
    const r = await this.db.query<any>("SELECT * FROM faucet_grants WHERE address = ? ORDER BY started_at DESC LIMIT 1", [address]);
    if (!r[0]) return null;
    const n = (x: any) => (x === null || x === undefined ? null : Number(x));
    return { address: r[0].address, started_at: Number(r[0].started_at), ip: r[0].ip, xlm_tx: r[0].xlm_tx, xlm_at: n(r[0].xlm_at), usdc_tx: r[0].usdc_tx, usdc_at: n(r[0].usdc_at) };
  }
  async save(g: Grant) {
    await this.db.run(
      `INSERT INTO faucet_grants (address, started_at, ip, xlm_tx, xlm_at, usdc_tx, usdc_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (address, started_at) DO UPDATE SET xlm_tx = excluded.xlm_tx, xlm_at = excluded.xlm_at, usdc_tx = excluded.usdc_tx, usdc_at = excluded.usdc_at`,
      [g.address, g.started_at, g.ip, g.xlm_tx, g.xlm_at, g.usdc_tx, g.usdc_at],
    );
  }
  async startedSince(since: number) {
    const r = await this.db.query<{ n: string | number }>("SELECT count(*) AS n FROM faucet_grants WHERE started_at >= ?", [since]);
    return Number(r[0]?.n ?? 0);
  }
  async sentSince(since: number) {
    const r = await this.db.query<any>(
      "SELECT count(*) FILTER (WHERE started_at >= ?) AS grants, count(*) FILTER (WHERE xlm_at >= ?) AS x, count(*) FILTER (WHERE usdc_at >= ?) AS u FROM faucet_grants",
      [since, since, since],
    );
    return { grants: Number(r[0]?.grants ?? 0), xlm_parts: Number(r[0]?.x ?? 0), usdc_parts: Number(r[0]?.u ?? 0) };
  }
}
