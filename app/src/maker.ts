/** A maker of your own (docs/api.md, /api/hosted): what the page works out, without the DOM. */
import { day, num, strike, usd, type Asset } from "./format.ts";

export interface Rules {
  assets: Asset[];
  instruments: ("Put" | "CoveredCall" | "CallSpread" | "PutSpread")[];
  sides: ("sell" | "buy")[];
  vol_markup_pct: number;
  half_spread_pct: number;
  max_quote_usdc: number;
  max_in_use_usdc: number;
  max_tenor_days: number;
  paused: boolean;
}
export interface Sample {
  asset: Asset;
  instrument: Rules["instruments"][number];
  side: "sell" | "buy";
  strikes: string[];
  expiry: number;
  your_price: string;
  reference_price: string;
}
export interface Preview {
  samples: Sample[];
  warnings: { code: string; detail: string }[];
  max_loss_usdc: number;
}
/** POST /api/hosted/intent */
export interface MakerAnswer {
  decision: "rules" | "clarify" | "refuse" | "invalid";
  message: string;
  problems?: string[];
  summary?: string;
  rules?: Rules;
  working_capital_usdc?: number;
  preview?: Preview;
}
/** GET /api/hosted/makers/:owner */
export interface MakerStatus {
  owner: string;
  state: "none" | "not_joined" | "starting" | "live" | "paused" | "elsewhere";
  in_force: { version: string; rules: Rules } | null;
  vault_usdc: string;
  in_use_usdc: string | null;
  bond_usdc: string;
  balance_usdc: string;
  max_loss_usdc: string;
  samples: Sample[];
  recent_quotes: { at: number; instrument: { type: string }; side: string; size: string; premium?: string; refused?: string }[];
  last_24h: { asked: number; quoted: number; won: number };
}

/** The bond is paid on joining and given back on leaving. */
export const isMaker = (s: MakerStatus | null): s is MakerStatus => !!s && Number(s.bond_usdc) > 0;
/** Everything the account has in its maker: vault, what backs the options it sold, and the bond. */
export const inMaker = (s: MakerStatus) => Number(s.vault_usdc) + Number(s.in_use_usdc ?? 0) + Number(s.bond_usdc);

export const BOND = 100;
/** One gift of working capital per account (POST /api/hosted/grant). */
export const GRANT = 200;

const cents = (v: number) => Math.round(v * 100) / 100;

/** What is left to pay in before the maker can start: working capital and bond, minus what the vault already holds. */
export function toDeposit(capital: number, s: Pick<MakerStatus, "vault_usdc" | "bond_usdc">): number {
  if (Number(s.bond_usdc) > 0) return 0; // already a maker: new rules move no money
  return Math.max(0, cents(capital + BOND - Number(s.vault_usdc)));
}

/** The most this account can put to work, in whole USDC, once its bond is set aside. */
export const affordable = (balance: number, s: Pick<MakerStatus, "vault_usdc">) =>
  Math.max(0, Math.floor(balance + Number(s.vault_usdc) - BOND));

/** The same rules on less money: a quote may not use more than there is. */
export const onCapital = (r: Rules, capital: number): Rules => ({
  ...r,
  max_in_use_usdc: Math.min(r.max_in_use_usdc, capital),
  max_quote_usdc: Math.min(r.max_quote_usdc, capital),
});

const NAMES = { Put: "put", CoveredCall: "covered call", CallSpread: "call spread", PutSpread: "put spread" } as const;
const list = (x: string[]) => (x.length < 2 ? x.join("") : `${x.slice(0, -1).join(", ")} and ${x.at(-1)}`);

/** "Sells XLM puts" */
export const trades = (r: Rules) => {
  const verb = list([...r.sides].sort().reverse().map((s) => (s === "sell" ? "sells" : "buys"))); // prettier-ignore
  return `${verb[0].toUpperCase()}${verb.slice(1)} ${list(r.assets)} ${list(r.instruments.map((i) => `${NAMES[i]}s`))}`;
};

/** Unit prices are tiny: show them for a size people trade. */
export const PACK: Record<Asset, number> = { XLM: 1000, BTC: 0.01 };
export const packOf = (s: Sample) => ({
  what: `${num(PACK[s.asset])} ${s.asset} ${NAMES[s.instrument]}, ${s.strikes.map((k) => strike(s.asset, Number(k))).join(" to ")}`,
  when: day(s.expiry, { day: "numeric", month: "short" }),
  yours: usd(Number(s.your_price) * PACK[s.asset]),
  reference: usd(Number(s.reference_price) * PACK[s.asset]),
});

const REFUSED: Record<string, string> = {
  paused: "Paused",
  not_in_rules: "Not in its rules",
  max_quote: "Too big for one quote",
  max_in_use: "Its limit in use is reached",
  max_tenor: "Too far away",
  maker_collateral: "Not enough in the vault",
  too_close_to_expiry: "Too close to expiry",
  premium_too_small: "Too small to price",
  no_bid: "Worth nothing at its price",
};
export const answerText = (q: MakerStatus["recent_quotes"][number]) =>
  q.premium !== undefined ? `${usd(Number(q.premium))} USDC` : (REFUSED[q.refused ?? ""] ?? "No price");
export const askedFor = (q: MakerStatus["recent_quotes"][number]) =>
  `${num(Number(q.size))} ${NAMES[q.instrument.type as keyof typeof NAMES] ?? q.instrument.type}`;
