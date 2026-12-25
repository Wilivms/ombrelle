/** The connected wallet, its balances and its positions. The wallet SDKs are heavy: they load on first use. */
import { ApiError, get } from "../api.ts";
import type { MakerStatus } from "../maker.ts";
import type { Position } from "../options.ts";
import { loadPolicies, loadPositions, type Policy } from "../store.ts";
import type { Balances, Progress, Wallet } from "./types.ts";

const KEY = "ombrelle.wallet";
type Saved = { kind: "passkey" } | { kind: "instant" } | { kind: "classic"; address: string; module: string };

export const session = {
  wallet: null as Wallet | null,
  balances: null as Balances | null,
  positions: [] as Position[],
  policies: [] as Policy[],
  /** the account's own maker, if it opened one: its money is not in the balance */
  maker: null as MakerStatus | null,
  /** an empty list means nothing until the positions were read once */
  read: "no" as "no" | "failed" | "yes",
};

const listeners = new Set<() => void>();
export const onSession = (fn: () => void) => void listeners.add(fn);
const announce = () => listeners.forEach((fn) => fn());

function save(s: Saved | null) {
  try {
    if (s) localStorage.setItem(KEY, JSON.stringify(s));
    else localStorage.removeItem(KEY);
  } catch {
    // private mode: the session lasts until the tab closes
  }
}
function saved(): Saved | null {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "null");
  } catch {
    return null;
  }
}

async function adopt(wallet: Wallet) {
  session.wallet = wallet;
  announce();
  await refresh();
}

/** Re-read balances, positions and agent rules. */
export async function refresh() {
  const w = session.wallet;
  if (!w) return;
  const { balances } = await import("./chain.ts");
  const [b, positions, policies, maker] = await Promise.all([
    balances(w.address).catch(() => session.balances),
    loadPositions(w.address).catch(() => null),
    w.kind === "passkey" ? loadPolicies(w.address).catch(() => session.policies) : Promise.resolve([]),
    get<MakerStatus>(`/api/hosted/makers/${w.address}`).catch(() => session.maker),
  ]);
  if (session.wallet !== w) return; // changed meanwhile
  Object.assign(session, { balances: b, policies, maker });
  if (positions) Object.assign(session, { positions, read: "yes" });
  else if (session.read === "no") session.read = "failed"; // otherwise keep the last ones
  announce();
}

/** After a trade the indexer needs a few seconds: refresh until `done` or 40 s. */
export async function refreshUntil(done: () => boolean) {
  for (let i = 0; i < 16; i++) {
    await refresh();
    if (done()) {
      setTimeout(() => void refresh(), 3000); // positions and token balances are indexed a moment apart
      return;
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
}

export async function restoreSession(triesLeft = 5) {
  const s = saved();
  if (!s || session.wallet) return;
  try {
    const w =
      s.kind === "passkey"
        ? await (await import("./passkey.ts")).restore()
        : s.kind === "instant"
          ? (await import("./instant.ts")).restore()
          : (await import("./classic.ts")).restore(s.address, s.module);
    if (w) await adopt(w);
    else save(null);
  } catch (e) {
    console.warn("wallet session not restored:", e);
    if (triesLeft) setTimeout(() => void restoreSession(triesLeft - 1), 10_000); // the network was down: the account is still there
  }
}

export type Method = "instant" | "create" | "signin" | "classic";
/** Connect, then make sure the account has something to trade with. */
export async function connect(method: Method, progress: Progress) {
  if (method === "instant") {
    progress("Creating your test account");
    const wallet = (await import("./instant.ts")).create();
    save({ kind: "instant" });
    await adopt(wallet);
  } else if (method === "classic") {
    const classic = await import("./classic.ts");
    progress("Choose your wallet");
    const { wallet, module } = await classic.connect();
    progress("Reading your account");
    save({ kind: "classic", address: wallet.address, module });
    await adopt(wallet);
  } else {
    const passkey = await import("./passkey.ts");
    const wallet = method === "create" ? await passkey.create((t) => progress(t)) : await passkey.signIn(progress);
    save({ kind: "passkey" });
    await adopt(wallet);
  }
  if (session.balances && session.balances.USDC < 1) await fund(progress);
}

export async function fund(progress: Progress) {
  const w = session.wallet;
  if (!w) return;
  try {
    await w.fund(progress);
  } catch (e) {
    if (!(e instanceof ApiError && e.body?.error === "already_claimed" && (session.balances?.USDC ?? 0) >= 1)) throw e;
  }
  await refresh();
}

export async function disconnect() {
  await session.wallet?.disconnect().catch(() => {});
  save(null);
  Object.assign(session, { wallet: null, balances: null, positions: [], policies: [], maker: null, read: "no" });
  announce();
}
