/** Pure option logic: which instrument a strategy trades, what makers show for it, what a position is worth. No DOM, no network. */
import type { Asset } from "./format.ts";

export type Strategy = "protect" | "earn" | "bet" | "fall";
export type InstrumentType = "Put" | "CoveredCall" | "CallSpread" | "PutSpread";
export type TakerSide = "buy" | "sell" | "sell_long" | "buy_back";

export const MAKERS = [
  { id: "reference", name: "Reference", color: "#0b2239", towel: "ref" },
  { id: "mistral", name: "Mistral", color: "#1648c8", towel: "mis" },
  { id: "sirocco", name: "Sirocco", color: "#d93a22", towel: "sir" },
] as const;
export const makerIndex = (id: string) => MAKERS.findIndex((m) => m.id === id);

export interface Quote {
  bid: number;
  ask: number;
  /** the maker's own value, between the two */
  mid?: number;
  /** what the maker can still buy and sell of it; unknown (no limit shown) when it doesn't say */
  bidSize?: number;
  askSize?: number;
}
/** One listed option with each maker's indicative bid and ask, in USDC per unit (0 = no price), in MAKERS order. */
export interface Series {
  id: number;
  asset: Asset;
  kind: "put" | "call";
  strike: number;
  expiry: number;
  delta: number;
  vol: number;
  quotes: Quote[];
}

export const INSTRUMENT: Record<Strategy, InstrumentType> = {
  protect: "Put",
  earn: "CoveredCall",
  bet: "CallSpread",
  fall: "PutSpread",
};
export const STRATEGY: Record<string, Strategy | undefined> = {
  Put: "protect",
  CoveredCall: "earn",
  CallSpread: "bet",
  PutSpread: "fall",
};
export const LABEL: Record<Strategy, { name: string; option: string }> = {
  protect: { name: "Protect", option: "put" },
  earn: { name: "Earn", option: "covered call" },
  bet: { name: "Bet up", option: "call spread" },
  fall: { name: "Bet down", option: "put spread" },
};

/** What each asset can be traded for. No covered call on BTC: a call is backed by the coin itself, and there is no BTC to lock here. */
export const STRATEGIES: Record<Asset, Strategy[]> = { XLM: ["protect", "earn", "bet", "fall"], BTC: ["protect", "bet", "fall"] };
/** The ones the makers have prices for right now. */
export const offered = (series: Series[], asset: Asset) =>
  STRATEGIES[asset].filter((x) => series.some((s) => s.asset === asset && s.kind === (usesPuts(x) ? "put" : "call")));
const usesPuts = (s: Strategy) => s === "protect" || s === "fall";
export const isSpread = (s: Strategy) => s === "bet" || s === "fall";
/** The page puts a spread's own strike first, the contract wants the lower strike first. */
export const contractLegs = (s: Strategy, legs: number[]) => (s === "fall" ? [...legs].reverse() : legs);

/** The makers' price lists (GET /api/makers/:id/surface), as one board. `surface` is null for a maker that didn't answer. */
export function readSurfaces(answers: { i: number; asset: Asset; surface: any }[]) {
  const byId = new Map<number, Series>();
  const spot: Partial<Record<Asset, number>> = {};
  for (const { i, asset, surface } of answers) {
    if (!surface) continue; // that maker is offline: the others still quote
    spot[asset] = Number(surface.spot);
    for (const s of surface.series) {
      const row: Series = byId.get(s.series) ?? {
        id: s.series,
        asset,
        kind: s.kind,
        strike: Number(s.strike),
        expiry: s.expiry,
        delta: s.delta,
        vol: s.vol,
        quotes: MAKERS.map(() => ({ bid: 0, ask: 0 })),
      };
      row.quotes[i] = {
        bid: Number(s.bid ?? 0),
        ask: Number(s.ask ?? 0),
        mid: s.mid === undefined ? undefined : Number(s.mid),
        bidSize: Number(s.bid_size ?? Infinity),
        askSize: Number(s.ask_size ?? Infinity),
      };
      byId.set(row.id, row);
    }
  }
  return { series: [...byId.values()], spot };
}

