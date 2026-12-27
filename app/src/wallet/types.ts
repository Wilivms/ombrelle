import type { xdr } from "@stellar/stellar-sdk";
import type { Policy } from "../store.ts";

/** What the gateway's /api/fill/prepare returns for the taker to sign. */
export interface Prepared {
  func: string;
  auth: string[];
  latest_ledger: number;
}
export interface Balances {
  XLM: number;
  USDC: number;
}
/** Progress text while a wallet works ("Waiting for your passkey"). */
export type Progress = (text: string) => void;

export interface Wallet {
  /** `instant`: a throwaway key made in this browser */
  kind: "passkey" | "classic" | "instant";
  address: string;
  /** sign and submit a prepared market call; resolves with the transaction hash once it is on the ledger */
  send(prepared: Prepared, progress: Progress): Promise<string>;
  /** claim the faucet, with the USDC trustline when the account needs one */
  fund(progress: Progress): Promise<void>;
  disconnect(): Promise<void>;
}

/** Only a passkey account can carry the agent's limits: they are rules of its smart contract. */
export interface AgentWallet extends Wallet {
  /** the loan guard's one rule (docs/loan-guard.md); resolves with the id the account gave it */
  installGuard(g: GuardTerms): Promise<{ rule: number; tx: string }>;
  /** sign and send any call for this account that the gateway relays */
  call(func: xdr.HostFunction, progress: Progress): Promise<string>;
  installRules(draft: AgentDraft, progress: Progress): Promise<{ rules: Policy["rules"]; txs: string[] }>;
  removeRule(rule: number): Promise<string>;
  /** a second, quantum-safe key that must sign everything the owner signs (docs/quantum.md) */
  hasSecondKey(): Promise<boolean>;
  addSecondKey(progress: Progress): Promise<string>;
  removeSecondKey(progress: Progress): Promise<string>;
}
export const hasAgent = (w: Wallet | null): w is AgentWallet => w?.kind === "passkey";

/** What a token rule allows: payments to the market contract only. */
export interface TransferLimits {
  max_per_transfer: number;
  max_per_period: number;
  period_ledgers: number;
}
/** The exact limits the owner signs, worked out by the agent (docs/api.md) and shown on screen before signing. */
export interface AgentLimits {
  /** allowed trades, as the agent names them */
  trades: ("buy_put" | "sell_covered_call")[];
  budget: { kind: "total" | "weekly" };
  market_limits: {
    allowed_trades: number;
    assets: { asset: "XLM" | "BTC"; max_size_per_fill: number; max_size_per_period: number }[];
    max_premium_per_fill: number;
    max_premium_per_period: number;
    period_ledgers: number;
    max_expiry: number;
  };
  usdc_transfer: TransferLimits | null;
  xlm_transfer: TransferLimits | null;
}

export interface AgentDraft {
  limits: AgentLimits;
  /** unix seconds */
  end: number;
  agentSigner: string;
  /** the market rule carries this name: it ties the owner's signature to one policy */
  ruleName: string;
  /** what the owner already signed: filled as it goes, so trying again after a refusal doesn't sign the same rule twice */
  installed: { rules: Policy["rules"]; txs: string[] };
}

/** What the owner signs for a loan guard. The contracts it names are the site's own, never the server's answer. */
export interface GuardTerms {
  agentSigner: string;
  series: number;
  strike: number;
  expiry: number;
  size: number;
  /** nothing is sold while XLM is above this */
  trigger: number;
}
