# Security

Ombrelle runs on **Stellar testnet only**. Nothing here holds real value. This file covers what an attacker could do, what was checked, what was fixed, and what is knowingly left open.

## Reporting a vulnerability

Please use **GitHub private vulnerability reporting**: <https://github.com/Wilivms/ombrelle/security/advisories/new>. Do not open a public issue.
- You will get an acknowledgement within 72 hours.
- We fix the issue, then credit you if you wish.
- Testnet only, so there is no bounty.

## Threat model

| Actor | Can | Must not be able to |
|---|---|---|
| Anyone | call every permissionless entry point (`list_series`, `record_fixing`, `submit_pyth`, `finalize`, `settle_*`, `claim`, `extend_ttl`), order and time transactions, deploy look-alike contracts, call the public gateway | move anyone's funds, change a settlement price, fill a quote that wasn't signed for them, block settlement or claims |
| Taker (user, smart account) | fill a signed quote, claim its positions | fill twice with one quote, pay less than the quote, lock less collateral than max loss |
| Market maker | sign quotes, deposit and withdraw its vault | quote from another maker's vault, withdraw locked collateral |
| Protection agent | call `fill_rfq` for a user's smart account | exceed the user-signed limits (they are enforced on-chain by `market_limits` + `transfer_to`, not by the LLM), move funds anywhere but the market |
| Oracle sources | publish prices | settle a series alone (except the documented 24 h degraded rule), with a value older than its max age |
| Admin key | configure, pause, upgrade, register makers | — **trusted**; see Known limitations |

## What was checked (2026-12-18)

The method followed Trail of Bits' `audit-context-building`, `entry-point-analyzer` and `fp-check` skills, the Stellar `smart-contracts/security.md` checklist and OpenZeppelin's `develop-secure-contracts` guidance (skills.sh audits read first: Gen Agent Trust Hub, Socket and Snyk all pass; `sharp-edges` was skipped, Socket warns). It ran in three steps:
1. Map every state-changing entry point and what it assumes.
2. Hunt for bugs.
3. Verify each finding with a test that fails on the old code.

**market** (`contracts/market`)
- **Auth on every entry point.**
  - Admin functions (`set_config`, `set_params`, `set_paused`, `set_admin` with both admins signing, `upgrade`, `register_maker`, `remove_maker`, `list_test_series`) all `require_auth` the stored admin.
  - `fill_rfq` requires the taker's auth. `maker_deposit` and `maker_withdraw` require the maker's.
  - `claim_to` requires the auth of the address it pays. Plain `claim` is permissionless but only ever pays the holder and the writer.
  - No `Address` argument's authority is consumed without its own `require_auth` (the middleware-replay class).
- **RFQ signature and replay.**
  - The digest is `sha256("ombrelle.quote.v1" ‖ network_id ‖ market address ‖ XDR(quote))`, which rules out cross-network and cross-deployment replay.
  - The signature is ed25519 against the maker key registered on chain.
  - Each (maker, nonce) is single-use. It lives in temporary storage with a TTL of the quote's remaining validity (≤ 600 s) + 1 day, so it outlives the quote.
  - `taker` binding, self-trade ban, `valid_until` ≤ now + 600 s.
  - The quote's `underlying` and `expiry` must match the series.
- **Collateral sufficiency and rounding.**
  - Collateral rounds up and payoffs round down (`payoff.rs`). Property tests check that a payoff never exceeds collateral for every instrument, and `claim` additionally caps the payoff at the position's collateral.
  - Spreads lock `size × (K2 − K1)`, which is their max loss. Both legs must share underlying and expiry, with K1 < K2.
  - Plain calls are XLM-covered only (D1). Arithmetic is checked, with `overflow-checks` on in release.
- **Funds flow.**
  - The maker's vault is debited before any token moves, so a short vault fails cleanly.
  - Premium and collateral move in the same invocation as the position record.
  - Token addresses come from config, never from the caller (only USDC and native XLM SACs).
- **TTL and archival.**
  - Series, positions, open-interest and settlement records are kept alive until expiry + 60 days. Balances get 120 days on each write.
  - The keeper's daily `extend_ttl` refreshes them, and it alone extends the contracts' code and instances, in short steps (DECISIONS E12). Tests cover TTL extension.
- **Upgrade.** Admin-gated `update_current_contract`. Storage keys are typed (one `DataKey` enum per contract).

**oracle_guard** (`contracts/oracle_guard`)
- **Sources.**
  - Only the configured Reflector CEX (never the SDEX feed), Chainlink, RedStone and the Pyth verifier are called. Their addresses come from config, not from callers.
  - Each value is normalised to 1e14 and checked positive.
  - Push values are accepted only if ≤ now, not older than `max_age` (8 h) at T, and with a distinct timestamp. Lists are bounded at 24.
  - Pyth must verify on-chain and fall in [T − 60 s, T].
- **Settlement procedure.**
  - Pyth is used only if corroborated within 1.5 %.
  - Otherwise: median, with all sources within 1.5 % (≥ 2 sources), then drop the outlier once (≥ 3 sources), then the extended window, then the Reflector CEX TWAP alone after 24 h, flagged `Degraded`.
  - Otherwise settlement is delayed.
  - The result is stored immutably. `finalize` is idempotent. `record_fixing` closes once finalized.