/** Makers stop quoting 10 minutes before expiry. */
export const TRADING_STOPS = 15 * 60;
/** Below this many strikes a date isn't a board: the agent lists single puts on the exact date a user asked for. */
const MIN_STRIKES = 3;
/** The dates to choose from. What counts is the number of strikes, whatever their kind. */
export const expiries = (series: Series[], asset: Asset, now: number) => {
  const strikes = new Map<number, Set<number>>();
  for (const s of series)
    if (s.asset === asset && s.expiry - now > TRADING_STOPS)
      strikes.set(s.expiry, (strikes.get(s.expiry) ?? new Set()).add(s.strike));
  return [...strikes]
    .filter(([, k]) => k.size >= MIN_STRIKES)
    .map(([x]) => x)
    .sort((a, b) => a - b);
};

export const strikesFor = (series: Series[], asset: Asset, strategy: Strategy, expiry: number) =>
  series
    .filter((s) => s.asset === asset && s.kind === (usesPuts(strategy) ? "put" : "call") && s.expiry === expiry)
    .sort((a, b) => a.strike - b.strike);

/** The other leg of a spread, where its gain stops: two strikes further when listed, up for Bet up, down for Bet down. */
export const farLeg = (chain: Series[], strike: number, strategy: Strategy): Series | undefined => {
  const i = chain.findIndex((s) => s.strike === strike);
  if (i < 0 || !isSpread(strategy)) return;
  const far = chain[strategy === "bet" ? Math.min(i + 2, chain.length - 1) : Math.max(i - 2, 0)];
  return far.strike === strike ? undefined : far;
};

/**
 * What a maker asks for a spread. It is one option to the maker, with one margin, not the sum of two: the margin of its own leg in
 * proportion to the spread's value, and at least the difference between the legs' margins. Without the makers' values, the dearest it can be.
 */
export function spreadAsk(own: Quote, far: Quote, width: number): number {
  if (own.mid === undefined || far.mid === undefined || !own.mid) return own.ask - far.bid;
  const mid = own.mid - far.mid;
  const [a, b] = [own.ask - own.mid, far.ask - far.mid];
  return Math.min(mid + Math.max((a * mid) / own.mid, Math.abs(a - b)), width);
}

/** Each maker's indicative unit price for opening the strategy at this strike (null = no price). */
export function unitPrices(chain: Series[], s: Series, strategy: Strategy): (number | null)[] {
  const far = farLeg(chain, s.strike, strategy);
  return s.quotes.map((q, i) => {
    if (strategy === "protect") return q.ask || null;
    if (strategy === "earn") return q.bid || null;
    return far && q.ask ? spreadAsk(q, far.quotes[i], Math.abs(far.strike - s.strike)) : null;
  });
}
export function bestOf(prices: (number | null)[], wantHigh: boolean): { index: number; price: number } | null {
  let best: { index: number; price: number } | null = null;
  prices.forEach((p, index) => {
    if (p !== null && p > 0 && (!best || (wantHigh ? p > best.price : p < best.price))) best = { index, price: p };
  });
  return best;
}
/** Whether a maker has room for this size: one that is full still has a price, but would sign nothing. */
export function hasRoom(chain: Series[], s: Series, strategy: Strategy, i: number, size: number): boolean {
  const { bidSize = Infinity, askSize = Infinity } = s.quotes[i];
  if (strategy === "earn") return bidSize >= size;
  const far = farLeg(chain, s.strike, strategy);
  // the room for a call counts the maker's XLM, which backs a covered call; a call spread is backed in USDC
  return (strategy === "bet" || askSize >= size) && (!far || (far.quotes[i].bidSize ?? Infinity) >= size);
}
/** The best price among the makers with room for `size`; when none has, the best price shown (the size is then too large). */
export function bestPrice(chain: Series[], s: Series, strategy: Strategy, size = 0) {
  const prices = unitPrices(chain, s, strategy);
  const best = (p: (number | null)[]) => bestOf(p, strategy === "earn");
  return best(prices.map((p, i) => (hasRoom(chain, s, strategy, i, size) ? p : null))) ?? best(prices);
}

