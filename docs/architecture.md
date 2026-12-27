# Ombrelle — Architecture

_Design of 2026-12-16, updated on 2026-12-22 to what is deployed: option tokens, early exit, hosting, front end._

The design is adapted to what is actually live on testnet (see `research.md`).

## Components and languages

| Component | Language | Why |
|---|---|---|
| `contracts/market` | Rust, soroban-sdk 30.0.0 | Series, RFQ fill with ed25519 quote verification, collateral, spreads, settlement claims |
| `contracts/oracle_guard` | Rust, soroban-sdk 30.0.0 | Fixings + multi-source median/TWAP; separate so it can be audited and reused |
| `contracts/ombrelle_policy` | Rust, **soroban-sdk 28 + stellar-accounts =0.8.0** (own Cargo workspace) | Custom OZ smart-account policies for the agent: market-call limits and USDC transfer allow-list. Pinned to the audited OZ release |
| `quoter/` | Python **3.12 pinned with uv** (numpy/scipy/arch, FastAPI, stellar-sdk) | GARCH + SVI + Greeks need the scientific stack; property tests with hypothesis; date tests with faketime |
| `contracts/option_token` | Rust, soroban-sdk 28 + OZ `stellar-tokens` 0.8.0 (own workspace) | One LONG and one SHORT SEP-41 token per instrument, owned by the market (DECISIONS E8, E9) |
| `gateway/` | TypeScript (Node ≥24) | The only public back end: RFQ fan-out, relay through Channels, fee-bumps for classic wallets, faucet, status. Holds every key the front must not see |
| `agent/` | TypeScript (Node ≥24) | Smart-account auth and the Channels client are TS. LLM (Claude) turns text → policy JSON; executor requests RFQs and fills |
| `keeper/` | TypeScript | Fixings, settlement, TTL extension, series auto-listing, alerts; shares RPC code with the indexer |
| `indexer/` | TypeScript + PostgreSQL (Aiven for PostgreSQL) | getEvents cursor ingestion beyond the 7-day retention |
| `app/` | TypeScript + Vite, static on Vercel | Trade, Protect (agent), Positions, Ledger. Calls only the gateway, which holds every key; `src/options.ts` (pure logic, tested), `src/wallet/` (passkey, classic), `src/pages/`, `src/beach.js` (WebGL scene) |

## Contracts

### market (as built, session 2)
- **Series** `(underlying ∈ {XLM, BTC}, kind ∈ {Call, Put}, strike, expiry)` in persistent storage, keyed by id and by `(underlying, kind, strike, expiry)`. `list_series` is permissionless and idempotent. It requires all of:
  - expiry on the grid (08:00 UTC, so weekly Fridays are a subset of the dailies), ≥1 h and ≤ `max_horizon_secs` ahead (70 days since 2026-12-23, set by `set_config`);
  - strike on the per-asset tick (XLM 0.005 USD, BTC 500 USD);
  - strike within 0.5×–2× of the oracle_guard spot (Reflector CEX, ≤15 min old).
  The keeper lists the grid every day; nothing is hard-coded. `list_test_series` is **TEST MODE**: admin-only, off-grid (e.g. expiry in 5 minutes), flagged `test: true` in storage and in the `series` event.
- **Quote** `{maker, instrument, side, size, premium (total USDC), valid_until, nonce, taker: Option}`, where instrument ∈ `Put(s) | CoveredCall(s) | CallSpread(lo, hi) | PutSpread(lo, hi)`.
  - The maker's registered ed25519 key signs `sha256("ombrelle.quote.v1" ‖ network_id ‖ XDR(market address) ‖ XDR(quote))`; `quote_digest` returns it.
  - A quote is bound to one network and one market deployment (tested).
- **`fill_rfq(taker, quote, sig)`**, in order:
  1. `taker.require_auth()`, the only on-chain auth.
  2. Check paused, ttl ≤ 10 min, expiry, taker match, and self-trade.
  3. Check the signature, nonce (temporary storage, TTL past `valid_until`), and size bounds.
  4. Check per-series OI cap (both spread legs count) and the fill cutoff (60 s before expiry).
  5. Move premium and collateral, then record the position.
  Failed fills consume nothing.
