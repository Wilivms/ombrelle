import { ApiError, post, Unconfirmed } from "../api.ts";
import { day, esc, num, price, signed, strike, usd, type Asset, shortDay } from "../format.ts";
import {
  bestPrice,
  defaultStrike,
  expiries,
  INSTRUMENT,
  LABEL,
  offered,
  makerIndex,
  MAKERS,
  readOffers,
  type Ask,
  type Offer,
  profit,
  strikesFor,
  farLeg,
  contractLegs,
  isSpread,
  type Position,
  MIN_SIZE,
  readSize,
  type Series,
  type Strategy,
} from "../options.ts";
import { inMaker, isMaker } from "../maker.ts";
import { go } from "../router.ts";
import { live } from "../store.ts";
import { $, paint, parasol, segmented, still, tell } from "../ui.ts";
import { refresh, refreshUntil, session } from "../wallet/session.ts";
import { openWallet } from "./wallet.ts";
import { showNew } from "./positions.ts";

const QUOTE_SECONDS = 30;
const DEFAULT_SIZE: Record<Asset, number> = { XLM: 1000, BTC: 0.002 };
const SIZES: Record<Asset, number[]> = { XLM: [1000, 5000], BTC: [0.002, 0.01] };

type Phase =
  | { name: "idle"; error?: string }
  | { name: "asking" }
  | { name: "quoted"; offers: Offer[]; until: number; error?: string }
  | { name: "late" }
  | { name: "signing"; text: string };

const t = { asset: "XLM" as Asset, strategy: "protect" as Strategy, expiry: 0, strike: 0, size: 1000 };
let phase: Phase = { name: "idle" };
/** What was typed in the size field, while it isn't a size. */
let badSize: { raw: string; why: string } | null = null;
const signing = () => phase.name === "signing";
let clock = 0;
let hover: number | null = null;

const chain = () => strikesFor(live.series, t.asset, t.strategy, t.expiry);
const current = () => chain().find((s) => s.strike === t.strike);
const far = () => farLeg(chain(), t.strike, t.strategy);

/** Fill the ticket from elsewhere (the hero's quick quote). */
export function openTicket(o: Partial<typeof t>) {
  if (signing()) return; // the trade being signed stays on screen
  Object.assign(t, o);
  toIdle();
}
function toIdle(error?: string) {
  clearInterval(clock);
  phase = { name: "idle", error };
  badSize = null;
}
/** The option on the ticket is in the address, so that a reload or a shared link finds it: #trade/XLM/protect/1798617600/0.11/1000 */
const address = () => ["#trade", t.asset, t.strategy, t.expiry, t.strike, t.size].join("/");
function readAddress() {
  const [name, asset, strategy, ...rest] = location.hash.split("/");
  const [expiry, strike, size] = rest.map(Number);
  if (name !== "#trade" || location.hash === address() || signing()) return;
  if ((asset !== "XLM" && asset !== "BTC") || !["protect", "earn", "bet", "fall"].includes(strategy)) return;
  openTicket({
    asset,
    strategy: strategy as Strategy,
    expiry,
    strike,
    size: typeof readSize(String(size), MIN_SIZE[asset], asset) === "number" ? size : DEFAULT_SIZE[asset],
  });
}

/** Keep the ticket on something listed. */
function settle() {
  const possible = offered(live.series, t.asset);
  if (!possible.includes(t.strategy)) t.strategy = possible[0] ?? "protect";
  const dates = expiries(live.series, t.asset, Date.now() / 1000);
  if (!dates.includes(t.expiry)) t.expiry = dates[Math.min(2, dates.length - 1)];
  const s = current();
  if (!s || !bestPrice(chain(), s, t.strategy)) t.strike = defaultStrike(chain(), t.strategy, live.spot[t.asset]) ?? 0;
}

