# Ombrelle — Architecture (v0, after recon 2026-12-16)

The design is adapted to what is actually live on testnet (see `research.md`).

## Components and languages

| Component | Language | Why |
|---|---|---|
| `contracts/market` | Rust, soroban-sdk 30.0.0 | Series, RFQ fill with ed25519 quote verification, collateral, spreads, settlement claims |
| `contracts/oracle_guard` | Rust, soroban-sdk 30.0.0 | Fixings + multi-source median/TWAP; separate so it can be audited and reused |
| `contracts/ombrelle_policy` | Rust, **soroban-sdk 28 + stellar-accounts =0.8.0** (own Cargo workspace) | Custom OZ smart-account policies for the agent: market-call limits and USDC transfer allow-list. Pinned to the audited OZ release |
| `quoter/` | Python **3.12 pinned with uv** (numpy/scipy/arch, FastAPI, stellar-sdk) | GARCH + SVI + Greeks need the scientific stack; property tests with hypothesis; date tests with faketime |
| `agent/` | TypeScript (Node ≥22) | Smart Account Kit + Channels client are TS. LLM (Claude) turns text → policy JSON; executor requests RFQs and fills |
| `keeper/` | TypeScript | Fixings, settlement, TTL extension, series auto-listing, alerts; shares RPC code with the indexer |
| `indexer/` | TypeScript + PostgreSQL (Aiven for PostgreSQL) | getEvents cursor ingestion beyond the 7-day retention |
| `app/` | Next.js (TS) | Trade, Protect (agent), Dashboard. Server routes proxy Channels (API key server-side) |

## Contracts

### market
- **Series** `(underlying ∈ {XLM, BTC}, kind ∈ {Call, Put}, strike, expiry_ts)`, in persistent storage.
  - `list_series` is permissionless but bounded by rules: the expiry must be on the schedule grid (daily 08:00 UTC, weekly Fri 08:00 UTC) and the strike must be on the grid around spot.
  - The keeper auto-lists the next N expiries every day; nothing is hard-coded.
- **Quote** (signed off-chain by the MM ed25519 key registered on-chain): `{market_id, series_id | spread legs, side, size, price (USDC per contract), quote_expiry_ts, nonce, taker: Option<Address>}`.
  - The signed message is `sha256(network_id ‖ market_contract ‖ XDR(quote))`.
- **`fill_rfq(taker, quote, sig)`** runs these steps:
  1. `taker.require_auth()`.
  2. Verify the signature: `env.crypto().ed25519_verify`.
  3. Check the quote is unexpired (ledger timestamp) and its nonce is unused. Nonces live in temporary storage with TTL past quote expiry.
  4. Check the taker matches if one is set.
  5. Check per-series caps.
  6. Move USDC atomically: premium taker→MM (or MM→taker when the user writes), plus writer collateral into the market escrow.
  7. Record the position and emit an event.
- **Collateral**:
  - call writer: XLM-call covered by XLM, or USDC = notional cap (call max payoff is uncapped for cash, so calls written for cash must be capped spreads, or the call is covered).
  - Cash-settled long calls require the writer to lock a USDC amount = cap. **Open question Q1.**
  - put writer: locks `strike × size` USDC.
  - Spreads (vertical, same underlying and expiry) lock only `max_loss = |K2−K1| × size` (bull/bear). Both legs open in one call and are recorded as one `SpreadPosition`, which cannot be partially closed.
- **Settlement (pull model)**:
  1. `settle_series(series)` (permissionless) reads the final fixing from oracle_guard and stores the settlement price.
  2. Holders/writers call `claim(position)`; the keeper claims on their behalf. This avoids the 200-entry/tx limit.
- **Storage/TTL**: instance holds config, admin, MM key and oracle_guard address. Persistent holds series, positions and settlements, extended to ≥60 days on write. The keeper calls `extend_ttl(keys)` daily.

### oracle_guard
Sources: Reflector CEX (`price(asset, ts)` 5-min buckets), Chainlink (`latest_round` / `get_round`), RedStone (`read_price_data_for_feed`), and optionally Pyth Pro (`verify_update` with a signed update at exactly T).

All prices are normalised to 1e14 fixed point. Each source is converted with its own decimals (14 / 18 / 8 / exp −8) and its own timestamp unit (s / s / **ms** / µs).

