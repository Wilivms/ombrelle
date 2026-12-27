import { GATEWAY } from "./config.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly body: any;
  constructor(status: number, body: any) {
    super(explain(status, body));
    this.status = status;
    this.body = body;
  }
}

/** The transaction was sent, and nobody knows yet if it landed. Never say "failed" here: the user would pay twice. */
export class Unconfirmed extends Error {
  constructor(hash?: string) {
    super(
      `Stellar hasn't confirmed this yet, and it may still go through${hash ? ` (${hash.slice(0, 8)}…)` : ""}. Check your positions before trying again.`,
    );
  }
}

/** Contract error numbers a user can meet, in words. */
const CONTRACT_ERRORS: [RegExp, string][] = [
  [
    /#10\b.*balance|\[C\w+#10, C\w+#10\]|resulting balance is not within|InsufficientBalance|balance is not sufficient/i,
    "Your balance is too low for this trade.",
  ],
  [/quote_invalid|expired/i, "The quote expired. Ask for new ones."],
  [/rule_still_installed/, "Stellar still shows the rule on your account. Wait a few seconds, then press Revoke again."],
  [/chain_unreadable/, "Stellar isn't answering. The agent's rule is already off your account; press Revoke again in a moment."],
  [/trustline/i, "Your wallet has no USDC trustline yet. Get test USDC first."],
];

function explain(status: number, body: any): string {
  if (status === 0) return "The testnet gateway isn't answering. Check your connection and try again.";
  if (status === 429) {
    if (body?.error === "already_claimed")
      return `This account already got its test funds. Next ones ${when(body.next_claim_at)}.`;
    if (body?.error === "already_granted") return "This account already got its working capital.";
    if (body?.error === "daily_cap" || body?.error === "treasury_low") return "No more test USDC to give today.";
    return `Too many requests. Try again in ${body?.retry_after_s ?? 30} s.`;
  }
  const text = [body?.error, body?.detail, ...(body?.problems ?? [])].filter(Boolean).join(" ");
  for (const [re, message] of CONTRACT_ERRORS) if (re.test(text)) return message;
  return body?.detail ?? body?.message ?? body?.error ?? `The gateway answered ${status}.`;
}
const when = (iso?: string) =>
  iso ? `on ${new Date(iso).toLocaleString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit" })}` : "tomorrow";

async function request<T>(path: string, init: RequestInit, timeoutMs: number): Promise<T> {
  let res: Response;
  try {
    res = await fetch(GATEWAY + path, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new ApiError(0, null);
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, body);
  return body as T;
}

export const get = <T = any>(path: string) => request<T>(path, {}, 20_000);
export const post = <T = any>(path: string, body: unknown = {}) =>
  request<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, 120_000);

/** Send a signed transaction. Losing the answer on the way back doesn't mean it wasn't sent. */
export async function submit(path: string, body: unknown): Promise<string> {
  try {
    return (await post<{ hash: string }>(path, body)).hash;
  } catch (e) {
    throw e instanceof ApiError && e.status === 0 ? new Unconfirmed() : e;
  }
}