- **Maker vault (design change)**: makers pre-fund `maker_deposit`/`maker_withdraw` balances in the market. Premium and collateral for the maker side move inside the contract, so a fill only needs the taker's signature. The maker never signs a transaction, just the quote.
- **Collateral (D1)**:
  - put: USDC `K × size`.
  - covered call: XLM `size`. Payout is in **XLM** worth the intrinsic value at the settlement price, `size × (S−K)/S`, which is always ≤ size.
  - call/put spreads: USDC `(K2−K1) × size` = max loss. A spread is one position (no leg can be closed alone).
  - Collateral rounds up and payoff rounds down. Property tests check `payoff ≤ collateral` and conservation of funds.
- **Settlement (pull)**: `settle_expiry` / `settle_series` (permissionless) call `oracle_guard.finalize` once per (underlying, expiry) and store the price in the market. `claim(position)` is permissionless: it settles if needed, pays the holder its payoff and the writer the rest (a maker writer is credited to its vault). A position that predates option tokens is paid by `claim`; tokenised ones are redeemed (next point).
- **Option tokens and early exit** (live since 2026-12-22, DECISIONS E8–E9): a fill mints LONG to the holder and SHORT to the writer, SEP-41 tokens specific to the instrument, backed by one collateral pool per instrument. Before expiry the holder can sell LONG to a maker or buy SHORT back through the same signed-quote path (`fill_rfq` with sides `sell_long` / `buy_back`), or burn a LONG+SHORT pair for its collateral (`redeem_pair`). After settlement, `redeem_long` / `redeem_short` (owner-signed, optional muxed `to`) or the permissionless `redeem_for` pay each leg `left × amount / supply`.
- **Payout to a muxed address (CAP-84, Protocol 30)**: `claim_to(position, to: MuxedAddress)` is the owner-signed variant of `claim`. `to` must be the holder's or writer's own address (`C…`/`G…`), optionally muxed with an id (`W…:id` / `M…:id`), and never the maker. The owner's payout goes through the USDC SAC `transfer` with the muxed `to`, so the SAC event carries `to_muxed_id`. The market also emits `muxed_payout {position, owner, muxed_id, amount, token}`. The other party is paid exactly as by `claim`, and nothing muxed is stored. A custodial smart account thus receives each client's payout like an ordinary tagged deposit.
- **Storage/TTL**: positions, series and settlements are persistent, kept alive until expiry + 14 days on write; balances for 120 days. No user call pays to extend a contract's code or instance: the keeper does it in short steps (DECISIONS E12).
- **Open maker registration** (live since 2026-12-22, DECISIONS E18): `join_as_maker(maker, quote_key, rfq_url)` signed by the maker; the first join moves 100 USDC from its vault into a separate bond (`MAKER_MIN_USDC`, `maker_bond`), returned on leave or removal. The URL is stored on-chain (`https://`, ≤ 128 bytes, `maker_url`). `leave_as_maker(maker)` undoes it. Fills can't touch the bond, so normal trading never blocks or removes a maker. Self-registered makers open at most 10 % each and 50 % together of a series' cap, counted gross (`OpenMakerCapExceeded`). Events: `maker_joined`, `maker_left`, plus the existing `maker`. Settlement and claims never read the registry, so leaving or being removed blocks nothing.
- **Admin**: `set_config`, `set_params`, `set_paused` (fills and listing only; claims always work), `register_maker`/`remove_maker` (removal also bans self-registration), `upgrade`, `set_admin`. Hand-written, not OZ: see "Divergences" below.

### oracle_guard (as built)
`record_fixing` and `finalize` implement the rules below. Extra parameters not in the original design:
- `finalize_delay_secs` = 120: `finalize` is refused until T+120 s, so the keeper can `submit_pyth` the exact-T Pyth update before anyone can lock a settlement without it.
- `min_twap_buckets` = 4 (of 7) for a usable Reflector TWAP.
- `spot_max_age_secs` = 900 for listing.
Pyth is enabled for BTC (feed 1) only: our Pyth Pro token is **not entitled to XLM (feed 23)**. XLM settles on Reflector + Chainlink + RedStone.

### oracle_guard (design)
Sources: Reflector CEX (`price(asset, ts)` 5-min buckets), Chainlink (`latest_round` / `get_round`), RedStone (`read_price_data_for_feed`), and optionally Pyth Pro (`verify_update` with a signed update at exactly T).

All prices are normalised to 1e14 fixed point. Each source is converted with its own decimals (14 / 18 / 8 / exp −8) and its own timestamp unit (s / s / **ms** / µs).

