# Decisions log (autonomous runs)

Choices made without Wiliams during the overnight run of 2026-12-16/17. Each entry gives the date, the choice, why, and the alternatives. Wiliams' own decisions (D1–D6) are in CLAUDE.md.

## 2026-12-17 — Overnight run

### A1. TypeScript services run on Node's native type stripping (no build step)
- **Choice:** keeper, indexer and agent are `.ts` files run directly by Node 25 (`node src/main.ts`), restricted to erasable syntax (`erasableSyntaxOnly`). `tsc --noEmit` typechecks.
- **Why:** there is no build artefact to drift from the source, the same file runs in tests, pm2 and a container, and fewer tools are involved.
- **Alternatives:** tsx/ts-node (an extra dependency), or a tsc build to `dist/` (an extra step and a stale-build risk).

### A2. One npm workspace at the repo root
- **Choice:** the workspaces are `shared`, `scripts`, `keeper`, `indexer` and `agent`. Shared chain code lives in `shared/src` and is imported by relative path.
- **Why:** one lockfile and one `@stellar/stellar-sdk` version (17.5.0) everywhere.
- **Alternative:** pnpm workspaces (pnpm is installed, but npm is enough).

### A3. TypeScript 5.9.3 for typechecking
- **Why:** TS 7.0 (the native Go port) is the newest release, but 5.9 is the proven line for `erasableSyntaxOnly` + `nodenext`.
- **Alternative:** TS 7, revisit later.

### A4. Contract clients generated at runtime from the on-chain spec
- **Choice:** `contract.Client.from(contractId)`. Contract error codes are parsed from the simulation (`Error(Contract, #n)`) and mapped to names.
- **Why:** the client always matches the deployed WASM, even after an upgrade or a redeploy.
- **Alternative:** `stellar contract bindings typescript` (generated code to keep in sync).

### A5. Keeper listing policy
- **Choice:** keep the next **5 daily expiries** listed, with calls and puts on a ladder of **XLM ±15 % in 0.005 steps** and **BTC ±10 % in 2,000 USD steps** around the current spot. The ladder is re-centred every hour; series already listed are never removed.
- **Why:** this covers the agent's protective puts (5–15 % OTM) and weekly covered calls, with a bounded number of listings (about 24 a day).
- **Alternatives:** list on demand when a quote is requested (fewer listings, but an extra transaction in the user's path), or a wider ladder.

### A6. Keeper order of work
- **Choice:** each tick runs settlement work (fixings, Pyth, settle, claims) before listing.
- **Why:** listing can take minutes after a fresh deploy, and must never delay a fixing.

### A7. pm2 configuration
- **Choice:** one `ecosystem.config.cjs` at the root. Each service runs as `node <script>` (interpreter "none") and logs to `<package>/logs/`.
- **Why:** pm2's own `.ts` handling would try ts-node.

### A8. Indexer storage: built-in `node:sqlite`
- **Choice:** the indexer stores data with Node's built-in `node:sqlite`, behind a `Store` interface. A Postgres implementation can be added later via config.
- **Why:** no native module to compile, and Postgres comes later on Aiven.
- **Alternative:** better-sqlite3 (a native build).
