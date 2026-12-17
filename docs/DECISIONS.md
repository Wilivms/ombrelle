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

## Phase 4: reference quoter (2026-12-17, overnight)

### B1. The Python project is standalone, and `PYTHONPATH=src` is set
- **Choice:** `quoter/pyproject.toml` declares its own (empty) `[tool.uv.workspace]` and pins `==3.12.*` (D4). pm2 and the tests set `PYTHONPATH=src`.
- **Why:** `uv init` attached the quoter to an unrelated `pyproject.toml` in the home folder. That change was reverted. Separately, macOS marks the editable-install `.pth` file *hidden*, and Python 3.12 then skips it.

### B2. XLM vol: GARCH(1,1) + a parametric SVI smile
- **ATM vol** is the GARCH forecast of average variance over the option's life:
  - fitted on about 720 Kraken daily closes (fallback Coinbase, then Binance) by Gaussian MLE with variance targeting;
  - times 1.10 (vol risk premium);
  - floored at 35 %;
  - for expiries ≤ 3 days, floored at 0.9 × the last-24 h realised vol from **Reflector** on-chain prices (hourly `price(asset, t)` reads, since `prices` returns at most 20 records).
- **Smile:** raw SVI with m = 0, s = σ_atm√T, b = 0.25·σ_atm√T and ρ = −0.25 (a mild put skew whose width scales with the ATM standard deviation). By construction w(0) = σ_atm²T. Property tests check Durrleman's g(k) ≥ 0 and price convexity over the ladder.
- **Why:** there is no XLM option market to calibrate on (CLAUDE.md). The shape parameters are a documented choice, not a fit.
- **Alternatives:** borrow BTC's Deribit skew, or use a flat smile (underprices wings).

### B3. BTC vol: SVI per Deribit expiry
- **Choice:** fit raw SVI to the Deribit mark IVs of OTM options with |ln K/F| ≤ 0.5, using Deribit's per-expiry forward. Between expiries, interpolate total variance linearly in time at fixed log-moneyness; before the first or after the last expiry, use that slice's vol (floor 20 %).
- **Pricing:** at our own oracle spot (the settlement reference), with r = 0 so F = S (USDC, horizons of days).
- **Refresh:** BTC every 10 min, XLM hourly.

### B4. Spread, skew, caps
- **Half-spread** = max(vega × 3 vol points (XLM) / 2 vol points (BTC), 5 % of mid, 5 bp of spot). The ask is capped at the max payoff, and the bid is dropped if ≤ 0.
- **Skew** shifts the reservation price by −λ · clip(residual delta / delta cap, ±1) · holder delta · half-spread. The residual delta is the option book plus the hedge. When the maker is long delta, puts get dearer and calls cheaper.
- **Caps** (maker net, underlying units):

  | | XLM | BTC |
  |---|---|---|
  | per series | 20,000 | 0.10 |
  | per expiry | 60,000 | 0.25 |
- The quoter also checks the maker vault can fund the collateral or premium. It never quotes TEST MODE series, or anything less than 10 min from expiry.
- **Degraded mode:** when no hedge venue answers, spreads are ×2 and caps ×0.5.

### B5. Hedging: Noether perps via the market contract, collateral from Noether's faucet
- **Choice:**
  - Positions are isolated, at 2× leverage, opened with `open_position` / `close_position` directly on Noether's market contract from a dedicated `ombrelle-hedge` account.
  - Collateral is 1,000 Noether test USDC claimed from Noether's public faucet endpoint (`POST https://testnet.noether.exchange/api/faucet/claim`, the same one their faucet page uses), tx `f8395df1…`.
  - Rebalance every 5 min toward −(option delta), within a ±25 % band, for a minimum 20 USD trade. Hedges are capped at 20,000 XLM / 0.05 BTC.
- **Why:**
  - The REST gateway needs a closed-beta API key and geo-checks trading, while the contract is permissionless.
  - Noether's USDC is its own token, not Circle's test USDC, so hedge PnL stays in that account and is not bridged.
