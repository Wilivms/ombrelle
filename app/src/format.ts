export type Asset = "XLM" | "BTC";

/** A strike: 3 or 4 decimals on XLM, whole dollars on BTC. */
export const strike = (a: Asset, v: number) =>
  a === "BTC" ? Math.round(v).toLocaleString("en-US") : v.toFixed(Math.abs(v * 1000 - Math.round(v * 1000)) > 1e-6 ? 4 : 3);
/** A market price: 5 decimals on XLM, whole dollars on BTC. */
export const price = (a: Asset, v: number) => (a === "BTC" ? Math.round(v).toLocaleString("en-US") : v.toFixed(5));
export const usd = (v: number) => {
  const n = Math.abs(v);
  if (n >= 1000) return n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (n >= 1 || n === 0) return n.toFixed(2);
  return n.toFixed(n < 0.01 ? 4 : 3);
};
export const signed = (v: number) => (Math.abs(v) < 5e-5 ? "0.00" : (v < 0 ? "−" : "+") + usd(v));
export const num = (v: number) => v.toLocaleString("en-US", { maximumFractionDigits: 4 });

const DAY: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short" };
export const day = (unix: number, o: Intl.DateTimeFormatOptions = DAY) =>
  new Date(unix * 1000).toLocaleDateString("en-GB", { timeZone: "UTC", ...o });
export const shortDay = (unix: number) => day(unix, { weekday: "short", day: "numeric" });
export const utcTime = (ms: number) => new Date(ms).toISOString().slice(11, 16) + " UTC";

export function timeLeft(unix: number, now = Date.now()): string {
  const s = unix - now / 1000;
  if (s <= 0) return "at the fixing";
  if (s > 172_800) return `${Math.floor(s / 86_400)} days ${Math.floor((s % 86_400) / 3600)} h`;
  if (s > 3600) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `${Math.ceil(s / 60)} min`;
}

export const esc = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
export const short = (address: string) => `${address.slice(0, 5)}…${address.slice(-4)}`;
