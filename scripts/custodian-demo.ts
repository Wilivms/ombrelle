// Custodian demo (CAP-84, Protocol 30 "Bell"): a custodial smart account buys
// XLM puts for three of its clients through the normal multi-maker RFQ, then
// claims each payout to `W... = custodian + client id` with `claim_to`. The
// custodian credits client `id` exactly like a client deposit: the id is in
// the USDC transfer event (`to_muxed_id`), no Ombrelle-specific code.
//
// "Ombrelle Custodian demo" is operated by the Ombrelle team on testnet.
// The series are TEST MODE (admin-listed, short expiry, excluded from stats),
// so the whole flow settles in ~30 minutes.
//
//   node scripts/custodian-demo.ts            # full replay: account, buy, settle, claim_to
//   node scripts/custodian-demo.ts --new      # start a new round (new series) with the same account
//   node scripts/custodian-demo.ts --new --keeper-settles
//        # this script records no fixing and settles nothing: it simulates
//        # settle_series around T (early finalisation must be refused), waits for
//        # the running keeper to settle, adds one classic-account position that
//        # the keeper must claim itself, then claim_to for the custodian legs
//
// State (resumable, idempotent): deployments/testnet-custodian.json
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Address, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { Contract, GUARD_ERRORS, loadDeployment, loadEnv, MARKET_ERRORS, ROOT, signer, txUrl } from "../shared/src/chain.ts";
import { liveAggregator } from "../shared/src/makers.ts";
import { simulateRaw } from "../shared/src/quote.ts";
import { fillInvocation } from "../shared/src/rfq.ts";
import {
  authContexts, entryAddress, prepareAuth, SAK, signSmartAccountEntries, submitChannels, submitDirect, toEntry, type Invocation,
} from "../shared/src/smartaccount.ts";
import { plan } from "./lib/custodian-plan.ts";
import { printAccountToAdd } from "./lib/our-accounts.ts";
// @ts-ignore: plain JS helper (CLI-based quote signing)
import { quoteAndFill } from "./lib/quote.mjs";

loadEnv();
const KEEPER_SETTLES = process.argv.includes("--keeper-settles");
const GATEWAY = process.env.GATEWAY_URL ?? "https://merry-measured-bulldog.eur-1.aiven.app";
const OUT = join(ROOT, "deployments", "testnet-custodian.json");
const d = loadDeployment();
const say = (...a: unknown[]) => console.log(...a);
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
const now = () => Math.floor(Date.now() / 1000);
const S = 10_000_000n;

