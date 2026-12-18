// Tokenised TEST MODE series, end to end (local drill or testnet):
//   list a short admin-only series -> buy (LONG to the buyer, SHORT to the
//   maker) -> transfer LONG to a second wallet -> partial early exit back to
//   the maker (TakerSellsLong) -> write some, buy part of it back
//   (TakerBuysBack) and redeem a LONG+SHORT pair -> record fixings, settle ->
//   redeem every leg (one to a muxed address) -> check the pool is empty.
//
//   node scripts/token-series.mjs [minutes-to-expiry]
// Writes deployments/<network>-tokens.json (every step with its tx hash).
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { MuxedAccount, Account } from "@stellar/stellar-sdk";
import { NETWORK, ROOT, address, deployment, explorer, invoke } from "./lib/cli.mjs";
import { KIND, quoteAndFill } from "./lib/quote.mjs";

const minutes = Number(process.argv[2] ?? 10);
const d = deployment();
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const now = () => Math.floor(Date.now() / 1000);
const units = (x) => BigInt(Math.round(x * 1e7)).toString();
const amt = (v) => Number(BigInt(v)) / 1e7;
const record = { network: NETWORK, market: d.market, started_at: new Date().toISOString(), steps: [] };
const OUT = join(ROOT, "deployments", `${NETWORK}-tokens.json`);
const save = () => writeFileSync(OUT, JSON.stringify(record, null, 2) + "\n");
const step = (label, r, extra = {}) => {
  record.steps.push({ step: label, tx: r?.hash ?? null, ...extra });
  save();
  console.log(`${label}${r?.hash ? `  ${explorer(r.hash)}` : ""}`);
};
const view = (contract, fn, args = {}) => invoke("ombrelle-admin", contract, fn, args, { send: "no" }).result;
const sh = (argv) => spawnSync("stellar", argv, { encoding: "utf8" });

if (!view(d.market, "token_wasm")) throw new Error("option tokens are not enabled on this market (scripts/deploy.sh sets the token WASM)");

// A second wallet that receives LONG and redeems it: it needs a USDC trustline.
const USER1 = address("ombrelle-user1");
if (sh(["keys", "address", "ombrelle-user2"]).status !== 0) {
  sh(["keys", "generate", "ombrelle-user2", "--network", NETWORK, "--fund"]);
}
const USER2 = address("ombrelle-user2");
sh(["keys", "fund", "ombrelle-user2", "--network", NETWORK]);
const usdcAsset = view(d.usdc, "name"); // SAC name = "USDC:G..."
sh(["tx", "new", "change-trust", "--source", "ombrelle-user2", "--line", usdcAsset, "--network", NETWORK]);

// ---------------------------------------------------------------- list
const spot14 = BigInt(view(d.oracle_guard, "spot", { underlying: 0 }));
const strike = (((spot14 / 10_000_000n) * 102n) / 100n / 1000n) * 1000n; // 2 % ITM, 0.0001 tick
const expiry = Math.ceil((now() + minutes * 60) / 300) * 300;
const listed = invoke("ombrelle-admin", d.market, "list_test_series", { underlying: 0, kind: KIND.Put, strike: strike.toString(), expiry });
const series = listed.result;
const ins = { Put: series };
record.series = series;
record.instrument = ins;
record.expiry = new Date(expiry * 1000).toISOString();
step(`listed TEST put ${Number(strike) / 1e7} series ${series}, expiry ${record.expiry}`, listed);

const pool = () => view(d.market, "token_pool", { instrument: ins });
const bal = (token, who) => amt(view(token, "balance", { account: who }));
const show = (label) => {
  const p = pool();
  const b = {
    user1: [bal(p.long, USER1), bal(p.short, USER1)],
    user2: [bal(p.long, USER2), bal(p.short, USER2)],
    maker: [bal(p.long, d.maker), bal(p.short, d.maker)],
  };
  const s = { collateral: amt(p.collateral), long_supply: amt(p.long_supply), short_supply: amt(p.short_supply), fixed: p.fixed };
  console.log(`   ${label}: [LONG, SHORT] ${JSON.stringify(b)} pool ${JSON.stringify(s)}`);
  return { balances: b, pool: s };
};