**Fixing window** `[T − 30 min, T]`:
1. **Recording**: `record_fixing(series_expiry, asset)` is callable by anyone from T−30 min to T+24 h. It reads every source, checks each source's own timestamp, and stores `(source, price, source_ts)`. The keeper calls it every 5 min in the window. This puts observations on-chain, so we don't depend on RedStone's 10-entry history or Reflector's 24 h retention.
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
   5. **Late rule** from T+48 h, only if everything above fails (DECISIONS E23; on testnet since 2026-12-25): the procedure again with Chainlink's rounds around T read from its own history, else the median of the evidence about T, else the price of the first later day. Flagged by the `settled_late` event and the `late()` view.
- Every settlement event carries the used sources, values and the rule applied (for the dashboard / audit trail).

### ombrelle_policy (OZ smart-account policies)
The agent's ed25519 key is an `External` signer on two context rules of the user's smart account. Both rules have `valid_until = policy end ledger`, and the user signs once with a passkey.
- **Rule A** `CallContract(market)` + `MarketLimitsPolicy`. Its `enforce` decodes `fill_rfq` args and rejects unless all of these hold:
  - the function is in the allowed set (`fill_rfq` only)
  - the underlying is allowed
  - the side is allowed (e.g. buy puts only, or sell covered calls only)
  - per-trade notional ≤ cap
  - rolling-period notional and premium ≤ caps (state keyed by account and rule id)
- **Rules B and C** (USDC for premiums, XLM for covered calls) `CallContract(token SAC)` + `TransferToPolicy`. Only `transfer(from = account, to = market, amount)` is allowed, with amount ≤ rolling cap. This exists because the market's USDC pull appears as its own auth context.
- The owner `Default` rule (passkey) stays, so there's no lockout. The user can revoke at any time by removing the rules.
- These limits are enforced on-chain. The LLM never holds a key that can move funds freely.

- **Loan guard** (DECISIONS E33): one rule of type `Default` + `LoanGuardPolicy`. It lets the agent sell the one put that covers a Blend loan and repay with what it earned, and refuses every other call. Described in [loan-guard.md](loan-guard.md).

### mldsa_verifier
Stateless, no admin. Implements the `Verifier` interface of `stellar-accounts` 0.8.0 for ML-DSA-65 with Protocol 30's host function (CAP-87). Used as a second `External` signer in a passkey account's owner rule ([quantum.md](quantum.md)).

## Off-chain flows

### RFQ → fill → settle
1. The app or agent calls `POST quoter/rfq {series | spread, side, size, taker?}`.
2. The quoter prices, signs the quote (ed25519 MM key from `.env`), and returns quote + signature, valid 30 s.
3. The taker's smart account signs auth (passkey or agent signer). The server route submits through Channels (`submitSorobanTransaction({func, auth})`), so the user pays no fee.
4. `fill_rfq` executes atomically. The indexer ingests the event, and the quoter updates inventory from chain events (not from its own belief).
5. The keeper records fixings in the window, calls `settle_series` after T, then `claim`s every position of that series.

### Quoter
> **As built (2026-12-17):** see `docs/DECISIONS.md` B1–B7. In short:
> - XLM: GARCH(1,1) on daily CEX closes, floored by Reflector's 24 h realised vol, with a parametric SVI smile (fixed shape, not borrowed from BTC).
> - BTC: SVI per Deribit expiry.
> - Hedging: Noether perps through the market contract (live).
>
> The design notes below are kept for history.

- **XLM**: GARCH(1,1) on 5-min/hourly XLM returns (Reflector history + public CEX candles), giving the ATM vol term structure. The smile is a parametric skew/curvature calibrated to BTC's SVI shape scaled by the vol ratio. This is documented as a model, since there is nothing to calibrate on (no XLM options).
- **BTC**: SVI per expiry calibrated on Deribit `get_book_summary_by_currency` (`mark_iv`, forward = `underlying_price`). Capped IVs (168.52) and null quotes are filtered out.
- Black-76 prices and Greeks. Quotes are bid/ask around mid with a spread floor.
- Inventory-aware skew: shade the price against the inventory delta/vega. Per-strike and per-expiry size caps.
- **Hedge**: `HedgeVenue` interface (`quote(size)`, `open`, `close`, `health`) with **Noether as the only adapter** (decision 2026-12-16: no dead adapters; Zenex goes in the README roadmap once it has a testnet). The quoter picks the cheapest healthy venue and caps hedge size. If no venue is healthy it widens spreads ×k and cuts caps.
- Property tests: put–call parity, monotonicity / convexity in strike, bounds `max(F−K,0)·DF ≤ C ≤ F·DF`, Greeks sign checks.