const state: Record<string, any> = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : {};
const save = () => writeFileSync(OUT, JSON.stringify(state, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");

for (const id of ["ombrelle-custodian"]) if (spawnSync("stellar", ["keys", "address", id]).status !== 0) spawnSync("stellar", ["keys", "generate", id, "--network", "testnet"]);
const custodianKey = signer("ombrelle-custodian", "CUSTODIAN_SECRET"); // the custodian's own signer (its ops key)
const feePayer = signer("ombrelle-user1"); // pays fees only when Channels is unavailable
const admin = signer("ombrelle-admin");
const keeper = signer("ombrelle-keeper", "KEEPER_SECRET");

function cli(args: string[]) {
  const r = spawnSync("stellar", args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return { out: r.stdout.trim(), hash: r.stderr.match(/tx\/([0-9a-f]{64})/)?.[1] };
}

/** Sign every auth entry of the custodian account with its key (Default rule 0), submit gasless, fall back to a paid tx. */
async function asCustodian(inv: Invocation) {
  const { auth, latest } = await prepareAuth(inv, feePayer.publicKey());
  const mine = auth.map(toEntry).find((a) => entryAddress(a) === state.smart_account);
  const rules = mine ? authContexts(mine).map(() => 0) : [];
  const signed = await signSmartAccountEntries(auth, state.smart_account, [custodianKey], rules, latest + 100);
  try {
    if (!process.env.CHANNELS_API_KEY) throw new Error("no Channels key");
    const r = await submitChannels(inv, signed);
    return { hash: r.hash as string, via: "channels" };
  } catch (e) {
    say(`  (Channels unavailable: ${String((e as Error).message).slice(0, 80)}; paying the fee directly)`);
    const r = await submitDirect(inv, signed, feePayer);
    if (r.status !== "SUCCESS") throw new Error(`tx ${r.hash} ${r.status}`);
    return { hash: r.hash, via: "direct" };
  }
}
const tx = (label: string, hash?: string, key?: string) => {
  say(`${label}${hash ? `  ${txUrl(hash)}` : ""}`);
  if (key && hash) (state.txs ??= {})[key] = hash;
  save();
};

// ------------------------------------------------------------- 1. account
if (!state.smart_account || state.market !== d.market) {
  for (const k of Object.keys(state)) delete state[k];
  const signers = JSON.stringify([{ External: [SAK.ed25519Verifier, Buffer.from(custodianKey.rawPublicKey()).toString("hex")] }]);
  const r = cli(["contract", "deploy", "--network", "testnet", "--source", "ombrelle-user1", "--wasm-hash", SAK.accountWasmHash, "--", "--signers", signers, "--policies", "{}"]);
  Object.assign(state, {
    label: "Ombrelle Custodian demo (operated by the Ombrelle team, testnet)",
    smart_account: r.out.split("\n").at(-1),
    market: d.market,
    custodian_signer: custodianKey.publicKey(),
    rounds: [],
  });
  tx(`custodian smart account deployed: ${state.smart_account}`, r.hash, "deploy_account");
  say("restart the keeper so it leaves this account's positions to claim_to: pm2 restart keeper");
}
const ACCOUNT: string = state.smart_account;
printAccountToAdd(ACCOUNT, "custodian-demo");
const usdc = await Contract.connect(d.usdc, {}, feePayer);
const bal = BigInt(await usdc.read("balance", { id: ACCOUNT }));
if (bal < 5n * S) {
  const r = await usdc.send("transfer", { from: feePayer.publicKey(), to: ACCOUNT, amount: 20n * S });
  tx("funded the custodian with 20 USDC (premiums)", r.hash, "fund_usdc");
}

// --------------------------------------------------------------- 2. round
const market = await Contract.connect(d.market, MARKET_ERRORS, admin);
let round = state.rounds.at(-1);
if (!round || process.argv.includes("--new") || (round.claimed && round.legs.every((l: any) => l.claim_tx))) {
  const spot14 = BigInt(scValToNative(await simulateRaw(d.oracle_guard, "spot", [xdr.ScVal.scvU32(0)], d.admin)));
  const p = plan(now(), spot14, ACCOUNT);
  round = { expiry: p.expiry, expiry_iso: new Date(p.expiry * 1000).toISOString(), spot: Number(spot14) / 1e14, legs: [] as any[] };
  for (const l of p.legs) {
    const r = await market.send<number>("list_test_series", { underlying: 0, kind: 1, strike: l.strike7, expiry: BigInt(p.expiry) });
    round.legs.push({ client_id: l.client.id.toString(), floor_pct: l.client.floorPct, size: l.client.size, strike: Number(l.strike7) / 1e7, series: Number(r.result), payout_to: l.payoutTo, list_tx: r.hash });
    say(`TEST MODE put ${Number(l.strike7) / 1e7} (client ${l.client.id}, floor ${l.client.floorPct * 100}% of spot), series ${r.result}  ${txUrl(r.hash!)}`);
  }
  state.rounds.push(round);
  save();
}
say(`round: expiry ${round.expiry_iso}, spot at planning ${round.spot}`);

// ------------------------------------------------- 3. buy through the RFQ
let makerMin: ChildProcess | undefined;
async function ensureMakerMin() {
  const ok = await fetch("http://localhost:8787/health").then((r) => r.ok).catch(() => false);
  if (ok) return;
  makerMin = spawn(process.execPath, [join(ROOT, "examples", "maker-min", "maker.ts")], { env: { ...process.env, PORT: "8787" }, stdio: "ignore" });
  for (let i = 0; i < 20 && !(await fetch("http://localhost:8787/health").then((r) => r.ok).catch(() => false)); i++) await sleep(0.5);
}
const agg = liveAggregator(d.market, d.admin);
for (const leg of round.legs) {
  if (leg.fill_tx) continue;
  await ensureMakerMin();
  const reg = await agg.registry();
  for (const m of reg.makers) m.enabled = true; // ask every registered maker, examples included
  const req = { instrument: { type: "Put" as const, legs: [leg.series] }, side: "buy" as const, size: leg.size, taker: ACCOUNT };
  const a = await agg.request(req);
  leg.rfq = { why: a.why, quotes: a.quotes.map((q) => ({ maker: q.makerName, premium: q.premium })), dropped: a.dropped.map((x) => ({ maker: x.makerName, kind: x.kind, reason: x.reason })) };
  say(`client ${leg.client_id}: ${a.why}`);
  if (!a.winner) throw new Error(`no quote for client ${leg.client_id}`);
  const r = await asCustodian(fillInvocation(d.market, ACCOUNT, a.winner));
  leg.maker = a.winner.makerName;
  leg.premium = a.winner.premium;
  leg.fill_tx = r.hash;
  leg.fill_via = r.via;
  tx(`  bought for client ${leg.client_id} (${r.via})`, r.hash);
}
makerMin?.kill();
// a classic-account position in the same expiry, left for the keeper's plain claim
if (KEEPER_SETTLES && !round.classic) {
  const f = quoteAndFill({ instrument: { Put: round.legs[0].series }, side: "TakerBuys", size: 100, premium: 0.5 });
  round.classic = { position: String(f.positionId), series: round.legs[0].series, holder: "ombrelle-user1", fill_tx: f.hash };
  tx(`classic position ${f.positionId} (ombrelle-user1), left for the keeper to claim`, f.hash);
}
// position ids from the market (fill order = position order)
const ids: bigint[] = (await market.read("expiry_positions", { underlying: 0, expiry: BigInt(round.expiry) })).map(BigInt);
for (const leg of round.legs) {
  if (leg.position) continue;
  for (const id of ids) {
    const p = await market.read("position", { id });
    // Instrument is a contracttype enum: { tag: "Put", values: [series] } (older readers gave ["Put", series])
    const ins = p.instrument;
    const series = Array.isArray(ins) ? Number(ins[1]) : Array.isArray(ins?.values) ? Number(ins.values[0]) : NaN;
    if (p.holder === ACCOUNT && series === leg.series) leg.position = id.toString();
  }
  if (!leg.position) throw new Error(`no position found for client ${leg.client_id} (series ${leg.series}) among ${ids.join(",")}`);
}
save();

// ----------------------------------------------------------- 4. settlement
const guard = await Contract.connect(d.oracle_guard, GUARD_ERRORS, keeper);
const mk = await Contract.connect(d.market, MARKET_ERRORS, keeper);
const settled = async () => (await market.read("settlement", { underlying: 0, expiry: BigInt(round.expiry) })) != null;
if (KEEPER_SETTLES && !(await settled())) {
  // Only simulations here: whatever succeeds on chain is the keeper's doing.
  say(`waiting for the keeper to settle ${round.expiry_iso}; probing settle_series by simulation`);
  round.probes ??= [];
  let last = "";
  while (!(await settled())) {
    const rel = now() - round.expiry;
    if (rel > 3 * 3600) throw new Error("not settled 3 h after T: check the keeper");
    if (rel > -60) {
      let outcome: string;
      try {
        const r = await mk.read("settle_series", { series_id: round.legs[0].series });
        outcome = `would settle at ${Number(r.price) / 1e7} (${JSON.stringify(r.rule)})`;
      } catch (e) {
        outcome = String((e as Error).message).replace(/\s+/g, " ").slice(0, 120);
        // settle_series forwards oracle_guard's errors under their own codes,
        // which the market's error table would mislabel (guard #12 = TooEarly).
        const code = Number(/#(\d+)/.exec(outcome)?.[1]);
        if (code && code !== 17 && GUARD_ERRORS[code]) outcome = `oracle_guard ${GUARD_ERRORS[code]} (#${code})`;
      }
      if (outcome !== last) {
        const fx = await guard.read("fixing", { underlying: 0, expiry: BigInt(round.expiry) }).catch(() => null);
        const have = fx ? { twap: (fx.reflector_twap ?? []).length, buckets: fx.reflector_buckets, chainlink: (fx.chainlink ?? []).length, redstone: (fx.redstone ?? []).length } : null;
        round.probes.push({ t_rel: rel, outcome, fixing: have });
        say(`  T${rel >= 0 ? "+" : ""}${rel}s simulate settle_series: ${outcome}  fixing=${JSON.stringify(have)}`);
        last = outcome;
        save();
      }
    }
    await sleep(15);
  }
  const ss = await fetch(`${GATEWAY}/api/indexer/settlements/XLM/${round.expiry}?include_test=1`).then((r) => r.json()).catch(() => null);
  round.settle_tx = ss?.tx_hash ?? ss?.settlement?.tx_hash ?? null;
  round.settled_by = ss?.settled_by ?? ss?.settlement?.settled_by ?? null;
  tx(`settled by the keeper (tx ${round.settle_tx ?? "see indexer"})`, round.settle_tx ?? undefined);
}
if (!(await settled())) {
  say(`waiting for expiry ${round.expiry_iso} (the keeper records fixings; this script does too)`);
  while (now() < round.expiry - 120) await sleep(20);
  const fix = async (label: string) => {
    try {
      const r = await guard.send<number>("record_fixing", { underlying: 0, expiry: BigInt(round.expiry) });
      if (r.hash) say(`record_fixing ${label} (+${r.result})  ${txUrl(r.hash)}`);
    } catch (e) {
      say(`record_fixing ${label}: ${String((e as Error).message).slice(0, 100)}`);
    }
  };
  await fix("before T");
  while (now() < round.expiry + 150) await sleep(15);
  for (let i = 0; i < 40 && !(await settled()); i++) {
    await fix(`T+${now() - round.expiry}s`);
    try {
      const r = await mk.send("settle_series", { series_id: round.legs[0].series });
      tx(`settled XLM ${round.expiry_iso} at ${Number(r.result.price) / 1e7}`, r.hash);
    } catch (e) {
      say(`not settled yet: ${String((e as Error).message).slice(0, 100)}`);
      await sleep(30);
    }
  }
}
const st = await market.read("settlement", { underlying: 0, expiry: BigInt(round.expiry) });
if (!st) throw new Error("settlement did not finalise; run the script again later");
round.settlement_price = Number(st.price) / 1e7;
save();

// ---------------------------------- 5. claim_to / redeem_long (W... per client)
for (const leg of round.legs) {
  if (leg.claim_tx) continue;
  const p = await market.read("position", { id: BigInt(leg.position) });
  const status = Array.isArray(p.status) ? p.status[0] : p.status;
  if (status === 2 || status === "Tokenized") {
    // option tokens: the custodian holds every client's LONG in one balance per series and
    // redeems each client's amount to that client's W... address (CAP-84, same muxed id in
    // the USDC transfer event as with claim_to)
    const instrument = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Put"), xdr.ScVal.scvU32(leg.series)]);
    const args = [Address.fromString(ACCOUNT).toScVal(), instrument, nativeToScVal(BigInt(p.size), { type: "i128" }), Address.fromString(leg.payout_to).toScVal()];
    const payout = scValToNative(await simulateRaw(d.market, "redeem_long", args, feePayer.publicKey())) as bigint;
    const r = await asCustodian({ contract: d.market, fn: "redeem_long", args });
    Object.assign(leg, { payout: Number(payout) / 1e7, claim_tx: r.hash, claim_fn: "redeem_long" });
    tx(`redeem_long(${Number(p.size) / 1e7} LONG, ${leg.payout_to.slice(0, 8)}…:${leg.client_id}) paid ${leg.payout} USDC to client ${leg.client_id}`, r.hash);
    continue;
  }
  if (status !== 0 && status !== "Open") {
    leg.claim_tx = null;
    leg.claim_note = "already claimed by plain claim (keeper grace period passed)";
    continue;
  }
  const inv: Invocation = { contract: d.market, fn: "claim_to", args: [nativeToScVal(BigInt(leg.position), { type: "u64" }), Address.fromString(leg.payout_to).toScVal()] };
  const r = await asCustodian(inv);
  const after = await market.read("position", { id: BigInt(leg.position) });
  leg.payout = Number(after.holder_payout) / 1e7;
  leg.claim_tx = r.hash;
  tx(`claim_to(${leg.position}, ${leg.payout_to.slice(0, 8)}…:${leg.client_id}) paid ${leg.payout} USDC to client ${leg.client_id}`, r.hash);
}
round.claimed = true;
save();
if (KEEPER_SETTLES && round.classic && !round.classic.claim_tx) {
  for (let i = 0; i < 40; i++) {
    const p = await fetch(`${GATEWAY}/api/indexer/positions/${round.classic.position}?include_test=1`).then((r) => r.json()).catch(() => null);
    const pos = p?.position ?? p;
    if (pos?.status === "claimed") {
      Object.assign(round.classic, { claim_tx: pos.claim_tx, holder_payout: pos.holder_payout, writer_payout: pos.writer_payout });
      tx(`keeper claimed classic position ${round.classic.position}: holder ${pos.holder_payout}, writer ${pos.writer_payout}`, pos.claim_tx);
      break;
    }
    await sleep(30);
  }
  if (!round.classic.claim_tx) say(`classic position ${round.classic.position} not claimed yet by the keeper`);
}

// ------------------------------------------------------------ 6. statement
await sleep(12);
const stmt = await fetch(`${GATEWAY}/api/indexer/custodians/${ACCOUNT}/payouts?include_test=1`).then((r) => r.json()).catch(() => null);
say("custodian statement (indexer /custodians/:address/payouts?include_test=1):");
say(JSON.stringify(stmt?.clients ?? "indexer not reachable", null, 1));