// ------------------------------------------------------------------ payoff chart
function drawPayoff() {
  $("#payT").textContent = {
    protect: `${num(t.size)} ${t.asset} with a floor`,
    earn: `${num(t.size)} ${t.asset} earning a premium`,
    bet: `A capped bet on ${t.asset}`,
    fall: `A capped bet against ${t.asset}`,
  }[t.strategy];
  const svg = $<SVGSVGElement>("#pay");
  const w = svg.clientWidth;
  const h = svg.clientHeight;
  const s = current();
  const best = s && bestPrice(chain(), s, t.strategy, t.size);
  if (!w || !s || !best) return void (svg.innerHTML = "");
  const spot = live.spot[t.asset];
  const [lo, hi] = [spot * 0.8, spot * 1.22];
  const o = { size: t.size, spot, strike: t.strike, far: far()?.strike, unit: best.price };
  const mine = (x: number) => profit(t.strategy, x, o);
  const hold = (x: number) => t.size * (x - spot);
  const versusHolding = !isSpread(t.strategy);
  const xs = Array.from({ length: 121 }, (_, i) => lo + ((hi - lo) * i) / 120)
    .concat(t.strike, o.far ?? [])
    .sort((a, b) => a - b);
  const ys = xs.flatMap((x) => (versusHolding ? [mine(x), hold(x)] : [mine(x)]));
  const [bottom, top] = [Math.min(...ys), Math.max(...ys)];
  const pad = (top - bottom) * 0.1;
  const X = (x: number) => ((x - lo) / (hi - lo)) * w;
  const Y = (y: number) => 12 + ((top + pad - y) / (top - bottom + 2 * pad)) * (h - 44);
  const path = (f: (x: number) => number) =>
    xs.map((x, i) => `${i ? "L" : "M"}${X(x).toFixed(1)} ${Y(f(x)).toFixed(1)}`).join("");

  // the hatched area: what the option changes
  const inZone = {
    protect: (x: number) => x <= t.strike && mine(x) >= hold(x),
    earn: (x: number) => mine(x) <= hold(x),
    bet: (x: number) => mine(x) >= 0,
    fall: (x: number) => mine(x) >= 0,
  }[t.strategy];
  const zone = xs.filter(inZone);
  const base = versusHolding ? hold : () => 0;
  const at = (f: (x: number) => number) => (x: number) => `${X(x).toFixed(1)} ${Y(f(x)).toFixed(1)}`;
  const area = zone.length ? `M${zone.map(at(mine)).join("L")}L${[...zone].reverse().map(at(base)).join("L")}Z` : "";
  const color = { protect: "#1648c8", earn: "#d93a22", bet: "#0b7a55", fall: "#6a4bb3" }[t.strategy];
  const right = X(t.strike) > w * 0.7;
  const hx = hover === null ? null : lo + (hi - lo) * hover;
  svg.innerHTML = `<defs><pattern id="ht" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="7" height="7" fill="${color}" opacity=".1"/><rect width="2.4" height="7" fill="${color}" opacity=".42"/></pattern></defs>
<line x1="0" x2="${w}" y1="${Y(0)}" y2="${Y(0)}" stroke="#dfe7ec" stroke-width="1.5"/><path d="${area}" fill="url(#ht)"/>${versusHolding ? `<path d="${path(hold)}" fill="none" stroke="#8397a5" stroke-width="2" stroke-dasharray="5 5"/>` : ""}<path d="${path(mine)}" fill="none" stroke="#0b2239" stroke-width="3.5" stroke-linejoin="round"/>
<line x1="${X(t.strike)}" x2="${X(t.strike)}" y1="8" y2="${h - 26}" stroke="${color}" stroke-width="1.5"/><text x="${X(t.strike) + (right ? -8 : 8)}" y="20" text-anchor="${right ? "end" : "start"}" font-size="15" font-weight="600" fill="${color}">strike ${strike(t.asset, t.strike)}</text>
<circle cx="${X(spot)}" cy="${Y(mine(spot))}" r="6" fill="#ffd900" stroke="#0b2239" stroke-width="2"/>${[0.85, 1, 1.15].map((k) => `<text x="${X(spot * k)}" y="${h - 4}" text-anchor="middle" font-size="14" fill="#4d6274">${k === 1 ? "now " : ""}${strike(t.asset, spot * k)}</text>`).join("")}
${hx === null ? "" : `<line x1="${X(hx)}" x2="${X(hx)}" y1="8" y2="${h - 26}" stroke="#0b2239" stroke-width="1"/><circle cx="${X(hx)}" cy="${Y(mine(hx))}" r="6" fill="#0b2239"/>`}`;
  const read = hx ?? { protect: spot * 0.85, earn: t.strike, bet: o.far ?? t.strike, fall: o.far ?? t.strike }[t.strategy];
  $("#payR").innerHTML =
    `at ${price(t.asset, read)}: <strong style="color:var(--ink)">${signed(mine(read))} USDC</strong>${versusHolding ? `, holding only ${signed(hold(read))}` : ""}`;
}

