/** "Cover a loan" on the Protect page: read a Blend loan (mainnet) or type one, and prepare the put that keeps it safe (testnet). */
import { StrKey } from "@stellar/stellar-sdk";
import { num, price, shortDay, strike, usd } from "../format.ts";
import { coverPut, liquidationPrice, typedLoan, type Loan } from "../loan.ts";
import { expiries, readSize } from "../options.ts";
import { go } from "../router.ts";
import { live } from "../store.ts";
import { $, paint, tell } from "../ui.ts";
import { openTicket } from "./trade.ts";

const DAY = 86_400;
const typed = { xlm: "10000", usdc: "600" };
let found: Loan | null = null; // read on mainnet; replaced by what is typed
let days = 14;
let state: { reading?: boolean; error?: string } = {};

const loan = (): Loan | null => {
  if (found) return found;
  const [xlm, usdc] = [readSize(typed.xlm), readSize(typed.usdc)];
  return typeof xlm === "number" && typeof usdc === "number" ? typedLoan(xlm, usdc) : null;
};

/** The listed dates with a put that covers the loan. */
const datesFor = (l: Loan) => {
  const now = Date.now() / 1000;
  return expiries(live.series, "XLM", now).filter((x) => x - now > DAY && coverPut(live.series, x, l));
};
const choices = (dates: number[]) => {
  const near = (d: number) =>
    [...dates].sort((a, b) => Math.abs(a - Date.now() / 1000 - d * DAY) - Math.abs(b - Date.now() / 1000 - d * DAY))[0];
  return [7, 14, 30, 60]
    .map((d) => [d, near(d)] as const)
    .filter(([, x], i, all) => x && all.findIndex(([, y]) => y === x) === i);
};

function drawResult() {
  const el = $("#lnOut");
  const l = loan();
  if (state.reading) return paint(el, `<h3>Reading Blend on mainnet</h3><p class="mute">Nothing to sign.</p>`);
  if (!l) return paint(el, `<h3>What do you owe?</h3><p class="mute">Two amounts above zero are enough.</p>`);
  const spot = live.spot.XLM;
  const at = liquidationPrice(l);
  if (at === null)
    return paint(
      el,
      `<h3>XLM can't liquidate this loan</h3><p class="mute">Its other collateral covers the debt, even with XLM at zero.</p>`,
    );
  if (at >= spot)
    return paint(
      el,
      `<h3>Too late for a put</h3><p class="mute">This loan can already be liquidated at ${price("XLM", spot)} USDC. Repay part of it, or add collateral, first.</p>`,
    );
  const head = `<h3>Liquidated at ${price("XLM", at)}</h3><p class="mute">That is ${Math.round((1 - at / spot) * 100)} % under today's price.</p>`;
  const options = choices(datesFor(l));
  if (!options.length) return paint(el, `${head}<p style="margin-top:14px">No listed put covers it today.</p>`);
  const [, expiry] = options.find(([d]) => d === days) ?? options[0];
  const c = coverPut(live.series, expiry, l)!;
  const k = strike("XLM", c.put.strike);
  paint(
    el,
    `${head}<div class="tabs" role="group" aria-label="Covered until">${options.map(([d, x]) => `<button type="button" data-days="${d}" aria-pressed="${x === expiry}">${shortDay(x)}</button>`).join("")}</div>
<dl class="kv"><div><dt>The put</dt><dd>${num(c.size)} XLM at ${k}</dd></div><div><dt>Costs today, about</dt><dd>${usd(c.cost)} USDC</dd></div><div><dt>Pays if XLM is at ${strike("XLM", at / 2)}</dt><dd>${usd(c.size * (c.put.strike - at / 2))} USDC</dd></div></dl>
<button class="btn" data-do="trade" style="width:100%">Get quotes for this put</button>
<p class="note">Its payout repays enough for the loan to stay healthy that day, however low XLM is. Before that day, you can sell the put back to a maker and repay early.</p>`,
  );
}

function draw() {
  for (const k of ["xlm", "usdc"] as const) {
    const input = $<HTMLInputElement>(`#ln-${k}`);
    if (document.activeElement !== input) input.value = typed[k];
  }
  const err = $("#lnErr");
  err.textContent = state.error ?? "";
  err.hidden = !state.error;
  drawResult();
}

async function find() {
  const account = $<HTMLInputElement>("#lnWho").value.trim();
  if (!StrKey.isValidEd25519PublicKey(account) && !StrKey.isValidContract(account)) {
    state = { error: "A Stellar address starts with G or C and has 56 characters." };
    return draw();
  }
  state = { reading: true };
  draw();
  try {
    const { blendLoan } = await import("../blend.ts");
    const l = await blendLoan(account);
    if (!l) state = { error: "No loan against XLM on Blend for this address. You can type the amounts instead." };
    else {
      state = {};
      found = l;
      typed.xlm = String(Math.round(l.xlm));
      typed.usdc = l.owed.toFixed(0);
      tell(`Loan found: ${num(Math.round(l.xlm))} XLM posted.`);
    }
  } catch (e) {
    state = {
      error: "The public mainnet servers are busy. Try again in a moment, or type the amounts.",
    };
  }
  draw();
}

export function mountLoan() {
  $("#lnFind").onclick = () => void find();
  $("#lnWho").onkeydown = (e) => {
    if ((e as KeyboardEvent).key === "Enter") void find();
  };
  for (const k of ["xlm", "usdc"] as const)
    $(`#ln-${k}`).oninput = (e) => {
      typed[k] = (e.target as HTMLInputElement).value;
      found = null;
      state = {};
      draw();
    };
  $("#lnOut").onclick = (e) => {
    const b = (e.target as Element).closest("button");
    if (b?.dataset.days) ((days = Number(b.dataset.days)), drawResult());
    const l = loan();
    if (b?.dataset.do !== "trade" || !l) return;
    const options = choices(datesFor(l));
    const pick = (options.find(([d]) => d === days) ?? options[0])?.[1];
    const c = pick && coverPut(live.series, pick, l);
    if (!c) return;
    openTicket({ asset: "XLM", strategy: "protect", expiry: pick, strike: c.put.strike, size: c.size });
    go("trade");
  };
}
export const drawLoan = draw;
