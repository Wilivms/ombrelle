/**
 * The steps of the Play page. The three trades are real testnet transactions, made by the visitor's own account. The two cheats
 * are answered by the live contracts. The loan already happened: its transactions are read again from Stellar.
 */
import demo from "../../deployments/testnet-loan-demo.json";
import { get, post } from "./api.ts";
import { day, num, strike, usd } from "./format.ts";
import {
  bestPrice,
  contractLegs,
  defaultStrike,
  expiries,
  INSTRUMENT,
  readOffers,
  strikesFor,
  type Ask,
  type Offer,
  type Position,
  type Strategy,
} from "./options.ts";
import { live, loadPositions } from "./store.ts";
import { connect, refresh, restoreSession, session } from "./wallet/session.ts";
import type { Progress, Wallet } from "./wallet/types.ts";

/** What a step found, kept as text and numbers: the page writes it. */
export interface Outcome {
  big: string;
  /** the contracts said no, as they should */
  refused?: boolean;
  lead: string;
  facts?: [string, string][];
  offers?: { maker: string; premium: number }[];
  /** what to open on the explorer */
  proofs?: [string, string][];
}
export interface Tools {
  say: Progress;
  /** the makers' answers, as soon as they are in */
  race: (offers: Offer[]) => void;
  /** the transactions of the earlier steps, by step id */
  tx: (step: string) => string | undefined;
}
export interface Step {
  id: string;
  name: string;
  does: string;
  title: string;
  text: string;
  button: string;
  /** the page to see more of it */
  more: [string, string];
  run: (t: Tools) => Promise<Outcome>;
}

const FLOOR_SIZE = 1000;
const CALL_SIZE = 10;
export const SENTENCE = "Protect half my XLM until March";

/**
 * The account that plays is always a throwaway one that signs by itself. A visitor's own passkey or wallet is left alone: it could
 * be short of XLM, and would ask for a signature at every trade.
 */
let player: Wallet | null = null;
/** the account that made the first trades of this game, if any: only it can sell what it bought */
let since: string | undefined;
export const resume = (address?: string) => void (since = address);
export const playing = () => player?.address ?? since;
export function newGame() {
  player = null;
  since = undefined;
}
async function account(say: Progress): Promise<Wallet> {
  if (player) return player;
  if (!session.wallet) await restoreSession(0);
  const first = !session.wallet;
  if (first) await connect("instant", say);
  const w = session.wallet;
  const b = session.balances;
  if (w?.kind === "instant" && (w.address === since || (!since && (first || (b && b.USDC >= 10 && b.XLM >= 18)))))
    return (player = w);
  const { gameAccount } = await import("./wallet/instant.ts");
  const own = gameAccount(!since);
  if (own.address !== since) await own.fund(say);
  return (player = own);
}

/** An option the makers are quoting now: the one Trade would open on. */
function pick(strategy: Strategy, size: number) {
  const dates = expiries(live.series, "XLM", Date.now() / 1000);
  for (const expiry of [dates[Math.min(2, dates.length - 1)], ...dates]) {
    const chain = strikesFor(live.series, "XLM", strategy, expiry);
    const s = chain.find((x) => x.strike === defaultStrike(chain, strategy, live.spot.XLM));
    if (s && bestPrice(chain, s, strategy, size)) return s;
  }
  throw new Error("No maker is quoting right now. Try again in a moment.");
}

