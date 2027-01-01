/**
 * Does the live site have something to show and to trade, right now? The unit tests run on made-up prices; this reads the
 * real ones through the page's own code, so a change on either side that empties a page fails here.
 *   node test/live.check.ts        (read-only: it asks for quotes and buys nothing)
 */
import type { Asset } from "../src/format.ts";
import {
  bestPrice,
  defaultStrike,
  expiries,
  INSTRUMENT,
  MAKERS,
  readOffers,
  readSurfaces,
  offered,
  strikesFor,
  contractLegs,
  farLeg,
  hasRoom,
  type Ask,
} from "../src/options.ts";
import { SENTENCE } from "../src/sentence.ts";

const SITE = process.env.SITE_URL ?? "https://ombrelle.vercel.app";
const GATEWAY = process.env.GATEWAY_URL ?? "https://merry-measured-bulldog.eur-1.aiven.app";
const DAY = 86_400;
const MOST = 0.8; // the rest are far from the price, worth less than the smallest bid
const now = Date.now() / 1000;

let failed = 0;
const check = (ok: boolean, text: string) => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${text}`);
};
async function get(path: string, body?: unknown): Promise<any> {
  const init = body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {};
  for (let tries = 0; ; tries++) {
    try {
      const r = await fetch(GATEWAY + path, { ...init, signal: AbortSignal.timeout(20_000) });
      if (r.ok || tries === 2) return r.ok ? await r.json() : null;
    } catch {
      if (tries === 2) return null;
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
}

const html = await fetch(SITE, { signal: AbortSignal.timeout(20_000) }).then((r) => r.text());
const script = html.match(/\/assets\/index[^"]*\.js/)?.[0];
check(!!script && (await fetch(SITE + script)).ok, "the site and its script load");

const status = await get("/api/status");
check(status?.ok === true && status?.services_ok === true, `every service is up, makers online: ${status?.makers_online}`);

const assets: Asset[] = ["XLM", "BTC"];
const readPrices = async () =>
  readSurfaces(
    await Promise.all(
      MAKERS.flatMap((m, i) =>
        assets.map(async (asset) => ({ i, asset, surface: await get(`/api/makers/${m.id}/surface?asset=${asset}`) })),
      ),
    ),
  );
const { series, spot } = await readPrices();

for (const asset of assets) {
  const dates = expiries(series, asset, now);
  check(dates.length >= 5, `${asset}: ${dates.length} dates on the Trade page`);
  check(dates.length > 0 && dates[0] - now < 2 * DAY, `${asset}: the first date is within two days`);
  for (const strategy of offered(series, asset)) {
    const name = `${asset} ${strategy}`;
    const empty = dates.filter((x) => !defaultStrike(strikesFor(series, asset, strategy, x), strategy, spot[asset]!));
    check(!empty.length, `${name}: every date has a price${empty.length ? `, except ${empty.length}` : ""}`);

    // the trade the page opens on, asked for real
    const chain = strikesFor(series, asset, strategy, dates[Math.min(2, dates.length - 1)]);
    const s = chain.find((x) => x.strike === defaultStrike(chain, strategy, spot[asset]!));
    if (!s || !bestPrice(chain, s, strategy)) {
      check(false, `${name}: nothing to ask a quote for`);
      continue;
    }
    const far = farLeg(chain, s.strike, strategy);
    const ask: Ask = {
      instrument: { type: INSTRUMENT[strategy], legs: contractLegs(strategy, far ? [s.id, far.id] : [s.id]) },
      side: strategy === "earn" ? "sell" : "buy",
      size: asset === "XLM" ? "1000" : "0.002",
      worth: far ? Math.abs(far.strike - s.strike) : s.strike,
    };
    const offers = readOffers(await get("/api/rfq", ask), ask);
    // a maker that says it is full may stay silent; one that shows room must sign
    const silent = MAKERS.filter((m) => !offers.some((o) => o.maker === m.name));
    const room = (m: (typeof MAKERS)[number]) => hasRoom(chain, s, strategy, MAKERS.indexOf(m), Number(ask.size));
    const list = (makers: typeof silent, what: string) =>
      makers.length ? `, ${what}: ${makers.map((m) => m.name).join(", ")}` : "";
    const [full, missing] = [silent.filter((m) => !room(m)), silent.filter(room)];
    check(
      offers.length > 0 && !missing.length,
      `${name}: ${offers.length} signed quotes, best from ${offers[0]?.maker ?? "nobody"}${list(full, "full")}${list(missing, "none from")}`,
    );
    const shown = bestPrice(chain, s, strategy, Number(ask.size))!.price * Number(ask.size);
    const signed = offers[0]?.premium ?? 0;
    check(
      Math.abs(signed / shown - 1) < 0.1,
      `${name}: the price shown (${shown.toFixed(4)}) is the one signed (${signed.toFixed(4)})`,
    );
  }

  // each of our makers sells and buys nearly everything it lists: when one stops buying, holders have one way out less
  const mine = series.filter((s) => s.asset === asset);
  MAKERS.forEach((m, i) => {
    const asks = mine.filter((s) => s.quotes[i].ask > 0).length;
    const bids = mine.filter((s) => s.quotes[i].bid > 0).length;
    check(
      Math.min(asks, bids) >= mine.length * MOST,
      `${asset}: ${m.name} sells ${asks} and buys ${bids} of ${mine.length} options`,
    );
  });
}

// nobody can buy from one of our makers and sell to another at a profit. The three lists are read a few seconds apart, and
// the price moves in between: only an option crossed twice in a row is a fault
const crossedIn = (all: typeof series) =>
  all
    .filter((s) => {
      const asks = s.quotes.map((q) => q.ask).filter((x) => x > 0);
      return Math.max(...s.quotes.map((q) => q.bid)) > Math.min(...asks);
    })
    .map((s) => s.id);
let crossed = crossedIn(series);
if (crossed.length) {
  await new Promise((r) => setTimeout(r, 20_000));
  const again = crossedIn((await readPrices()).series);
  crossed = crossed.filter((id) => again.includes(id));
}
check(
  !crossed.length,
  `no maker buys above another's selling price${crossed.length ? `, except on ${crossed.length} of ${series.length} options` : ""}`,
);