/** The strike a strategy opens on: 5 % away for Protect and Earn, at the money for a bet. */
export function defaultStrike(chain: Series[], strategy: Strategy, spot: number): number | undefined {
  const target = spot * { protect: 0.95, earn: 1.05, bet: 1, fall: 1 }[strategy];
  const usable = chain.filter((s) => bestPrice(chain, s, strategy));
  return usable.sort((a, b) => Math.abs(a.strike - target) - Math.abs(b.strike - target))[0]?.strike;
}

/** Profit at expiry in USDC, against holding `size` at today's price (Protect, Earn) or against nothing (a bet). */
export function profit(
  strategy: Strategy,
  at: number,
  o: { size: number; spot: number; strike: number; far?: number; unit: number },
): number {
  if (strategy === "protect") return o.size * (at - o.spot + Math.max(0, o.strike - at) - o.unit);
  if (strategy === "earn") return o.size * (Math.min(at, o.strike) - o.spot + o.unit);
  const moved = strategy === "bet" ? at - o.strike : o.strike - at;
  return o.size * (Math.min(Math.max(0, moved), Math.abs((o.far ?? o.strike) - o.strike)) - o.unit);
}

export interface Position {
  id: string;
  asset: Asset;
  strategy: Strategy;
  /** a spread's own strike first, then where its gain stops */
  legs: number[];
  strikes: number[];
  expiry: number;
  size: number;
  /** premium paid (Protect, a bet) or received (Earn), USDC */
  premium: number;
  maker: string;
  /** still running: neither settled nor closed early */
  open: boolean;
  /** held as option tokens: a maker can take it back before expiry */
  tradable: boolean;
  closedEarly: boolean;
  /** USDC received at settlement or on an early exit (negative: paid to close) */
  payout: number;
  tx: string;
}

/** What closing now would bring (Protect, a bet) or cost (Earn), at the best indicative price. Null when the series is unknown. */
export function closeValue(p: Position, series: Series[]): { value: number; maker: number } | null {
  const leg = (i: number) => series.find((s) => s.id === p.legs[i]);
  const s = leg(0);
  if (!s) return null;
  const pack = (b: { index: number; price: number } | null) =>
    b ? { value: b.price * p.size, maker: b.index } : { value: 0, maker: -1 };
  if (p.strategy === "earn")
    return pack(
      bestOf(
        s.quotes.map((q) => q.ask),
        false,
      ),
    );
  if (p.strategy === "protect")
    return pack(
      bestOf(
        s.quotes.map((q) => q.bid),
        true,
      ),
    );
  const up = leg(1);
  return up
    ? pack(
        bestOf(
          s.quotes.map((q, i) => q.bid - up.quotes[i].ask),
          true,
        ),
      )
    : null;
}
export const result = (p: Position, close: { value: number }) =>
  p.strategy === "earn" ? p.premium - close.value : close.value - p.premium;

/** Raw rows of the indexer for one account (docs/api.md). */
export interface AccountRows {
  positions: any[];
  /** option-token balances; null when unknown (the position is then taken as still held) */
  tokens: any[] | null;
  redemptions: any[];
  exits: any[];
  /** settlement price by "asset:expiry" */
  fixings: Map<string, number>;
}

/**
 * The account's positions, newest first. A fill on an instrument with option tokens is `tokenized`: what is still held
 * comes from the token balance, what was sold back from the early exits, what was paid from the redemptions.
 */
