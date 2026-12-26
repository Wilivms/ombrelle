/**
 * "Check us": what the site says, compared with the chain, from the visitor's browser. Nothing here goes through our servers:
 * the answers come from Stellar's public RPC and Horizon, and from GitHub. The two figures checked are the ones on the page.
 */
import deployment from "../../deployments/testnet.json";
import { CONTRACTS, REPO, contractUrl, txUrl } from "./config.ts";
import type { Fixing } from "./store.ts";
import { balances, codeHash, read, u32, u64 } from "./wallet/chain.ts";

export interface Check {
  claim: string;
  /** what was found, once asked */
  run: () => Promise<{ ok: boolean; found: string }>;
  url: string;
}
/** The agent's over-the-limit trade of README.md, which had to fail. */
const REFUSED = "ccde8c279f5712399bbecd12b4acbeddd129f0eb55adb337cd8a7fc8403f0bff";

const json = async (url: string) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
  return r.json();
};
const runs = (contract: string, published: string) => async () => {
  const hash = await codeHash(contract);
  return { ok: hash === published, found: `On-chain code ${hash.slice(0, 8)}…, published ${published.slice(0, 8)}…` };
};

export function checks(lockedUsdc: number, fixings: Fixing[]): Check[] {
  const last = (["XLM", "BTC"] as const).flatMap((asset, i) => {
    const f = fixings.filter((x) => x.asset === asset).sort((a, b) => b.expiry - a.expiry)[0];
    return f ? [{ f, i }] : [];
  });
  return [
    {
      claim: "The market runs the code we publish",
      run: runs(CONTRACTS.market, deployment.market_wasm),
      url: contractUrl(CONTRACTS.market),
    },
    {
      claim: "So does the contract that sets the final prices",
      run: runs(CONTRACTS.oracleGuard, deployment.oracle_guard_wasm),
      url: contractUrl(CONTRACTS.oracleGuard),
    },
    {
      claim: "So does the contract that limits the agent",
      run: runs(CONTRACTS.marketLimits, deployment.policy_market_limits_wasm),
      url: contractUrl(CONTRACTS.marketLimits),
    },
    {
      claim: "GitHub built that market code from our repository",
      run: async () => {
        const { attestations } = await json(
          `https://api.github.com/repos/${REPO.split("github.com/")[1]}/attestations/sha256:${deployment.market_wasm}`,
        );
        const n = attestations?.length ?? 0;
        return {
          ok: n > 0,
          found: n ? "GitHub holds a signed build record for this exact file" : "GitHub has no build record for this file",
        };
      },
      url: `${REPO}/attestations`,
    },
    {
      claim: "The money the options may owe is in the contract",
      run: async () => {
        const { USDC } = await balances(CONTRACTS.market);
        const n = (v: number) => Math.floor(v).toLocaleString("en-US");
        return { ok: USDC >= lockedUsdc, found: `${n(USDC)} USDC held, ${n(lockedUsdc)} locked for open options` };
      },
      url: contractUrl(CONTRACTS.market),
    },
    ...last.map(({ f, i }) => ({
      claim: `The last ${f.asset} settlement is the one we show`,
      run: async () => {
        const s = await read(CONTRACTS.oracleGuard, "settlement", [u32(i), u64(f.expiry)]);
        const price = s ? Number(s.price) / 1e14 : 0;
        const digits = f.asset === "XLM" ? 6 : 2;
        return {
          ok: Math.abs(price / f.price - 1) < 1e-9,
          found: s
            ? `${price.toFixed(digits)} on-chain, from ${s.used.length} ${s.used.length === 1 ? "source" : "sources"}`
            : "No settlement on-chain",
        };
      },
      url: txUrl(f.tx),
    })),
    {
      claim: "An agent that went over its limit was refused",
      run: async () => {
        const t = await json(`https://horizon-testnet.stellar.org/transactions/${REFUSED}`);
        return {
          ok: t.successful === false,
          found: t.successful ? "This transaction went through" : "Stellar recorded the trade as failed",
        };
      },
      url: txUrl(REFUSED),
    },
  ];
}
