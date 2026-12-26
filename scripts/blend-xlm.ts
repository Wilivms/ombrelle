// Who needs a put on Stellar today? Reads MAINNET (nothing is signed or sent): the XLM posted as collateral in Blend's
// lending pools, and for the borrowers seen in the last week, how far XLM can fall before their loan is liquidated.
// Writes docs/blend-xlm.md and docs/data/blend-xlm.json.
//
//   node scripts/blend-xlm.ts
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Account, Contract, nativeToScVal, Networks, rpc, scValToNative, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { ROOT } from "../shared/src/chain.ts";

const RPC = process.env.MAINNET_RPC_URL ?? "https://rpc.lightsail.network";
const pause = () => new Promise((r) => setTimeout(r, 400)); // a free public server: a few requests a second at most
const XLM = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA"; // native asset contract, mainnet
const server = new rpc.Server(RPC);
const reader = new Account(StrKey.encodeEd25519PublicKey(Buffer.alloc(32)), "0"); // simulation only: any address works
const address = (a: string) => nativeToScVal(a, { type: "address" });
const symbol = (s: string) => nativeToScVal(s, { type: "symbol" });

/** A free server refuses calls when it is busy. */
async function again<T>(f: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i === 6) throw e;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
    }
  }
}

async function read(id: string, fn: string, ...args: xdr.ScVal[]): Promise<any> {
  const tx = new TransactionBuilder(reader, { fee: "100", networkPassphrase: Networks.PUBLIC })
    .addOperation(new Contract(id).call(fn, ...args))
    .setTimeout(60)
    .build();
  await pause();
  const r = await again(() => server.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(r)) throw new Error(`${fn} on ${id}: ${r.error.slice(0, 120)}`);
  return scValToNative(r.result!.retval);
}

/** Blend's factories on mainnet (docs.blend.capital/mainnet-deployments): a pool none of them made isn't Blend's. Other protocols derived
 *  from Blend, like BLNT, emit the same events. */
const FACTORIES = {
  v1: "CCZD6ESMOGMPWH2KRO4O7RGTAPGTUPFWFQBELQSS7ZUK63V3TZWETGAG",
  v2: "CDSYOAVXFY7SM5S64IZPPPYB4GVGGLMQVFREPSQQEZVIWXX5R23G4QSU",
  "v2.1": "CACUXRNBUFV7BFPKUDLVJFQI6H7EHHNSJPOFJSCWJCYUUYMORM6C63AL",
};
const versionOf = async (pool: string): Promise<string | null> => {
  for (const [v, factory] of Object.entries(FACTORIES)) if (await read(factory, "is_pool", address(pool))) return v;
  return null;
};

const USER_EVENTS = ["borrow", "repay", "supply_collateral", "withdraw_collateral"];
/** Blend's user events of the RPC's window (about 7 days), in one pass: [pool, asset, user]. */
async function activity(): Promise<{ pool: string; asset: string; user: string }[]> {
  const { oldestLedger, latestLedger } = await server.getHealth();
  const filters = USER_EVENTS.map((n) => ({ type: "contract" as const, topics: [[symbol(n).toXDR("base64"), "*", "*"]] }));
  const out = [];
  let r = await again(() => server.getEvents({ startLedger: oldestLedger + 100, filters, limit: 1000 }));
  for (;;) {
    for (const e of r.events) {
      const [asset, user] = [e.topic[1], e.topic[2]].map((t) => String(scValToNative(t)));
      if (StrKey.isValidContract(asset)) out.push({ pool: String(e.contractId), asset, user });
    }
    if (Number(BigInt(r.cursor.split("-")[0]) >> 32n) >= latestLedger) return out;
    await pause();
    const next = await again(() => server.getEvents({ cursor: r.cursor, filters, limit: 1000 }));
    if (next.cursor === r.cursor) return out;
    r = next;
  }
}

const start = await server.getLatestLedger();
const seen = await activity();
const pools = [...new Set(seen.filter((e) => e.asset === XLM).map((e) => e.pool))];