// expiries are at 08:00 UTC; from 09:00 the day's one must be settled. The keeper leaves an expiry nobody holds alone:
// there is nobody to pay, and anyone can still settle it later (DECISIONS E23)
const last = Math.floor((now - 9 * 3600) / DAY) * DAY + 8 * 3600;
const settlements = (await get("/api/indexer/settlements?limit=60"))?.settlements ?? [];
const positions: any[] | undefined = (await get("/api/indexer/positions?limit=1000"))?.positions;
check(!!positions, "the positions can be read");
for (const asset of assets) {
  const day = new Date(last * 1000).toISOString().slice(0, 10);
  const held = (positions ?? []).filter((p) => p.asset === asset && p.expiry === last).length;
  const done = settlements.some((s: any) => s.asset === asset && s.expiry >= last);
  check(
    done || !held,
    `${asset}: the ${day} expiry ${done ? "is settled" : held ? "is not settled" : "had no option to settle"}`,
  );
}

// the sentence of the Play page and of the README. On 31 December the demo account had run out of free XLM, and the agent
// answered with a question: every other check was green
const intent = await get("/api/agent/intent", { sentence: SENTENCE });
check(
  intent?.decision === "policy" && !!intent.protection && !!intent.required_limits?.market_limits,
  `the agent turns “${SENTENCE}” into limits${intent?.decision === "policy" ? "" : `: it said “${intent?.message ?? "nothing"}”`}`,
);

console.log(failed ? `\n${failed} failed` : "\nThe site has something to show and to trade");
process.exit(failed ? 1 : 0);
