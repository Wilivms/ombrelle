// Single-instance lease for services that must never run twice (keeper,
// agent): a session-level Postgres advisory lock on a dedicated connection.
// A second instance (an overlapping redeploy, a duplicate app) waits until
// the first one is gone. If the lease connection drops, the process exits so
// the platform restarts it and it queues for the lease again: it never keeps
// acting without holding it.
import pg from "pg";
import { pgUrl } from "./db.ts";

export type LeaseLog = (event: string, fields: Record<string, unknown>) => void;

export async function holdLease(
  url: string,
  name: string,
  log: LeaseLog,
  opts: { retryMs?: number; pingMs?: number; onLost?: () => void } = {},
): Promise<pg.Client> {
  const key = `ombrelle:${name}`;
  let waiting = false;
  for (;;) {
    const c = new pg.Client({ connectionString: pgUrl(url), connectionTimeoutMillis: 15_000 });
    try {
      await c.connect();
      const r = await c.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [key]);
      if (r.rows[0]?.ok) {
        let gone = false;
        const lost = (why: string) => {
          if (gone) return;
          gone = true;
          log("lease_lost", { lease: name, why });
          (opts.onLost ?? (() => process.exit(1)))();
        };
        c.on("error", (e) => lost(String(e?.message ?? e)));
        c.on("end", () => lost("connection ended"));
        const ping = setInterval(() => void c.query("SELECT 1").catch((e) => lost(String(e?.message ?? e))), opts.pingMs ?? 30_000);
        ping.unref();
        c.on("end", () => clearInterval(ping));
        log("lease_acquired", { lease: name });
        return c;
      }
      if (!waiting) log("lease_busy", { lease: name, note: "another instance holds it; waiting" });
      waiting = true;
    } catch (e: any) {
      log("lease_error", { lease: name, error: String(e?.message ?? e).slice(0, 200) });
    }
    await c.end().catch(() => {});
    await new Promise((r) => setTimeout(r, opts.retryMs ?? 15_000));
  }
}
