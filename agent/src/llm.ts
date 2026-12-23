// Sentence -> Intent with Claude (structured outputs), behind an interface so
// tests replay recorded responses instead of calling the API.
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { IntentSchema, type Intent, type Holdings } from "./policy.ts";

export const MODEL = process.env.AGENT_MODEL ?? "claude-opus-5-5";

export interface IntentContext {
  today: string; // YYYY-MM-DD (UTC)
  holdings: Holdings;
  spot: { XLM: number; BTC: number };
}

export interface IntentModel {
  parse(sentence: string, ctx: IntentContext): Promise<{ intent: Intent; model: string; raw: string }>;
}

export const SYSTEM = `You turn one sentence from a user of Ombrelle into a structured protection policy.

Ombrelle is an options venue on Stellar: European, cash-settled options on XLM and BTC, settled in USDC, with expiries at 08:00 UTC: daily ones about 5 days ahead, the next Fridays, and the last Friday of each month.
An agent executes the policy for the user through RFQ. Protection is one put bought once, with a fixed strike, to the last listed expiry on or before the end date (a floor that does not move). Covered calls are sold and rolled about weekly.
Hard limits (assets, sizes, premium, expiry) are enforced on-chain by the user's smart account, not by you.

You support exactly three strategies:
- protective_put: buy one put on an asset the user holds, to protect it against a fall until the end date. put_strike_pct is the put strike as a fraction of today's spot (0.90 = a floor 10 % below today's price).
- covered_call_weekly: sell covered calls on XLM the user holds, to earn premium, rolled about weekly. call_strike_pct is the call strike as a fraction of spot (1.05 = sells upside above +5 %). XLM only.
- collar: both at once (protective put financed by a covered call). XLM only.

Fields:
- size_mode "fraction" with size_value in (0, 1] means a share of the user's holdings ("half my XLM" = 0.5). size_mode "units" means an amount of the asset ("10000 XLM").
- end_date is YYYY-MM-DD (UTC). Resolve relative dates against today. "until March" means the first day of that month. "every week" with no end means 4 weeks from today.
- put_strike_pct / call_strike_pct: null unless the user states a level.
- max_total_premium_usdc: the total the user will pay for protection, null unless they state a total ("at most 20 USDC"). max_premium_per_week_usdc: null unless they state a weekly amount ("1 USDC a week"). Never fill both from one number.
- message: one or two short sentences for the user, in their language. For a policy, restate it plainly (amount, protection level or strike, end date, and the budget if the user gave one). Do not state the floor price, the expiry date or the cost: the app adds them after your message, from live data. Never say there is no budget, cap or limit: when the user gives none, a default budget applies, and the app states it.

Decide:
- "policy" when the request clearly maps to one strategy, an asset, a size and an end date (use the defaults above for anything else).
- "clarify" when something essential is missing or ambiguous (which asset, how much, or protect vs earn). Ask one precise question in message. policy is null.
- "refuse" when the request is out of scope: other assets, leverage, speculation without the asset, spot trading, transfers or withdrawals, anything that is not hedging or covered-call income on assets the user holds. Explain briefly in message. policy is null.`;

const userPrompt = (sentence: string, ctx: IntentContext) =>
  `Today: ${ctx.today}
User holdings in the smart account: ${ctx.holdings.XLM} XLM, ${ctx.holdings.USDC} USDC${ctx.holdings.BTC ? `, ${ctx.holdings.BTC} BTC` : ""}
Spot: XLM ${ctx.spot.XLM} USD, BTC ${ctx.spot.BTC} USD

User sentence:
<sentence>${sentence}</sentence>`;

export class ClaudeIntentModel implements IntentModel {
  private client: Anthropic;
  private record?: string;
  constructor(opts: { recordTo?: string } = {}) {
    this.client = new Anthropic();
    this.record = opts.recordTo;
  }

  async parse(sentence: string, ctx: IntentContext) {
    // server-side fallbacks: if the model declines, the API re-runs the request on
    // a fallback model chosen by refusal category, inside the same call
    const res = await this.client.beta.messages.parse({
      model: MODEL,
      max_tokens: 4000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low", format: betaZodOutputFormat(IntentSchema) },
      system: SYSTEM,
      messages: [{ role: "user", content: userPrompt(sentence, ctx) }],
    });
    if (res.stop_reason === "refusal") {
      const intent: Intent = { decision: "refuse", message: "This request can't be handled.", policy: null };
      return { intent, model: res.model, raw: JSON.stringify({ stop_reason: "refusal" }) };
    }
    const intent = res.parsed_output;
    if (!intent) throw new Error(`model returned no parsable intent (stop_reason ${res.stop_reason})`);
    const raw = JSON.stringify(intent);
    if (this.record) {
      mkdirSync(dirname(this.record), { recursive: true });
      writeFileSync(this.record, JSON.stringify({ sentence, ctx, model: res.model, intent }, null, 2) + "\n");
    }
    return { intent, model: res.model, raw };
  }
}

/** Replays recorded Claude responses (agent/test/fixtures/*.json). */
export class FixtureModel implements IntentModel {
  private bySentence = new Map<string, { model: string; intent: Intent }>();
  constructor(files: string[]) {
    for (const f of files) {
      const j = JSON.parse(readFileSync(f, "utf8"));
      // fixtures recorded before max_total_premium_usdc existed: the model was never asked for it, so it is null
      const intent = j.intent?.policy && !("max_total_premium_usdc" in j.intent.policy) ? { ...j.intent, policy: { ...j.intent.policy, max_total_premium_usdc: null } } : j.intent;
      this.bySentence.set(j.sentence, { model: j.model, intent: IntentSchema.parse(intent) });
    }
  }
  async parse(sentence: string) {
    const r = this.bySentence.get(sentence);
    if (!r) throw new Error(`no fixture for: ${sentence}`);
    return { intent: r.intent, model: r.model, raw: JSON.stringify(r.intent) };
  }
}
