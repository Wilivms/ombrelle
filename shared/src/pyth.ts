// Pyth Pro (Lazer) historical signed updates for an exact timestamp.
// The `leEcdsa` payload is verified on-chain by the Pyth verifier contract
// through oracle_guard.submit_pyth. Needs PYTH_API_KEY (BTC/ETH entitled).
export const PYTH_FEEDS: Record<number, number> = { 1: 1 }; // underlying BTC -> Pyth feed 1; XLM not entitled

export interface PythUpdate {
  hex: string;
  price: bigint;
  exponent: number;
  timestampUs: bigint;
}

export async function pythUpdateAt(feedId: number, tSecs: number, apiKey = process.env.PYTH_API_KEY): Promise<PythUpdate | null> {
  if (!apiKey) throw new Error("PYTH_API_KEY not set");
  const r = await fetch("https://pyth-lazer.dourolabs.app/v1/price", {
    signal: AbortSignal.timeout(15_000),
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      timestamp: tSecs * 1_000_000,
      priceFeedIds: [feedId],
      properties: ["price", "exponent"],
      formats: ["leEcdsa"],
      channel: "fixed_rate@200ms",
      jsonBinaryEncoding: "hex",
      parsed: true,
    }),
  });
  if (r.status === 404) return null; // not available (yet)
  if (!r.ok) throw new Error(`pyth ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j: any = await r.json();
  const feed = j.parsed?.priceFeeds?.[0];
  if (!j.leEcdsa?.data || !feed?.price) return null;
  return { hex: j.leEcdsa.data, price: BigInt(feed.price), exponent: feed.exponent, timestampUs: BigInt(j.parsed.timestampUs) };
}
