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
  kind: "passkey" | "classic";
  address: string;
  /** sign and submit a prepared market call; resolves with the transaction hash once it is on the ledger */
  send(prepared: Prepared, progress: Progress): Promise<string>;
  /** claim the faucet, with the USDC trustline when the account needs one */
  fund(progress: Progress): Promise<void>;
  disconnect(): Promise<void>;
}

/** Only a passkey account can carry the agent's limits: they are rules of its smart contract. */
export interface AgentWallet extends Wallet {
  installRules(draft: AgentDraft, progress: Progress): Promise<{ rules: Policy["rules"]; txs: string[] }>;
  removeRule(rule: number): Promise<string>;
}
export const hasAgent = (w: Wallet | null): w is AgentWallet => w?.kind === "passkey";

export interface AgentDraft {
  asset: "XLM" | "BTC";
  /** allowed trades, as the agent names them */
  trades: ("buy_put" | "sell_covered_call")[];
  size: number;
  weeklyBudget: number;
  /** unix seconds */
  end: number;
  agentSigner: string;
  /** the market rule carries this name: it ties the owner's signature to one policy */
  ruleName: string;
  /** what the owner already signed: filled as it goes, so trying again after a refusal doesn't sign the same rule twice */
  installed: { rules: Policy["rules"]; txs: string[] };
}