- **Interface:** `HedgeVenue` (status / price / positions / open / close). `Hedger` picks the cheapest available venue. D3 applies: no dead adapters.

### B6. Nonces and quote lifetime
- **Choice:** the nonce is a monotonic microsecond timestamp (unique per maker, u64). Quotes are valid for 30 s, below the market's 600 s cap.

### B7. Fixed-price script removed
- **Choice:**
  - `scripts/quote.mjs` (fixed premium) is removed.
  - `scripts/rfq-fill.ts` asks the quoter, verifies the quote (digest + the maker key read from the market), and fills it.
  - `scripts/lib/quote.mjs` stays only for the TEST MODE script, because the quoter refuses test series.

## Phase 5: protection agent (2026-12-17, overnight)

### C1. Claude Opus 5.5 with structured outputs, effort low, server-side fallbacks
- **Choice:**
  - `claude-opus-5-5` (the current default model) via `client.beta.messages.parse`, with a zod schema as `output_config.format`.
  - `effort: "low"`: one-shot extraction.
  - `fallbacks: "default"` (beta `server-side-fallback-2026-07-01`): if the model declines, the API re-runs the request on a fallback model inside the same call.
  - The model returns `decision` = policy | clarify | refuse, plus a message.
- **Why:** structured outputs guarantee schema-valid JSON. Clarification and refusal are first-class outcomes, not errors.
- **Alternative:** strict tool use. It is equivalent, but forced `tool_choice` returns a 400 on Opus 5.5.

### C2. The model proposes, code validates, the chain enforces
- **Choice:** three layers.
  1. The draft is validated in code:
     - sizes are resolved from real balances;
     - strike levels must be 70–100 % (puts) or 100–150 % (calls) of spot;
     - the end date must be 1–120 days away;
     - the weekly budget must not exceed the USDC held;
     - covered calls are XLM only, and need the XLM to be in the account.
  2. Activation requires the account's on-chain rule A to cover the policy.
  3. Fills go through rules A/B/C, so any breach is rejected on-chain (Phase 3 proofs).
- **Why:** CLAUDE.md: "limits enforced on-chain by the smart account policy, never by the LLM".

### C3. Executor policy
- **Choice:** every 5 min, for each active policy:
  - **Protective put:** cover `size` minus live puts already held. Puts are struck at the highest listed strike ≤ spot × pct.
  - **Covered call:** one open at a time, struck at the lowest strike ≥ spot × pct.
  - **Candidates:** every listed expiry from 12 h out up to min(policy end, on-chain `max_expiry`). The agent requests an RFQ for each. It keeps the **lowest premium per day** when buying, or the **highest** when selling, within the weekly budget and the per-fill cap.
  - **Rolling:** when a position expires it stops counting, and the next cycle buys or sells again.
  - **Fills the indexer hasn't seen yet** count for 10 min, so a fill is not repeated.
  - **Submission:** Channels first. If the relayer fails, the agent pays the fee itself (risk 13).
- **Why:** expiries are daily and listed 5 days ahead. "Weekly" therefore becomes a roll at each expiry of an up-to-5-day call.

### C4. Recorded LLM fixtures
- **Choice:** `agent/test/record-fixtures.ts` records real Claude responses for 8 sentences (including French, vague, leverage, withdrawal and BTC-not-held). The tests replay them with `FixtureModel`, so they run offline and under faketime.

### C5. "The user signs once"
- **Choice:** the owner's one signature is the install of rules A/B/C (passkey, done by the front). Policies inside those limits are activated without another signature. A policy outside them returns 409 with the limits to install.
- **Why:** the agent never holds a key that can exceed what the owner signed.

## Keeper fixes (2026-12-17 morning)

### A14. No-op writes are not sent
- **Bug:** `extend_ttl` failed 80 times in a row, and some re-listings failed too. When the simulation shows nothing to write (TTL already above the target, series already listed), the SDK client refuses to send ("This is a read call").
- **Fix:** `Contract.send` returns the simulated result without a tx in that case.

