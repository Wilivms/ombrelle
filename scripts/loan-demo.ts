// The loan guard, end to end on testnet, at real prices (docs/loan-guard.md). Every step is a transaction anyone can open.
//
//   node scripts/loan-demo.ts open <name> <xlm> <health> [days=7|0] [--hosted]   a smart account posts XLM, borrows USDC until its
//                            loan is at <health>, buys the put that covers it and signs the guard (days 0: a loan with no cover)
//   node scripts/loan-demo.ts watch [name...]     runs the agent's own code (agent/src/loans.ts) on these loans, once a minute
//   node scripts/loan-demo.ts liquidate <name>    opens a liquidation on Blend if the loan can be liquidated, and buys it once it pays
//   node scripts/loan-demo.ts attack <name>       what a stolen agent key would try: every one must be refused
//
// The loans start a hair above their liquidation price, so that an ordinary move of XLM decides, not an invented one.
// The owner is an ed25519 key standing in for a passkey. --hosted signs the rule for the hosted agent's key.
import { Address, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contractExists, loadDeployment, loadEnv, ROOT, rpcServer, signer, txUrl } from "../shared/src/chain.ts";
import { printAccountToAdd } from "./lib/our-accounts.ts";
import { fillInvocation, type RfqResponse } from "../shared/src/rfq.ts";
import { liveAggregator } from "../shared/src/makers.ts";
import { simulateRaw } from "../shared/src/quote.ts";
import {
  authContexts, BLEND_REQUEST, blendSubmit, entryAddress, guardRuleArgs, type Invocation, prepareAuth, SAK, signSmartAccountEntries, SimulationError, sorobanDataFor, submitDirect, toEntry,
} from "../shared/src/smartaccount.ts";
import { GUARD, guardPut, health, liquidationPrice } from "../shared/src/loanguard.ts";
import { LiveLoanChain } from "../agent/src/loanchain.ts";
import { fileGuards, LoanGuards } from "../agent/src/loans.ts";

loadEnv();
process.env.MAKER_URLS ??= "reference=https://guided-unified-pigeon.eur-1.aiven.app,mistral=https://briefly-hot-seahorse.eur-1.aiven.app,sirocco=https://ultimately-capital-pig.eur-1.aiven.app";
const d = loadDeployment();
const OUT = join(ROOT, "deployments", "testnet-loan-demo.json");
const rec: any = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : { loans: {} };
/** Two of these can run at once, on different loans: only what this one changed is written. */
const touched = new Set<string>();
const save = () => {
  const now = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : { loans: {} };
  for (const n of touched) now.loans[n] = rec.loans[n];
  if (rec.attack) now.attack = rec.attack;
  writeFileSync(OUT, JSON.stringify(now, null, 2) + "\n");
};
const S = 1e7;
const units = (x: number) => BigInt(Math.floor(x * S));
const key = (id: string) => {
  if (spawnSync("stellar", ["keys", "address", id]).status !== 0) spawnSync("stellar", ["keys", "generate", id, "--network", "testnet", "--fund"]);
  return signer(id);
};
const owner = key("loan-owner");
const agent = key("loan-agent");
const lender = key("loan-deployer");
const hosted = JSON.parse(readFileSync(join(ROOT, "deployments", "testnet-agent.json"), "utf8")).agent_signer as string;
const gateway = process.env.GATEWAY_URL ?? "https://merry-measured-bulldog.eur-1.aiven.app";
const indexer = process.env.INDEXER_URL ?? "https://epic-great-mackerel.eur-1.aiven.app";
const rfq = liveAggregator(d.market, d.admin);
const chain = new LiveLoanChain(d, agent, (r) => rfq.request(r));
const addr = (a: string) => new Address(a).toScVal();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The owner signs under its own rule (0) for every call this one makes the account authorise. */
async function asOwner(account: string, inv: Invocation) {
  const { auth, latest } = await prepareAuth(inv, owner.publicKey());
  const entry = auth.map(toEntry).find((a) => entryAddress(a) === account)!;
  const r = await submitDirect(inv, await signSmartAccountEntries(auth, account, [owner], authContexts(entry).map(() => 0), latest + 60), owner);
  if (r.status !== "SUCCESS") throw new Error(`failed ${txUrl(r.hash)}`);
  return { hash: r.hash, value: (r.result as any).returnValue ? scValToNative((r.result as any).returnValue) : null };
}
/** A classic account calls a contract for itself. */
const send = async (kp: typeof lender, inv: Invocation) => {
  const r = await submitDirect(inv, (await prepareAuth(inv, kp.publicKey())).auth.map(toEntry), kp);
  if (r.status !== "SUCCESS") throw new Error(`failed ${txUrl(r.hash)}`);
  return r.hash;
};
const transfer = (token: string, from: string, to: string, amount: bigint): Invocation => ({ contract: token, fn: "transfer", args: [addr(from), addr(to), nativeToScVal(amount, { type: "i128" })] });