**Fixing window** `[T − 30 min, T]`:
1. **Recording**: `record_fixing(series_expiry, asset)` is callable by anyone from T−30 min to T+6 h. It reads every source, checks each source's own timestamp, and stores `(source, price, source_ts)`. The keeper calls it every 5 min in the window. This puts observations on-chain, so we don't depend on RedStone's 10-entry history or Reflector's 24 h retention.
2. **Per-source value**:
   - Reflector: TWAP of the 7 five-minute buckets in the window, read directly with `price(asset, ts)`.
   - Chainlink / RedStone: the last observation with `source_ts ≤ T`, accepted only if `T − source_ts ≤ max_age`. These are deviation-triggered feeds; measured max gaps are XLM 4.7 h and BTC 7.8 h. Proposed `max_age` = 8 h for XLM and BTC, configurable per asset. **Q2.**
   - Pyth: signed update with timestamp in `[T−60 s, T]`.
3. **Aggregation**: median of valid per-source values; at least 2 valid sources required.
4. **Deviation check**: every used source must be within `max_dev` (proposed 1.5 %) of the median.
5. **Fallbacks, in order**:
   1. If 3+ sources are valid and one is an outlier: drop it, recompute, and require at least 2 sources remaining within `max_dev`.
   2. If fewer than 2 are valid or they disagree: **extend the window** (Chainlink/RedStone observations recorded in `[T, T+2 h]` become eligible; the Reflector TWAP stays on `[T−30 m, T]`).
   3. Still failing: **delayed settlement**. `settle_series` reverts with `FixingUnavailable`, and the keeper retries every 15 min.
   4. Final rule after 24 h: if only Reflector is valid, settle on the Reflector TWAP and flag the settlement `degraded` in an event.
- Every settlement event carries the used sources, values and the rule applied (for the dashboard / audit trail).

### ombrelle_policy (OZ smart-account policies)
The agent's ed25519 key is an `External` signer on two context rules of the user's smart account. Both rules have `valid_until = policy end ledger`, and the user signs once with a passkey.
- **Rule A** `CallContract(market)` + `MarketLimitsPolicy`. Its `enforce` decodes `fill_rfq` args and rejects unless all of these hold:
  - the function is in the allowed set (`fill_rfq`, `claim`, `close`)
  - the underlying is allowed
  - the side is allowed (e.g. buy puts only, or sell covered calls only)
  - per-trade notional ≤ cap
  - rolling-period notional and premium ≤ caps (state keyed by account and rule id)
- **Rule B** `CallContract(USDC SAC)` + `TransferToPolicy`. Only `transfer(from = account, to = market, amount)` is allowed, with amount ≤ rolling cap. This exists because the market's USDC pull appears as its own auth context.
- The owner `Default` rule (passkey) stays, so there's no lockout. The user can revoke at any time by removing the rules.
- These limits are enforced on-chain. The LLM never holds a key that can move funds freely.

## Off-chain flows

### RFQ → fill → settle
1. The app or agent calls `POST quoter/rfq {series | spread, side, size, taker?}`.
2. The quoter prices, signs the quote (ed25519 MM key from `.env`), and returns quote + signature, valid 30 s.
3. The taker's smart account signs auth (passkey or agent signer). The server route submits through Channels (`submitSorobanTransaction({func, auth})`), so the user pays no fee.
4. `fill_rfq` executes atomically. The indexer ingests the event, and the quoter updates inventory from chain events (not from its own belief).
5. The keeper records fixings in the window, calls `settle_series` after T, then `claim`s every position of that series.

