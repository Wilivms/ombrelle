// Rate limiting (token buckets) and CORS for the public gateway.

export interface Bucket {
  capacity: number; // burst
  perMinute: number; // refill
}

/** Token buckets keyed by (class, ip). Old idle buckets are swept so memory stays bounded. */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  private classes: Record<string, Bucket>;
  private now: () => number;
  constructor(classes: Record<string, Bucket>, now = () => Date.now()) {
    this.classes = classes;
    this.now = now;
  }
  /** null when allowed, else seconds to wait. */
  take(cls: string, ip: string): number | null {
    const c = this.classes[cls];
    if (!c) return null;
    const k = `${cls}|${ip}`;
    const t = this.now();
    const b = this.buckets.get(k) ?? { tokens: c.capacity, at: t };
    b.tokens = Math.min(c.capacity, b.tokens + ((t - b.at) / 60_000) * c.perMinute);
    b.at = t;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      this.buckets.set(k, b);
      if (this.buckets.size > 50_000) this.sweep();
      return null;
    }
    this.buckets.set(k, b);
    return Math.ceil(((1 - b.tokens) / c.perMinute) * 60);
  }
  private sweep() {
    const t = this.now();
    for (const [k, b] of this.buckets) if (t - b.at > 10 * 60_000) this.buckets.delete(k);
  }
}

/**
 * Per address, but the hosting proxy hides the visitor's: each of its 3 front addresses stands for a third of
 * everyone (DECISIONS E22). So these are sized for a crowd, from what the site really uses: 22 reads to open it, then
 * 12 a minute; about 6 relayed transactions for a new user who trades and installs the agent. What spends money keeps
 * its own daily cap: `intentDay` here, FAUCET_DAILY_CAP for the faucet, OnDemand in the agent for listings.
 */
export const DEFAULT_LIMITS: Record<string, Bucket> = {
  read: { capacity: 3000, perMinute: 3000 }, // GETs; the shared ones are served from memory (cache.ts)
  rfq: { capacity: 90, perMinute: 90 }, // asks every maker
  write: { capacity: 60, perMinute: 60 }, // agent policy actions, fill prepare
  intent: { capacity: 20, perMinute: 20 }, // one LLM call each
  intentDay: { capacity: 300, perMinute: 1000 / 1440 }, // everyone together: a burst of 300, then 1,000 a day
  relay: { capacity: 60, perMinute: 20 }, // spends the Channels fee budget, then our own XLM
  hosted: { capacity: 60, perMinute: 60 }, // hosted-maker previews, drafts and calls to sign
  grant: { capacity: 20, perMinute: 5 }, // plus one per account ever, a daily cap and a treasury reserve (hosted.ts)
  faucet: { capacity: 60, perMinute: 1 }, // plus 1 grant per address per 24 h and the daily cap
};

/** Origins the browser front may call from: Claude artifacts, localhost, and our own domains (ALLOWED_ORIGINS, comma separated, * wildcards). */
export function originMatcher(extra = process.env.ALLOWED_ORIGINS ?? "") {
  const patterns = [
    "https://claude.ai",
    "https://*.claude.ai",
    "https://*.claudeusercontent.com",
    "http://localhost:*",
    "http://127.0.0.1:*",
    "https://localhost:*",
    // the front end (app/) on Vercel: production and this project's preview URLs
    "https://ombrelle.vercel.app",
    "https://ombrelle-*-blitz-bet.vercel.app",
    "https://ombrelle-blitz-bet.vercel.app",
    ...extra.split(",").map((s) => s.trim()).filter(Boolean),
  ].map((p) => new RegExp("^" + p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[a-z0-9-]+(?:\\.[a-z0-9-]+)*") + "$", "i"));
  return (origin: string | undefined) => !!origin && patterns.some((r) => r.test(origin));
}

/** Client IP behind the platform's TLS proxy: the last X-Forwarded-For entry is the one the proxy added (earlier ones are client-controlled). */
export function clientIp(xff: string | string[] | undefined, socketIp: string | undefined, trustProxy: boolean): string {
  if (trustProxy && xff) {
    const list = (Array.isArray(xff) ? xff.join(",") : xff).split(",").map((s) => s.trim()).filter(Boolean);
    if (list.length) return list[list.length - 1];
  }
  return socketIp ?? "unknown";
}
