// Fund runway: how many days each account's balance lasts at its current
// burn, and whether that reaches the target date (end of February 2027: the
// judging period, and the last month-end expiry, 26 Feb, settling and paid out). Used by scripts/runway.ts and the gateway's /api/status.
//
// Burn, per account kind:
//   fee payers (XLM)   fees this account paid itself over the last 72 h (Horizon fee_charged)
//   maker vaults       realised option P&L over the last 7 days (premiums in, payouts out), when negative
//   agent accounts     the weekly premium caps of its active policies (worst case), / 7; a total budget counts
//                      as total / weeks left
//   Noether collateral free balance + equity of open hedges, change since a snapshot ≥ 20 h old (gateway database), else unmeasured
//   faucet treasury    what the faucet sent over the last 72 h (gateway database) / 3, per asset
//
// XLM fee payers are topped up automatically from friendbot (a throwaway
// account is funded, then merged into the target: no secret involved).
// The faucet treasury's USDC is refilled by a swap XLM -> USDC on the testnet
// DEX. Other testnet USDC can't be minted by a script (Circle faucet, captcha):
// those rows say exactly what to refill by hand.
import { Account, Address, Horizon, Keypair, Networks, Operation, scValToNative, TransactionBuilder } from "@stellar/stellar-sdk";

/** The date the services must run to. The keeper lists no expiry later than this minus 2 days (shared/src/grid.ts listUntil). */
export const TARGET_ISO = "2027-02-28T23:59:59Z";
export const TARGET = Date.parse(TARGET_ISO) / 1000;
export const HORIZON = process.env.HORIZON_URL ?? "https://horizon-testnet.stellar.org";
export const FRIENDBOT = process.env.FRIENDBOT_URL ?? "https://friendbot.stellar.org";
const XLM_RESERVE = 5; // base reserve + a few entries, never spendable

export interface AccountsFile {
  fee_payers: { id: string; address: string; role: string }[];
  noether?: { id: string; address: string; token: string; role: string };
  agent_accounts: { id: string; address: string; role: string }[];
  faucet_treasury?: { id: string; address: string; role: string };
  /** our makers that joined with join_as_maker (not in makers.json): their vaults are on the runway too */
  self_registered_makers?: { id: string; name: string; address: string }[];
  /** accounts we used to test hosted makers (DECISIONS E24): shown as ours, never counted as someone's */
  test_hosted_makers?: { id: string; address: string }[];
  /** accounts we buy with to check the live service: out of fills, volume and traders (rule in AGENTS.md) */
  test_takers?: { id: string; address: string }[];
}

export interface Observations {
  now: number; // unix seconds
  /** `oneOff72h`: fees of single transactions over ONE_OFF_FEE_XLM (WASM uploads, upgrades, manual code extensions),
   *  not projected forward; `unreadable`: Horizon could not be read (balance unknown, not missing) */
  feePayers: { id: string; address: string; role: string; xlm: number | null; fees72h: number; oneOff72h?: number; oneOffs?: number; unreadable?: string }[];
  makers: { id: string; name: string; address: string; vault: Record<string, number>; net7d: Record<string, number>; unreadable?: string }[];
  agentAccounts: { id: string; address: string; role: string; usdc: number | null; weeklyCap: number; spent7d: number; activePolicies: number; unreadable?: string }[];
  noether?: { address: string; balance: number | null; before?: { balance: number; at: number } };
  /** faucet treasury balances and what the faucet sent over the last 72 h */
  treasury?: { address: string; xlm: number | null; usdc: number | null; sent72h: { xlm: number; usdc: number }; capPerDay: { xlm: number; usdc: number }; xlmUnreadable?: string };
  /** last automatic top-up per address (gateway): a failed one means the account is short until a human acts */
  topUps?: Record<string, TopUpRecord>;
}

export interface TopUpRecord {
  at: string;
  id: string;
  ok: boolean;
  tx?: string;
  xlm?: number;
  error?: string;
}

/** A single fee above this is an operator's one-off (contract upload, upgrade, manual code extension), not daily burn. */
export const ONE_OFF_FEE_XLM = 1000;

