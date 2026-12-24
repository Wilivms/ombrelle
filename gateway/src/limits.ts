// Per-IP rate limiting (token buckets) and CORS for the public gateway.
import { createHash } from "node:crypto";
import { isIPv6 } from "node:net";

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

export const DEFAULT_LIMITS: Record<string, Bucket> = {
  read: { capacity: 120, perMinute: 120 }, // GETs
  rfq: { capacity: 20, perMinute: 20 }, // asks every maker
  write: { capacity: 10, perMinute: 10 }, // agent policy actions, fill prepare
  intent: { capacity: 5, perMinute: 3 }, // one LLM call each
  relay: { capacity: 8, perMinute: 6 }, // spends the Channels fee budget (a new user: deploy the account, 3 agent rules, a trade)
  faucet: { capacity: 12, perMinute: 12 / 60 }, // 12 per hour per IP: a wallet takes two calls, and judges may share an address (plus 1 grant per address per 24 h and a daily cap)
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

/** Pseudonym of a client for the agent's daily caps: a hash of the IP, or of its /64 for IPv6 (one user holds a whole /64). */
export function clientKey(ip: string): string {
  let k = ip;
  if (isIPv6(ip) && !ip.includes(".")) {
    const [head, rest] = ip.split("%")[0].split("::");
    const h = head ? head.split(":") : [];
    const t = rest ? rest.split(":") : [];
    const full = rest === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
    k = full.slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(":");
  }
  return `ip_${createHash("sha256").update(k).digest("hex").slice(0, 12)}`;
}

/** Client IP behind the platform's TLS proxy: the last X-Forwarded-For entry is the one the proxy added (earlier ones are client-controlled). */
export function clientIp(xff: string | string[] | undefined, socketIp: string | undefined, trustProxy: boolean): string {
  if (trustProxy && xff) {
    const list = (Array.isArray(xff) ? xff.join(",") : xff).split(",").map((s) => s.trim()).filter(Boolean);
    if (list.length) return list[list.length - 1];
  }
  return socketIp ?? "unknown";
}