/** Ask every maker, take the best signed quote, and send the trade. */
async function trade(ask: Ask & { worth?: number }, t: Tools) {
  const w = await account(t.say);
  t.say("Asking every maker");
  const offers = readOffers(
    await post("/api/rfq", { instrument: ask.instrument, side: ask.side, size: ask.size, taker: w.address }),
    ask,
  );
  if (!offers.length) throw new Error("No maker answered this time. Try again in a moment.");
  t.race(offers);
  t.say("Taking the best price");
  const [{ quote, signature }] = offers;
  const prepared = await post("/api/fill/prepare", { taker: w.address, quote, signature });
  const tx = await w.send(prepared, t.say);
  if (w === session.wallet) void refresh();
  return { offers, tx };
}
const names = (offers: Offer[]) => offers.map(({ maker, premium }) => ({ maker, premium }));
/** What the first step bought. The indexer lists it a few seconds after the trade. */
async function bought(tx: string, owner: string): Promise<Position> {
  for (let i = 0; i < 20; i++) {
    const p = (await loadPositions(owner).catch(() => [])).find((x) => x.tx === tx);
    if (p?.tradable) return p;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("Your option isn't listed yet. Try again in a few seconds.");
}

const horizon = async (tx: string) => {
  const r = await fetch(`https://horizon-testnet.stellar.org/transactions/${tx}`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error("Stellar's public server didn't answer. Try again in a moment.");
  return (await r.json()) as { successful: boolean; created_at: string };
};
const clock = (iso: string) => `${iso.slice(11, 19)} UTC`;

async function cheat(trick: "agent" | "price") {
  const { attempt } = await import("./cheat.ts");
  const v = await attempt(trick, pick("protect", FLOOR_SIZE));
  if (v.ok) throw new Error("The contract didn't refuse this time, which we didn't expect. Try again.");
  return v;
}

export const STEPS: Step[] = [
  {
    id: "buy",
    name: "Buy a floor",
    does: "Makers compete, the best price wins",
    title: "You hold XLM. Put a floor under it",
    text: `If XLM ends below your floor, you are paid the difference in USDC. Every market maker is asked for a signed price on ${num(FLOOR_SIZE)} XLM, and the best one wins.`,
    button: "Buy the floor",
    more: ["trade", "Trade"],
    async run(t) {
      await account(t.say);
      const s = pick("protect", FLOOR_SIZE);
      const { offers, tx } = await trade(
        { instrument: { type: INSTRUMENT.protect, legs: [s.id] }, side: "buy", size: String(FLOOR_SIZE), worth: s.strike },
        t,
      );
      return {
        big: "Covered",
        lead: `If XLM ends below ${strike("XLM", s.strike)} on ${day(s.expiry)}, you are paid the difference on ${num(FLOOR_SIZE)} XLM. ${offers[0].maker} gave the best price, and everything it could owe you is already locked.`,
        facts: [["You paid", `${usd(offers[0].premium)} USDC`]],
        offers: names(offers),
        proofs: [["Your trade", tx]],
      };
    },
  },
  {
    id: "sell",
    name: "Sell it back",
    does: "No need to wait for the end",
    title: "Changed your mind? Sell it back",
    text: "Your option is a token in your account. The makers bid for it, and you are paid at once.",
    button: "Sell it back",
    more: ["positions", "Positions"],
    async run(t) {
      const first = t.tx("buy");
      if (!first) throw new Error("Buy the floor first: this step sells it back.");
      const w = await account(t.say);
      t.say("Finding your option");
      const p = await bought(first, w.address);
      const { offers, tx } = await trade(
        {
          instrument: { type: INSTRUMENT.protect, legs: contractLegs("protect", p.legs) },
          side: "sell_long",
          size: p.size.toFixed(7),
        },
        t,
      );
      return {
        big: "Sold",
        lead: `${offers[0].maker} bought it from you. The gap with what you paid is the makers' margin.`,
        facts: [
          ["You had paid", `${usd(p.premium)} USDC`],
          ["You got back", `${usd(offers[0].premium)} USDC`],
        ],
        offers: names(offers),
        proofs: [["The sale", tx]],
      };
    },
  },
  {
    id: "earn",
    name: "Get paid on your XLM",
    does: "Sell a covered call",
    title: "Get paid on the XLM you hold",
    text: `You agree to sell ${CALL_SIZE} XLM at a higher price, and you are paid today for it. Your XLM is locked in the contract until then.`,
    button: `Earn on ${CALL_SIZE} XLM`,
    more: ["trade", "Trade"],
    async run(t) {
      await account(t.say);
      const s = pick("earn", CALL_SIZE);
      const { offers, tx } = await trade(
        { instrument: { type: INSTRUMENT.earn, legs: [s.id] }, side: "sell", size: String(CALL_SIZE), worth: s.strike },
        t,
      );
      return {
        big: "Paid",
        lead: `The money is yours whatever happens. Your gains on these ${CALL_SIZE} XLM stop at ${strike("XLM", s.strike)}, on ${day(s.expiry)}.`,
        facts: [["You received", `${usd(offers[0].premium)} USDC`]],
        offers: names(offers),
        proofs: [["Your trade", tx]],
      };
    },
  },
  {
    id: "ask",
    name: "Ask the agent",
    does: "One sentence becomes limits",
    title: "Say it, and an agent does it",
    text: `Too many choices? Write what you want: “${SENTENCE}”. An AI turns it into limits, and you sign them once.`,
    button: "Ask the agent",
    more: ["protect", "Protect"],
    async run({ say }) {
      say("The agent is reading");
      const a = await post("/api/agent/intent", { sentence: SENTENCE });
      const floor = a.protection;
      const max = a.required_limits?.market_limits;
      if (a.decision !== "policy" || !floor || !max)
        throw new Error("The agent asked a question instead. Try again, or skip it.");
      return {
        big: "Understood",
        lead: "These are its limits, on our demo account's XLM. The account's own contract enforces them. You would sign them with a passkey, on Protect.",
        facts: [
          ["Floor", `${strike("XLM", Number(floor.floor_usd))} USD on ${num(Math.floor(Number(a.policy.size)))} XLM`],
          ["Holds until", day(floor.holds_until, { day: "numeric", month: "long", year: "numeric" })],
          ["Most it can spend", `${usd(Number(max.max_premium_per_period))} USDC`],
        ],
      };
    },
  },
  {
    id: "agent",
    name: "Turn the agent bad",
    does: "It asks for 100 times its limit",
    title: "Now suppose the agent goes wrong",
    text: "Someone tricks the AI, or it makes a mistake. We take the demo account's agent and make it ask for 100 times what its owner allowed. The live contract answers; nothing is spent.",
    button: "Overspend as the agent",
    more: ["ledger", "Ledger"],
    async run({ say }) {
      say("Trading as the agent");
      const v = await cheat("agent");
      return {
        big: "Refused",
        refused: true,
        lead: "The live contract on the account said no. It doesn't matter what the AI was told.",
        facts: [
          ["Allowed", `${num(v.facts.limit)} XLM a trade`],
          ["Asked for", `${num(v.facts.tried)} XLM`],
          ["The contract said", v.answer],
        ],
      };
    },
  },
  {
    id: "price",
    name: "Cheat a maker",
    does: "Halve the price it signed",
    title: "Your turn to cheat",
    text: "Take a real quote, halve its price, and show it to the live contract. Nothing is spent.",
    button: "Pay half price",
    more: ["home", "Home, for three more tricks"],
    async run({ say }) {
      say("Editing a maker's quote");
      const v = await cheat("price");
      return {
        big: "Refused",
        refused: true,
        lead: "The maker's signature covers every number. Change one, and it no longer matches.",
        facts: [
          ["Signed for", `${usd(v.facts.price)} USDC`],
          ["You sent", `${usd(v.facts.half)} USDC`],
          ["The contract said", v.answer],
        ],
      };
    },
  },
  {
    id: "loan",
    name: "Save a loan",
    does: "An option repays it, with nobody there",
    title: "The option that repaid a loan",
    text: "On 27 December, one of our test loans was a 9 % fall away from liquidation. Its owner held an option and had signed one rule. Your browser asks Stellar what happened next.",
    button: "See what happened",
    more: ["loans", "Loans, to cover one of yours"],
    async run({ say }) {
      say("Asking Stellar");
      const { txs, guard } = demo.loans.settles;
      const theft = demo.attack.on_chain.tx;
      const [paid, repaid, stolen] = await Promise.all([txs.settled, txs.repaid, theft].map(horizon));
      if (!paid.successful || !repaid.successful || stolen.successful)
        throw new Error("Stellar's answer isn't the one we recorded.");
      const wait = Math.round((Date.parse(repaid.created_at) - Date.parse(paid.created_at)) / 1000);
      return {
        big: `Repaid in ${wait} s`,
        lead: "The agent could only use the money the option had earned. We then tried to repay with the owner's own USDC, using the agent's real key: the contract refused.",
        facts: [
          ["The option paid out", clock(paid.created_at)],
          ["The agent repaid", `${usd(guard.repaid)} USDC, ${clock(repaid.created_at)}`],
        ],
        proofs: [
          ["The settlement", txs.settled],
          ["The repayment", txs.repaid],
          ["The refused theft", theft],
        ],
      };
    },
  },
  {
    id: "check",
    name: "Check us",
    does: "Your browser asks Stellar, not us",
    title: "Don't take our word for it",
    text: "Your browser compares what this site says with Stellar's public servers and GitHub: the contracts' code, the locked money, the last settlements.",
    button: "Run the checks",
    more: ["ledger", "Ledger, for each check"],
    async run({ say }) {
      const { checks } = await import("./proof.ts");
      const stats = live.stats ?? (await get("/api/indexer/stats"));
      const all = checks(Number(stats.locked_collateral.USDC ?? 0), live.fixings);
      let done = 0;
      say(`Checking, 0 of ${all.length}`);
      const results = await Promise.all(
        all.map((c) =>
          c
            .run()
            .then(
              (r) => r.ok,
              () => null,
            )
            .finally(() => say(`Checking, ${++done} of ${all.length}`)),
        ),
      );
      const right = results.filter((x) => x === true).length;
      const silent = results.filter((x) => x === null).length;
      return {
        big: `${right} of ${all.length} true`,
        refused: results.includes(false),
        lead: silent
          ? `${silent === 1 ? "One server" : `${silent} servers`} didn't answer, which proves nothing either way.`
          : "None of these answers came from our servers.",
      };
    },
  },
];
