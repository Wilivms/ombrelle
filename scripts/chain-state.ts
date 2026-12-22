// Dump the market's state straight from chain (no indexer), for before/after
// diffs around an in-place upgrade or migration.
//
//   node scripts/chain-state.ts > before.json
//   … upgrade …
//   node scripts/chain-state.ts > after.json && diff before.json after.json
//
// Covers every series, every position, the settlement of every listed expiry,
// open interest, every registered maker's vault (USDC and XLM), the market's
// token balances, config, params and the paused flag. Read-only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Contract, GUARD_ERRORS, loadDeployment, MARKET_ERRORS, retry, ROOT } from "../shared/src/chain.ts";

const dep = loadDeployment();
const makers = JSON.parse(readFileSync(join(ROOT, "deployments", "makers.json"), "utf8")).makers as { id: string; address: string }[];
const SOURCE = makers[0].address; // any funded account works for simulation
const rawMarket = await Contract.connect(dep.market, MARKET_ERRORS, SOURCE);
// public RPC sheds load ("preflight queue full"): retry transient errors, never contract errors
const market = { read: (m: string, a: Record<string, unknown> = {}) => retry(m, () => rawMarket.read(m, a), 6, 3000) };
const tok = async (id: string) => { const c = await Contract.connect(id, {}, SOURCE); return { read: (m: string, a: Record<string, unknown>) => retry(m, () => c.read(m, a), 6, 3000) }; };
const rawGuard = await Contract.connect(dep.oracle_guard, GUARD_ERRORS, SOURCE);
const guard = { read: (m: string, a: Record<string, unknown> = {}) => retry(m, () => rawGuard.read(m, a), 6, 3000) };
const usdc = await tok(dep.usdc);
const xlm = await tok(dep.xlm);

const plain = (v: unknown): unknown =>
  typeof v === "bigint" ? v.toString()
  : Array.isArray(v) ? v.map(plain)
  : v && typeof v === "object" && !(v instanceof Uint8Array) && !Buffer.isBuffer(v)
    ? Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, plain(x)]))
  : Buffer.isBuffer(v) || v instanceof Uint8Array ? Buffer.from(v).toString("hex")
  : v;

/** read ids 1.. until `gap` consecutive misses (ids are sequential; a miss is NotFound) */
async function scan(method: string, key: string, big: boolean, gap = 5) {
  const out: Record<string, unknown> = {};
  for (let id = 1, miss = 0; miss < gap; id++) {
    try {
      out[id] = plain(await market.read(method, { [key]: big ? BigInt(id) : id }));
      miss = 0;
    } catch (e) {
      if (!/NotFound|#\d+|Err/.test(String((e as Error).message))) throw e;
      miss++;
    }
  }
  return out;
}

const series = await scan("series", "id", false);
const positions = await scan("position", "id", true);
const expiries = [...new Set(Object.values(series).map((s: any) => `${s.underlying}:${s.expiry}`))].sort();
const settlements: Record<string, unknown> = {};
const expiryPositions: Record<string, unknown> = {};
for (const k of expiries) {
  const [u, e] = k.split(":");
  const underlying = Number(u);
  settlements[k] = plain(await market.read("settlement", { underlying, expiry: BigInt(e) }));
  expiryPositions[k] = plain(await market.read("expiry_positions", { underlying, expiry: BigInt(e) }));
}
// the oracle guard's own state for every listed expiry (fixings + settlement)
const guardFixings: Record<string, unknown> = {};
for (const k of expiries) {
  const [u, e] = k.split(":");
  const a = { underlying: Number(u), expiry: BigInt(e) };
  guardFixings[k] = { fixing: plain(await guard.read("fixing", a)), settlement: plain(await guard.read("settlement", a)) };
}
const openInterest: Record<string, string> = {};
for (const id of Object.keys(series)) openInterest[id] = String(await market.read("open_interest", { series_id: Number(id) }));
const vaults: Record<string, unknown> = {};
for (const m of makers) {
  vaults[m.id] = {
    key: plain(await market.read("maker_key", { maker: m.address })),
    usdc: String(await market.read("maker_balance", { maker: m.address, token: dep.usdc })),
    xlm: String(await market.read("maker_balance", { maker: m.address, token: dep.xlm })),
  };
}
const state = {
  market: dep.market,
  admin: await market.read("admin"),
  paused: await market.read("is_paused"),
  config: plain(await market.read("config")),
  params: { XLM: plain(await market.read("params", { underlying: 0 })), BTC: plain(await market.read("params", { underlying: 1 })) },
  market_balances: { usdc: String(await usdc.read("balance", { id: dep.market })), xlm: String(await xlm.read("balance", { id: dep.market })) },
  vaults,
  series,
  positions,
  settlements,
  expiry_positions: expiryPositions,
  open_interest: openInterest,
  guard: {
    id: dep.oracle_guard,
    admin: await guard.read("admin"),
    config: plain(await guard.read("config")),
    assets: { XLM: plain(await guard.read("asset", { underlying: 0 })), BTC: plain(await guard.read("asset", { underlying: 1 })) },
    expiries: guardFixings,
  },
};
console.log(JSON.stringify(state, null, 1));