### Multi-maker RFQ (as built)
- **Registry, two sources:**
  - the team's makers are in [`deployments/makers.json`](../deployments/makers.json) (id, name, operator, address, RFQ URL, strategy). An entry is used only if `maker_key(address)` on the market returns a key;
  - self-registered makers come from chain events: the indexer stores `maker_joined` / `maker_left` (`GET /makers?open=1`), and the gateway re-reads `maker_key` and `maker_url` from the contract every minute.
  - The indexer serves both, joined with vaults and fills, at `GET /makers`.
- **Self-registered makers are hostile until proven otherwise** ([`shared/src/openmakers.ts`](../shared/src/openmakers.ts)):
  - https:443 only, every DNS answer public, the socket pinned to the checked address;
  - 307/308 redirects re-checked, at most 2;
  - 1.5 s, 16 KiB, JSON only;
  - a cooldown that doubles per failure (an isolated timeout is forgiven, DECISIONS E27), at most 4 asked per RFQ, plus 4 hosted ones in their own places;
  - quotes verified like everyone's, then dropped if the maker's vault can't back them.
- **Aggregator** (`shared/src/rfq.ts`, used by the agent and `scripts/rfq-fill.ts`):
  - parallel fan-out, 1.5 s timeout per maker;
  - local check of every quote: request match, expiry, maker, market, and the signature against the on-chain key;
  - ranked best first; ties go to the longer validity, then the maker id;
  - 30 s cooldown for makers that time out, fail or forge.
- **Makers we run:** one quoter process per maker (`MAKER_ID`). Each strategy is a spread and cap multiplier per asset over a pricing model: Reference and Sirocco use GARCH with a smile on XLM, Mistral the distribution of XLM's real past returns (DECISIONS E25); all three use Deribit SVI on BTC. The Reference maker is hedged; Mistral (tight, small caps) and Sirocco (BTC-focused) are unhedged, with smaller caps. Third-party makers follow [MAKERS.md](MAKERS.md) and join with `node examples/maker-min/maker.ts <https URL>`. **The first self-registered maker was ours too** (the maker-min run of 2026-12-22).

- **Hosted makers** (DECISIONS E24): one more process ([`hosted.py`](../quoter/src/ombrelle_quoter/hosted.py)) runs any number of makers that belong to visitors.
  - Rules → hash → quote key and URL → the owner's account signs `join_as_maker(key, URL)`. Which rules are in force is read back from the chain, never from our database.
  - They are found, asked, checked and cooled down like any self-registered maker.
  - The gateway's `/api/hosted/*` ([`gateway/src/hosted.ts`](../gateway/src/hosted.ts)) prepares the calls to sign and holds the limits.

### Agent
> **As built (2026-12-17):** see `docs/DECISIONS.md` C1–C5. Claude Opus 5.5 returns `decision` (policy / clarify / refuse) plus a draft; code validates it; activation checks the on-chain rule A; the executor runs every 5 min.

Text goes to the LLM, which returns a policy JSON matching a schema: `{assets, max_notional, max_premium_per_period, period, side, strategy: protective_put | covered_call_weekly | collar, duration}`. Then:
1. The app shows the policy.
2. The user signs with a passkey once, which installs rules A and B.
3. The executor runs on a schedule. It requests RFQs, picks the best quote, submits `fill_rfq` signed by the agent key under those rules. A protective put is one put with a fixed strike to the last listed expiry before the end, paid once from a total budget (DECISIONS E19); covered calls are rolled at expiry.
4. Any limit breach is rejected on-chain. The test suite proves this with a tx hash.

### Keeper (plain bot)
- Lists series daily.
- Records fixings every 5 min in windows.
- Settles and claims.
- Extends TTLs.
- Health-checks oracles, Noether, and contract existence (to detect a testnet reset).
- Retries with backoff and sends alerts (webhook).

### Indexer + Dashboard
- The indexer polls `getEvents` with a cursor for the market and oracle_guard contracts, storing events idempotently by event id in PostgreSQL (hosted) or SQLite (local).
- The dashboard shows:
  - open interest and locked collateral (contract views), with event history from the indexer
  - settlement history with sources and the rule used
  - quoter inventory (from chain positions where the MM is a counterparty)