async function open(name: string, xlm: number, h: number, days: number, forHosted: boolean) {
  touched.add(name);
  const l: any = (rec.loans[name] ??= { txs: {} });
  const step = async (k: string, f: () => Promise<string>) => {
    if (l.txs[k]) return;
    l.txs[k] = await f();
    save();
    console.log(name, k, txUrl(l.txs[k]));
  };
  if (!l.account) {
    const signers = JSON.stringify([{ External: [SAK.ed25519Verifier, Buffer.from(owner.rawPublicKey()).toString("hex")] }]);
    const r = spawnSync("stellar", ["contract", "deploy", "--network", "testnet", "--source", "loan-owner", "--wasm-hash", SAK.accountWasmHash, "--", "--signers", signers, "--policies", "{}"], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
    l.account = r.stdout.trim().split("\n").at(-1);
    save();
  }
  const A: string = l.account;
  printAccountToAdd(A, `loan guard demo (${name})`);
  for (let i = 0; i < 20 && !(await contractExists(A)); i++) await sleep(1000);
  await step("fund_xlm", () => send(owner, transfer(d.xlm, owner.publicKey(), A, units(xlm))));
  const price = await chain.poolPrice();
  if (days) await step("fund_usdc", () => send(lender, transfer(d.usdc, lender.publicKey(), A, units(xlm * price * 0.3)))); // pays the put, on top of what is borrowed
  await step("borrow", async () => {
    const usd = (await chain.poolPrice()) * xlm * 0.75 * 0.95;
    const usdcPrice = Number(scValToNative(await simulateRaw(d.loan_oracle, "lastprice", [xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Stellar"), addr(d.usdc)])], d.admin)).price) / 1e14;
    const r = await asOwner(A, blendSubmit(d.loan_pool, A, [
      { type: BLEND_REQUEST.supplyCollateral, address: d.xlm, amount: units(xlm) },
      { type: BLEND_REQUEST.borrow, address: d.usdc, amount: units(usd / usdcPrice / h) },
    ]));
    return r.hash;
  });
  const loan = (await chain.loan(A))!;
  Object.assign(l, { posted_xlm: xlm, borrowed_usdc: +loan.debts[0].amount.toFixed(4), health_at_start: +health(loan, loan.price).toFixed(4), price_at_start: loan.price, liquidation_price: liquidationPrice(loan) });
  save();
  if (!days) return;

  await step("buy_put", async () => {
    const now = Date.now() / 1000;
    const { series } = await (await fetch(`${indexer}/series?asset=XLM&status=live&limit=1000`)).json() as any;
    const puts = series.filter((s: any) => s.kind === "put").map((s: any) => ({ id: s.id, strike: Number(s.strike), expiry: s.expiry }));
    const dates = [...new Set<number>(puts.map((p: any) => p.expiry))].filter((x) => x > now + 3600).sort((a, b) => Math.abs(a - now - days * 86_400) - Math.abs(b - now - days * 86_400));
    const at = liquidationPrice(loan)!;
    for (const date of dates) {
      // the makers price each strike that would do; the cheapest cover wins
      const chainOf = puts.filter((p: any) => p.expiry === date && p.strike >= at * (1 + GUARD.strikeOver)).sort((a: any, b: any) => a.strike - b.strike).slice(0, 4);
      const prices = new Map<number, number>();
      for (const p of chainOf) {
        const q = await rfq.request({ instrument: { type: "Put", legs: [p.id] }, side: "buy", size: String(Math.ceil((GUARD.size * loan.debt) / p.strike)), taker: A });
        if (q.winner) prices.set(p.id, Number(q.winner.premium) / Math.ceil((GUARD.size * loan.debt) / p.strike));
      }
      const best = guardPut(chainOf as { id: number; strike: number; expiry: number }[], loan, (p) => prices.get(p.id) ?? null);
      if (!best) continue;
      const q = (await rfq.request({ instrument: { type: "Put", legs: [best.put.id] }, side: "buy", size: String(best.size), taker: A })).winner!;
      Object.assign(l, { series: best.put.id, strike: best.put.strike, expiry: best.put.expiry, put_xlm: best.size, premium: Number(q.premium), maker: q.makerName });
      return (await asOwner(A, fillInvocation(d.market, A, q as RfqResponse))).hash;
    }
    throw new Error("no put covers this loan");
  });
  await step("sign_guard", async () => {
    const latest = (await rpcServer().getLatestLedger()).sequence;
    const until = latest + Math.ceil((l.expiry + 3 * 86_400 - Date.now() / 1000) / 5);
    const r = await asOwner(A, { contract: A, fn: "add_context_rule", args: guardRuleArgs(d.policy_loan_guard, forHosted ? hosted : agent.publicKey(), until, {
      market: d.market, oracle: d.oracle_guard, pool: d.loan_pool, usdc: d.usdc, series: l.series, strike: BigInt(Math.round(l.strike * S)), expiry: l.expiry, maxSize: units(l.put_xlm),
      triggerPrice: units(l.liquidation_price * GUARD.signedTrigger), minIntrinsicBps: GUARD.minIntrinsicBps,
    }) });
    l.rule = Number(r.value.id);
    return r.hash;
  });
  if (forHosted) {
    const r = await fetch(`${gateway}/api/agent/guards`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account: A, rule: l.rule }) });
    console.log("hosted agent:", r.status, (await r.text()).slice(0, 300));
  }
}

async function watch(names: string[]) {
  const guards = await LoanGuards.open(chain, fileGuards(join(ROOT, "agent", "data", "loan-demo-guards.json")));
  for (const n of names) touched.add(n);
  for (const n of names) await guards.add(rec.loans[n].account, rec.loans[n].rule);
  for (;;) {
    await guards.pass();
    for (const g of guards.list()) {
      const n = Object.keys(rec.loans).find((k) => rec.loans[k].account === g.account)!;
      console.log(new Date().toISOString().slice(11, 19), n, g.status, "price", g.price?.toFixed(6), "health", g.health?.toFixed(4), "owed", g.owed?.toFixed(3), "-", g.saying);
      rec.loans[n].guard = { status: g.status, sold: g.sold, earned: g.earned, repaid: g.repaid, health: g.health, events: g.events };
    }
    save();
    if (!guards.active().length || process.argv.includes("--once")) return;
    await sleep(60_000);
  }
}

/** What any liquidator does on Blend: open the auction, wait for the lot to be worth more than the debt, buy it. */
async function liquidate(name: string) {
  touched.add(name);
  const l = rec.loans[name];
  const A: string = l.account;
  const me = lender.publicKey();
  for (;;) {
    const loan = await chain.loan(A);
    if (!loan) return console.log(name, "has no loan any more");
    const h = health(loan, loan.price);
    console.log(new Date().toISOString().slice(11, 19), name, "price", loan.price.toFixed(6), "health", h.toFixed(4), loan.liquidating ? "auction open" : "");
    if (!loan.liquidating && h < 1) {
      for (let pct = 100; pct >= 5; pct -= 5) {
        const inv: Invocation = { contract: d.loan_pool, fn: "new_auction", args: [nativeToScVal(0, { type: "u32" }), addr(A), xdr.ScVal.scvVec([addr(d.usdc)]), xdr.ScVal.scvVec([addr(d.xlm)]), nativeToScVal(pct, { type: "u32" })] };
        try {
          l.txs.liquidation_opened = await send(lender, inv);
          l.liquidation = { percent: pct, price: loan.price, health: +h.toFixed(4), at: Math.floor(Date.now() / 1000) };
          save();
          console.log(name, `liquidation of ${pct} % opened`, txUrl(l.txs.liquidation_opened));
          break;
        } catch (e) {
          if (!(e instanceof SimulationError)) throw e; // too large or too small a share for Blend: try the next one
        }
      }
      if (process.argv.includes("--open-only") && l.txs.liquidation_opened) return;
    } else if (loan.liquidating && l.liquidation) {
      const a = scValToNative(await simulateRaw(d.loan_pool, "get_auction", [nativeToScVal(0, { type: "u32" }), addr(A)], d.admin));
      const block = (await rpcServer().getLatestLedger()).sequence - Number(a.block);
      const r = scValToNative(await simulateRaw(d.loan_pool, "get_reserve", [addr(d.xlm)], d.admin));
      const lot = (Number(a.lot[d.xlm]) * Number(r.data.b_rate)) / 1e19, bid = Number(a.bid[d.usdc]) / S;
      const got = lot * Math.min(1, block / 200) * loan.price;
      console.log(`  block ${block}: ${got.toFixed(2)} USD of XLM for ${bid.toFixed(2)} USDC of debt`);
      if (got > bid * 1.03 || block >= 200) {
        // the buyer takes the debt over with the collateral, and repays it in the same call
        l.txs.liquidated = await send(lender, blendSubmit(d.loan_pool, me, [
          { type: BLEND_REQUEST.fillLiquidation, address: A, amount: 100n }, { type: BLEND_REQUEST.repay, address: d.usdc, amount: units(bid * 1.02) },
          { type: BLEND_REQUEST.withdrawCollateral, address: d.xlm, amount: units(lot * 2) },
        ]));
        const after = await chain.loan(A);
        Object.assign(l.liquidation, { xlm_lost: +(loan.xlm - (after?.xlm ?? 0)).toFixed(4), debt_cleared: +(loan.debts[0].amount - (after?.debts[0].amount ?? 0)).toFixed(4) });
        l.liquidation.cost_usdc = +(l.liquidation.xlm_lost * loan.price - l.liquidation.debt_cleared).toFixed(4);
        save();
        return console.log(name, "liquidated", l.liquidation, txUrl(l.txs.liquidated));
      }
      await sleep(20_000);
      continue;
    }
    await sleep(30_000);
  }
}

/** The agent's key in a thief's hands: each call is signed with it under the guard's rule, and must be refused. */
async function attack(name: string) {
  const { account: A, rule } = rec.loans[name];
  const me = agent.publicKey();
  const ONE = 10_000_000n;
  const { borrow, withdrawCollateral, repay } = BLEND_REQUEST;
  const submit = (to: string, type: number, address: string): Invocation => {
    const inv = blendSubmit(d.loan_pool, A, [{ type, address, amount: ONE }]);
    inv.args[2] = addr(to);
    return inv;
  };
  const latest = (await rpcServer().getLatestLedger()).sequence;
  const free = guardRuleArgs(d.policy_loan_guard, me, latest + 1000, { market: d.market, oracle: d.oracle_guard, pool: d.loan_pool, usdc: d.usdc, series: 1, strike: 1n, expiry: 4_000_000_000, maxSize: 1n, triggerPrice: 1n, minIntrinsicBps: 0 });
  const spare = await rfq.request({ instrument: { type: "Put", legs: [rec.loans[name].series] }, side: "buy", size: "10", taker: A });
  const tries: [string, Invocation][] = [
    ["take the collateral out", submit(me, withdrawCollateral, d.xlm)],
    ["take it out to the account itself", submit(A, withdrawCollateral, d.xlm)],
    ["borrow more", submit(A, borrow, d.usdc)],
    ["send the account's USDC elsewhere", transfer(d.usdc, A, lender.publicKey(), ONE)] /* (an address that can hold USDC) */,
    ["repay with the user's own USDC", submit(A, repay, d.usdc)],
    ["buy an option with the user's money", fillInvocation(d.market, A, spare.winner!)],
    ["give itself another right", { contract: A, fn: "add_context_rule", args: free }],
  ];
  const out: { tried: string; refused: boolean; error: string }[] = [];
  for (const [tried, inv] of tries) {
    const { auth } = await prepareAuth(inv, me);
    const entry = auth.map(toEntry).find((a) => entryAddress(a) === A)!;
    const signed = await signSmartAccountEntries(auth, A, [agent], authContexts(entry).map(() => rule), latest + 60);
    let error = "";
    try {
      await sorobanDataFor(inv, signed, me); // simulated with the real signature: nothing is sent, even if it passed
    } catch (e) {
      if (!(e instanceof SimulationError)) throw e;
      const mine = e.errors.find((x) => x.contract === d.policy_loan_guard);
      error = mine ? `loan_guard #${mine.code}` : e.message.slice(0, 160);
    }
    out.push({ tried, refused: error !== "", error });
    console.log(error ? "refused " : "PASSED  ", tried, "-", error);
  }
  // one of them sent for good, without the simulation that would have stopped it: Stellar records the refusal.
  // It needs the footprint of a call that went through: the same repayment, made earlier with the put's money.
  let onChain = rec.attack?.on === A ? rec.attack.on_chain : undefined;
  const paid = rec.loans[name].guard?.events.find((e: any) => e.kind === "repaid")?.tx;
  if (!onChain && paid) {
    const inv = submit(A, repay, d.usdc);
    const { auth, latest: at } = await prepareAuth(inv, me);
    const entry = auth.map(toEntry).find((a) => entryAddress(a) === A)!;
    const signed = await signSmartAccountEntries(auth, A, [agent], authContexts(entry).map(() => rule), at + 60);
    const old: any = await rpcServer().getTransaction(paid);
    const data = old.envelopeXdr.v1.tx.ext.sorobanData as xdr.SorobanTransactionData;
    const c: any = (signed[0] as any).credentials;
    const nonce = (c.address ?? c.addressV2).nonce;
    for (const k of (data as any).resources.footprint.readWrite) if (k.contractData?.key?.type === "scvLedgerKeyNonce") k.contractData.key.nonceKey.nonce = nonce;
    const r = await submitDirect(inv, signed, agent, { skipSimulation: data });
    onChain = { tried: "repay with the user's own USDC", tx: r.hash, status: r.status };
    console.log("sent anyway:", r.status, txUrl(r.hash));
  }
  rec.attack = { on: A, rule, at: new Date().toISOString(), tries: out, on_chain: onChain };
  save();
  if (out.some((x) => !x.refused)) throw new Error("the guard let something through");
}

const [, , cmd, ...args] = process.argv;
const plain = args.filter((a) => !a.startsWith("--"));
if (cmd === "open") await open(plain[0], Number(plain[1]), Number(plain[2]), Number(plain[3] ?? 7), args.includes("--hosted"));
else if (cmd === "watch") await watch(plain);
else if (cmd === "liquidate") await liquidate(plain[0]);
else if (cmd === "attack") await attack(plain[0]);
else throw new Error("open | watch | liquidate | attack");