export interface RunwayRow {
  account: string;
  id: string;
  kind: "fee_payer" | "maker_vault" | "agent_account" | "noether_collateral" | "faucet_treasury";
  asset: "XLM" | "USDC" | "Noether USDC";
  balance: number | null;
  burn_per_day: number;
  basis: string;
  days: number | null; // null = no burn: lasts indefinitely
  lasts_until: string | null;
  /** null = unknown (the balance could not be read) */
  reaches_target: boolean | null;
  action: string | null;
  /** ok: reaches the target · auto: short, refilled automatically (last top-up worked or none tried yet) ·
   *  short: needs a human · unknown: could not be read */
  state: "ok" | "auto" | "short" | "unknown";
}

export interface Runway {
  computed_at: string;
  target: string;
  days_to_target: number;
  /** true: every account reaches the target or refills itself · false: something needs a human · null: something is unknown */
  ok: boolean | null;
  rows: RunwayRow[];
  manual_refills: string[];
  unknown: string[];
}

const round = (x: number, dp = 2) => Math.round(x * 10 ** dp) / 10 ** dp;

/** Pure: observations → runway table. */
export function computeRunway(o: Observations, target = TARGET): Runway {
  const daysToTarget = Math.max(0, (target - o.now) / 86_400);
  const rows: RunwayRow[] = [];
  const row = (
    r: Omit<RunwayRow, "days" | "lasts_until" | "reaches_target" | "action" | "state">, usable: number | null, action: (short: boolean) => string | null,
    opts: { unreadable?: string; automatic?: boolean } = {},
  ) => {
    if (opts.unreadable) {
      rows.push({ ...r, balance: null, burn_per_day: round(r.burn_per_day, 4), basis: `unknown: ${opts.unreadable}`, days: null, lasts_until: null, reaches_target: null, action: null, state: "unknown" });
      return;
    }
    const days = r.burn_per_day > 0 && usable !== null ? Math.max(0, usable) / r.burn_per_day : null;
    const reaches = r.balance === null ? false : days === null || days >= daysToTarget;
    let act = action(!reaches);
    let state: RunwayRow["state"] = reaches ? "ok" : opts.automatic && r.balance !== null ? "auto" : "short";
    const last = o.topUps?.[r.account];
    if (state === "auto" && last && !last.ok) {
      state = "short";
      act = `automatic top-up failed at ${last.at} (${last.error ?? "error"}): top it up by hand`;
    }
    rows.push({
      ...r,
      balance: r.balance === null ? null : round(r.balance, 4),
      burn_per_day: round(r.burn_per_day, 4),
      days: days === null ? null : round(days, 1),
      lasts_until: days === null ? null : new Date((o.now + days * 86_400) * 1000).toISOString(),
      reaches_target: reaches,
      action: act,
      state,
    });
  };
  for (const f of o.feePayers) {
    const oneOff = f.oneOffs ? `; ${f.oneOffs} one-off transaction${f.oneOffs === 1 ? "" : "s"} over ${ONE_OFF_FEE_XLM} XLM (${round(f.oneOff72h ?? 0, 2)} XLM) not counted` : "";
    row(
      { account: f.address, id: f.id, kind: "fee_payer", asset: "XLM", balance: f.xlm, burn_per_day: f.fees72h / 3, basis: `fees it paid over 72 h (${round(f.fees72h, 4)} XLM${oneOff})` },
      f.xlm === null ? null : f.xlm - XLM_RESERVE,
      (short) => (f.xlm === null ? "account missing: fund it with friendbot" : short ? "automatic friendbot top-up (gateway, daily)" : null),
      { unreadable: f.unreadable, automatic: true },
    );
  }
  for (const m of o.makers) {
    if (m.unreadable) {
      row({ account: m.address, id: `${m.id} vault`, kind: "maker_vault", asset: "USDC", balance: null, burn_per_day: 0, basis: "" }, null, () => null, { unreadable: m.unreadable });
      continue;
    }
    for (const asset of ["USDC", "XLM"] as const) {
      const bal = m.vault[asset];
      if (bal === undefined) continue;
      const net = m.net7d[asset] ?? 0;
      row(
        {
          account: m.address, id: `${m.id} vault`, kind: "maker_vault", asset, balance: bal, burn_per_day: net < 0 ? -net / 7 : 0,
          basis: `realised option P&L over 7 days: ${net >= 0 ? "+" : ""}${round(net, 4)} ${asset}`,
        },
        bal,
        (short) => (short ? `deposit ${asset} into ${m.name}'s vault (maker_deposit, docs/MAKERS.md §4); testnet USDC from https://faucet.circle.com or the DEX (scripts/get-usdc.sh)` : null),
      );
    }
  }
  for (const a of o.agentAccounts) {
    row(
      {
        account: a.address, id: a.id, kind: "agent_account", asset: "USDC", balance: a.usdc, burn_per_day: a.weeklyCap / 7,
        basis: `weekly premium caps of ${a.activePolicies} active polic${a.activePolicies === 1 ? "y" : "ies"} (${round(a.weeklyCap, 4)} USDC/week; spent ${round(a.spent7d, 4)} in 7 days)`,
      },
      a.usdc,
      (short) => (short ? `send USDC to the smart account ${a.address} (Circle faucet https://faucet.circle.com, or a transfer from ombrelle-user1)` : null),
      { unreadable: a.unreadable ?? (a.usdc === null ? "USDC balance could not be read" : undefined) },
    );
  }
  if (o.noether) {
    const n = o.noether;
    const measured = n.before && n.balance !== null && o.now - n.before.at >= 20 * 3600;
    const burn = measured ? Math.max(0, (n.before!.balance - n.balance!) / ((o.now - n.before!.at) / 86_400)) : 0;
    row(
      {
        account: n.address, id: "noether collateral", kind: "noether_collateral", asset: "Noether USDC", balance: n.balance, burn_per_day: burn,
        basis: measured ? `balance change since ${new Date(n.before!.at * 1000).toISOString()}` : "not measured yet (needs a snapshot ≥ 20 h old)",
      },
      n.balance,
      (short) => (short ? "automatic claim from Noether's faucet (reference maker, when under 500)" : null),
      { automatic: true, unreadable: n.balance === null ? "Noether USDC balance could not be read" : undefined },
    );
  }
  if (o.treasury) {
    const t = o.treasury;
    for (const asset of ["XLM", "USDC"] as const) {
      const bal = asset === "XLM" ? t.xlm : t.usdc;
      const sent = asset === "XLM" ? t.sent72h.xlm : t.sent72h.usdc;
      const cap = asset === "XLM" ? t.capPerDay.xlm : t.capPerDay.usdc;
      row(
        {
          account: t.address, id: "faucet treasury", kind: "faucet_treasury", asset, balance: bal, burn_per_day: sent / 3,
          basis: `faucet sent ${round(sent, 2)} ${asset} over 72 h (daily cap ${cap} ${asset})`,
        },
        bal === null ? null : asset === "XLM" ? bal - XLM_RESERVE : bal,
        (short) => (bal === null ? "treasury account missing: fund it with friendbot" : short ? (asset === "XLM" ? "automatic friendbot top-up (gateway)" : "automatic swap XLM -> USDC on the testnet DEX (gateway)") : null),
        { automatic: true, unreadable: asset === "USDC" ? (bal === null ? "treasury USDC balance could not be read" : undefined) : t.xlmUnreadable },
      );
    }
  }
  const manual = rows.filter((r) => r.state === "short").map((r) => `${r.id} (${r.account}): ${r.action}`);
  const unknown = rows.filter((r) => r.state === "unknown").map((r) => `${r.id} ${r.asset} (${r.account}): ${r.basis}`);
  return {
    computed_at: new Date(o.now * 1000).toISOString(),
    target: TARGET_ISO,
    days_to_target: round(daysToTarget, 1),
    ok: manual.length ? false : unknown.length ? null : true,
    rows,
    manual_refills: manual,
    unknown,
  };
}

