# Decisions log (autonomous runs)

Choices made without Wiliams during the overnight run of 2026-12-16/17. Each entry gives the date, the choice, why, and the alternatives. Wiliams' own decisions (D1–D6) are in the project brief.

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
- **Why:** there is no XLM option market to calibrate on (Deribit lists none). The shape parameters are a documented choice, not a fit.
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
- **Why:** the project brief: "limits enforced on-chain by the smart account policy, never by the LLM".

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

## Bell (Protocol 30): payouts to muxed contract addresses, CAP-84 (2026-12-17)
Numbering continues after the quoter's B1–B7, so these are B8 onwards.

### B8. Feasibility gate: passed
- **Test (soroban-sdk 30.0.0, testutils, scratch crate):** a contract takes a `MuxedAddress` and calls the USDC SAC `transfer(current_contract, to, amount)` with `to = MuxedAddress::new(contract, id)` for ids 0, 7 and u64::MAX. Results:
  - every transfer succeeds;
  - the balance lands on the underlying contract;
  - the SAC event data is `{amount, to_muxed_id: id}`;
  - `to.address()` and `to.id()` return the contract and the id in contract code.
- **Testnet:** a scratch payer contract (`CAXVGS3E…TEI4`, not part of Ombrelle) paid 0.1234567 USDC to `WCACJR3B67DZZAPRMCI6ZHH375QXUREQV2AHFR25PALXJ4RWF5XJGAAAAAAAAAAAFLJFM` (demo smart account + id 42), tx `62da7d255174b31a21744c8a5757054277496b9bad37a4831a8526d53c374242`.
  - The smart account's USDC balance rose by exactly 1234567 stroops.
  - The event data is `{amount: 1234567, to_muxed_id: 42}`.
  - `@stellar/stellar-sdk` 17.5.0 parses and encodes `W…` (`Address.fromString`, type `muxedContract`, `StrKey.encodeMuxedContract`).
- The scratch code stayed outside the repo.

### B9. `claim_to` redirects only the caller's own side
- **Choice:** `claim_to(position_id, to: MuxedAddress)`:
  - `to.address()` must be the position's holder or writer, and not the maker. The maker's payouts are vault credits, and a vault has no client ids.
  - That address must authorize (`require_auth`).
  - The same settlement and amounts as `claim`. The other party is paid exactly as by `claim`.
  - It emits `muxed_payout {position, owner, muxed_id, amount, token}` and the usual `claim` event, so every existing consumer still sees the position as claimed.
  - `muxed_id` is `None` when a plain address is passed, which is allowed: `MuxedAddress` accepts `Address`.
  - A zero payout still emits the event, so a custodian's books show the client's position closed at 0.
- **Why:** a payout can never be sent to an address the owner doesn't control, and `claim` (permissionless, used by the keeper) is unchanged. `to` is never stored (a muxed address can't be a storage key), and nothing new is stored at all.
- **Alternatives:** storing a payout id per position at fill time (more state, and a field `fill_rfq` callers would have to set); redirecting both sides (meaningless for the maker vault).

### B10. Market upgraded in place
- The market is upgradeable, so `scripts/deploy.sh` uploaded the new WASM (`db6d739c…`) and called `upgrade` (tx `cf88ca7838dbf286eef3d64b06321355ab7ca2de7e8f02517c4c010266c95f7d`).
- The market ID, every series, position, vault and settlement are kept.
- deploy.sh also re-applied the config, params and maker registrations: no-op values, recorded as new txs.

### B11. Keeper grace period for self-claiming custodians
- **Problem:** the keeper claims every settled position with plain `claim`. It would claim a custodian's positions before the custodian can call `claim_to`, and the client id would be lost. Funds would still go to the custodian, but unlabelled.
- **Choice:** the keeper reads `deployments/testnet-custodian.json` and leaves positions whose holder or writer is listed there alone for 24 h after expiry. After that it claims them normally, so nothing can stay locked if the custodian never claims.
- **Alternatives:**
  - make the keeper call `claim_to`: impossible, since it needs the owner's auth and only the custodian knows the ids;
  - a `claim` delay for everyone: worse UX for every user.

### B12. Custodian demo uses TEST MODE series, so only the example maker quotes them
- **Choice:**
  - Three 100 XLM test-mode puts (floors at 102 %, 100 % and 98 % of spot) expire ~25–30 min after listing, so the flow settles in one sitting.
  - They are bought through the normal aggregator, which asks every registered maker, including the example maker-min.
  - The three model makers refuse with `test_series`. That is by design: our quoter never quotes test series, as the trust assumptions say. maker-min, which has no such rule, wins.
  - Each refusal is logged in the round's `rfq.dropped`.
- **Why:** the request asked for test series, and the alternative was to weaken the "test series are never quoted" invariant of our makers. Test-mode positions stay excluded from every stat. `/custodians/:address/payouts` shows them only with `include_test=1`.
- **Alternatives:** a grid series (settles the next day at 08:00 and counts in stats); letting the reference maker quote test series (breaks the invariant).

### B13. The custodian is a smart account with its own ed25519 signer
- **Choice:** "Ombrelle Custodian demo" (`deployments/testnet-custodian.json`, labelled as operated by us) is an OZ v0.8.0 smart account (the same account WASM as the demo user's). It has one External ed25519 signer (`ombrelle-custodian`, the custodian's ops key) on the Default rule.
  - Fills and `claim_to` are signed by that key and relayed gaslessly by Channels, with a paid fallback.
  - No agent policy is installed: the custodian trades for itself.
- **Why:** this shows the CAP-84 path from a contract account, which a `G…` account with memos can't do.

### B14. Exchange-held XLM: the directory tag as the only definition
- **Choice:**
  - Accounts tagged `exchange` in the stellar.expert directory (every page), with native balances from mainnet Horizon.
  - The share is of the SDF `circulatingSupply` (dashboard API).
  - Included: accounts also tagged `unsafe` (reported separately), and accounts that no longer exist (counted as 0).
  - Excluded: the 3 contract entries (DeFi protocols; Horizon has no account balance for them).
  - Nothing is added from other sources.
- **Why:** "no estimates". The figure is a sum anyone can recompute with `node scripts/exchange-xlm.ts`. The document says plainly that it is a lower bound limited to tagged accounts: Coinbase's main custody, for example, is not tagged.

## Aiven Runtime migration and hardening (2026-12-18)

Numbered D1… as asked for this run. They are not Wiliams' D1–D6 (docs/architecture.md); cite them as "Aiven D1".

### D1. One Runtime application per service, one shared Postgres
- **Choice:**
  - 7 apps: indexer, gateway, keeper and agent on `startup-10-256`; the three makers on `startup-20-512`, because calibration needs more memory than the Node services.
  - One `pg:hobbyist` service, integrated into every app that keeps state (it injects `DATABASE_URL`).
  - Total ≈ $0.114/h.