export function readPositions(account: string, r: AccountRows, makerName: (address: string) => string): Position[] {
  const held = new Map<string, number>();
  for (const t of r.tokens ?? []) {
    held.set(`${t.instrument_key}:long`, Number(t.balance?.long ?? 0));
    held.set(`${t.instrument_key}:short`, Number(t.balance?.short ?? 0));
  }
  const out: Position[] = [];
  for (const p of r.positions) {
    const strategy = STRATEGY[p.instrument];
    if (p.taker !== account || !strategy) continue;
    const leg = strategy === "earn" ? "short" : "long";
    const key = instrumentKey(p);
    const fixing = r.fixings.get(`${p.asset}:${p.expiry}`);
    const size = Number(p.size);
    const base: Position = {
      id: p.id,
      asset: p.asset,
      strategy,
      legs: contractLegs(
        strategy,
        p.legs.map((l: any) => l.id),
      ),
      strikes: contractLegs(
        strategy,
        p.legs.map((l: any) => Number(l.strike)),
      ),
      expiry: p.expiry,
      size,
      premium: Number(p.premium),
      maker: makerName(p.maker),
      open: true,
      tradable: false,
      closedEarly: false,
      payout: 0,
      tx: p.open_tx,
    };
    /** a covered call that ends above its strike gives up part of the XLM: count it in USDC at the fixing */
    const xlmLost = (returned: number, collateral: number) => (fixing ? -(collateral - returned) * fixing : 0);

    if (p.status === "claimed") {
      out.push({
        ...base,
        open: false,
        payout: strategy === "earn" ? xlmLost(Number(p.writer_payout), Number(p.collateral)) : Number(p.holder_payout),
      });
      continue;
    }
    if (p.status !== "tokenized") {
      out.push(base);
      continue;
    }
    const balance = r.tokens ? (held.get(`${key}:${leg}`) ?? 0) : size;
    const mine = Math.min(size, balance);
    held.set(`${key}:${leg}`, balance - mine);
    if (mine > 1e-7) out.push({ ...base, size: mine, premium: (base.premium * mine) / size, tradable: true });
    const gone = size - mine;
    if (gone <= 1e-7) continue;
    const paid = r.redemptions.filter((x) => x.holder === account && x.instrument_key === key && x.leg === leg);
    const exits = r.exits.filter((x) => x.taker === account && x.instrument_key === key);
    const part = {
      ...base,
      id: mine > 1e-7 ? `${p.id}-closed` : p.id,
      size: gone,
      premium: (base.premium * gone) / size,
      open: false,
    };
    const perUnit = (rows: any[], amount: string, unit: string) => {
      const units = rows.reduce((a, x) => a + Number(x[unit]), 0);
      return units ? rows.reduce((a, x) => a + Number(x[amount]), 0) / units : 0;
    };
    if (exits.length)
      out.push({
        ...part,
        closedEarly: true,
        tx: exits[0].tx_hash ?? part.tx,
        payout: perUnit(exits, "premium", "size") * gone * (strategy === "earn" ? -1 : 1),
      });
    else if (paid.length) {
      const unit = perUnit(paid, "payout", "amount");
      out.push({ ...part, payout: strategy === "earn" ? xlmLost(unit * gone, gone) : unit * gone });
    } else out.push({ ...part, closedEarly: true }); // tokens moved to another account
  }
  return out;
}

const instrumentKey = (p: any) => `${p.instrument}:${p.legs.map((l: any) => l.id).join(":")}`;

/** Ids of the fills sold back in full before expiry. Tokens are fungible, so a taker's sales close its oldest fills first. */
export function soldBack(positions: any[], exits: any[]): Set<string> {
  const sold = new Map<string, { at: number; size: number }[]>();
  for (const x of exits) {
    const key = `${x.taker} ${x.instrument_key}`;
    sold.set(key, [...(sold.get(key) ?? []), { at: Date.parse(x.at), size: Number(x.size) }]);
  }
  const out = new Set<string>();
  for (const p of [...positions].sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at))) {
    if (p.status !== "tokenized") continue;
    let left = Number(p.size);
    for (const x of sold.get(`${p.taker} ${instrumentKey(p)}`) ?? []) {
      if (x.at < Date.parse(p.opened_at)) continue;
      const used = Math.min(left, x.size);
      left -= used;
      x.size -= used;
    }
    if (left <= 1e-7) out.add(p.id);
  }
  return out;
}

/** What the buyer of a put or a spread is paid at the fixing, in USDC. */
export function payoffAt(instrument: string, strikes: number[], size: number, fixing: number): number {
  const [lo, hi] = [Math.min(...strikes), Math.max(...strikes)];
  if (instrument === "Put") return Math.max(lo - fixing, 0) * size;
  if (instrument === "CallSpread") return Math.min(Math.max(fixing - lo, 0), hi - lo) * size;
  if (instrument === "PutSpread") return Math.min(Math.max(hi - fixing, 0), hi - lo) * size;
  return 0; // a covered call pays its buyer in XLM
}

