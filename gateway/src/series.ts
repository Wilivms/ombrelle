// Is a series listed and not expired? The gateway asks before any maker sees an RFQ (SECURITY.md O1).
// Listed series come from the indexer. A miss reads the list again (a series may just have been listed),
// at most once every `minGapMs`, and concurrent misses share one read: a burst of unknown ids from many
// IPs costs the indexer one request, not one per RFQ.

export type ListSeries = () => Promise<{ id: number; expiry: number; asset?: "XLM" | "BTC" }[]>;

export function seriesChecker(list: ListSeries, nowMs: () => number = Date.now, minGapMs = 3000) {
  let at = -Infinity;
  let expiry = new Map<number, number>();
  let assets = new Map<number, "XLM" | "BTC" | undefined>();
  let inflight: Promise<void> | null = null;
  const all = (legs: number[]) => legs.every((l) => (expiry.get(l) ?? 0) > nowMs() / 1000);
  async function seriesLive(legs: number[]): Promise<boolean> {
    if (all(legs)) return true;
    if (!inflight && nowMs() - at > minGapMs) {
      inflight = list()
        .then((rows) => {
          expiry = new Map(rows.map((s) => [Number(s.id), Number(s.expiry)]));
          assets = new Map(rows.map((s) => [Number(s.id), s.asset]));
          at = nowMs();
        })
        .finally(() => (inflight = null));
    }
    if (inflight) await inflight;
    return all(legs);
  }
  return Object.assign(seriesLive, { asset: (leg: number) => assets.get(leg) });
}