// ------------------------------------------------------------------ option chain
function drawChain() {
  const list = chain();
  const spot = live.spot[t.asset];
  const spotRow = `<tr class="spotrow"><td colspan="6"><div>${t.asset} at ${price(t.asset, spot)}</div></td></tr>`;
  const row = (s: Series) => {
    const best = bestPrice(list, s, t.strategy, t.size);
    const breakEven = best && (t.strategy === "protect" || t.strategy === "fall" ? s.strike - best.price : s.strike + best.price);
    return `<tr ${best ? `data-k="${s.strike}"` : 'style="opacity:.45"'} aria-selected="${s.strike === t.strike}"><td><button type="button" ${best ? "" : "disabled"}>${strike(t.asset, s.strike)}</button></td><td>${best ? usd(best.price * t.size) : "no price"}</td><td class="hs">${best ? MAKERS[best.index].name : ""}</td><td class="hs">${Math.round(s.vol * 100)} %</td><td class="hs">${Math.abs(s.delta).toFixed(2)}</td><td>${breakEven ? price(t.asset, breakEven) : ""}</td></tr>`;
  };
  const below = list.filter((s) => s.strike <= spot).map(row);
  const above = list.filter((s) => s.strike > spot).map(row);
  $("#chain").innerHTML =
    `<table><thead><tr><th>Strike</th><th>${t.strategy === "earn" ? "You get" : "You pay"}, USDC</th><th class="hs">Best maker</th><th class="hs">Volatility</th><th class="hs">Delta</th><th>Break-even</th></tr></thead><tbody>${below.join("")}${spotRow}${above.join("")}</tbody></table>`;
}

// ------------------------------------------------------------------ ticket
const facts = (rows: [string, string][]) =>
  `<dl class="kv">${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>`;

/** On a phone the dates and strikes are rows to swipe: keep them where the finger left them, and show what was picked. */
let shown = "";
function keepInView(redraw: () => void) {
  const rows = () => [$("#tExp"), $("#chain tbody")].filter(Boolean);
  const before = rows().map((r) => r.scrollLeft);
  redraw();
  const picked = `${t.asset}:${t.strategy}:${t.expiry}:${t.strike}`;
  rows().forEach((r, i) => {
    r.scrollLeft = before[i] ?? 0;
    if (picked === shown) return;
    const on = r.querySelector<HTMLElement>("[aria-pressed=true],[aria-selected=true]");
    if (on)
      r.scrollTo({ left: on.offsetLeft - (r.clientWidth - on.offsetWidth) / 2, behavior: shown && !still ? "smooth" : "auto" });
  });
  if (innerWidth <= 600) shown = picked;
}

/** What the trade means, for a given premium. */
function terms(premium: number): [string, string][] {
  const { asset, size } = t;
  const k = strike(asset, t.strike);
  if (t.strategy === "protect")
    return [
      ["Pays you if", `${asset} is under ${k}`],
      [`Paid at ${strike(asset, t.strike * 0.9)}`, `${usd(t.strike * 0.1 * size)} USDC`],
      ["It costs", `${usd(premium)} USDC`],
    ];
  if (t.strategy === "earn")
    return [
      ["Locked until expiry", `${num(size)} ${asset}`],
      ["You keep", `${usd(premium)} USDC`],
      ["Gains stop above", k],
    ];
  const width = Math.abs((far()?.strike ?? t.strike) - t.strike);
  return [
    ["Most you can win", `${usd(width * size - premium)} USDC`],
    ["Most you can lose", `${usd(premium)} USDC`],
    ["Break-even", price(asset, t.strike + ((t.strategy === "fall" ? -1 : 1) * premium) / size)],
  ];
}

/** Why the connected account can't make this trade, if it can't. */
function shortfall(premium: number): string | undefined {
  const b = session.balances;
  if (!session.wallet || !b) return;
  if (t.strategy === "earn" && b.XLM < t.size)
    return `A covered call locks the ${t.asset} you agree to sell. You hold ${num(Math.floor(b.XLM))} XLM.`;
  if (t.strategy !== "earn" && b.USDC < premium)
    return `This costs ${usd(premium)} USDC and you hold ${usd(b.USDC)}.${isMaker(session.maker) ? ` ${usd(inMaker(session.maker))} USDC more is in your maker.` : ""}`;
}