// ------------------------------------------------------------------ I/O

const getJson = async (url: string, headers: Record<string, string> = {}) => {
  const r = await fetch(url, { headers: { "user-agent": "ombrelle-runway", ...headers }, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`${url.split("?")[0]} → ${r.status}`);
  return r.json() as Promise<any>;
};

/** XLM balance (null if the account doesn't exist) and the fees it paid itself since `since`. */
export async function feePayerObservation(address: string, now: number, horizon = HORIZON, opts: { excludeOneOffs?: boolean } = {}) {
  const r = await fetch(`${horizon}/accounts/${address}`, { signal: AbortSignal.timeout(15_000) });
  if (r.status === 404) return { xlm: null, fees72h: 0, oneOff72h: 0, oneOffs: 0 };
  if (!r.ok) throw new Error(`horizon ${r.status}`);
  const acct: any = await r.json();
  const xlm = Number(acct.balances.find((b: any) => b.asset_type === "native")?.balance ?? 0);
  let fees = 0;
  let oneOff = 0;
  let oneOffs = 0;
  let url: string | null = `${horizon}/accounts/${address}/transactions?order=desc&limit=200`;
  const since = now - 72 * 3600;
  for (let page = 0; url && page < 10; page++) {
    const j: any = await getJson(url);
    const recs: any[] = j._embedded?.records ?? [];
    let older = false;
    for (const t of recs) {
      if (Date.parse(t.created_at) / 1000 < since) {
        older = true;
        break;
      }
      if ((t.fee_account ?? t.source_account) !== address) continue;
      const fee = Number(t.fee_charged) / 1e7;
      if (opts.excludeOneOffs && fee > ONE_OFF_FEE_XLM) (oneOff += fee), oneOffs++;
      else fees += fee;
    }
    url = older || recs.length < 200 ? null : j._links?.next?.href ?? null;
  }
  return { xlm, fees72h: fees, oneOff72h: oneOff, oneOffs };
}

/** Realised option P&L per maker over 7 days, from the indexer's positions. */
export function makerNet7d(positions: any[], maker: string, now: number): Record<string, number> {
  const since = now - 7 * 86_400;
  const net: Record<string, number> = {};
  const add = (asset: string, v: number) => (net[asset] = (net[asset] ?? 0) + v);
  for (const p of positions) {
    const opened = Date.parse(p.opened_at) / 1000;
    if (opened >= since) add("USDC", p.writer === maker ? Number(p.premium) : -Number(p.premium)); // premium received as writer, paid as holder
    if (p.status === "claimed" && p.claimed_at && Date.parse(p.claimed_at) / 1000 >= since) {
      // the holder's payout comes out of the writer's collateral (in the collateral token)
      const pay = Number(p.holder_payout ?? 0);
      if (p.writer === maker) add(p.payout_token, -pay);
      if (p.holder === maker) add(p.payout_token, pay);
    }
  }
  return net;
}

export type BalanceReader = (token: string, holder: string) => Promise<number | null>;

/** Token balance through the SAC `balance` function (works for G... and C... holders). */
export function sacBalanceReader(simulate: (contract: string, fn: string, args: any[], source: string) => Promise<any>, source: string): BalanceReader {
  return async (token, holder) => {
    try {
      const v = scValToNative(await simulate(token, "balance", [new Address(holder).toScVal()], source));
      return Number(BigInt(v)) / 1e7;
    } catch {
      return null;
    }
  };
}

export interface GatherDeps {
  accounts: AccountsFile;
  usdc: string;
  xlm: string;
  indexerUrl: string;
  agentUrl?: string;
  agentHeaders?: Record<string, string>;
  makers: { id: string; name: string; address: string }[];
  balance: BalanceReader;
  noetherBefore?: { balance: number; at: number };
  /** faucet: what it sent over 72 h and its daily caps (from the gateway) */
  faucet?: { sent72h: { xlm: number; usdc: number }; capPerDay: { xlm: number; usdc: number } };
  now?: number;
}

export async function gatherRunway(d: GatherDeps): Promise<Observations> {
  const now = d.now ?? Math.floor(Date.now() / 1000);
  // the keeper's large fees are its planned code/instance rent steps (recurring): only other accounts drop one-offs
  const feePayers = await Promise.all(
    d.accounts.fee_payers.map(async (f) => {
      try {
        return { ...f, ...(await feePayerObservation(f.address, now, HORIZON, { excludeOneOffs: f.id !== "keeper" })) };
      } catch (e) {
        return { ...f, xlm: null, fees72h: 0, unreadable: `Horizon: ${String((e as Error)?.message ?? e).slice(0, 80)}` };
      }
    }),
  );
  const tokenName = (t: string) => (t === d.usdc ? "USDC" : t === d.xlm ? "XLM" : t);
  const makers = await Promise.all(
    d.makers.map(async (m) => {
      const info: any = await getJson(`${d.indexerUrl}/makers/${m.address}`).catch(() => null);
      const pos: any = await getJson(`${d.indexerUrl}/positions?account=${m.address}&include_test=1&limit=1000`).catch(() => null);
      if (!info || !pos) return { ...m, vault: {}, net7d: {}, unreadable: "indexer unreachable" };
      const vault: Record<string, number> = {};
      for (const v of info.vault ?? []) vault[v.token] = Number(v.balance);
      const net = makerNet7d(pos.positions ?? [], m.address, now);
      return { ...m, vault, net7d: Object.fromEntries(Object.entries(net).map(([k, v]) => [tokenName(k), v])) };
    }),
  );
  let policies: any[] | null = [];
  if (d.agentUrl) policies = (await getJson(`${d.agentUrl}/policies`, d.agentHeaders).catch(() => null))?.policies ?? null;
  const agentAccounts = await Promise.all(
    d.accounts.agent_accounts.map(async (a) => {
      if (policies === null) return { ...a, usdc: await d.balance(d.usdc, a.address), weeklyCap: 0, spent7d: 0, activePolicies: 0, unreadable: "agent unreachable (weekly caps unknown)" };
      const active = policies.filter((p) => p.account === a.address && p.status === "active");
      let spent = 0;
      for (const p of active) {
        const dec: any = await getJson(`${d.agentUrl}/policies/${p.id}/decisions?limit=5000`, d.agentHeaders).catch(() => ({ decisions: [] }));
        for (const x of dec.decisions ?? []) if (x.kind === "fill" && x.ts >= now - 7 * 86_400 && x.leg?.side === "buy") spent += Number(x.chosen?.premium ?? 0);
      }
      // a fixed floor's budget is a total for its whole life: spread over the weeks it has left (DECISIONS E19)
      const weekly = (p: any) => (p.budget_kind === "total" && p.max_premium_total != null ? Number(p.max_premium_total) / Math.max(1, (Number(p.end) - now) / (7 * 86_400)) : Number(p.max_premium_per_week));
      return { ...a, usdc: await d.balance(d.usdc, a.address), weeklyCap: active.reduce((s, p) => s + weekly(p), 0), spent7d: spent, activePolicies: active.length };
    }),
  );
  const noether = d.accounts.noether ? { address: d.accounts.noether.address, balance: await d.balance(d.accounts.noether.token, d.accounts.noether.address), before: d.noetherBefore } : undefined;
  const t = d.accounts.faucet_treasury;
  const treasury = t && d.faucet
    ? await feePayerObservation(t.address, now).then(
        async (x) => ({ address: t.address, xlm: x.xlm, usdc: await d.balance(d.usdc, t.address), ...d.faucet! }),
        async (e) => ({ address: t.address, xlm: null, usdc: await d.balance(d.usdc, t.address), ...d.faucet!, xlmUnreadable: `Horizon: ${String(e?.message ?? e).slice(0, 80)}` }),
      )
    : undefined;
  return { now, feePayers, makers, agentAccounts, noether, treasury };
}

/**
 * Top an existing G... account up with ~10 000 testnet XLM: friendbot funds a
 * throwaway account, which is merged into the target. Needs no secret.
 */
export async function friendbotTopUp(target: string, horizon = HORIZON, friendbot = FRIENDBOT): Promise<{ hash: string; amount_xlm: number }> {
  if (!target.startsWith("G")) throw new Error("friendbot top-up works for G... accounts only");
  const tmp = Keypair.random();
  const fb = await fetch(`${friendbot}/?addr=${tmp.publicKey()}`, { signal: AbortSignal.timeout(60_000) });
  if (!fb.ok) throw new Error(`friendbot ${fb.status}`);
  const server = new Horizon.Server(horizon);
  const acct = await server.loadAccount(tmp.publicKey());
  const amount = Number(acct.balances.find((b: any) => b.asset_type === "native")?.balance ?? 0);
  const tx = new TransactionBuilder(new Account(tmp.publicKey(), acct.sequence), { fee: "1000", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.accountMerge({ destination: target }))
    .setTimeout(60)
    .build();
  tx.sign(tmp);
  const r = await server.submitTransaction(tx);
  return { hash: r.hash, amount_xlm: amount };
}

/** XLM accounts to top up with friendbot: fee payers below the target date or under 1000 XLM; the faucet treasury under 3000 XLM. */
export const needsTopUp = (r: Runway) =>
  r.rows.filter(
    (x) => x.asset === "XLM" && x.balance !== null &&
      ((x.kind === "fee_payer" && (!x.reaches_target || x.balance < 1000)) || (x.kind === "faucet_treasury" && (!x.reaches_target || x.balance < 3000))),
  );

/** The faucet treasury's USDC row when it needs a DEX swap: short of the target or under 3000 USDC. */
export const needsUsdcSwap = (r: Runway) => r.rows.find((x) => x.kind === "faucet_treasury" && x.asset === "USDC" && x.balance !== null && (!x.reaches_target || x.balance < 3000)) ?? null;


/** The faucet's daily cap is 20,000 USDC: under this it may be empty within half a day. */
export const TREASURY_ALERT_USDC = 10_000;
/** What to do when the treasury runs low; null above the threshold. `xlm` null = could not be read. */
export function treasuryAlert(t: { address: string; usdc: number; xlm: number | null }): string | null {
  if (t.usdc >= TREASURY_ALERT_USDC) return null;
  const spend = t.xlm === null ? 0 : Math.min(5000, Math.floor(t.xlm) - 1000); // 1000 XLM stay for the faucet
  const faucet = `send it Circle testnet USDC from https://faucet.circle.com (address ${t.address})`;
  return `faucet treasury holds ${Math.floor(t.usdc)} USDC, under ${TREASURY_ALERT_USDC}: the faucet stops at 0, and hosted makers' working capital is already paused. ` +
    (spend >= 500
      ? `Buy USDC with its XLM: bash scripts/get-usdc.sh ombrelle-treasury ${spend}. If the testnet DEX refuses, ${faucet}`
      : `Its XLM (${t.xlm === null ? "not read" : Math.floor(t.xlm)}) is too low to buy more, and friendbot refills it within 6 h: until then, ${faucet}`);
}

/**
 * The keeper pays contract rent (DECISIONS E12), and testnet rent moves every day,
 * so its friendbot top-ups are sized from live numbers, not a fixed amount:
 *   burn/day = rent/day from the keeper's lifetime pass (simulated at today's price)
 *            + the fees it actually paid over 72 h / 3 (listings, fixings, settlements, migrations;
 *              it also counts the rent steps already paid, so the estimate errs on the high side)
 *   target   = targetDays of burn + the next rent step (paid in one transaction)
 * Runs: enough friendbot runs (~10 000 XLM each) to reach the target, at most maxRuns per pass.
 * Alert when the runway (balance / burn) is under alertDays.
 */
export interface KeeperFundingInput {
  balance: number;
  rentPerDay: number;
  fees72h: number;
  nextStepXlm: number;
  targetDays?: number;
  alertDays?: number;
  runXlm?: number;
  maxRuns?: number;
}
export interface KeeperFunding {
  balance_xlm: number;
  burn_per_day_xlm: number;
  runway_days: number | null;
  target_xlm: number;
  runs: number;
  alert: string | null;
}
export function keeperFunding(i: KeeperFundingInput): KeeperFunding {
  const targetDays = i.targetDays ?? 7, alertDays = i.alertDays ?? 5, runXlm = i.runXlm ?? 10_000, maxRuns = i.maxRuns ?? 4;
  const burn = Math.max(0, i.rentPerDay) + Math.max(0, i.fees72h) / 3;
  const target = burn * targetDays + Math.max(0, i.nextStepXlm);
  const runway = burn > 0 ? i.balance / burn : null;
  const runs = Math.min(maxRuns, Math.max(0, Math.ceil((target - i.balance) / runXlm)));
  const r1 = (x: number) => Math.round(x * 10) / 10;
  return {
    balance_xlm: r1(i.balance), burn_per_day_xlm: r1(burn), runway_days: runway === null ? null : r1(runway), target_xlm: r1(target), runs,
    alert: runway !== null && runway < alertDays ? `keeper runway ${r1(runway)} days < ${alertDays} (balance ${r1(i.balance)} XLM, burn ${r1(burn)} XLM/day)` : null,
  };
}
