// TEST MODE end-to-end run on testnet: list an admin-only short series
// (expiry a few minutes ahead, flagged `test: true` on chain), fill it with a
// signed quote, record oracle fixings around expiry, settle, and claim.
// Grid series (08:00 UTC daily) are never listed this way.
//
//   node scripts/test-series.mjs [XLM|BTC] [minutes-to-expiry]
import { deployment, explorer, invoke } from "./lib/cli.mjs";
import { KIND, UNDERLYING, quoteAndFill } from "./lib/quote.mjs";

const asset = process.argv[2] ?? "XLM";
const minutes = Number(process.argv[3] ?? 6);
const u = UNDERLYING[asset];
const d = deployment();
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const now = () => Math.floor(Date.now() / 1000);
const log = (label, r) => console.log(`${label}${r?.hash ? ` ${explorer(r.hash)}` : ""}`);

// Spot (14 dp) -> 7 dp strike 2 % above spot, so the put finishes in the money
// unless the market moves > 2 % in a few minutes.
const spot14 = BigInt(invoke("ombrelle-admin", d.oracle_guard, "spot", { underlying: u }, { send: "no" }).result);
const tick = asset === "XLM" ? 1000n : 1_000_000_0n; // 0.0001 USD / 1 USD in 7 dp
const strike = (((spot14 / 10_000_000n) * 102n) / 100n / tick) * tick;
// expiry on a 5-minute boundary (Reflector bucket) at least `minutes` ahead
const expiry = Math.ceil((now() + minutes * 60) / 300) * 300;
console.log(`TEST MODE ${asset} put strike ${Number(strike) / 1e7} expiry ${new Date(expiry * 1000).toISOString()}`);

const listed = invoke("ombrelle-admin", d.market, "list_test_series", { underlying: u, kind: KIND.Put, strike: strike.toString(), expiry });
const seriesId = listed.result;
log(`listed test series ${seriesId}`, listed);

const size = asset === "XLM" ? 100 : 0.001;
const fill = quoteAndFill({ instrument: { Put: seriesId }, side: "TakerBuys", size, premium: 0.5 });
log(`filled position ${fill.positionId}`, fill);

// Fixings: record from T - window/2 (only values <= now are accepted), then
// keep recording after T until finalisation succeeds.
while (now() < expiry - 120) await sleep(15);
log("record_fixing (pre-expiry)", invoke("ombrelle-keeper", d.oracle_guard, "record_fixing", { underlying: u, expiry }));
while (now() < expiry + 150) await sleep(15);

let settled;
for (let i = 0; i < 40 && !settled; i++) {
  try {
    log(`record_fixing (T+${now() - expiry}s)`, invoke("ombrelle-keeper", d.oracle_guard, "record_fixing", { underlying: u, expiry }));
  } catch (e) {
    console.log(`record_fixing: ${e.message.split("\n").find((l) => l.includes("error")) ?? e.message}`);
  }
  try {
    settled = invoke("ombrelle-keeper", d.market, "settle_series", { series_id: seriesId });
    log(`settled ${JSON.stringify(settled.result)}`, settled);
  } catch (e) {
    console.log(`not settled yet: ${e.message.split("\n").find((l) => l.includes("rror")) ?? ""}`);
    await sleep(30);
  }
}
if (!settled) throw new Error("settlement did not finalise within 20 minutes");
console.log("oracle_guard record:", JSON.stringify(invoke("ombrelle-admin", d.oracle_guard, "settlement", { underlying: u, expiry }, { send: "no" }).result));
const pos = invoke("ombrelle-admin", d.market, "position", { id: fill.positionId }, { send: "no" }).result;
if (pos.status === 2) {
  // option tokens are on: the fill minted LONG/SHORT, redeemed (keeper path) instead of claimed
  for (const who of [pos.holder, pos.writer]) {
    const r = invoke("ombrelle-keeper", d.market, "redeem_for", { holder: who, instrument: pos.instrument });
    log(`redeemed ${who.slice(0, 6)}… (long, short) = ${JSON.stringify(r.result)}`, r);
  }
} else {
  const claim = invoke("ombrelle-keeper", d.market, "claim", { position_id: fill.positionId });
  log(`claimed (holder, writer) = ${JSON.stringify(claim.result)}`, claim);
}