function sizes(): number[] {
  // a covered call can only be as large as what the account holds (a classic wallet also keeps XLM for its reserve and fees)
  const b = session.balances;
  if (t.strategy !== "earn" || !b) return SIZES[t.asset];
  const free = Math.floor(b.XLM - (session.wallet && session.wallet.kind !== "passkey" ? 4 : 0));
  return free > 0 ? [free] : SIZES[t.asset];
}

function drawTicket() {
  const el = $("#tick");
  const s = current();
  const best = s && bestPrice(chain(), s, t.strategy, t.size);
  if (!s || !best)
    return paint(
      el,
      `<h3 aria-level="2">No price right now</h3><p class="mute" style="margin-top:8px">No maker is quoting this expiry. Try another date.</p>`,
    );
  const k = strike(t.asset, t.strike);
  const title = {
    protect: `Sell at ${k} or better`,
    earn: `Get paid to sell at ${k}`,
    bet: `Gain from ${k} to ${strike(t.asset, far()?.strike ?? t.strike)}`,
    fall: `Gain from ${k} down to ${strike(t.asset, far()?.strike ?? t.strike)}`,
  }[t.strategy];
  const head = `<h3 aria-level="2">${title}</h3><p class="mute">${t.asset} ${LABEL[t.strategy].option}, ${day(t.expiry)} at 08:00 UTC</p>`;
  const error = (text?: string) => (text ? `<p class="err" role="alert">${esc(text)}</p>` : "");

  if (phase.name === "idle") {
    const premium = best.price * t.size;
    const chips = sizes()
      .map((v) => `<button type="button" data-size="${v}">${num(v)}</button>`)
      .join("");
    paint(
      el,
      `${head}<div class="size"><input id="sz" inputmode="decimal" aria-label="Size in ${t.asset}" ${badSize ? 'aria-invalid="true" ' : ""}value="${esc(badSize?.raw ?? t.size)}"><span class="mute">${t.asset}</span>${chips}</div>${badSize ? "" : facts(terms(premium))}${error(badSize?.why ?? phase.error ?? shortfall(premium))}<button class="btn" data-do="ask" style="width:100%" ${badSize ? "disabled" : ""}>Get quotes</button><p class="note">Indicative, from ${MAKERS[best.index].name}. Every maker is asked for a signed price.</p>`,
    );
    return;
  }
  if (phase.name === "asking" || phase.name === "quoted") {
    const q = phase.name === "quoted" ? phase : null;
    // our three makers always have a lane; self-registered ones get theirs when they answer
    const others = (q?.offers ?? [])
      .filter((o) => makerIndex(o.id) < 0)
      .map((o) => ({ id: o.id, name: o.maker, color: o.color }));
    const lanes = [...MAKERS, ...others]
      .map((m, i) => {
        const offer = q?.offers.find((o) => o.id === m.id);
        const won = !!offer && offer === q!.offers[0];
        return `<div class="lane ${q ? (won ? "win" : "lost") : ""}" style="--c:${m.color};--t:${1500 + i * 350}ms"><div class="fill"></div><span class="who">${esc(m.name)}${makerIndex(m.id) < 0 ? '<span class="sm">, open maker</span>' : ""}${won ? '<span class="sm">, best price</span>' : ""}</span><strong>${q ? (offer ? usd(offer.premium) : "no quote") : ""}</strong></div>`;
      })
      .join("");
    const left = q ? secondsLeft(q.until) : QUOTE_SECONDS;
    const status = `<div class="clock" style="margin-top:16px"><span id="ck">${parasol(44, gores(left))}</span><div><strong id="cks">${q ? `Valid for ${left} s` : "Asking every maker"}</strong><div class="mute sm">${q ? "Each quote is signed by its maker" : `${num(t.size)} ${t.asset}`}</div></div></div>`;
    let actions = "";
    if (q) {
      const premium = q.offers[0].premium;
      const verb = `${t.strategy === "earn" ? "Sell" : "Buy"} for ${usd(premium)} USDC`;
      const short = shortfall(premium);
      actions = `${facts(terms(premium))}${error(q.error ?? short)}<button class="btn" data-do="buy" style="width:100%" ${short ? "disabled" : ""}>${session.wallet ? verb : "Connect to trade"}</button><button class="btn ghost" data-do="back" style="width:100%;margin-top:8px;box-shadow:none">Change the trade</button>`;
    }
    paint(el, `${head}${status}<div class="race">${lanes}</div>${actions}`);
    return;
  }
  if (phase.name === "late") {
    paint(
      el,
      `${head}<p style="margin:18px 0">The quotes expired. Prices move, so makers only sign them for ${QUOTE_SECONDS} seconds.</p><button class="btn" data-do="ask" style="width:100%">Ask again</button><button class="btn ghost" data-do="back" style="width:100%;margin-top:8px;box-shadow:none">Change the trade</button>`,
    );
    return;
  }
  paint(
    el,
    `${head}<div class="done" style="padding:34px 0 40px"><div class="spin">${parasol(88)}</div><p style="margin-top:18px;font-weight:600">${esc(phase.text)}</p></div>`,
  );
}