- **Permissionless writes cannot inject values.** They only snapshot what the configured feeds return at call time.

**market_limits** (`contracts/ombrelle_policy/market_limits`, OpenZeppelin `stellar-accounts` 0.8.0 policy)
- It only applies to a `CallContract(market)` context rule and only allows `fill_rfq`.
- `taker` and `quote.taker` must both be the smart account.
- It enforces the allowed trade bitmask, allowed underlyings, and size per fill and per rolling period.
- Premium is capped per fill and per period (buys only, since sells receive premium), and `expiry` ≤ `max_expiry`.
- History is bounded (200). `install`, `uninstall` and `enforce` all `require_auth` the smart account.
- USDC leaving the account is a separate auth context, covered by `transfer_to` (only `transfer(to == market)`, capped).
- No issue found.

## Findings and fixes

| # | Severity | Contract | Finding | Fix (commit 538e9c4) | Test |
|---|---|---|---|---|---|
| S1 | Medium | oracle_guard | `finalize` is permissionless from T + 120 s. The Reflector TWAP is captured only once complete, or 10 min after T. So whoever calls `finalize` first could settle in that gap on Chainlink + RedStone values from before T. Those can be up to 8 h old, as long as the two agree within 1.5 %. | Before T + `extend_secs` (2 h), a settlement without a corroborated Pyth value must include the TWAP; otherwise it is delayed and retried | `no_early_settlement_on_push_feeds_without_the_twap`, `push_feeds_alone_settle_after_the_extended_window` (both fail on the old code) |
| S2 | Low | oracle_guard | Push observations were kept as the last 24 by timestamp. Enough updates after T (with settlement delayed) would evict the value at or before T that the median uses. | After T, only the earliest observation is kept (the only one the extended window reads) | `updates_after_t_cannot_evict_the_pre_t_value` (fails on the old code) |
| S3 | Medium | market | Each fill appended to one `Vec<u64>` per (underlying, expiry). Every fill rewrote the whole entry, so fees rose for everyone, and past ~5 400 fills (64 KiB entry limit) every fill on that expiry reverted. That is cheap to cause with minimum-size, near-zero-premium quotes. | Pages of 200 ids (`ExpiryPositions` = page 0, compatible with existing storage), `expiry_positions` concatenates the pages, plus `expiry_positions_page[s]` views; `extend_ttl` covers every page | `expiry_position_list_is_paged` (450 fills, 3 pages, claim on the last page) |

False positives, rejected with evidence:
- **Nonce reuse after its temporary entry expires.** Impossible: the entry outlives the quote's maximum validity by 1 day, so an expired quote is rejected first.
- **Settlement-price truncation from 14 to 7 decimals.** It shifts the price by at most 1e-7 USD, the same for every party; not exploitable.
- **The admin can register a key for a maker address and spend its vault.** This is not a separate bug: the admin can also upgrade the contract. It is covered by the trusted-admin limitation below.

**Deployment status of the fixes:** live on testnet since 2026-12-18 (in-place upgrade, same addresses, same storage).
- Upgrade txs:
  - oracle_guard → WASM `b51d6617…`, tx `09e383058aba021d3cc067cff21fadbd9a727caecabf3c217dd4850eb363e523`;
  - market → WASM `679a0a49…`, tx `06855ac7559a6058ba3242bac211b14eb0468922f0cab6a75c822f36bcae0a42`.
- The chain state was dumped before and after the upgrade, and the dumps are identical.
- Rollback target: market `db6d739c…`, oracle_guard `966b3e42…`. It was not needed.
- Post-upgrade check, TEST series of 2026-12-18 15:20 UTC:
  - an early settlement was refused with `TooEarly` (S1);
  - the hosted keeper settled at T+130 s with the complete TWAP, then claimed.
- Details are in docs/STATUS.md → "Run E".

## Known limitations

- **The admin key is fully trusted.** It is one ed25519 key (`ombrelle-admin`). It can upgrade both contracts, repoint the oracle sources and the market's `oracle_guard`, pause fills, and register or rotate maker keys, which includes the key that spends a maker's vault. Production would need a multisig or smart account with a timelock on `upgrade`, `set_config` and `register_maker`, plus maker co-signature on key changes.
- **Maker registration is admin-gated.** Only registered makers' signatures are accepted. The registry is not permissionless.
- **Oracles are testnet feeds.** Reflector, Chainlink, RedStone and Pyth on testnet are measured to be sparse: Chainlink gaps up to 4.7 h on XLM and 7.8 h on BTC, and no Pyth XLM entitlement. Settlement quality is bounded by them. The 24 h degraded rule relies on Reflector alone.
- **TEST MODE series.** `list_test_series` lets the admin list off-grid series with short expiries, flagged `test: true`. Indexers and UIs exclude them by default.
- **Agent pause/cancel/activate.** These go through the gateway with the internal token but no end-user signature. They only stop or start the off-chain agent. What the agent can do is bounded by the on-chain policy, and revoking it on-chain (`remove_context_rule` through `/api/relay`, signed by the user) is authoritative.
- **Hedge venue.** Noether is unaudited and uses its own test USDC. Hedging affects only the reference maker's own inventory, never user funds.
- **Off-chain services hold testnet keys.** Keeper, makers, agent and gateway keys are Aiven secret env vars. They can only sign as their own testnet accounts. The agent key is bounded by each user's on-chain policy.
