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