const rows = [], loans = [];
let foreign = 0;
for (const pool of pools) {
  const version = await versionOf(pool);
  if (!version) {
    foreign++;
    continue;
  }
  const { oracle } = await read(pool, "get_config");
  const decimals = await read(oracle, "decimals");
  const assets: string[] = await read(pool, "get_reserve_list");
  const reserves = [];
  for (const asset of assets) {
    const r = await read(pool, "get_reserve", address(asset));
    const p = await read(oracle, "lastprice", xdr.ScVal.scvVec([symbol("Stellar"), address(asset)])).catch(() => null);
    const unit = 10 ** r.config.decimals;
    reserves.push({
      asset,
      price: p ? Number(p.price) / 10 ** decimals : null,
      supply: (Number(r.data.b_rate) / 1e12) / unit, // one bToken, in the asset
      debt: (Number(r.data.d_rate) / 1e12) / unit,
      supplied: (Number(r.data.b_supply) * Number(r.data.b_rate)) / 1e12 / unit,
      borrowed: (Number(r.data.d_supply) * Number(r.data.d_rate)) / 1e12 / unit,
      c: r.config.c_factor / 1e7,
      l: r.config.l_factor / 1e7,
    });
  }
  const xlm = reserves.find((r) => r.asset === XLM)!;
  rows.push({
    pool,
    version,
    xlm_supplied: xlm.supplied,
    xlm_supplied_usd: xlm.supplied * (xlm.price ?? 0),
    borrowed_usd: reserves.reduce((s, r) => s + r.borrowed * (r.price ?? 0), 0),
    unpriced_assets: reserves.filter((r) => r.price === null).length,
  });

  const users = new Set(seen.filter((e) => e.pool === pool).map((e) => e.user));
  for (const user of users) {
    const p = await read(pool, "get_positions", address(user));
    let xlmCollateral = 0, other = 0, debt = 0, xlmDebt = 0, unpriced = false;
    for (const [i, n] of Object.entries(p.collateral)) {
      const r = reserves[Number(i)], amount = Number(n) * r.supply;
      if (r.asset === XLM) xlmCollateral += amount;
      else if (r.price === null) unpriced = true;
      else other += amount * r.price * r.c;
    }
    for (const [i, n] of Object.entries(p.liabilities)) {
      const r = reserves[Number(i)], amount = Number(n) * r.debt;
      if (r.asset === XLM) xlmDebt += amount;
      else if (r.price === null) unpriced = true;
      else debt += (amount * r.price) / r.l;
    }
    if (!xlmCollateral || !debt || unpriced || !xlm.price) continue;
    // liquidated when XLM's price P makes: xlmCollateral·P·c + other = debt + xlmDebt·P/l
    const net = xlmCollateral * xlm.c - xlmDebt / xlm.l;
    const at = net > 0 ? (debt - other) / net : null;
    if (at === null || at <= 0) continue; // a fall of XLM alone never liquidates it
    loans.push({ pool, xlm: xlmCollateral, usd: xlmCollateral * xlm.price, liquidation_price: at, fall_pct: (1 - at / xlm.price) * 100 });
  }
}
loans.sort((a, b) => a.fall_pct - b.fall_pct);
rows.sort((a, b) => b.xlm_supplied - a.xlm_supplied);
const day = new Date().toISOString().slice(0, 10);
const total = rows.reduce((s, r) => s + r.xlm_supplied, 0), usd = rows.reduce((s, r) => s + r.xlm_supplied_usd, 0);
// no addresses in the file: the loans are public, but nobody asked for a list of who is close to losing theirs
writeFileSync(join(ROOT, "docs/data/blend-xlm.json"), JSON.stringify({ read_at: new Date().toISOString(), ledger: start.sequence, rpc: RPC, pools: rows, loans }, null, 1) + "\n");

