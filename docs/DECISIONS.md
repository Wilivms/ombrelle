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

## Phase 3 — smart-account policy spike (2026-12-17, overnight)

### A9. The smart account is deployed directly, not through Smart Account Kit `createWallet`
- **Choice:** `scripts/policy-e2e.ts` deploys the same OZ v0.8.0 account WASM that SAK uses (`c514d35e…`), with an ed25519 `External` signer (verifier `CAAVTMCB…`) as the owner, standing in for the passkey. It signs with the same `AuthDigestPreimage` digest SAK uses.
- **Why:** `createWallet` needs a browser WebAuthn ceremony, and this run is headless. The contract, verifiers, rules and signature format are the same as a passkey wallet. Only the owner key type differs (WebAuthn verifier `CC7EKIHQ…` in the front-end).
- **Alternative:** a headless WebAuthn emulator (fragile; it proves nothing more on-chain).

### A10. The market Quote carries `underlying` + `expiry`; the market was upgraded in place
- **Choice:** the quote names its underlying and expiry, and `fill_rfq` rejects a mismatch with the series (InvalidInstrument #7). The testnet market was upgraded with `upgrade`, so the contract ID is unchanged.
- **Why:** Soroban forbids re-entry, so a policy that runs inside the account's `__check_auth` cannot call the market to look up a series. Asset and duration limits are only enforceable if the signed arguments contain them.
- **Alternative:** a policy-side copy of series data (stale, and a second source of truth).

### A11. Notional caps are in underlying units (size), and premium caps are in USDC
- **Choice:** `AgentLimits` caps size per fill and per rolling period for each asset, plus premium paid per fill and per period. `max_expiry` bounds duration, and `allowed_trades` is a bitmask of (instrument, side).
- **Why:** the policy cannot read the strike, so USD notional (strike × size) is not available. Size × the asset's price range bounds the exposure, and premium is the user's real cash outflow.

### A12. Rule C: XLM transfers to the market, for covered calls
- **Choice:** a third context rule uses `TransferToPolicy` on the XLM SAC (to == market), because a covered call pulls XLM collateral.
- **Why:** rule B only covers USDC. Without rule C, the agent could not open a covered call at all.

### A13. How the failed on-chain tx was produced
- **Choice:** to get a *submitted* failed tx (and not just a simulation error), the e2e reuses the soroban footprint/resources of a valid fill, swaps in an over-cap quote, and submits without preflight. The network then runs `__check_auth` and the policy panics on-chain (tx `ccde8c27…`, FAILED).
- **Why:** RPC preflight refuses to build a tx that fails, so no other method produces this kind of proof.