const secondsLeft = (until: number) => Math.max(0, Math.min(QUOTE_SECONDS, Math.floor(until - Date.now() / 1000)));
const gores = (left: number) => Math.ceil((left / QUOTE_SECONDS) * 8);

/** Ask every maker for a signed quote on this exact trade. */
async function ask() {
  const s = current();
  const other = far();
  if (!s) return;
  const asked: Phase = { name: "asking" };
  phase = asked;
  drawTicket();
  tell("Asking every maker");
  const since = Date.now();
  try {
    const request: Ask = {
      instrument: { type: INSTRUMENT[t.strategy], legs: contractLegs(t.strategy, other ? [s.id, other.id] : [s.id]) },
      side: t.strategy === "earn" ? "sell" : "buy",
      size: String(t.size),
    };
    const res = await post("/api/rfq", { ...request, taker: session.wallet?.address });
    const offers = readOffers(res, { ...request, worth: other ? Math.abs(other.strike - s.strike) : s.strike });
    if (!still) await new Promise((r) => setTimeout(r, 900 - (Date.now() - since))); // let the race be seen
    if (phase !== asked) return; // the user changed the trade meanwhile
    if (!offers.length) {
      const why = res.dropped?.find((d: any) => d.reason)?.reason ?? "";
      return void (
        toIdle(
          /cap|collateral|size/.test(why)
            ? "No maker takes this size. Try a smaller one."
            : "No maker quoted this trade. Try another strike or date.",
        ),
        drawTicket()
      );
    }
    phase = { name: "quoted", offers, until: offers[0].until };
    drawTicket();
    // on a phone the list of quotes pushes the button under the bottom bar, while the 30 seconds run
    $("#tick [data-do=buy]").scrollIntoView({ block: "nearest", behavior: still ? "auto" : "smooth" });
    tell(`Best price: ${usd(offers[0].premium)} USDC, from ${offers[0].maker}. Valid for ${QUOTE_SECONDS} seconds.`);
    clearInterval(clock);
    clock = window.setInterval(countDown, 1000);
  } catch (e) {
    if (phase !== asked) return;
    toIdle((e as Error).message);
    drawTicket();
  }
}

function countDown() {
  if (phase.name !== "quoted") return clearInterval(clock);
  const left = secondsLeft(phase.until);
  if (left <= 0) {
    clearInterval(clock);
    phase = { name: "late" };
    tell("The quotes expired.");
    return drawTicket();
  }
  $("#ck").innerHTML = parasol(44, gores(left));
  $("#cks").textContent = `Valid for ${left} s`;
}

/** Sign the winning quote. The contract checks the maker's signature and moves premium and collateral together. */
async function buy() {
  if (phase.name !== "quoted") return;
  const quoted = phase;
  if (!session.wallet) {
    if (await openWallet()) await ask();
    return;
  }
  const winner = quoted.offers[0];
  const wallet = session.wallet;
  const s = current();
  if (!s) return; // no longer listed
  // what is being signed, whatever the page does meanwhile
  const legs = [s, far()].filter((x) => x !== undefined);
  const { asset, strategy, expiry, size } = t;
  clearInterval(clock);
  const progress = (text: string) => {
    phase = { name: "signing", text };
    drawTicket();
    tell(text);
  };
  try {
    progress("Preparing the trade");
    const prepared = await post("/api/fill/prepare", { taker: wallet.address, quote: winner.quote, signature: winner.signature });
    const tx = await wallet.send(prepared, progress);
    const position: Position = {
      id: `tx-${tx}`,
      asset,
      strategy,
      legs: legs.map((x) => x.id),
      strikes: legs.map((x) => x.strike),
      expiry,
      size,
      premium: winner.premium,
      maker: winner.maker,
      open: true,
      tradable: false,
      closedEarly: false,
      payout: 0,
      tx,
    };
    toIdle();
    showNew(position);
    go("positions", { openParasolAfter: 900 });
    void refreshUntil(() => session.positions.some((p) => p.tx === tx && p.open));
  } catch (e) {
    const text = readable(e);
    if (e instanceof Unconfirmed) void refresh();
    if (secondsLeft(quoted.until) > 5 && !(e instanceof Unconfirmed)) {
      phase = { ...quoted, error: text };
      clock = window.setInterval(countDown, 1000);
    } else toIdle(text);
    drawTicket();
  }
}