const n = (v: number, d = 0) => v.toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d });
const big = Math.max(...loans.map((l) => l.xlm));
const rest = loans.filter((l) => l.xlm !== big);
const under = (pct: number) => rest.filter((l) => l.fall_pct <= pct);
// how often XLM fell that far, on the closes the replay uses
const closes = (JSON.parse(readFileSync(join(ROOT, "docs/data/replay-prices.json"), "utf8")).rows as any[]).map((r) => Number(r[2])).filter(Boolean);
const fell = (pct: number, days: number) => {
  let hit = 0, all = 0;
  for (let i = 0; i + days < closes.length; i++, all++) if (Math.min(...closes.slice(i + 1, i + days + 1)) <= closes[i] * (1 - pct / 100)) hit++;
  return (hit / all) * 100;
};
writeFileSync(
  join(ROOT, "docs/blend-xlm.md"),
  `# Who needs a put on Stellar today: loans taken against XLM (mainnet)

Read on ${day}, ledger ${start.sequence}, by \`node scripts/blend-xlm.ts\` (read-only, no key). Raw figures: [\`data/blend-xlm.json\`](data/blend-xlm.json).

**${n(total / 1e6)} million XLM (${n(usd / 1e6)} million USD) is supplied to Blend's lending pools, nearly all of it as collateral.** If XLM falls far enough, that collateral is sold to liquidators at a discount.

| Pool | Blend | XLM supplied | USD | Borrowed in the pool, USD |
|---|---|---:|---:|---:|
${rows.map((r) => `| [\`${r.pool.slice(0, 6)}…${r.pool.slice(-4)}\`](https://stellar.expert/explorer/public/contract/${r.pool}) | ${r.version} | ${n(r.xlm_supplied)} | ${n(r.xlm_supplied_usd)} | ${n(r.borrowed_usd)} |`).join("\n")}

**One account is ${n((big / total) * 100, 1)} % of it.** Without it, the loans below hold ${n(rest.reduce((s, l) => s + l.xlm, 0))} XLM. That is the honest size of the everyday market today, on this protocol, among people who did something this week.

## How far XLM can fall before they lose the collateral
${loans.length} borrowers with XLM behind their loan used these pools in the last 7 days. The other ${rest.length}, nearest first:

| XLM posted | USD | Liquidated if XLM falls by |
|---:|---:|---:|
${rest.map((l) => `| ${n(l.xlm)} | ${n(l.usd)} | ${n(l.fall_pct, 1)} % |`).join("\n")}

- ${under(25).length} of them would be liquidated by a fall of 25 %, ${under(40).length} by a fall of 40 %.
- On XLM's daily closes since 2018, a fall of 25 % came within 30 days of ${n(fell(25, 30))} % of all days, and one of 40 % within 30 days of ${n(fell(40, 30))} %.

## What Ombrelle does for them
On the [Loans page](https://ombrelle.vercel.app/#loans), *Already borrowing on Blend?* reads a Blend loan from its address and finds the put that keeps it healthy. The rule is one line: with a strike at or above the liquidation price, a put on **debt ÷ strike** XLM pays enough at expiry to repay what the fall made too heavy, whatever XLM's price, down to zero (checked on 2,000 random loans in [\`loan.test.ts\`](../app/test/loan.test.ts)).

**Before that day.** A loan can be liquidated the day before the option pays. On testnet, [the loan guard](loan-guard.md) handles it: an agent sells part of the put back when the loan nears its limit, and repays with it. **What it doesn't do:** act on a mainnet loan. Those are only read.

## Limits
- Pools are the ones where someone moved XLM collateral in the RPC's window (7 days). A pool nobody touched is missing.
- Only pools made by one of Blend's own factories count. ${foreign} other pool${foreign === 1 ? "" : "s"} with XLM collateral, from protocols derived from Blend, ${foreign === 1 ? "was" : "were"} seen and left out.
- Borrowers are the ones seen in the same window: there are more loans than these.
- A liquidation price assumes only XLM moves.
`,
);
console.log(`${n(total)} XLM, ${n(usd)} USD; ${loans.length} loans; largest ${n(big)} XLM`);