### Quoter
- **XLM**: GARCH(1,1) on 5-min/hourly XLM returns (Reflector history + public CEX candles), giving the ATM vol term structure. The smile is a parametric skew/curvature calibrated to BTC's SVI shape scaled by the vol ratio. This is documented as a model, since there is nothing to calibrate on (no XLM options).
- **BTC**: SVI per expiry calibrated on Deribit `get_book_summary_by_currency` (`mark_iv`, forward = `underlying_price`). Capped IVs (168.52) and null quotes are filtered out.
- Black-76 prices and Greeks. Quotes are bid/ask around mid with a spread floor.
- Inventory-aware skew: shade the price against the inventory delta/vega. Per-strike and per-expiry size caps.
- **Hedge**: `HedgeVenue` interface (`quote(size)`, `open`, `close`, `health`) with **Noether as the only adapter** (decision 2026-12-16: no dead adapters; Zenex goes in the README roadmap once it has a testnet). The quoter picks the cheapest healthy venue and caps hedge size. If no venue is healthy it widens spreads ×k and cuts caps.
- Property tests: put–call parity, monotonicity / convexity in strike, bounds `max(F−K,0)·DF ≤ C ≤ F·DF`, Greeks sign checks.

### Agent
Text goes to the LLM, which returns a policy JSON matching a schema: `{assets, max_notional, max_premium_per_period, period, side, strategy: protective_put | covered_call_weekly | collar, duration}`. Then:
1. The app shows the policy.
2. The user signs with a passkey once, which installs rules A and B.
3. The executor runs on a schedule. It requests RFQs, picks the best quote, submits `fill_rfq` signed by the agent key under those rules, and rolls at expiry.
4. Any limit breach is rejected on-chain. The test suite proves this with a tx hash.

### Keeper (plain bot)
- Lists series daily.
- Records fixings every 5 min in windows.
- Settles and claims.
- Extends TTLs.
- Health-checks oracles, Noether, and contract existence (to detect a testnet reset).
- Retries with backoff and sends alerts (webhook).

### Indexer + Dashboard
- The indexer polls `getEvents` with a cursor for the market and oracle_guard contracts, storing events in SQLite idempotently by event id.
- The dashboard shows:
  - open interest and locked collateral (contract views), with event history from the indexer
  - settlement history with sources and the rule used
  - quoter inventory (from chain positions where the MM is a counterparty)

## Hosting: Aiven (decided 2026-12-16, not deployed yet)
- **Aiven Runtime** (Aiven Apps, https://aiven.io/docs/products/runtime) deploys containers from a GitHub repo using a `compose.aiven.yaml` / Containerfile manifest. One long-running service each for `keeper`, `quoter`, `agent` and `indexer`. Redeploys pull the latest commit. There are no pre-deploy hooks, so migrations run at container start. The product is in limited availability; confirm access on Wiliams' account.
- **Aiven for PostgreSQL** for the indexer (auto-detected from the compose `postgres` image; https://aiven.io/docs/products/runtime/connect-services-to-apps). Postgres replaces SQLite, because Runtime containers have no durable local disk to rely on.
- `app/` (Next.js) can also run on Aiven Runtime.
- Secrets go in Aiven service env vars, never in the repo.

## Risks and open questions
- **R1 Testnet reset** in Jan 2027 (possible with ≥2 weeks' notice; none announced). Mitigation: `scripts/redeploy.sh` + reseed + keeper detection.
- **R2 Sparse push feeds**: Chainlink XLM gaps up to 4.7 h, BTC 7.8 h. Mitigations: on-chain fixings, a Reflector 5-min TWAP as backbone, `max_age` per source, delayed-settlement fallback.
- **R3 Reflector 24 h retention**: settlement data must be recorded or settled within 24 h. The keeper's `record_fixing` solves this, and anyone can call it.
- **R4 Version split**: OZ stellar-accounts 0.8.0 (audited) is on soroban-sdk 28, while our contracts are on 30. The policy crate goes in its own workspace. The Pyth crate is on sdk 26, so we call the verifier raw.
- **R5 Noether dependency**: unaudited, testnet only, own test USDC. The quoter must degrade gracefully.
- **R6 Smart-account auth tree**: the USDC transfer sub-context needs its own rule and policy (rule B). Must be tested end-to-end on testnet early.
- **R7 Channels fee cap** per key per 24 h (number unpublished). Monitor `FEE_LIMIT_EXCEEDED`, and fall back to a self-funded fee-bump from `ombrelle-admin`.
- Q1: covered calls only in XLM (collateral XLM), or also cash-settled calls with USDC cap (= call spread)? Recommendation: cash calls only as call spreads; naked calls only XLM-covered.
- Q2: oracle parameters (`max_age` 8 h, `max_dev` 1.5 %, window 30 min) need sign-off.
- Q3: hosting choice and budget.