- **Why:** Runtime deploys one container per application. The pm2 processes measured 19–47 MB, so the smallest plans fit, with room to grow.
- **Alternatives:** one app running every service under a supervisor (one restart domain for everything, and it fights the platform's health checks), or larger plans (unneeded).

### D2. Deploy through `scripts/aiven.ts` (REST API), pinned to a commit
- **Choice:**
  - Apps are created and updated from a spec in code. Each deploy pins `application.source.commit_sha`, and there is no deploy-on-push.
  - Every update rewrites the full env list from the spec.
  - Secrets come from the stellar CLI keystore or `.env` and are sent as kind `secret` in request bodies.
- **Why:**
  - The API redacts values read back, variables as well as secrets. A read-modify-write would write `<redacted>` into them.
  - Secrets never appear on a command line or in a file in the repo.
  - The compose scan is Console-only.
- **Alternative:** the Console compose scan. `compose.yaml` is kept for local runs and as documentation.

### D3. Services reach each other over their public HTTPS URLs
- **Choice:**
  - Indexer and maker read endpoints are public (they hold nothing secret).
  - The agent's write endpoints require the gateway's `INTERNAL_TOKEN` (constant-time compare).
  - The keeper exposes `/health` only.
- **Why:** a Runtime app cannot be integrated with another Runtime app, and no private network between apps is documented.
- **Alternative:** OIDC on each port (Aiven supports it). That adds a token dance for little gain on testnet.

### D4. `avnadmin` password reset for the one-shot migration
- **Choice:** reset `avnadmin` to a value generated locally, kept only in a 0600 scratch file, then run `migrate-to-postgres.ts` against Aiven PG.
- **Why:**
  - The API returns `<redacted>` for the password.
  - A separate user would own the tables it creates, but the apps connect as `avnadmin` through the integration.
  - Running apps kept their sessions, and apps deployed afterwards received the new credential.
- **Alternative:** temporarily granting the API token the secret-reveal permission (Console, owner action).

### D5. The cutover moved the reference maker too
- **Choice:** `pm2 stop keeper agent quoter`, migrate their state, then start keeper, agent and the reference maker's hedging (`REFERENCE_HEDGE=1`) on Aiven.
  - The Mac's Mistral and Sirocco were stopped too: they are stateless, and the Aiven copies serve the gateway.
  - The Mac indexer stays online, read-only, as a comparison.
- **Why:** two reference makers would both hedge on Noether, which is the same double-submit risk as two keepers. The Aiven reference ran with hedging off until the Mac quoter was stopped.

### D6. The Aiven indexer rebuilt itself from chain events
- **Choice:** no SQLite copy. The indexer starts on an empty schema and ingests from the market's deploy ledger.
- **Why:** it proves the index is derived data. Its `/stats` matched the Mac's on the first sync (7 open positions, 15 fills).
- **Limit:** this only works while the first events are within the RPC's ~7-day retention. After that, `migrate-to-postgres.ts --only indexer` is the documented path.

### D7. Gateway limits and relay scope
- **Choice:**
  - Per-IP token buckets: reads 120/min, RFQ 20/min, writes 10/min, relay 5/min, intent 3/min (burst 5). Bodies are capped at 32 KB.
  - CORS allows claude.ai, *.claude.ai, *.claudeusercontent.com and localhost, plus `ALLOWED_ORIGINS`. A `POST` from any other origin gets `403`.
  - The relay accepts only `market.fill_rfq/claim/claim_to` and smart-account rule management.
  - Submission goes through OZ Channels, falling back to a new self-funded fee payer, `ombrelle-gateway` (10 000 XLM from friendbot).
- **Why:**
  - The gateway pays fees, so it must not relay arbitrary calls.
  - The intent route costs an LLM call per request, so it gets the tightest limit.
  - Channels has an unpublished per-key daily cap (risk 13).

### D8. Fund runway method
- **Choice:**
  - Fee payers: the fees each paid over the last 72 h (Horizon `fee_charged`).
  - Maker vaults: 7-day realised option P&L from the indexer.
  - Agent smart accounts: the weekly premium caps of their active policies (the worst case).
  - Noether collateral: the change between snapshots ≥ 20 h apart.
  - A daily friendbot top-up for fee payers short of 2027-01-31 or under 1000 XLM. It funds a throwaway account with friendbot and merges it into the target, so no secret is needed.
  - Anything else short is listed in `manual_refills`, naming the account.
- **Why:** these are measured, not estimated. Friendbot only creates accounts, hence the merge.

### D9. A local-only oracle fixture for the redeploy drill
- **Choice:** `contracts/local_oracles` answers the Reflector, Chainlink and RedStone interfaces with prices the drill script pushes. `deploy.sh` uses it only through env overrides on `STELLAR_NETWORK=local`.
- **Why:** a fresh local chain has no oracles and no Circle USDC, and the drill must not touch testnet. The fixture is not part of the product: testnet always reads the real providers, so the "no mock mode" rule holds.

### D10. Security fixes S1–S3: delay rather than guess; small pages, compatible keys
- **Choice:**
  - S1: settlement waits for the TWAP (or a corroborated Pyth price) until T + 2 h.
  - S2: keep only the first observation after T.
  - S3: pages of 200 position ids, with page 0 on the old key, so existing positions need no migration.
- **Why:** a delayed settlement is retried by the keeper, while a wrong settlement is permanent. 200 ids ≈ 2.4 KB per write.
- **Status:** merged. The in-place testnet upgrade is pending Wiliams' approval (SECURITY.md).

### D11. maker-min is not deployed
- **Why:** it is `enabled: false` in the registry (M5), and the reference, Mistral and Sirocco already compete on every RFQ.

### D12. Trail of Bits skills were read, not installed
- **Choice:** `audit-context-building`, `entry-point-analyzer`, `fp-check` and `token-integration-analyzer` were read from the repository after checking their skills.sh audits (all pass). `sharp-edges` was skipped (Socket: warn).
- **Why:** no third-party installer runs on this machine for read-only guidance.

### D13. `MAKER_URLS` accepts `id=url,id=url`
- **Why:** it is easier to type in an env-var UI than JSON. JSON is still accepted.

## Run E: upgrade, judge onboarding, calibration, option tokens (2026-12-18 →)
Decisions taken alone during this run. Cite them as "E1"…

### E1. Upgrade evidence comes from chain, not from the indexer
- **Choice:** `scripts/chain-state.ts` dumps every series, position, settlement, expiry position list, open interest, maker vault and the market's token balances straight from the contracts. It runs before and after each in-place upgrade, and the two dumps must be identical.
- **Why:** the indexer is derived data. An upgrade that broke storage compatibility would show up there late, or not at all.

### E2. The post-upgrade test run leaves settlement to the Aiven keeper
- **Choice:** `scripts/custodian-demo.ts --keeper-settles` records no fixing and sends no settlement. It only *simulates* `settle_series` around T, logging each change of outcome (TooEarly, FixingUnavailable while the Reflector TWAP is missing: S1), and waits for the keeper.
- **Why:** the test must prove that the hosted keeper settles and claims on the new WASM. A settlement sent from the Mac would prove nothing about Aiven.

### E3. The reference hedger reads its Noether positions from chain
- **Choice:**
  - `positions()` merges the locally saved ids with Noether's `get_trader_position_ids`.
  - `rebalance` closes every position on the other side of the trade still needed before opening one.
- **Why:** on 2026-12-17 an open went through on chain (position 22708), but its id was never saved. From then on, every XLM hedge failed with `NetsToZero` (#91): Noether allows one direction per asset and only closes whole positions.

### E4. Faucet: one two-part grant per address per 24 h
- **Choice:**
  - 20 XLM + 100 Circle testnet USDC per grant.
  - A classic account gets its XLM at once (the account is created if needed). Its USDC arrives once it has a trustline: the response carries the unsigned `changeTrust`, and the grant can be completed within its 24 h.
  - Smart accounts (`C...`) get both parts at once. Muxed addresses are refused.
  - Limits: 200 grants per UTC day (`FAUCET_DAILY_CAP`), 3 requests per hour per IP, one request at a time per address.
  - Grants are stored in Postgres (`faucet_grants`).
- **Why:** a judge on Freighter must go from nothing to a filled option in a few clicks. 100 USDC buys dozens of small options. The caps bound the treasury's worst-case burn to 4000 XLM and 20 000 USDC a day.

### E5. The faucet treasury refills itself
- **Choice:**
  - A dedicated account, `ombrelle-treasury` (key in Aiven secrets, gateway only).
  - XLM comes from friendbot, every 6 h when the treasury is under 3000 XLM or short of 2027-01-31.
  - USDC comes from a strict-send swap XLM → USDC on the testnet DEX (≤ 2000 XLM per run, keeping 1000 XLM), every 6 h when under 3000 USDC.
  - Both appear as `faucet_treasury` rows in the runway.
- **Why:** Circle's faucet needs a captcha. The testnet DEX gave about 2.2 USDC per XLM on 2026-12-18, deep enough for 10 000 XLM → 22 000 USDC. Initial funding: 5000 XLM → 11 141 USDC (tx `87ebb3058ce3a131fad2a0a93d18eac799985ac8631a641e179544873144bf06`).

### E6. Classic wallets sign a full transaction and pay their own fee
- **Choice:**
  - `POST /api/tx/prepare` returns the market call as an assembled transaction with the wallet as source, so auth is source-account auth. The wallet signs the envelope.
  - `POST /api/tx/submit` accepts exactly one operation: an allow-listed market call or the USDC trustline.
  - The fee (~0.5 XLM per fill) comes from the 20 XLM the faucet gives.
  - Passkey smart accounts stay gasless through Channels, and agent policies stay on smart accounts.
- **Why:** every wallet in Stellar Wallets Kit can sign a transaction. Signing Soroban auth entries is not universal (Lobstr and Albedo can't), and Channels only relays `{func, auth}`. A fee-bumped variant would need our fee payer to sponsor arbitrary wallets, which isn't needed for testnet.

- **Changed on 2026-12-22:** the testnet rent spike took a fill from 0.4 to several hundred XLM, more than the faucet gives. The gateway now returns a zero-fee transaction, and wraps the signed one in a fee-bump it pays (up to 4,000 XLM). Only the allow-listed operations above are sponsored.

### E7. Calibration report: what it measures and from where
- **Choice:**
  - Spot and realised vol come from Kraken public 15-minute candles (XLM/USD, BTC/USD). They are cached in `docs/data/candles.json`, because Kraken only serves the last 720 candles and the report must stay rerunnable after that.
  - Implied vol is one flat Black-76 vol backed out of each filled premium (forward = spot, r = 0). For spreads, the same vol prices both legs. A premium outside the vol range (0.5 %–500 %) gives no IV, and the reason is kept in the JSON.
  - The reference maker's hedge P&L is its Noether equity (free balance + open position equity) minus the net deposits read from Horizon payments. Noether's hedge events are not reachable: Horizon has no result meta, and RPC keeps events ~7 days.
  - RFQ competition comes from the gateway's own RFQ log (`rfq_log`, takers pseudonymised) plus the agent's RFQ records. It starts on 2026-12-18 for gateway RFQs.
  - Settled payouts use the on-chain settlement price, never the Kraken price. TEST series are excluded.
- **Why:** every input is public or on chain, so a judge can rerun `node scripts/calibration.ts` and get the same tables. No input is modelled or filled in.

### E8. Option tokens use OZ `stellar-tokens` 0.8.0 in their own workspace
- **Choice:**
  - `contracts/option_token` is a SEP-41 token built from OZ `stellar-tokens` 0.8.0 (`FungibleToken` + `FungibleBurnable` + `TotalSupply`) and `stellar-access` ownable. It is pinned to soroban-sdk 28 in its own workspace, like the policies.
  - The token has 7 decimals and its owner is the market. Only the owner can `mint`, `burn_by_owner` and `move_by_owner`. It cannot be upgraded and has no ownership transfer.
  - The market deploys the token WASM by hash (`set_token_wasm`, admin). The SDK split does not matter, because the market only uses the token's contract interface.
- **Why:**
  - The token is the piece holders and other protocols will trust, so it should be the audited OZ implementation rather than a minimal SEP-41 of our own.
  - The cost is a second workspace and a build step for the market's tests. `contracts/market/build.rs` builds the token WASM when it is missing or stale, so `cargo test` still works from a fresh clone.

### E9. Token design: one pool per instrument, positions kept as records
- **Choice:**
  - **Tokens and pool:**
    - Tokens exist per *instrument*, not per series: a spread is its own LONG/SHORT pair, because its payoff is not the sum of tradable legs here.
    - Each instrument has a pool (collateral, supplies) in the market.
    - Every payout is `left × amount / supply`, and the last unit takes the remainder, so rounding never pays out more than the pool holds.
    - The first redemption after settlement fixes `long_pool = min(payoff(supply), collateral)`; SHORT gets the rest.
  - **Positions:**
    - Fills and migrations keep the `Position` record, with status `Tokenized`, for history (premium, maker, taker) and the paged expiry lists (S3).
    - A tokenised position can no longer be claimed (`PositionTokenized`).
    - `tokenize_position` is permissionless (not "owner or keeper"): it pays nothing and moves nothing away from the parties, and it lets the keeper migrate without a new role.
  - **Moves by the market:**
    - In secondary trades the market moves the taker's tokens as their owner (`move_by_owner`), and it burns tokens the same way on redemption.
    - The holder only signs the market call. A smart-account policy therefore never has to allow transfers on tokens that are deployed on the fly.
  - **Maker netting:** a maker holding both legs before settlement is netted automatically after each trade: pairs are burned and their collateral credited to its vault.
  - **Redemption:**
    - `redeem_for` is permissionless and pays the holder (the vault for a maker).
    - `redeem_long`, `redeem_short` and `redeem_pair` need the holder's signature. They pay `to`, which may be muxed but must be the holder's own address (CAP-84).
  - **Other rules:**
    - Tokens a holder burns directly on the token contract forfeit their share; it is never paid to anyone else.
    - No AMM or pool trades these tokens. The only exit before expiry is a maker's signed quote (`TakerSellsLong`, `TakerBuysBack`) or `redeem_pair`.
- **Why:** these rules make transfers, early exits and migrations safe without changing the storage layout of existing positions or the quote digest. The migration test runs every instrument both ways (claims, and tokenise then redeem) and gets identical balances for every party.

### E10. The protection agent does not close positions early
- **Choice:**
  - The agent keeps buying and holding to expiry. It never sends `TakerSellsLong` or `TakerBuysBack`.
  - The on-chain `market_limits` policy stays v1. Its allow-mask covers `instrument*2 + side` for sides 0–1 only. A quote with side 2 or 3 fails to decode in the policy, so a user's rule rejects it. The agent therefore cannot close early even if its code were changed.
- **Why:**
  - **The policy cannot be upgraded.** By design (agent authority, risk 6), nobody can widen a rule a user already signed. Early close would need a v2 policy contract with new mask bits, and every user would have to remove their rule and install a new one.
  - **The policies don't need it.** "Protect until March" and "sell a covered call every week" are both hold-to-expiry strategies. An early close would only help when re-rolling a strike, and the agent rolls at expiry instead.
  - **It would cost safety.** A sell-back moves the user's own LONG tokens. Allowing it widens what an agent key can do, for a feature no policy needs.
- **What users can do:** close early themselves, signing with their own owner key or passkey: request `/api/rfq` with side `sell_long` or `buy_back`, then submit through `/api/fill/prepare` and `/api/relay`. The agent's rule does not limit the owner signer.

### E11. Agent rolls fit the account's shared on-chain size window
- **Bug (live 2026-12-19 → 12-22):**
  - Policies 777e5853 and a91109df were rejected with market_limits #12 `SizePerPeriodExceeded` every 5 minutes.
  - The demo account's rule A was installed by `policy-e2e.ts` with a fixed 5,000 XLM per rolling 7 days. Every policy on the account shares that window: two XLM put policies (1,500 + 1,250) and a 1,000 XLM weekly covered call.
  - The agent rolled 1-day puts, which needs ~19k XLM a week.
  - A second bug: the planner counted every put on the account as covering the current policy, so two put policies masked each other.
- **Choice:**
  - **Tenor:** rolls use expiries ≥ 3.5 days out when one is listed (the keeper lists the next 5 daily expiries). A policy therefore fills at most `ROLLS_PER_PERIOD = 2` times in any 7-day window. Near a policy's end it makes one last roll to the last eligible expiry.
  - **Cap sizing:** the rule's per-period size cap is `Σ sizes × 2 + largest size` (one roll of headroom). This is `ruleCaps`, applied by `scripts/agent-rule-caps.ts`.
  - **Budget checks:** before quoting, the agent reads the rule's on-chain history (`state`).
    - If the fill doesn't fit, it waits until the window frees up, re-read every cycle.
    - It keeps only expiries whose next roll still fits.
    - It checks the shared on-chain premium sum.
    - After a #12/#14 rejection it backs off until the window frees up (1 h if unknown).
  - **Attribution:** a policy counts only positions opened by its own fills, matched by tx hash.
- **Reinstall:** the policy on rule 1 was swapped in place, so rule ids are unchanged. Rule A is closed for a few ledgers first, so it is never without limits.
  - New caps: XLM 9,000 per period (1,500 per fill), BTC 0.006 (0.002 per fill). Max expiry 2027-03-02.
  - Rules A, B and C are valid until 2027-02-03.
- **Test:** `agent/test/rolls.test.ts` simulates 4 policies on one account every 15 min from 2026-12-23 through 2027-01-31, against a simulated chain that enforces the window like the contract. It checks:
  - no #12;
  - ≤ 2 fills per policy per window;
  - each policy covered > 97 % of the time.
  It also checks the old cap gives waits rather than rejections, and that a resized rule applies on the next cycle.

### E12. Contract lifetime is the keeper's job, never a user's
- **Cause:**
  - On 2026-12-22 the testnet rent rate made a 58 KB WASM upload cost 9,516 XLM (90–130 XLM on 12-16…18), and a code extension ~350–1,500 XLM per day.
  - Market and oracle_guard called `instance().extend_ttl(30 d, 60 d)` inside fill_rfq, maker_deposit, list_series, record_fixing, finalize and extend_ttl. That extends the instance **and the code**.
  - After an upgrade (new code = 7 days of TTL), the next fill would have paid ~82,857 XLM. On the old code the same would have happened to every fill, fixing and settlement from ~2027-01-17.
- **Choice:**
  - **Contracts:** no contract call extends an instance or code entry. `bump_instance` is gone from both contracts, `bump_tokens` from the market, and `extend_token_ttl` now extends only the pools. Data entries (positions, series, fixings, balances) are still extended by the calls that write them; they are small.
  - **Keeper (`keeper/src/lifetime.ts`):** a daily pass over every instance and code entry the product calls.
    - Targets: market, guard, both policies, option-token code and live token instances, and the demo and custodian smart accounts.
    - An entry with < 4 days left is extended to 7 days with an `ExtendFootprintTTL` operation (any account may send it, so no new contract function), never past `keepUntil` (2027-02-05) + 1 day.
    - A step priced over `maxStepXlm` (25k) or above the keeper's balance is not paid; an alert is raised instead.
    - Report: days left, next-step cost, rent per day, XLM to `keepUntil` and runway. It is in the keeper's `/health` and in the gateway's `/api/status.lifetime`.
  - **Short steps** spread the rent over time and leave room to react to price changes. Total rent is the same as one long extension.
- **Tests:**
  - a fill, two fixings, a settlement, a claim and `extend_ttl` leave the market and guard instance live-until unchanged while under 30 days (the old code extended to 60);
  - a source check that no contract contains an instance or code extension;
  - a keeper simulation every 6 h through 2027-01-31: entries never drop under 3 days and are never extended past `keepUntil`;
  - local drill step 10 runs real `ExtendFootprintTTL` steps.

### E13. wasm-opt: measured, not used
- `stellar contract build` already runs wasm-opt. Binaryen 134 `wasm-opt -Oz --converge` on top saves 54 bytes on the market (58,311 → 58,257, 0.09 %) and 15 bytes on the guard. `stellar contract optimize` saves 2 bytes.
- Not worth a second artifact that differs from what the tests ran on. The deployed WASM stays the build output.

### E14. Testnet XLM from friendbot for rent
- Wiliams approved (2026-12-22) funding new friendbot accounts (testnet only) and merging them into the admin to pay rent.
- Accounts are created as `ombrelle-fund-N` and merged with account-merge right after funding, a few seconds apart (friendbot rate limits).
- Every payment is listed in STATUS with its tx hash and fee.
- **E12 addendum (2026-12-22, from the testnet upgrade):**
  - A transaction's own fee is a uint32 (max 429.5 XLM). One 3-day step on the market code costs ~6k XLM, so the keeper sends larger steps as a fee-bump: inner fee 0, the int64 `resourceFee` in its Soroban data, paid by the keeper. This is what the stellar CLI does for large uploads.
  - After an alert (step refused, balance short) the keeper retries hourly.
  - The gateway tops the keeper up from friendbot every 6 h while its runway is short.

### E15. After tokenisation, the agent's cover is what the account still holds
- **Problem:**
  - Once `set_token_wasm` is set, every fill is stored as `tokenized`, and the keeper migrates older positions the same way.
  - The agent counted only `open` positions, so it would have bought cover again every cycle until the on-chain caps stopped it.
- **Choice:**
  - A tokenised position counts for `min(position size, LONG held)` (SHORT for a covered call the account wrote). The balance is allotted to the newest fills first.
  - Tokens sold back early or sent away stop counting. The agent then rolls for the uncovered part, which is the right behaviour: the owner gave the protection up.
  - The key is the indexer's `instrument_key` (`Put:12`, `CallSpread:1:2`).
- **Live sequence:** tokens were enabled on testnet at 16:28 UTC. The agent was powered off ~16:44–16:49 while the fix shipped (ef6de35 from the front session, f8ffc74). There was no duplicate fill.

### E16. Data-entry retention stays as deployed (Wiliams, 2026-12-22)
- At the 2026-12 testnet rent, a fill costs ~270 XLM, a listing ~140 and a settlement ~400. Most of it is rent on the entries the call writes: positions and series are kept to expiry + 60 days, balances and fixings for 120 days.
- **Decision:** leave the contracts as they are. No re-upload and no retention change:
  - the gateway sponsors network fees, so users gain nothing;
  - new code would restart its lifetime at 7 days and need fresh extensions.
- **To include only if the contracts are upgraded for another reason:** keep positions and series to **expiry + 14 days** (`RETENTION_AFTER_EXPIRY_LEDGERS`), and shorten the guard's `PERSISTENT_TTL` to match.

### E17. Contract lifetime bought while rent was low (2026-12-22, 19:05 UTC)
- Testnet rent fell back from about 5,900 XLM a day to about 7 for everything the product calls. `ExtendFootprintTTL` is permissionless, so every code and instance entry was extended to **2027-03-15** from a throwaway friendbot account, for 375 XLM in total (`node scripts/lifetime.ts --source <key> --keep-until 2027-03-15 --min-days 90 --apply`).
- The keeper still covers what is created later (new option tokens), and the gateway still sponsors fees up to 4,000 XLM a transaction, in case rent rises again.

### E18. Open maker registration (2026-12-22)
- **What:** `join_as_maker(maker, quote_key, rfq_url)` and `leave_as_maker(maker)` on the market, signed by the maker. The first join moves **100 USDC** from the maker's vault into a separate **bond** (`MAKER_MIN_USDC`, view `maker_bond`). The URL is stored on-chain: `https://` only, printable ASCII, at most 128 bytes. Events: `maker_joined {maker, pubkey, rfq_url}` and `maker_left {maker, banned}`, plus the existing `maker` event, so key consumers need nothing new.
- **The bond sits outside the tradable vault.** `join_as_maker` moves 100 USDC from the vault into `MakerBond(maker)`; `leave_as_maker`, `remove_maker`, and `register_maker` on a self-registered maker move it back (a `maker_funds` event each way, so vault balances stay right). Fills can't touch it, there is no withdrawal rule, and normal trading never blocks or removes a maker. A maker therefore needs 100 USDC **plus** working capital. History of this rule, all before the testnet upgrade:
  - a first version required 100 USDC to stay free after every fill: a maker that joined with exactly 100 USDC could not make a single trade that locks collateral;
  - a second version checked the 100 USDC only on join and on withdrawals, with the money still in the vault. A hostile review showed it could be **recycled**: maker A signs a trade that pays its 100 USDC to its own account B, B joins with it, and so on (six makers from one 100 USDC in a unit test). The separate bond closes this: one bond backs one maker (`the_bond_cannot_be_recycled_through_trades`).
  - The bond isn't slashable. Its job is to make each registration cost 100 USDC locked, not to insure takers (collateral already does that: every position is fully collateralised).
- **Self-registered makers share half of each series' cap.** `max_oi_per_series` is shared by everyone, so one person trading with its own second account could fill it and make honest fills fail with `CapExceeded`. Self-registered makers' fills are counted **gross** per series, separately from open interest: at most **10 %** of the cap per self-registered maker (`OPEN_MAKER_OI_BPS`) and **50 %** for all of them together (`OPEN_MAKERS_OI_BPS`), error `OpenMakerCapExceeded` (#33). The counts only go up, so closing, netting or redeeming never frees them for reuse (`netting_does_not_free_a_self_registered_makers_share_of_the_cap`). The other half of the cap stays for admin-registered makers (`self_registered_makers_get_at_most_half_of_a_series_cap`). Why the 10 % per maker on top of the 50 % asked for: without it, one hostile maker could use up the whole self-registered share and lock the honest strangers out; with it, that takes five makers, five locked bonds and the collateral. View: `open_maker_oi(series_id, maker?)`.
- **A maker can only affect itself:**
  - the key and URL are stored under the maker's own address and need its signature;
  - an admin-registered maker can't be overwritten (`AlreadyMaker`, #30);
  - vaults are per address and only their owner withdraws;
  - a quote verifies only against the key of the maker it names;
  - settlement and claims never read the maker registry, so leaving or being removed blocks nothing (tests in `contracts/market/src/test/makers.rs`).
- **Admin safety action:** `remove_maker` now also bans the address (`MakerBanned`, #29). A removed maker can't rejoin or deposit by itself. Only `register_maker` by the admin lifts the ban. Its vault and positions are untouched.
- **Existing makers unchanged:** admin-registered makers have no bond and no URL on-chain, `register_maker` keeps its signature, and the quote digest is unchanged (pinned by `existing_makers_and_the_quote_digest_are_unchanged` and the Python/TS vectors).
- **Discovery:**
  - the indexer stores `maker_joined` / `maker_left` events in `open_makers` and lists active ones at `GET /makers?open=1`;
  - every minute, the gateway re-reads each listed maker's `maker_key` and `maker_url` from the contract and uses those, never the indexer's copy.
- **Hostile URLs** (`shared/src/openmakers.ts`):
  - https on port 443 only;
  - every DNS answer must be a public unicast address, and the connection goes to the address that was checked;
  - 307/308 redirects only, at most 2, each checked the same way;
  - 1.5 s for the whole exchange, 16 KiB cap, JSON only;
  - the cooldown doubles per failure (30 s up to 15 min);
  - at most 4 self-registered makers are asked per RFQ, picked at random among healthy ones. The team's makers are always asked.
  - a stranger's `pricing` blob is not relayed, and the gateway never proxies its other paths.
- **Unbacked quotes are dropped** before ranking. The gateway reads the maker's vault and the legs' strikes from the contract and mirrors the fill: the collateral to lock, or the premium to pay, must be in the vault. Without this check, a stranger could win every RFQ with a price it can't honour and make the taker's fill fail.
- **Prices shown are the prices signed.** For every maker, ours included, the premium and unit price relayed by the gateway (and used by the agent's budget checks) are computed from the signed quote; the `premium` / `unit_price` fields of a maker's JSON are ignored. A hostile maker had a quote accepted that displayed 1 USDC and was signed for 90. A self-registered maker's quote that charges the taker more than the option can ever pay (strike × size for a put, width × size for a spread) is dropped. Covered calls pay in XLM with no USDC ceiling and get no such bound.
- **Discovery can't be crowded out.** The indexer lists self-registered makers with their event-derived vault balances; the gateway reads at most 25 vaults on-chain per refresh, in that order, skips vaults that can't back the smallest quote (1 USDC or 10 XLM), keeps the 20 largest free vaults, and only then reads their key and URL. Empty sybil registrations can't push funded makers out.
- **Headline numbers can't be inflated by self-trading.** `/stats` counts fills, premium volume and traders for our makers only, and reports self-registered makers apart (`self_registered_makers`). Calibration's competition stats use our makers' quotes only.
- **A stranger's text is never shown.** Its rejection reason survives only as a short snake_case code (else `rejected`), its detail and `pricing` are dropped, its name is its URL's host (a host over 48 characters keeps its end, `…` + the last 47, because cutting the end could show a look-alike domain: `bank.example.com.<padding>.attacker.net`), and the content-type echoed in an error is stripped to safe characters.
- **Retention (E16 applied):** this upgrade also brings positions and series down to expiry + **14 days** (`RETENTION_AFTER_EXPIRY_LEDGERS`). The guard was rebuilt on Linux from the same source and was not otherwise changed, so its `PERSISTENT_TTL` stays at 120 days.
- **Rejected:** a slashable bond (nothing to slash against: collateral already covers every payout; slashing would need a judge), and an allow-list via governance (out of scope for the deadline).

### E19. Protection is one put with a fixed floor to a date; long expiries (2026-12-23)
- **The flaw:** "protect half my XLM until March" rolled 5-day puts, each re-struck at 90 % of the new spot, so the floor fell with the price. Wiliams' replay on 70-day windows since 2019: the starting floor held in only 23 % of falls beyond 10 %, for a 24 % average premium; one put held to the date always keeps it, for about 14 %.
- **Long expiries.** The keeper keeps listed the next 5 days, the next 4 Fridays and the last Friday of every month, all 08:00 UTC (`shared/src/grid.ts gridExpiries`). Nothing is written as a date: the expiries come from the clock, bounded by the market's `max_horizon_secs` and by `listUntil` = the run target (`shared/src/runway.ts TARGET`, 2027-02-28) minus 2 days, so nothing is listed that the services couldn't settle and pay out. On 23 Dec that gives 24–28 Dec, the Fridays 1, 8 and 15 Jan, and the month-ends 29 Jan and 26 Feb. Far expiries (> 8 days) use wider ladders (XLM ±30 %, BTC ±25 % at 5,000 USD steps).
- **Contract: config only.** `max_horizon_secs` raised from 35 to 70 days with `set_config` (admin, no WASM change). What else was checked for long tenors:
  - market storage: series, positions and settlements are kept to expiry + 14 days (`bump_until`, capped at the network max TTL) and the keeper re-extends them daily;
  - option token pools use the same rule; token instances are kept by the keeper's lifetime pass to expiry + 4 days;
  - oracle_guard has no tenor assumption (fixings are recorded in the window around each expiry, kept 120 days);
  - market_limits `max_expiry` is set by each rule; code and instances of every contract are paid to 2027-03-15 (E17), and the keeper's `keepUntil` moved there (from 5 Feb);
  - indexer lists are capped at 1,000 rows; about 450 live series with the long grid;
  - maker caps are per series and per expiry, not per tenor.
- **The fixed floor.** A protective put (or a collar's put leg) is one put:
  - **strike** chosen once when drafted: the highest listed put at or below the level (90 % by default) on the last listed expiry on or before the end;
  - **expiry**: the last listed expiry on or before min(end, on-chain `max_expiry`, `listUntil`);
  - **never lowered**: only puts at or above the floor count, and when the one series is over budget nothing cheaper is bought.
  - **a strike missing on the far ladder** (BTC far expiries are listed at 5,000 USD steps, near ones at 500): the put is bought on the target expiry at the nearest listed strike above the floor, never as a shorter put at the exact strike. Found live: the migrated BTC floor (42,000) bought a put to 27 Dec instead of 8 Jan; fixed in the agent, with a test that fails on the old code.
- **Uncovered days** (the end is later than any expiry that can be listed). Once the put expires and the policy still runs, the agent buys further puts at the same strike to the last expiry listed by then, while the remaining total budget covers them. When no later expiry can be listed before the end (e.g. "until March" = end of 1 March, last listable 26 Feb), those days have no floor, and the message says so with the dates. Rejected: lowering the strike to make the tail cheaper (silently lowers the floor); listing past `listUntil` (an option the services might not settle).
- **Budget: a total.** The premium is paid once, so a weekly budget no longer fits.
  - The total is the user's stated total, else a stated weekly figure × the weeks of the policy, else the old default (1 % of the protected value a week) over the period: never more than the old default allowed.
  - **Enforced on-chain** through market_limits with no contract change: its window covers the whole policy, so `max_premium_per_period` is a total, and the USDC `transfer_to` rule gets the same window.
  - `/intent` returns `required_limits.market_limits` / `usdc_transfer` with the exact numbers; `budget_enforcement` says whether an installed rule's window covers the policy.
- **Covered calls keep rolling weekly** (7-day window; a collar's calls count one fill per week inside the long window).
- **Existing policies.**
  - **Other accounts:** rolling policies keep their mode (`mode: "rolling"`) on the rules their owners signed. They can now also pick the longer listed expiries, since those are cheapest per day, within their rule's per-fill cap.
  - **The demo account:** its three rolling put policies were moved in place at agent start (`migrateToFixed`): same ids and rules, total = weekly budget × weeks left, strike chosen at the next cycle. The covered call is untouched. Its rules A and B were swapped to one window over the longest policy (`scripts/fixed-floor-rules.ts`: 24.28 USDC total, 14.2 per fill), keeping the rule ids.
- **A race found live.** The agent fixed the demo floors minutes before the keeper had listed the month-end Fridays, and bought puts to 27/28 Dec. Fixes:
  - a fixed floor now waits up to 3 h for the expiry the keeper's grid will list;
  - the operator `refloor` (keeps the strike, chooses the expiry again, what was paid comes off the total) moved the three demo floors back to choosing their expiry (13:39 UTC);
  - rules A and B were reinstalled right after with what was left (22.30 USDC). Removing a policy deletes its fill history, so the new window starts empty and the race fills don't use up the fills the BTC policy's tail put needs;
  - the short puts stay and settle as usual.
- **Pricing at long tenors** (`quoter/tests/test_tenor.py`, reference/Mistral/Sirocco parameters at 30 and 65 days): parity, bounds, monotone and convex in strike, total variance and price increasing with tenor, Greeks, spreads.
  - **Found and fixed:** the XLM realised-vol floor (0.9 × last-24 h vol, tenors ≤ 3 days) stepped back down to GARCH at day 3, a calendar arbitrage on volatile days. Past 3 days, total variance now never drops below the 3-day level.
  - **Known limits:** zero USD rates (a 65-day forward is ~0.7 % above spot at 4 %); maker-min's flat 80 % vol.

### E20. A default budget is set from today's price (2026-12-23)
- **The flaw:** with no budget in the sentence, a fixed floor got the old weekly default as a total: 1 % of the protected value a week. "Protect half my XLM until March" gave 8.46 USDC for a put that cost 7.80, and the 7-year replay prices a 70-day put at 13.7 % on average (`docs/replay.md`), so on many days the default would buy nothing.
- **Now** (`agent/src/pricing.ts liveDefaultBudget`, applied in `/intent`): default total = (best live quote for the floor put + the tail put estimate) × 1.25, rounded up to the cent, capped at the account's USDC.
  - **Tail estimate:** only when `uncovered.rule` is `tail_put`: the floor quote × √(tail days ÷ floor days). An option's value grows roughly with the square root of its tenor; there is no quote yet for an expiry that isn't listed.
  - **The margin, 25 %:** the price can move between `/intent` and the fill (the agent fills on its next 5-minute cycle once the owner activates, but an owner can sign hours later). XLM daily log moves since 2018 (`docs/data/replay-prices.json`): σ 5.1 %, median 2.2 %, 90th percentile 7.2 %, 95th 9.5 %. On the live 26 Feb put (strike 0.100, 65 days, implied vol 90 %), a 5 % fall raises the premium 17 % and a 9.5 % fall 35 %. 25 % covers a fall of about 7 %, the 90th-percentile day, and a rise in spot only makes the put cheaper. Rejected: 50 % (doubles the overshoot every day for the rare crash day; the owner can still state a budget) and 10 % (a median day already uses most of it).
  - **The balance cap:** a default never exceeds the account's USDC. When it is short, the answer says so ("The account holds X USDC, less than the Y this would need…"), and `covers` is false if even the quote is more than the balance.
  - **No quote:** the old rule (1 % a week) stays, and the answer says no maker quoted.
  - **Unchanged:** a stated budget, total or weekly, is never changed, and `budget_source` stays `"default"`. The new `pricing.default_budget` says how the figure was set.
- **Tests** (`agent/test/agent.test.ts`): at five volatilities (puts from ~5 to ~150 USDC), `covers` is true and the total is the quote + 25 %; above the balance it is capped and said; with no quote, the 1 % rule; the French sentence's stated 3 USDC a week is kept.

### E21. The floor lasts until the date in the sentence (2026-12-24)
- **The flaw:** a floor could only end on an expiry the keeper lists (5 days, 4 Fridays, month-end Fridays). "Until January 20" gave a put to 15 January and a promise to buy another one if the budget allowed; far BTC floors sat on 5,000 USD steps, so 42,000 became 45,000.
- **Now:** for any end date up to the last listable day (`listUntil`, 26 Feb today), the floor is one put expiring at **08:00 UTC on that date**, at the highest strike on the on-chain tick at or below the level (XLM 0.005, BTC 500). If nobody has listed it, the agent does while answering `/intent` (`agent/src/ondemand.ts`), so makers quote it before the user signs. `list_series` is permissionless and returns the existing id when the option is already there: no contract change, no new privilege.
- **08:00 to midnight on the end date is not a gap** (`protection.uncovered: null`): every option here expires at 08:00 UTC, and `holds_until` and the message say so.
- **What a listing can cost, and its caps.** `/intent` is public, so:
  - **at most one option per answer**, none when it already exists; two people asking for the same one share it;
  - 150 a day in all, 300 live, one transaction at a time: these are what stops abuse. 10 a day per connected account (visitors who have not connected all ask on the demo account, so it is exempt) keeps one user from taking them all; accounts are free, so it is fairness, not security. First built per IP, then measured live: Aiven's proxy replaces the visitor's address with its own (one per front address, 3 in all), so no service of ours ever sees it;
  - none when 900 series are live in total: indexer lists stop at 1,000 rows, and the keeper needs room for its own;
  - the fee is capped at 5 XLM (0.03 measured) and nothing is listed when the agent's key is under 200 XLM. At the daily cap and today's fees, that is about 2 XLM a day;
  - an attempt is counted before it is sent and kept in Postgres: failures and restarts don't reset the count.
- **Over a cap, or if the listing fails,** the answer is the one from before (closest listed expiry, then further puts at the same strike), and the message says why. `/intent` never fails because of a listing.
- **The agent buys exactly that option** (`floorDate` in the policy): never a shorter one, never another strike. Policies signed earlier have no `floorDate` and behave as before.
- **Everything downstream had to accept an option the keeper didn't list:**
  - keeper: it follows on-chain ids, not its own list, so these are fixed, settled, paid and kept alive like the others. Reading that code showed a race: an option listed by someone else between two of the keeper's own was skipped for ever, so its expiry might never have been settled. Fixed, with a test that fails on the old code; ids missing from a saved state are read again at start;
  - makers: a series the indexer doesn't have yet is read from the market contract (at most 30 reads a minute); the agent asks again up to 3 times.
- **An end after the last listable day** ("until March") gets the put of that last day, 26 Feb today, at the exact strike, with the same caps and the same fallback. The days after it have no floor, and the message says so. Until the evening of 24 Dec this case used the listed ladder: 5,000 USD steps on BTC.
- **Rejected:** listing every day and strike ahead (about 60 days × 2 assets × 2 kinds × strikes: far over the 1,000 rows, and rent for options nobody asked for); listing after the user signs (they would sign without a price).
- **Tests:** `agent/test/ondemand.test.ts` asks for every end date from tomorrow to 1 March, for XLM and BTC, at four times of day; caps, restarts, failures and concurrent requests; `keeper/test/keeper.test.ts` settles and pays a date the keeper never listed. **Live:** `scripts/on-demand-check.ts`.

### E22. Limits sized for a crowd, and a Pyth refusal never delays a settlement (2026-12-24)
- **The problem:** the hosting proxy hides visitors' addresses, so every "per IP" limit is shared by a third of all visitors. Measured on the live site: opening it takes 22 reads, then 12 a minute. At 120 reads a minute, five people opening it together would have lost the prices.
- **Limits** (`gateway/src/limits.ts`): per front address, a minute: 3,000 reads, 90 RFQs, 60 writes, 20 intents, 20 relayed transactions (burst 60), 1 faucet call (burst 60). LLM calls get a cap for everyone together (burst 300, 1,000 a day), because nothing else bounded their cost.
- **Shared reads** (`gateway/src/cache.ts`): prices, stats and series are the same for everyone, so one upstream request serves them for 4 s. Account data is never kept.
- **Accepted:** one person can still use up a class for the others on that front. Rejected: a client id sent by the browser (anyone can change it), and proxying the API through Vercel to learn the address (one more service every trade would depend on).
- **Pyth:** on 24 Dec it answered `429`; the error stopped the keeper's work on that expiry until it gave up on Pyth, and BTC settled at 10:00 instead of 08:02 UTC. A refusal is now "no Pyth price": the expiry settles on the median of the other sources at the usual time, and the test fails on the old code.

### E23. Every expiry can settle: the late rule (2026-12-24)
- **The problem:** if nobody records within 24 h, or if Reflector has no average and the push feeds disagree, `finalize` fails forever and the collateral is stuck until an upgrade.
- **When:** from T + 48 h, and only when the normal procedure fails. By then nothing it reads can change: recording and the Reflector capture closed at T + 24 h, and `submit_pyth` now closes at T + 48 h. Before that, a normal settlement is still possible, so the rule doesn't apply.
- **How** (`settle_late` in `contracts/oracle_guard/src/lib.rs`):
  1. The guard finds Chainlink's rounds on each side of T itself, in the feed's on-chain history, then runs the normal procedure again with them.
  2. If that fails, the median of one value per source: the one in force at T, else the first one after, up to T + 24 h. When only two values disagree, Chainlink's round after T is the third.
  3. With nothing at all about T, the price of the first later day that has one. A day is passed over only once it is frozen too.
- **No choice for the caller:** `finalize` takes no hint. Every input is fixed, so any caller at any time gets the same price. A Chainlink read that fails is an error to retry, never "no data", because a caller can make a nested call fail (call depth).
- **Flag:** `settled_late` event and `late(underlying, expiry)`, which returns the expiry whose data gave the price. The stored rule stays `Degraded`: the live market decodes five rules, and a sixth would make it refuse the settlement. No market, keeper or indexer change is needed; the indexer shows these as `degraded`.
- **Measured** on the real testnet feeds (read-only): 14 reads for a 2-day-old expiry, 24 for a 60-day-old one, about 2 M instructions each. Every round since the feeds started is still readable.
- **Rejected:** a price given by the admin (breaks "no price override"), refunding both sides (the losing side would wait for it), a round id given by the caller (more to check, nothing gained), and using today's price (the caller chooses the moment).
- **On testnet since 2026-12-25, 10:16 UTC**, approved by Wiliams: code `d1849201…` uploaded [`9daa9fad…`](https://stellar.expert/explorer/testnet/tx/9daa9fad8ad987f667812950b9227d8e372dd922807f6ad4a947d40e3eef3c45), guard upgraded in place [`d03296a5…`](https://stellar.expert/explorer/testnet/tx/d03296a5ffa8e0d21cd1c8f8192fa102df3c7d90a56670f5be8fd3009b3321dd), code paid until 2027-03-15 [`b9cf0009…`](https://stellar.expert/explorer/testnet/tx/b9cf00097510d9c5db41f055c88b3e6dd29e1e968fb195755b937d2e525e7150); 28.10 XLM in all. Admin, config, assets and all 62 fixings and settlements read the same before and after. Rollback: `a59b2214…`, still on chain until 2027-03-15.
- **Checked on the real feeds** with `preview` (read-only): three past expiries that nobody recorded (no position was open) now get a price from Chainlink's round in force at T: XLM 20 Dec 0.118169, XLM 22 Dec 0.110240, BTC 18 Dec 44,847.22. A fourth, 26 h old, is still refused.
- **First late settlement stored, 2026-12-26 10:17 UTC:** XLM 20 Dec, no open position (16 series, open interest 0), finalized by an ordinary account [`80aef1c1…`](https://stellar.expert/explorer/testnet/tx/80aef1c1b7bd8317342d42724b00e7f9d6ba5b969939cf75e30df00e495cc4fc). Price, source and timestamp equal the preview: 0.11816899230513, Chainlink's round 4,441 s before expiry. `late` returns that same expiry, `settled_late` was emitted, and `/settlements` shows `late: true`. The expiry had nothing to pay, so a late settlement followed by a payout has only run on the private network.

### E24. A maker of your own in one sentence (approved by Wiliams, 2026-12-24)
- **What:** "Sell XLM protection, carefully, with 200 USDC" becomes a live maker that belongs to the visitor: their vault, their rules, their right to withdraw. We host the program (`quoter/src/ombrelle_quoter/hosted.py`). One owner, one vault, signed RFQ quotes: not a pool, not an AMM. No contract change.
- **The LLM reads the sentence once** (`agent/src/makerintent.ts`). It never prices a quote. Code checks every value against fixed ranges, refuses what is outside instead of bending it, and writes the summary the owner confirms. Prices are the reference model's, moved by the rules, inside the 1.5 s limit.
- **The owner's approval is on-chain, not a login.** The rules are hashed with the owner's address. The quote key and the URL both come from that hash, and the owner's account signs `join_as_maker(key, URL)`. So:
  - only the owner can put rules in force, change them or pause them: each is one more signature, with no second bond;
  - the contract accepts one key per maker, so quotes under the old rules die with the change;
  - anyone can write a draft for any address; without the signature it does nothing. Drafts never block the owner: past the limit the oldest goes.
- **What we hold:** one master secret, from which quote keys are recomputed after a restart. A quote key can only sign quotes, so a stolen key or a bug costs at most the vault. That is the maximum loss shown before signing. `max_in_use_usdc` and the other rules are applied by our program, not by the contract; only the vault's balance is.
- **USDC only:** a hosted maker can buy covered calls, not write them. Writing needs XLM in the vault, a second deposit and a second kind of loss to explain.
- **The relay pays** for deposits, withdrawals and leaving, and for a join only when its key and URL are rules registered for that account. Someone else's program registers at its own cost, as before.
- **Working capital:** the faucet's 100 USDC is the bond. A grant of 200 USDC, once per account ever, never leaving the treasury under 10,000 USDC, and only after rules are registered. First 10 a day, now a cap that follows the treasury (E26).
- **Seen quoting:** an RFQ asks 4 hosted makers at random among 20 (E26), so a new one may not be asked for a while. Its owner sees today's prices on real options, its last 20 answers, and can ask it directly.
- **Named for what it is:** "owner's rules and funds, hosted by Ombrelle". Counted in `hosted_makers`, never with ours nor with the independent ones; our test accounts are in no count.
- **Rejected:** a login or signed message for changing rules (a second authority beside the chain); storing a key per maker (more secrets, nothing gained); one shared vault (a pool); on-chain rules (a contract change, five days before the deadline).
- **Tests:** `quoter/tests/test_hosted.py`, `gateway/test/hosted.test.ts`, `agent/test/makerintent.test.ts` (real recorded answers). **Live:** `scripts/hosted-maker-check.ts`.

### E25. Mistral prices XLM from its real past, not from a volatility model (2026-12-24)
- **The problem:** our three makers used one model with different spreads. That is one opinion quoted three times.
- **Now:** Mistral's XLM prices come from the distribution of XLM's actual returns since 2018 (`quoter/src/ombrelle_quoter/empirical.py`): for each horizon, the past moves of that length, recent ones weighing more (half-life one year), centred so the forward is fair, plus 10 % for the risk and a floor of 35 % volatility. No GARCH, no smile. BTC stays on Deribit's SVI. Spreads and caps are unchanged.
- **Compared before switching:** implied volatility at the money, today:

  | Horizon | Mistral | Reference |
  |---|---|---|
  | 1 day | 0.78 | 0.75 to 0.86, whatever the horizon |
  | 7 days | 0.85 | same |
  | 30 days | 1.01 | same |
  | 65 days | 1.05 | same |

  Backtest since 2020 (405 dates), average put price against the average payout, in % of spot:

  | Put | Paid out | Reference | Mistral |
  |---|---|---|---|
  | 1 day, strike 90 % | 0.077 | 0.193 | 0.113 |
  | 5 days, 90 % | 0.543 | 1.453 | 0.933 |
  | 5 days, 100 % | 3.563 | 4.689 | 4.344 |
  | 14 days, 90 % | 1.632 | 3.939 | 3.305 |
  | 60 days, 90 % | 6.349 | 11.971 | 12.221 |
  | 60 days, 100 % | 11.085 | 17.161 | 18.278 |

  Cheaper than the reference on short far puts, dearer on long options, above the average payout everywhere. The two now disagree for a reason a trader can read.
- **What the backtest doesn't show:** averages over a period that includes 2021 and one asset. It says the prices aren't giving money away, not that the maker is profitable.
- **Same tests** as the reference model: put-call parity, no arbitrage across strikes and expiries, bounds, Greeks (`quoter/tests/test_empirical.py`).

### E26. A crowd of hosted makers: money, places, load (2026-12-25)
- **Working capital.** Accounts are free to create, so "once per account" protects nothing: only the day's total does. A day's grants spend at most **half of what the treasury holds above its 10,000 USDC reserve**, and never more than **75**.
  - With 36,000 USDC that is 65 visitors a day. Someone taking every grant every day gets less each day and never reaches the reserve (test: 60 days in a row).
  - 75 because the automatic refill brings back at most ~15,000 USDC a day (2,000 XLM every 6 h, worth 3,815 USDC on 25 December): 75 grants.
  - The faucet has its own cap (200 a day) and can itself spend below the reserve, as before.
  - Rejected: a fixed higher number (it drains or it is too low, depending on the day); an hourly cap (it slows a crowd as much as an attacker).
- **Places.** An RFQ asks 4 makers that run their own program **and** 4 hosted ones, each group picked at random. Discovery ranks the two groups apart too (20 each): before, 20 rich hosted vaults would have hidden an outside maker before any random pick.
- **The makers' list** is refreshed by one shared read, at most 8 reads at a time, each tried twice, and kept warm by the gateway. Before, each RFQ in flight re-read everything, and a maker whose read failed vanished for a minute.
- **Vault checks:** a failed read of ours drops the quote but no longer puts the maker on cooldown; a balance is kept 5 s; one round trip per read instead of two (a simulation doesn't need the account's sequence number).
- **Measured** with `scripts/hosted-load.ts`: 20 hosted makers and 4 outside ones really joined on a private network, the hosted service in its production image at 0.2 CPU and 512 MB (our reading of the Aiven plan), 120 ms added to each chain read as on testnet.

  | RFQs in parallel | p50 | p95 | max | RFQs without a quote from these makers |
  |---|---:|---:|---:|---:|
  | 5 | 55 ms | 97 ms | 103 ms | 0 of 50 |
  | 10 | 102 ms | 307 ms | 334 ms | 0 of 100 |
  | 20, 2,000 RFQs at 70 a second | 273 ms | 423 ms | 1,757 ms | 0 of 2,000 |
  | 20, code before this | - | - | - | 193 of 200 |

  Not in these numbers: TLS and the internet between the gateway and the hosted service, and our three makers.

### E27. Slow makers: whose fault, and what a timeout costs (2026-12-25)
- **Found.** Outside makers were dropped for answers that were on time. The gateway has a tenth of a core. Each RFQ cost it 28 ms of CPU (62 at p95), so it was frozen for up to 1.8 s and blamed the maker. A new TLS connection to the maker was 11 ms, each vault read through the SDK 11 ms, each signature check 1 ms. Once a minute, reading the makers' list again froze everything. The example maker had two smaller problems: a first quote of 2 s after a start, and a chain read for each series it hadn't seen.
- **Fixed.** Connections to makers are kept a minute, still only to an address that was just checked. Contract reads call the RPC directly. Signatures go through node's own ed25519. The makers' list is read slowly in the background. When the time limit is reached, what has already arrived is read before giving up. The example maker reads nothing while a taker waits.
- **Measured** in the production image at 0.1 CPU, 100 RFQs: CPU per RFQ 28 → 15 ms, self-registered maker's p95 1,195 → 508 ms.
- **Live**, 200 RFQs through the public gateway, XLM puts, one every 1.6 s, 55 series, for the self-registered maker (a `premium_too_small` is an answer):

  | | answered | quotes | p50 | p95 | max |
  |---|---:|---:|---:|---:|---:|
  | before (`99dff9e`, 02:50 UTC) | 199 of 200 | 187 | 238 ms | 555 ms | 1,538 ms |
  | after (`45f26c7`, 03:40 UTC) | 200 of 200 | 188 | 101 ms | 265 ms | 1,197 ms |

- **The rule for timeouts.** Before: 30 s without requests, doubling while in a row, and one good answer cleared it. So an honest maker lost about 20 RFQs to one slow moment, and a maker that was slow on purpose could delay a visitor every 30 s by answering once in between.
  Now an isolated timeout is forgiven (20 good answers and 60 s since the last one). Any other costs 60 s, doubling up to 15 min, until 20 good answers in a row. Requests caught by the same slow moment count once.
- **Simulated**, one RFQ every 1.6 s, 40 h:

  | | before | now |
  |---|---:|---:|
  | visitors delayed per hour, worst strategy we tried | 113 | 57 |
  | RFQs missed by a maker that times out 0.5 % of the time | 9 % | 5 % |
  | 1 % | 17 % | 12 % |
  | 2 % | 28 % | 43 % |

- **The limit of it:** above about 1.5 % of timeouts at that rate the new rule is harsher. That is on purpose: from the visitor's side, a maker that often times out and one that does it deliberately are the same.
- **Rejected:** counting timeouts that are only ever paid back one at a time (a maker with 2 % of timeouts missed 78 % of RFQs); keeping 30 s for unforgiven timeouts (with the forgiven ones, a deliberate maker delayed as many visitors as before).
- **Not covered:** a maker that always answers just under 1.5 s delays every visitor and is never penalised, before and now.

### E28. Our own checks don't count as users (2026-12-25, decided by Wiliams)
- **Rule.** Nobody outside the project had bought anything up to position 99. Its 99 buyers' accounts were read from the market contract (`position`), not from memory: 78 positions belong to 42 accounts of ours, listed in `test_takers`; 21 belong to the agent's demo account, which stays counted because it is the product running and visitors can use it. From position 100 on, a buyer counts unless we list it.
- **Shown.** `/stats` gives `fills_by` (`agent_demo`, `others`), so the demo account can't pass for a user either.
- **Not touched:** open interest, open positions and locked collateral. The contract really holds that money.
- **The limit of it:** the list is kept by hand. A check whose wallet we forget to add counts as a user; the scripts print the entry to make that harder.

### E29. A maker never buys above what another maker's model says (2026-12-26)
- **Found** by buying and selling in the same minute: one maker's bid was above another's ask on 156 of 286 XLM options (0 of 76 on BTC). We bought a put at 1.44 USDC and sold it back at 1.61. With real money, anyone could have emptied a vault that way. It appeared when Mistral got its own XLM model (E25): two opinions, further apart than the spreads.
- **Rule.** A bid is at most the lowest value that our models give the option. Each maker sells at its own model's value or above (the inventory skew is never larger than the half-spread), so no bid can be above an ask.
- **Selling prices don't change**, so buyers keep the same competition. What gives is the bid: the maker with the dearer opinion buys at the other's value at most.
- **If the other model isn't loaded**, a maker sells but doesn't buy XLM options.
- **Tested** (`quoter/tests/test_street.py`) with the real price history, the three makers as they are configured, every put, call and spread from 1 to 45 days, and inventories pushed to opposite extremes. The same test fails without the rule. The daily check of the live site counts crossed options and must find none. It also fails when one of our three makers stops selling, buying or signing.
- **Rejected:** widening every spread until they stop crossing (buyers would pay for it); one shared model (that was the problem E25 fixed); reading each other's live quotes (a maker would depend on its competitors being up).
- **The limit of it.** It covers one option, or one spread, at a time. Buying a spread from one maker and selling its legs to others can still pay when the models disagree on the skew. Makers with other owners set their own prices.
- **Hosted makers too** (E24): their owners choose a volatility and a spread, and ours is the program. It never buys above what our models say, whatever the rules, or anyone could sell it what our makers offer. A maker that a stranger runs stays free to lose money.

### E30. The makers publish BTC calls (2026-12-26)
A BTC call can't be sold alone, because there is no BTC to lock here. It was therefore missing from the price list, and so was the call spread that the contract and the makers already accept. The list now gives it, marked `leg_only`, and the site offers *Bet up* on BTC as soon as it sees it.

### E31. Cover a loan (2026-12-26)
- **Who.** People who borrow against XLM lose their collateral in a fall. They are the clearest users of a put on Stellar, and their loans are public: [docs/blend-xlm.md](blend-xlm.md) measures them on mainnet.
- **The size.** With a strike at or above the liquidation price, a put on debt / strike XLM keeps the loan healthy at expiry at any XLM price, once its payout is used to repay. The worst case is a price of zero.
- **Read on mainnet, bought on testnet.** The site says so. It asks for an address, never a signature.
- **Said next to the button:** the put pays on its date, not before.
- **Repaying the loan automatically:** done on testnet the same day (E33).

### E32. Breaking the contracts on purpose, to find untested behaviour (2026-12-26)
- **How.** `cargo mutants` changes one thing at a time in the source (a `<` into `<=`, a function into nothing) and runs the tests. If they still pass, nobody would have noticed that bug. 1,014 changes on `market` and `oracle_guard`.
- **Found:** about 130 went unnoticed. The contracts behaved correctly in all of them; nothing proved it. Among them: how long positions and vaults are kept, a spread mixing two assets or two days, every limit at its exact value, the events the indexer rebuilds vaults from, an outlier that is low instead of high, which Pyth update wins, and what a late settlement writes.
- **Now:** 35 more tests (`test/limits.rs` in both contracts, `test/tokens.rs`), no change to the contracts. 20 are left:
  - 18 give the same result or can't happen: moving zero, an event for zero, two observations at the same second (the list keeps one), a state the code never reaches, the length of a name buffer;
  - `release_bond` with a bond of zero, which does nothing twice;
  - the guard's `upgrade`, not tested here but [run on testnet](https://stellar.expert/explorer/testnet/tx/d03296a5ffa8e0d21cd1c8f8192fa102df3c7d90a56670f5be8fd3009b3321dd) on 25 December.
- **Again:** `cargo install cargo-mutants && cargo mutants -p market -p oracle-guard` (a few hours). It isn't in CI because of that.

### E33. The loan guard: the put repays the loan by itself (2026-12-26)
Full description: [loan-guard.md](loan-guard.md).
- **One contract, one rule, one signature.** First version: three rules (repay, pay the pool, sell the put), three contracts, four signatures. A batching contract would have grouped them, but Smart Account Kit refuses to sign several account changes at once, and that refusal protects users. So one policy on a `Default` rule, which must then refuse every call it doesn't list; a test tries 16 others.
- **Only the put's money.** A cap on repayments would still have let the agent spend the user's USDC. The contract counts what the sales brought in, reads the payout from the market's settlement, and allows nothing above.
- **It reads the oracle when it sells and the market when it repays.** Never the contract being called: Soroban forbids it.
- **Settings from data, not taste.** 90 runs over 2,722 start days ([replay](replay-loans.md)). The obvious one (strike at the liquidation price, exact size, sell at the first alert) saved four loans in ten. The one kept saves more than nine in ten, and costs almost three times as much.
- **Our own Blend pool.** Blend's public test pool lends a different test USDC. Same code, by hash; Reflector's prices.
- **The proof uses no staged price.** Three identical loans opened a hair above their limit, and XLM's real price decides.
- **Rejected:** a reserve the user locks (it has to be 37 % of the debt to do as well); rolling the put down after each sale (more trades, each paying the makers' spread); the agent buying the put (a second, wider right for something the user signs once).

### E34. Every claim comes with its check (2026-12-26)
[`claims.json`](../claims.json) lists what we claim, the judging criterion it bears on, the evidence, and a check a program can run: a transaction and its expected outcome, a contract and its code hash, a URL and a value. `scripts/verify.ts` runs them all. The site serves the same file and an `llms.txt`, so a reviewer, human or not, doesn't have to look for the evidence or take our word.

### E35. The loan pool runs Blend v2.1 (2026-12-26)
- **What v2.1 is.** The same audited pool, factory and backstop code as v2 (same hashes, read on mainnet), a new backstop, and a new backstop token on Comet v1.1: v1.0 had an accounting bug, so v2's interest and bad-debt auctions can't run.
- **What we had.** The pool, factory and backstop code were already v2.1's; the token was Comet v1.0. Our loans never touched it, but a bad debt would have.
- **Now.** A new pool with v2.1's exact set of code (`scripts/loan-pool.ts`). Comet v1.1 is fetched from Blend's mainnet contract and its hash checked before it is uploaded. The three loans and the attack were run again on it.
- **On mainnet** we read v2.1 and v2, and only pools one of Blend's factories made. BLNT, derived from Blend, emits the same events: it was counted by mistake and is now left out (0.2 % of the XLM).

### E36. A quantum-safe key, as an option (2026-12-27)
[docs/quantum.md](quantum.md) says what it covers.
- **Why.** Protocol 30 brought ML-DSA to contracts, and our users' accounts are contracts: the whole product (trades, agent rules, loans, makers) works behind it with no change to the market, the gateway or the services.
- **In the owner's existing rule, not a new one.** The rule asks for every signer it lists. A second rule beside it would have left the passkey's own as a way around.
- **The key comes from the passkey** (PRF), so there is nothing to back up. The alternative, 24 words, would have ended the promise of an account without a seed phrase.
- **Off by default.** Not every passkey gives the secret, and an account that asks for it can't sign without it.
- **Our own verifier.** OpenZeppelin has none. The two community ones have a demo without a licence, or a format made for another wallet. Ours is one check in 1.8 KB, with nothing to administer.
- **Not done:** the agent's and the makers' keys. The market checks quotes with Ed25519, and that contract doesn't change for this.

### E37. An agent must never forget its own trades (2027-01-01)
- **What happened.** The agent found the trades a policy had made in the last 1,000 lines of its log. It writes one line per policy every five minutes ("covered call still open"), so after 3.5 days it no longer saw the call it had sold, and sold another. The demo account sold three on the same expiry (positions 93, 177 and 180, on 24, 28 and 31 December). The on-chain limits held, and every call was fully backed by XLM, but the sentence said one call at a time. It also left the account with no free XLM, so the Play page's "Protect half my XLM" got a question for an answer from 31 December, 15:45 UTC, to 1 January, 13:52 UTC (5,000 test XLM added).
- **Elsewhere.** The fixed floors forgot the put they held too: the site said "Waiting for a price" over floors that were bought, and only the budget or the on-chain cap stopped a second purchase. One got through, on one of our own test accounts (positions 81 and 132, the same 10 XLM put to 26 February). Among the accounts that aren't ours, no policy traded twice.
- **Why the tests missed it.** The simulation of nine weeks ran a cycle every 15 minutes "to keep the test fast": a third of the log lines, and the roll came before the window was full.
- **Now.** Trades are read whole (`Store.fills`), never through a window, after a restart too. Routine lines are kept in the database, and only the last 500 per policy in memory, which also stops the agent's slow growth (about 2 MB a day).
- **Seen earlier next time.** The daily check of the live site sends the same sentence as the Play page and expects limits. It also stopped calling an expiry nobody held "not settled", which had turned it red three days in four and hidden the rest.
- **Same review.** A replaced price surface kept itself alive through its own caches, and Mistral grew by about 10 MB a day: the makers now free it at once.
- **A first trade no longer waits.** A policy signed while a cycle ran was left for the next one, up to five minutes later. Another cycle now follows at once.
- **A decimal comma.** The size field read `0,002` as 2. It now reads 0.002, and `1,000` is still a thousand.

### E38. What a second cold review found (2027-01-01)
A reviewer with the public links only, after E37's fixes. Each point was reproduced before it was fixed, and has a test.
- **Under the contract's minimum (10 XLM, 0.0001 BTC)** a self-registered maker still signed a quote, and buying it failed with a raw contract error. The site, the gateway and the agent now refuse the size and say why.
- **The demo account's policies** could be started by any visitor, with a sentence everyone then read. The gateway now asks for signed rules.
- **The indexer after a long stop.** It took a short page of token events for the last one. The RPC reads 10,000 ledgers a call (about 14 hours), and refuses the range we sent with a cursor. Over the week the RPC keeps, the old code found none of 32 transfers; the new one finds them all.
- **The loan guard** could check one loan twice at once, and sell twice what was needed. The contract's cap held. One check at a time now.
- **On the site:** the payoff's title follows the size typed; a repaid loan no longer reads "healthy"; signing a guard says when it uses a put you already hold; the ledger says how many fills are our demo agent's.