// ----------------------------------------------------------------- buy
const buy = quoteAndFill({ instrument: ins, side: "TakerBuys", size: 100, premium: 0.5 });
const p0 = pool();
record.long_token = p0.long;
record.short_token = p0.short;
record.long_name = view(p0.long, "name");
record.short_name = view(p0.short, "name");
step(`user1 bought 100 (position ${buy.positionId}): ${record.long_name} / ${record.short_name}`, buy, show("after buy"));

// ------------------------------------------------------------ transfer
const tr = invoke("ombrelle-user1", p0.long, "transfer", { from: USER1, to: USER2, amount: units(30) });
step("user1 transferred 30 LONG to user2 (plain SEP-41 transfer)", tr, show("after transfer"));

// ---------------------------------------------------------- early exit
const exit = quoteAndFill({ instrument: ins, side: "TakerSellsLong", size: 20, premium: 0.08 });
step("user1 sold 20 LONG back to the maker (TakerSellsLong); the maker's pairs net into its vault", exit, show("after early exit"));

const write = quoteAndFill({ instrument: ins, side: "TakerSells", size: 20, premium: 0.06 });
step("user1 wrote 20 (TakerSells): SHORT to user1, LONG to the maker, netted", write, show("after write"));

const back = quoteAndFill({ instrument: ins, side: "TakerBuysBack", size: 10, premium: 0.04 });
step("user1 bought back 10 SHORT (TakerBuysBack): collateral returned, premium paid", back, show("after buy-back"));

const pair = invoke("ombrelle-user1", d.market, "redeem_pair", { holder: USER1, instrument: ins, amount: units(10), to: USER1 });
step(`user1 redeemed 10 LONG+SHORT pairs before expiry: ${amt(pair.result)} USDC back`, pair, show("after redeem_pair"));

// ------------------------------------------------------------ settle
while (now() < expiry - 120) await sleep(15);
step("record_fixing (pre-expiry)", invoke("ombrelle-keeper", d.oracle_guard, "record_fixing", { underlying: 0, expiry }));
while (now() < expiry + 150) await sleep(15);
let settled;
for (let i = 0; i < 40 && !settled; i++) {
  try {
    invoke("ombrelle-keeper", d.oracle_guard, "record_fixing", { underlying: 0, expiry });
  } catch {}
  try {
    if (view(d.market, "settlement", { underlying: 0, expiry })) {
      settled = { result: view(d.market, "settlement", { underlying: 0, expiry }) }; // the keeper got there first
    } else {
      settled = invoke("ombrelle-keeper", d.market, "settle_series", { series_id: series });
    }
  } catch (e) {
    console.log(`   not settled yet (T+${now() - expiry}s): ${e.message.split("\n").find((l) => l.includes("rror")) ?? ""}`);
    await sleep(30);
  }
}
if (!settled) throw new Error("settlement did not finalise within 20 minutes");
record.settlement_price = amt(settled.result.price);
step(`settled at ${record.settlement_price} (${JSON.stringify(settled.result.rule)})`, settled.hash ? settled : null);

// ------------------------------------------------------------ redeem
const user1Long = bal(pool().long, USER1);
const muxed = new MuxedAccount(new Account(USER1, "0"), "7").accountId(); // M... = user1 + client id 7
const r1 = invoke("ombrelle-user1", d.market, "redeem_long", { holder: USER1, instrument: ins, amount: units(user1Long), to: muxed });
step(`user1 redeemed ${user1Long} LONG to its muxed address ${muxed.slice(0, 8)}… (id 7): ${amt(r1.result)} USDC`, r1);
const r2 = invoke("ombrelle-user2", d.market, "redeem_long", { holder: USER2, instrument: ins, amount: units(30), to: USER2 });
step(`user2 redeemed 30 LONG: ${amt(r2.result)} USDC`, r2);
const r3 = invoke("ombrelle-keeper", d.market, "redeem_for", { holder: d.maker, instrument: ins });
step(`keeper redeemed the maker's SHORT into its vault (redeem_for): ${JSON.stringify(r3.result.map(amt))}`, r3);
const end = show("after redemptions");
if (end.pool.collateral !== 0 || end.pool.long_supply !== 0 || end.pool.short_supply !== 0) {
  throw new Error(`pool not empty: ${JSON.stringify(end.pool)}`);
}
record.finished_at = new Date().toISOString();
record.ok = true;
save();
console.log(`tokenised series ${series}: every leg redeemed, pool empty -> ${OUT}`);
