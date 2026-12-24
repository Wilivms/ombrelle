// A few seconds of memory for the public reads every open page repeats (makers' surfaces, stats, series): one upstream
// request serves all of them, and concurrent ones share it. Only plain questions about the market are kept: anything
// about one account, position or token is always read fresh, so a trade shows up at once.

const SHARED = /^\/api\/(status|makers|makers\/[^/]+\/surface|indexer\/(stats|series|expiries|settlements))$/;
const PARAMS = new Set(["asset", "status", "limit", "expiry", "kind", "include_test"]);

/** The cache key, or null when the answer must be read fresh. */
export function sharedKey(url: URL): string | null {
  const path = url.pathname.replace(/\/+$/, "");
  if (!SHARED.test(path)) return null;
  const q = [...url.searchParams].sort(([a], [b]) => (a < b ? -1 : 1));
  return q.every(([k]) => PARAMS.has(k)) ? `${path}?${q.map(([k, v]) => `${k}=${v}`).join("&")}` : null;
}

export class SharedReads<T extends { status: number }> {
  private kept = new Map<string, { at: number; value: Promise<T> }>();
  private ttlMs: number;
  private now: () => number;
  private max: number;
  constructor(ttlMs = 4000, now: () => number = Date.now, max = 500) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.max = max;
  }
  get(key: string | null, read: () => Promise<T>): Promise<T> {
    if (key === null) return read();
    const t = this.now();
    const hit = this.kept.get(key);
    if (hit && t - hit.at < this.ttlMs) return hit.value;
    if (this.kept.size >= this.max) this.kept.clear(); // made-up parameters must not fill the memory
    const value = read();
    const entry = { at: t, value };
    this.kept.set(key, entry);
    const forget = () => this.kept.get(key) === entry && this.kept.delete(key);
    value.then((r) => r.status !== 200 && forget(), forget); // a failure is never kept
    return value;
  }
}