export interface Ask {
  instrument: { type: string; legs: number[] };
  side: "buy" | "sell" | "sell_long" | "buy_back";
  size: string;
  /** what one unit can pay at most, in USDC: no sane buyer pays more */
  worth?: number;
}
/** A maker's answer. Every number comes from the quote it signed: the contract charges that, whatever else the maker says. */
export interface Offer {
  id: string;
  maker: string;
  color: string;
  premium: number;
  until: number;
  quote: any;
  signature: string;
}
const SIDES = ["buy", "sell", "sell_long", "buy_back"];
const SCALE = 1e7;

/** A maker that registered itself is named by its address: the name it gives itself is not ours to vouch for. */
export const openMakerName = (address: unknown) => `Maker ${String(address).slice(0, 4)}…${String(address).slice(-4)}`;

/** The offers that answer exactly what was asked, best first for the user. Anyone can register as a maker, so nothing unsigned is trusted. */
export function readOffers(res: any, ask: Ask): Offer[] {
  const size = Math.round(Number(ask.size) * SCALE);
  const pays = ask.side === "buy" || ask.side === "buy_back";
  return (res?.quotes ?? [])
    .flatMap((x: any): Offer[] => {
      const q = x.quote;
      const premium = Number(q?.premium) / SCALE;
      const answers =
        q?.instrument?.type === ask.instrument.type &&
        String(q.instrument.legs) === String(ask.instrument.legs) &&
        q.side === SIDES.indexOf(ask.side) &&
        Number(q.size) === size &&
        Number.isFinite(premium) &&
        premium >= 0;
      if (!answers || (pays && ask.worth !== undefined && premium > ask.worth * Number(ask.size))) return [];
      const known = MAKERS[makerIndex(x.maker_id)];
      return [
        {
          id: String(x.maker_id),
          maker: known?.name ?? openMakerName(q.maker),
          color: known?.color ?? "#6a4bb3",
          premium,
          until: Number(q.validUntil),
          quote: q,
          signature: x.signature,
        },
      ];
    })
    .sort((a: Offer, b: Offer) => (pays ? a.premium - b.premium : b.premium - a.premium));
}

/** The sentence again, with a total budget: the one it had is replaced. */
export function withBudget(sentence: string, usdc: string): string {
  const s = sentence
    .trim()
    .replace(
      /[\s,]*\b(?:max(?:imum)?|up to|at most)\.?\s+[\d.,]*\d\s*(?:usdc|\$)(?:\s+(?:(?:a|per|each)\s+week|in\s+(?:total|all)))?/i,
      "",
    )
    .replace(/[.,\s]+$/, "");
  return `${s}, max ${usdc} USDC in total`;
}

/** At most `n` of the dates, evenly spread from the first to the last. */
export const spread = (dates: number[], n: number): number[] =>
  dates.length <= n ? dates : Array.from({ length: n }, (_, i) => dates[Math.round((i * (dates.length - 1)) / (n - 1))]);

/** The smallest size the market contract takes (scripts/deploy.sh). */
export const MIN_SIZE: Record<Asset, number> = { XLM: 10, BTC: 0.0001 };

/**
 * A size typed by hand, or why it isn't one. The network counts in 7 decimals. A comma separates thousands (1,000) or, as
 * many people write it, decimals (0,002): reading the second as the first would ask for a thousand times too much.
 */
export function readSize(raw: string, least = 0, asset = ""): number | string {
  const text = raw.replace(/\s/g, "");
  const thousands = /^[1-9]\d{0,2}(,\d{3})+(\.\d*)?$/.test(text);
  const v = Number(thousands ? text.replaceAll(",", "") : text.replace(",", "."));
  if (!raw.trim() || !Number.isFinite(v) || v < 0.0001) return "Enter a size above 0.";
  if (v < least) return `The smallest option is ${least} ${asset}.`;
  if (v > 1e6) return "1,000,000 at most.";
  return Number(v.toFixed(6));
}
