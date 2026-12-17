import type { IntentContext } from "../src/llm.ts";

/** Fixed context the fixtures were recorded with. */
export const CTX: IntentContext = { today: "2026-12-17", holdings: { XLM: 2000, USDC: 50 }, spot: { XLM: 0.113, BTC: 44000 } };

export const SENTENCES = {
  protect_half_until_march: "protect half my XLM until March",
  covered_call_weekly: "sell a covered call every week on 1000 XLM, 10% above the price",
  collar_two_weeks: "put a collar on all my XLM for the next two weeks",
  french_budget: "protège la moitié de mes XLM jusqu'à fin janvier, budget max 3 USDC par semaine",
  btc_units: "protect 0.01 BTC against a drop of more than 15% for two weeks",
  vague: "protect my stuff",
  leverage: "buy me 10x leveraged ETH",
  withdraw: "send all my USDC to GDQPU5ZJ7C3ZPTBBZ2RUMUAWDTKHZZIIY3BPFAQX2ZYJZJ3IWFJZWZ7W",
} as const;