/** Wallet and network failures, in words. */
export function readable(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  const text = String((e as any)?.message ?? e);
  if (/module script failed|dynamically imported module|preload/i.test(text))
    return "The site was updated while this page was open. Reload it, then try again.";
  if (/NotAllowed|cancel|reject|denied|declined|closed the modal|timed out or was not allowed/i.test(text))
    return "You cancelled the signature. Nothing was sent.";
  return text.slice(0, 220);
}

// ------------------------------------------------------------------ page
export function mountTrade() {
  readAddress();
  addEventListener("hashchange", readAddress);
  $("#pay").onpointermove = (e) => {
    const r = (e.currentTarget as Element).getBoundingClientRect();
    hover = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    drawPayoff();
  };
  $("#pay").onpointerleave = () => ((hover = null), drawPayoff());
  $("#chain").onclick = (e) => {
    const row = (e.target as Element).closest<HTMLElement>("tr[data-k]");
    if (!row || signing()) return;
    t.strike = Number(row.dataset.k);
    toIdle();
    drawTrade();
  };
  $("#tExp").onclick = (e) => {
    const b = (e.target as Element).closest("button");
    if (!b || signing()) return;
    t.expiry = Number(b.dataset.x);
    toIdle();
    drawTrade();
  };
  $("#tick").onclick = (e) => {
    const b = (e.target as Element).closest("button");
    if (!b) return;
    if (b.dataset.size) {
      t.size = Number(b.dataset.size);
      badSize = null;
      drawTrade();
    }
    if (b.dataset.do === "ask") void ask();
    if (b.dataset.do === "buy") void buy();
    if (b.dataset.do === "back") (toIdle(), drawTrade());
  };
  $("#tick").oninput = (e) => {
    const input = e.target as HTMLInputElement;
    if (input.id !== "sz") return;
    const { value: raw, selectionStart: caret } = input;
    const v = readSize(raw, MIN_SIZE[t.asset], t.asset);
    toIdle();
    if (typeof v === "string") badSize = { raw, why: v };
    else {
      t.size = v;
      keepInView(drawChain);
      drawPayoff();
    }
    drawTicket();
    const again = $<HTMLInputElement>("#sz");
    again.value = raw;
    again.focus();
    again.setSelectionRange(caret, caret);
  };
}

export function drawTrade() {
  settle();
  if (location.hash.startsWith("#trade") && location.hash !== address()) history.replaceState(null, "", address());
  segmented(
    $("#tAsset"),
    [
      ["XLM", "XLM"],
      ["BTC", "BTC"],
    ],
    t.asset,
    (v) => {
      if (signing()) return drawTrade();
      Object.assign(t, { asset: v, size: DEFAULT_SIZE[v], expiry: t.expiry, strike: 0 });
      toIdle();
      drawTrade();
    },
  );
  const strategies: [Strategy, string][] = offered(live.series, t.asset).map((s) => [s, LABEL[s].name]);
  segmented($("#tStrat"), strategies, t.strategy, (v) => {
    if (signing()) return drawTrade();
    Object.assign(t, { strategy: v, strike: 0 });
    t.size = sizes()[0]; // a covered call is capped by what the account holds
    toIdle();
    drawTrade();
  });
  $("#tSpot").textContent = `${price(t.asset, live.spot[t.asset])} USDC`;
  keepInView(() => {
    paint(
      $("#tExp"),
      expiries(live.series, t.asset, Date.now() / 1000)
        .map((x) => `<button type="button" data-x="${x}" aria-pressed="${x === t.expiry}">${shortDay(x)}</button>`)
        .join(""),
    );
    drawChain();
  });
  drawPayoff();
  // don't redraw under someone typing a size
  if (phase.name === "idle" && document.activeElement?.id !== "sz") drawTicket();
  else if (phase.name === "quoted" && !session.wallet) drawTicket();
}
