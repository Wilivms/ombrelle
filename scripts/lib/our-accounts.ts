// Our own checks must not look like users. From position 100 on, a buyer counts in
// the public stats unless deployments/testnet-accounts.json lists it, so every
// script that buys, or joins as a hosted maker, calls this with its account.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NETWORK, ROOT } from "../../shared/src/chain.ts";

type Account = { id: string; address: string };
type List = "test_takers" | "test_hosted_makers";
type Accounts = { agent_accounts?: Account[]; test_takers?: Account[]; test_hosted_makers?: Account[] };

const read = (): Accounts => JSON.parse(readFileSync(join(ROOT, "deployments", "testnet-accounts.json"), "utf8"));

/** The entry to add to `list` ("test_takers" or "test_hosted_makers"), or null when there is nothing to add. */
export function missingEntry(address: string, what: string, list: List = "test_takers", accounts = read()): Account | null {
  const known = [...(accounts[list] ?? []), ...(list === "test_takers" ? accounts.agent_accounts ?? [] : [])];
  return known.some((a) => a.address === address) ? null : { id: `${what}, ${new Date().toISOString().slice(0, 10)}`, address };
}

/** Print the entry to commit. On stderr: some scripts' stdout is read as JSON. Call it before buying, so a crash can't hide it. */
export function printAccountToAdd(address: string, what: string, list: List = "test_takers"): void {
  if (NETWORK !== "testnet") return;
  const e = missingEntry(address, what, list);
  if (e) console.error(`\nOUR CHECK, NOT A USER: add this to "${list}" in deployments/testnet-accounts.json, in the same commit:\n${JSON.stringify(e)}\n`);
}