### A15. Listing budget per tick
- **Choice:** at most 12 `list_series` txs per tick. An unfinished run resumes on the next tick, which happens about a minute later.
- **Why:** a full re-centred grid can be more than 100 listings (several minutes). Settlement work comes first in each tick, but a long listing run delayed the *next* tick's fixings. The 5-minute fixing cadence in the settlement window must not depend on listing.

## Multi-maker RFQ (2026-12-17)

### M1. The off-chain registry adds endpoints, never keys
- **Choice:** `deployments/makers.json` holds name, operator, address, RFQ URL and strategy, with no public keys. The aggregator reads each maker's quote key from `maker_key` on the market (re-read every 5 min) and verifies every signature against it. An entry the contract doesn't know is reported as unverified and never polled.
- **Why:** a wrong config line must not be able to make the agent trust a forged quote. The chain is the only source of keys, and `fill_rfq` checks the same key again.
- **Alternatives:** keys in the config (two sources of truth); reading makers only from indexer events (the agent would depend on the indexer to trade).

### M2. Aggregator ranking, tie-break and health
- **Choice:**
  - **Ranking:** best price for the taker (lowest premium to buy, highest to sell).
  - **Ties:** the longer `valid_until` first, then the maker id in alphabetical order.
  - **Timeout:** 1.5 s per maker (`RFQ_TIMEOUT_MS`).
  - **Cooldown:** a maker that times out, errors at transport level, or returns a quote with a bad signature, a wrong maker or a wrong market is skipped for 30 s.
  - **Not penalised:** a priced 422 ("no") and an expired or mismatched quote.
- **Why:**
  - The order must not depend on arrival time (reproducible decisions).
  - A longer validity leaves more time to fill.
  - The cooldown keeps one dead maker from adding 1.5 s to every candidate series of an agent cycle.
- **Alternatives:** first-come (rewards latency, not price); scoring by fill history (no history yet).

### M3. The agent picks the series, the aggregator picks the maker
- **Choice:** for each candidate series the aggregator returns the best maker's quote. The planner then compares series by premium per day, within budget, as before. The decision log stores the winner, every maker's quote and the dropped makers with reasons.
- **Why:** this keeps the planner's economic choice (which expiry and strike) separate from price competition (who sells it cheapest), and both are auditable in the log.

### M4. Our extra makers: one process per maker, strategy as multipliers
- **Choice:** the same quoter runs once per maker (`MAKER_ID`), with spread and cap multipliers per asset from `makers.json`:
  - **Mistral:** 0.6× spread, 0.25× caps, unhedged.
  - **Sirocco:** BTC 0.5× and XLM 2× spread, 0.25× XLM / 0.5× BTC caps, unhedged.
  - An unhedged strategy is **not** marked degraded; only a maker that is meant to hedge and can't is degraded (×2 spread, ×0.5 caps).
  - New keys `ombrelle-mistral(-signer)`, `ombrelle-sirocco(-signer)` and `ombrelle-mmin`, with vaults funded via DEX USDC: 15 000 USDC + 500 XLM each, 2 000 USDC for maker-min.
- **Why:**
  - Distinct strategies show real competition: Mistral wins XLM until its small caps bind, and Sirocco wins BTC.
  - Hedging all three on the one Noether test account would mix their deltas, and Noether's faucet is 1000 USDC/day. The smaller caps bound their unhedged risk.
  - All three are labelled "operated by the Ombrelle team" everywhere.
- **Alternatives:** separate codebases per maker (duplicated pricing); hedging every maker (shared hedge account, unclear attribution).

### M5. maker-min is registered but not polled by default
- **Choice:** `examples/maker-min` uses a fixed 80 % vol with mid ± 15 %, and puts and covered calls only. It is registered on-chain and funded (2 000 USDC), and its quote was filled on testnet. Its `makers.json` entry has `enabled: false`, so the agent's aggregator doesn't poll it, and `ONLY=maker-min` forces it in `scripts/rfq-fill.ts`.
- **Why:** it is a teaching example with a naive model. Left on, it would win most short-dated XLM puts (an 80 % flat vol is cheaper than our GARCH vol near the money) and sell under-priced protection with our money.
