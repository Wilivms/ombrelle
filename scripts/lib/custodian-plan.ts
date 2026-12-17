// Pure part of the custodian demo (no network): which test series to list,
// for which client ids, and the W... payout address of each client. Tested
// under faketime for every day until 2027-01-29 (scripts/test/custodian.test.ts).
import { muxedStrkey } from "../../shared/src/muxed.ts";

export interface Client {
  id: bigint; // the custodian's internal client id, carried in the W... address
  floorPct: number; // put strike as a fraction of spot: the client's floor
  size: string; // XLM
}

export const CLIENTS: Client[] = [
  { id: 1n, floorPct: 1.02, size: "100" }, // floor above spot: likely pays
  { id: 2n, floorPct: 1.0, size: "100" }, // at the money
  { id: 3n, floorPct: 0.98, size: "100" }, // below spot: likely expires worthless
];

/** XLM strike tick for TEST MODE series: 0.0001 USD (7 dp). */
const TICK = 1000n;

export interface LegPlan {
  client: Client;
  strike7: bigint; // 7 dp
  payoutTo: string; // W... = custodian contract + client id
}

export interface Plan {
  expiry: number;
  legs: LegPlan[];
}

/**
 * Expiry: the first 5-minute boundary (a Reflector bucket) at least `minutes`
 * ahead. maker-min stops quoting 10 min before expiry and the market closes
 * fills 60 s before, so `minutes` must leave time to quote and fill.
 */
export function plan(nowSecs: number, spot14: bigint, custodian: string, minutes = 25): Plan {
  if (minutes < 15) throw new RangeError("at least 15 minutes to expiry (quote cutoff is 10 min)");
  const expiry = Math.ceil((nowSecs + minutes * 60) / 300) * 300;
  const spot7 = spot14 / 10_000_000n;
  const legs = CLIENTS.map((client) => {
    const raw = (spot7 * BigInt(Math.round(client.floorPct * 10_000))) / 10_000n;
    const strike7 = (raw / TICK) * TICK;
    if (strike7 <= 0n) throw new RangeError("spot too small for a strike");
    return { client, strike7, payoutTo: muxedStrkey(custodian, client.id) };
  });
  return { expiry, legs };
}
