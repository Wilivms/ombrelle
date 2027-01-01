// Cursor-based ingestion of contract events from Stellar RPC.
import { rpc } from "@stellar/stellar-sdk";
import { log } from "../../shared/src/chain.ts";
import { decode, type RawEvent } from "./decode.ts";
import type { Store } from "./store.ts";

export interface IngestResult {
  applied: number;
  seen: number;
  latestLedger: number;
  /** ledger the cursor points at (TOID >> 32) */
  cursorLedger: number;
}

export const cursorLedger = (cursor: string | null | undefined) => (cursor ? Number(BigInt(cursor.split("-")[0]) >> 32n) : 0);

export async function ingestOnce(server: rpc.Server, store: Store, contracts: string[]): Promise<IngestResult> {
  const meta = (await store.meta())!;
  const filters = [{ type: "contract" as const, contractIds: contracts }];
  let req: any;
  if (meta.cursor) {
    req = { filters, cursor: meta.cursor, limit: 200 };
  } else {
    // first run: start at the oldest ledger the RPC still has (≈7 days)
    const health: any = await server.getHealth();
    req = { filters, startLedger: Math.max(meta.last_ledger || 0, health.oldestLedger + 1), limit: 200 };
  }
  let res: rpc.Api.GetEventsResponse;
  try {
    res = await server.getEvents(req);
  } catch (e: any) {
    // cursor older than retention: restart from the oldest ledger (apply is idempotent)
    if (meta.cursor && /cursor|range|ledger/i.test(String(e?.message))) {
      log("warn", "cursor out of range, restarting from oldest ledger", { error: String(e?.message).slice(0, 200) });
      await store.setMeta({ ...meta, cursor: null });
      return { applied: 0, seen: 0, latestLedger: meta.last_ledger, cursorLedger: 0 };
    }
    throw e;
  }
  let applied = 0;
  for (const e of res.events) {
    const raw: RawEvent = {
      id: e.id,
      ledger: e.ledger,
      closedAt: new Date(e.ledgerClosedAt).toISOString(),
      txHash: e.txHash,
      contractId: String(e.contractId ?? ""),
      topics: e.topic,
      value: e.value,
    };
    let ev = null;
    try {
      ev = decode(raw);
    } catch (err: any) {
      log("warn", "undecodable event", { id: e.id, error: String(err?.message).slice(0, 200) });
    }
    if (await store.apply(raw, ev)) applied++;
  }
  await store.setMeta({ ...meta, cursor: res.cursor ?? meta.cursor, last_ledger: res.latestLedger });
  return { applied, seen: res.events.length, latestLedger: res.latestLedger, cursorLedger: cursorLedger(res.cursor) };
}

/**
 * Option token contracts (deployed by the market, one pair per instrument):
 * their own `transfer` / `mint` / `burn` events give holder balances, peer
 * transfers included. Market events alone miss transfers between holders.
 *
 * Token ids come from the market's `tokens` events (option_tokens table).
 * One pass covers [token_ledger + 1, latest] for every token still useful
 * (expiry within the last `keepDays`), 25 ids per request (RPC: 5 filters ×
 * 5 ids). A token first seen after token_ledger moved past its creation gets
 * a catch-up pass from its creation ledger. Applying is idempotent.
 */
export async function ingestTokens(server: rpc.Server, store: Store, now: number, keepDays = 10): Promise<{ applied: number }> {
  const latest = (await server.getLatestLedger()).sequence;
  const metaRow = await store.get<{ v: string }>("SELECT v FROM meta WHERE k = 'token_ledger'");
  const from = metaRow ? Number(metaRow.v) : 0;
  const tokens = await store.all<{ instrument: string; long_token: string; short_token: string; created_ledger: number; fetched: number }>(
    "SELECT instrument, long_token, short_token, created_ledger, fetched FROM option_tokens WHERE expiry > ?",
    now - keepDays * 86_400,
  );
  let applied = 0;
  if (tokens.length === 0) {
    await store.all("INSERT INTO meta (k, v) VALUES ('token_ledger', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", String(latest));
    return { applied };
  }
  // RPC keeps ~7 days of events: never ask for older ledgers
  const oldest = ((await server.getHealth()) as any).oldestLedger + 1;
  // catch-up for newly discovered tokens
  for (const t of tokens.filter((x) => !Number(x.fetched))) {
    const start = Math.max(Number(t.created_ledger), oldest);
    if (from > 0 && start <= from) applied += await pass(server, store, [t.long_token, t.short_token], start, from);
    await store.all("UPDATE option_tokens SET fetched = 1 WHERE instrument = ?", t.instrument);
  }
  const ids = tokens.flatMap((t) => [t.long_token, t.short_token]);
  const start = Math.max(from > 0 ? from + 1 : Math.min(...tokens.map((t) => Number(t.created_ledger)), latest), oldest);
  if (ids.length > 0 && start <= latest) {
    for (let i = 0; i < ids.length; i += 25) applied += await pass(server, store, ids.slice(i, i + 25), start, latest);
  }
  await store.all("INSERT INTO meta (k, v) VALUES ('token_ledger', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", String(latest));
  return { applied };
}

async function pass(server: rpc.Server, store: Store, ids: string[], startLedger: number, endLedger: number): Promise<number> {
  const filters = [];
  for (let i = 0; i < ids.length; i += 5) filters.push({ type: "contract" as const, contractIds: ids.slice(i, i + 5) });
  let applied = 0;
  let cursor: string | undefined;
  for (;;) {
    // the RPC refuses a cursor together with a ledger range
    const req: any = cursor ? { filters, cursor, limit: 200 } : { filters, startLedger, endLedger: endLedger + 1, limit: 200 };
    const res = await server.getEvents(req);
    for (const e of res.events) {
      const raw: RawEvent = {
        id: e.id, ledger: e.ledger, closedAt: new Date(e.ledgerClosedAt).toISOString(), txHash: e.txHash,
        contractId: String(e.contractId ?? ""), topics: e.topic, value: e.value,
      };
      let ev = null;
      try {
        ev = decode(raw);
      } catch (err: any) {
        log("warn", "undecodable token event", { id: e.id, error: String(err?.message).slice(0, 200) });
      }
      if (ev && ev.kind !== "token_move") ev = null; // only SEP-41 moves come from token contracts
      if (await store.apply(raw, ev)) applied++;
    }
    // a short page isn't the end: the RPC reads 10,000 ledgers at most per call, and its cursor says how far it got.
    // Stopping there lost every transfer after them (an indexer off for 14 hours)
    if (!res.cursor || res.cursor === cursor) break;
    if (cursorLedger(res.cursor) >= endLedger && res.events.length < 200) break;
    cursor = res.cursor;
  }
  return applied;
}
