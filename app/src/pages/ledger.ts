import { txUrl } from "../config.ts";
import { day, esc, num, signed, strike, usd, utcTime, type Asset } from "../format.ts";
import { MAKERS } from "../options.ts";
import { live } from "../store.ts";
import { $, link, segmented } from "../ui.ts";
import { cells } from "./home.ts";

const INSTRUMENT: Record<string, string> = {
  Put: "Put",
  CoveredCall: "Covered call",
  CallSpread: "Call spread",
  PutSpread: "Put spread",
};
type Filter = "all" | "open" | Asset;
let filter: Filter = "all";
let showAll = false;
const FIRST = 8;

const running = (f: { status: string; expiry: number }) =>
  f.status !== "claimed" && f.status !== "sold" && f.expiry * 1000 > Date.now();

/** The table lists every trade; the totals above it leave our own checks out. Says so, with the live count. */
function ownChecks() {
  const s = live.stats;
  const counted = s.fills + (s.self_registered_makers?.fills ?? 0) + (s.hosted_makers?.fills ?? 0);
  const ours = live.fills.length - counted;
  const who = s.fills_by
    ? `Of the ${s.fills} fills in the totals, ${s.fills_by.agent_demo} are our demo account's agent and ${s.fills_by.others} come from other accounts. `
    : "";
  return `<p class="note">${who}${ours > 0 ? `${ours} of the ${live.fills.length} trades listed are our own checks, left out of the totals.` : ""}</p>`;
}

function drawFills() {
  const rows = live.fills.filter((f) => filter === "all" || (filter === "open" ? running(f) : f.asset === filter));
  const cut = showAll ? rows : rows.slice(0, FIRST);
  const state = (f: (typeof rows)[number]) =>
    running(f) ? "Open" : f.status === "sold" ? "Sold back" : f.payout ? `Paid ${usd(f.payout)}` : "Expired";
  const line = (f: (typeof rows)[number]) =>
    `<tr><td><strong style="font-weight:600">${f.asset} ${INSTRUMENT[f.instrument] ?? f.instrument}</strong> ${f.strikes.map((k) => strike(f.asset, k)).join(" to ")}</td><td data-l="Size">${num(f.size)}</td><td data-l="Premium, USDC">${usd(f.premium)}</td><td data-l="Maker">${esc(f.maker)}</td><td data-l="Expiry">${day(f.expiry)}</td><td data-l="Result">${state(f)}</td><td data-l="Proof">${link(txUrl(f.tx), f.tx.slice(0, 6))}</td></tr>`;
  $("#fills").innerHTML =
    `<table class="stk"><thead><tr><th>Trade</th><th>Size</th><th>Premium, USDC</th><th>Maker</th><th>Expiry</th><th>Result</th><th>Proof</th></tr></thead><tbody>${cut.map(line).join("") || '<tr><td colspan="7">No trade here yet.</td></tr>'}</tbody></table>${cut.length < rows.length ? `<button class="btn ghost" id="all" style="margin-top:18px">Show all ${rows.length}</button>` : ""}${ownChecks()}`;
}

function drawCalibration() {
  const c = live.calibration;
  if (!c?.vol) return;
  const vol = c.vol.filter((v: any) => v.iv_settled && v.rv_settled);
  const max = Math.max(...vol.map((v: any) => Math.max(v.iv_settled, v.rv_settled)));
  const bar = (v: number, color: string, word: string) =>
    `<span><i style="width:${(v / max) * 72}%;background:var(--${color})"></i>${Math.round(v * 100)} % ${word}</span>`;
  $("#vb").innerHTML = vol
    .map(
      (v: any) =>
        `<li><div><strong style="font-weight:600">${v.asset}</strong><div class="sm mute">${v.tenor === "≤1d" ? "under 1 day" : v.tenor.replace("d", " days")}</div></div><div class="b">${bar(v.iv_settled, "ink", "charged")}${bar(v.rv_settled, "sun", "realised")}</div></li>`,
    )
    .join("");
  $("#mres").innerHTML =
    `<table><thead><tr><th>Maker</th><th>Fills</th><th>Options</th><th>Hedge</th><th>Total, USDC</th></tr></thead><tbody>${c.makers
      .map(
        (m: any) =>
          `<tr><td><strong style="font-weight:600">${esc(MAKERS.find((x) => x.id === m.maker)?.name ?? m.maker)}</strong></td><td>${m.fills}</td><td>${signed(m.options_pnl)}</td><td>${m.hedge_pnl === null ? "none" : signed(m.hedge_pnl)}</td><td><strong style="font-weight:600">${signed(m.total_pnl)}</strong></td></tr>`,
      )
      .join("")}</tbody></table>`;
}

function drawCustodian() {
  $("#cust").innerHTML =
    `<table><thead><tr><th>Client</th><th style="text-align:left">Paid to</th><th>Payouts</th><th>Total, USDC</th></tr></thead><tbody>${live.custodian
      .map(
        (c) =>
          `<tr><td><strong style="font-weight:600">${esc(c.client)}</strong></td><td style="text-align:left">${c.address.slice(0, 8)}…${c.address.slice(-4)}</td><td>${c.payouts}</td><td>${usd(c.total)}</td></tr>`,
      )
      .join("")}</tbody></table><p class="note">Demo account run by us, on short test expiries.</p>`;
}

export function mountLedger() {
  $("#fills").onclick = (e) => {
    if ((e.target as Element).id !== "all") return;
    showAll = true;
    drawFills();
  };
}

export function drawLedger() {
  const s = live.stats;
  const locked = Number(s.locked_collateral.XLM ?? 0) * live.spot.XLM + Number(s.locked_collateral.USDC ?? 0);
  $("#lstrip").innerHTML = cells([
    ["Fills", String(s.fills)],
    ["Premiums paid", `${usd(Number(s.premium_volume_usdc))} USDC`],
    ["Expiries settled", String(s.settled_expiries)],
    ["Collateral locked", `${usd(locked)} USDC`],
    ["Updated", utcTime(live.updatedAt)],
  ]);
  segmented(
    $("#lf"),
    [
      ["all", "All"],
      ["open", "Open"],
      ["XLM", "XLM"],
      ["BTC", "BTC"],
    ] as [Filter, string][],
    filter,
    (v) => ((filter = v), drawFills()),
  );
  drawFills();
  drawCalibration();
  drawCustodian();
}
