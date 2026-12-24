// Local network only (scripts/drill-local.sh): an expiry nobody recorded is stuck on the old guard, then settles late
// and pays on the new one. The guard's periods are shortened (24 h → 60 s) so that the late rule opens at T + 2 min, and
// its Reflector is one with no history (EMPTY_ORACLE), as the real one is 24 h after T. `settle` puts all of it back.
//   node scripts/late-settlement-drill.mjs stuck | settle | rolled-back
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deployment, invoke, NETWORK } from "./lib/cli.mjs";
import { KIND, quoteAndFill } from "./lib/quote.mjs";

if (NETWORK !== "local") throw new Error("local network only");
const phase = process.argv[2];
const d = deployment();
const file = join(tmpdir(), "drill-late.json");
const read = (id, fn, args) => invoke("ombrelle-admin", id, fn, args, { send: "no" }).result;
const now = () => Math.floor(Date.now() / 1000);
const check = (ok, what) => { if (!ok) throw new Error(`FAILED: ${what}`); console.log(`ok: ${what}`); };
const refused = (id, fn, args, code) => { try { invoke("ombrelle-keeper", id, fn, args); return false; } catch (e) { return e.message.includes(`#${code})`); } };

if (phase === "stuck") {
  const config = read(d.oracle_guard, "config");
  const spot = BigInt(read(d.oracle_guard, "spot", { underlying: 0 }));
  invoke("ombrelle-admin", d.oracle_guard, "set_config", { config: { ...config, extend_secs: 60, degraded_after_secs: 60, reflector: process.env.EMPTY_ORACLE } });
  const strike = ((spot / 10_000_000n) * 110n / 100n / 1000n) * 1000n;
  const expiry = Math.ceil((now() + 120) / 60) * 60;
  const series = invoke("ombrelle-admin", d.market, "list_test_series", { underlying: 0, kind: KIND.Put, strike: strike.toString(), expiry }).result;
  const { positionId } = quoteAndFill({ instrument: { Put: series }, side: "TakerBuys", size: 100, premium: 0.5, ttl: 60 });
  while (now() < expiry + 130) await new Promise((r) => setTimeout(r, 5000));
  const fixing = read(d.oracle_guard, "fixing", { underlying: 0, expiry });
  check(fixing.chainlink.length + fixing.redstone.length + fixing.reflector_twap.length === 0, "nobody recorded a fixing");
  check(refused(d.oracle_guard, "record_fixing", { underlying: 0, expiry }, 2), "recording is closed");
  check(refused(d.oracle_guard, "finalize", { underlying: 0, expiry }, 5), "the guard running on testnet can't settle it: collateral stuck");
  writeFileSync(file, JSON.stringify({ config, series, positionId, expiry }));
} else if (phase === "settle") {
  const { config, series, positionId, expiry } = JSON.parse(readFileSync(file, "utf8"));
  const s = invoke("ombrelle-keeper", d.market, "settle_series", { series_id: series });
  console.log(`settled ${JSON.stringify(s.result)} ${s.hash}`);
  const rec = read(d.oracle_guard, "settlement", { underlying: 0, expiry });
  console.log(JSON.stringify(rec));
  check(Number(read(d.oracle_guard, "late", { underlying: 0, expiry })) === expiry, "flagged late, priced from its own expiry");
  // every round of the feed, read one by one: the guard's search must have found the last one at or before T
  const feed = { data_id: read(d.oracle_guard, "asset", { underlying: 0 }).chainlink_feed, decimals: 18 };
  let round = read(config.chainlink, "latest_round", feed);
  const after = [];
  while (Number(round.timestamp) > expiry) {
    after.push(Number(round.timestamp));
    round = read(config.chainlink, "get_round", { ...feed, round_id: Number(round.round_id) - 1 });
  }
  console.log(`rounds: ${after.length} after T, the one in force at T is ${round.round_id}, ${expiry - Number(round.timestamp)} s before T`);
  check(after.length > 0, "the feed moved on after T");
  check(rec.used.length === 1 && Number(rec.used[0].ts) === Number(round.timestamp), "on the Chainlink round in force at T");
  const pos = read(d.market, "position", { id: positionId });
  const paid = [pos.holder, pos.writer].map((holder) => invoke("ombrelle-keeper", d.market, "redeem_for", { holder, instrument: pos.instrument }).result);
  console.log(`redeemed (long, short): ${JSON.stringify(paid)}`);
  check(JSON.stringify(paid).match(/[1-9]\d{4,}/g)?.length >= 2, "holder and writer both paid");
  invoke("ombrelle-admin", d.oracle_guard, "set_config", { config });
} else if (phase === "rolled-back") {
  const { expiry } = JSON.parse(readFileSync(file, "utf8"));
  const before = read(d.oracle_guard, "settlement", { underlying: 0, expiry });
  check(before && BigInt(before.price) > 0n, "the old guard still reads the late settlement");
  check(read(d.oracle_guard, "finalize", { underlying: 0, expiry }).price === before.price, "and returns it from finalize");
} else throw new Error("stuck | settle | rolled-back");