## Hosting: Aiven (live since 2026-12-18, see [DEPLOY.md](DEPLOY.md))
- **Aiven Runtime** (Aiven Apps, https://aiven.io/docs/products/runtime) deploys containers from a GitHub repo using a `compose.aiven.yaml` / Containerfile manifest. One long-running service each for `gateway`, `keeper`, `agent`, `indexer` and the three makers, each pinned to a commit. Migrations run at container start.
- **Aiven for PostgreSQL** for the indexer (auto-detected from the compose `postgres` image; https://aiven.io/docs/products/runtime/connect-services-to-apps). Postgres replaces SQLite, because Runtime containers have no durable local disk to rely on.
- `app/` is a static site on Vercel (project `ombrelle`), deployed on every push to `main` that touches it.
- Secrets go in Aiven service env vars, never in the repo.

## Risks and open questions
- **R1 Testnet reset** in Jan 2027 (possible with ≥2 weeks' notice; none announced). Mitigation: `scripts/deploy.sh` (idempotent; redeploys what is gone) + reseed + keeper detection.
- **R2 Sparse push feeds**: Chainlink XLM gaps up to 4.7 h, BTC 7.8 h. Mitigations: on-chain fixings, a Reflector 5-min TWAP as backbone, `max_age` per source, delayed-settlement fallback.
- **R3 Reflector 24 h retention**: settlement data must be recorded or settled within 24 h. The keeper's `record_fixing` solves this, and anyone can call it.
- **R4 Version split**: OZ stellar-accounts 0.8.0 (audited) is on soroban-sdk 28, while our contracts are on 30. The policy crate goes in its own workspace. The Pyth crate is on sdk 26, so we call the verifier raw.
- **R5 Noether dependency**: unaudited, testnet only, own test USDC. The quoter must degrade gracefully.
- **R6 Smart-account auth tree**: the USDC transfer sub-context needs its own rule and policy (rule B). Must be tested end-to-end on testnet early.
- **R7 Channels fee cap** per key per 24 h (number unpublished). Monitor `FEE_LIMIT_EXCEEDED`, and fall back to a self-funded fee-bump from `ombrelle-admin`.

## Divergences from the design (session 2)
- **No OpenZeppelin crates in `market`/`oracle_guard`**: every released OZ stellar-contracts version (0.8.0, 0.9.0-rc.1) pins soroban-sdk 28, while testnet and our contracts are on 30. Admin, pause and upgrade are small hand-written guards with tests. Alternative: move the workspace to sdk 28 to use audited OZ 0.8.0.
- **Pyth XLM not available** (token entitlement), see above.
- **finalize_delay** added (see oracle_guard).
- **Maker vault** instead of pulling from the maker's wallet on each fill.
- **Covered-call payout in XLM** (not USDC).
- `FixingData` stores optional values as 0/1-element vectors (a soroban testutils limitation with nested `Option<struct>`).

## Trust assumptions
What users must trust today, and why. Each item says how it is removed or bounded for mainnet.

### Admin powers on `market`
The admin is `ombrelle-admin`, a single testnet key. It can:
- **Upgrade the WASM** (`upgrade`).
  - *Why:* fix bugs during the hackathon without losing open positions. Used to add `underlying`/`expiry` to the quote (DECISIONS A10), `claim_to`, the security fixes S1–S3, and option tokens. Every upgrade tx is in STATUS.md.
  - *Risk:* an upgrade could change the settlement or claim logic for open positions.
  - *Mainnet:* the admin becomes a multisig behind a timelock (e.g. 72 h, longer than the longest listed expiry, so holders can see the new code before it applies). Later, the upgrade entry point is removed and new versions become new contracts.
- **Pause** (`set_paused`).
  - Stops new fills only.
  - Settlement and claims stay permissionless and keep working while paused (tested), so a pause cannot trap collateral.
  - *Mainnet:* a guardian multisig can pause; unpausing needs the timelocked admin.
- **List TEST MODE series** (`list_test_series`).
  - Short expiries outside the daily grid, used to demo a full settle/claim cycle in minutes.
  - They are flagged `test: true` on-chain.
  - They are excluded from every user-facing statistic (indexer `/stats`, and every list unless `include_test=1`), and the makers we run never quote them.
  - *Mainnet:* the entry point is removed.
- **Register / remove / rotate market-maker keys** (`register_maker`, `remove_maker`).
  - *Why:* RFQ quotes are verified against the maker's registered ed25519 key, so a leaked key must be revocable.
  - *Risk:* the admin can still register a maker or remove one (removal bans it from rejoining by itself). Re-registering an existing maker address with another key would let that key spend the maker's vault, which is the trusted-admin limitation in SECURITY.md. A maker that joined by itself can't be overwritten by `join_as_maker`.
  - *Today:* registration is **open** (`join_as_maker`, a 100 USDC bond kept apart from the vault). The makers listed at launch are **all operated by the Ombrelle team**: Reference, Mistral and Sirocco (admin-registered), and the maker-min run (self-registered). They compete on price but are not independent parties.
  - *Roadmap:* a slashable bond for provable on-chain faults, and a timelocked multisig admin.
  - *Mainnet (until then):* registration goes through the timelock; removal (a safety action) stays immediate.
- **Change config / per-asset params** (`set_config`, `set_params`).
  - Covers quote TTL, fill cutoff, listing horizon, size limits and OI caps.
  - These affect future fills only; collateral of open positions is fixed at fill time.
  - *Mainnet:* timelocked.
- **Transfer admin** (`set_admin`): both the old and the new admin must sign.

### Admin powers on `oracle_guard`
- **`set_config`, `set_asset`:** the sources, feed ids, window, max age and max deviation.
  - *Risk:* a malicious source swap before an expiry could move a settlement price.
  - *Mainnet:* timelocked, longer than the listing horizon. Every settlement already records each source value, the rule used and what was rejected (indexer `/settlements`), so a bad change is publicly visible.
- **`upgrade`, `set_admin`:** same as `market`.
- **No price override.** Settlement is permissionless (`record_fixing`, `finalize`, `settle_series`) and uses only the configured sources plus the documented fallback chain (median → drop outlier → extend window → delayed → degraded after 24 h on the Reflector CEX feed).

### Smart-account policies (`ombrelle_policy`)
- `MarketLimitsPolicy`, `TransferToPolicy` and `LoanGuardPolicy` have **no admin and no upgrade**: they are immutable contracts. Limits are installed per account by the account's owner (passkey) and can only be changed or removed by that owner.
- The agent's key can only act inside rules A/B/C. Phase 3 proves the alternatives fail on-chain: over size, over premium, a disallowed side, USDC to anyone but the market, and use of the owner's rule.

### Off-chain components
These cannot move user funds.
- **Makers (reference, Mistral, Sirocco, any third party):** a maker signs quotes, but a quote only executes if the taker signs the fill. Its maker vault is its own money. A self-registered maker's URL is only fetched under the hostile-URL rules above, and the gateway never proxies anything else to it.
- **Maker registry (`deployments/makers.json`) and RFQ aggregator:** the file only lists endpoints and display names. Every quote's signature is checked against the key the **contract** holds for that maker, both by the aggregator before choosing and by `fill_rfq` on-chain. A wrong or malicious entry can hide a maker from the aggregator, but it can't make a forged quote fill. Takers can always fill any validly signed quote directly.
- **`claim_to`** can only send a payout to the caller's own address (any muxed id). It cannot redirect someone else's payout or a maker's vault credit (`InvalidPayoutAddress`, tested). The keeper leaves accounts listed as self-claiming custodians alone for 24 h after expiry, then claims normally, so no payout can stay stuck.
- **Keeper:** it holds no special role. Every call it makes (`record_fixing`, `submit_pyth`, `finalize`, `settle_series`, `claim`, `extend_ttl`) is permissionless, so anyone can run one.
- **Agent:** it holds a key, but acts only through the owner-installed rules. The LLM output is validated in code and bounded on-chain (DECISIONS C2).
- **Indexer:** read-only. Everything it serves can be re-derived from chain events.
- **Channels relayer (OpenZeppelin):** pays fees. It can refuse to relay (the agent then pays fees itself), but it cannot alter a signed authorisation.

### External dependencies
- Oracle providers: Reflector, Chainlink, RedStone, and Pyth for BTC.
- Deribit public data (BTC smile) and CEX candles (XLM vol). These only affect quote prices, which takers accept or not.
- Noether for hedging: unaudited testnet, and quotes degrade if it is down.
