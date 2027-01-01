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
| Self-registered maker (anyone who locks a 100 USDC bond) | `join_as_maker` / `leave_as_maker`, rotate its own key and URL, answer RFQs | replace another maker's key, use another vault, block settlement or claims, rejoin after the admin removed it, make the gateway reach a private or internal address |
| Protection agent | call `fill_rfq` for a user's smart account | exceed the user-signed limits (they are enforced on-chain by `market_limits` + `transfer_to`, not by the LLM), move funds anywhere but the market |
| Loan guard (same key) | sell the put that covers a user's Blend loan, repay that loan | repay with money the put didn't earn, sell while the loan is safe or under 80 % of the put's intrinsic value, borrow, withdraw, or make any other call (`loan_guard`, [seven attempts](docs/loan-guard.md#what-the-user-signs)) |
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
  - Series, positions, open-interest and settlement records are kept alive until expiry + 14 days (60 days before the 2026-12-22 upgrade, DECISIONS E16). Balances get 120 days on each write.
  - The keeper's daily `extend_ttl` refreshes them, and it alone extends the contracts' code and instances, in short steps (DECISIONS E12). Tests cover TTL extension.
- **Upgrade.** Admin-gated `update_current_contract`. Storage keys are typed (one `DataKey` enum per contract).

**Open maker registration** (2026-12-22, DECISIONS E18)
- **Contract.**
  - `join_as_maker` and `leave_as_maker` `require_auth` the maker they name. Key and URL are stored under that address only.
  - An admin-registered maker can't be overwritten (`AlreadyMaker`). An address the admin removed is banned from joining and depositing (`MakerBanned`) until the admin registers it again.
  - The 100 USDC bond is moved out of the vault on join and back on leave, removal or admin registration (`MakerBond`). Fills can't pay it out, so it can't be recycled into another maker's bond, and normal trading never blocks or removes a maker (tests `joining_moves_100_usdc_into_a_bond_outside_the_vault`, `the_bond_cannot_be_recycled_through_trades`, `joined_with_100_usdc_plus_working_capital_trades_and_stays_a_maker`, `a_rival_trading_against_a_maker_cannot_remove_it`, `remove_maker_returns_the_bond_to_the_vault`, `register_maker_on_a_self_registered_maker_leaves_a_clean_state`).
  - Self-registered makers can't fill a series' cap: 10 % each and 50 % together, counted gross so netting can't free it (`OpenMakerCapExceeded`; tests `self_registered_makers_get_at_most_half_of_a_series_cap`, `netting_does_not_free_a_self_registered_makers_share_of_the_cap`).
  - Settlement and claims never read the maker registry.
  - Tests: `contracts/market/src/test/makers.rs`, one per property: auth, URL bounds, key replacement, another vault, the bond, cap share, leaving, removal, admin re-registration, pause, digest unchanged.
- **Prices and text** (`shared/src/rfq.ts`, `shared/src/openmakers.ts`): the premium and unit price shown and used (by the gateway and the agent) are computed from the signed quote for every maker; a self-registered quote charging more than the option can pay is dropped; a stranger's rejection detail and `pricing` are never relayed (tests in `shared/test/rfq.test.ts`, `shared/test/openmakers.test.ts`).
- **Hosted makers** (DECISIONS E24; `quoter/tests/test_hosted.py`, `gateway/test/hosted.test.ts`): rules are in force only when the owner's account names their key and URL on-chain, so a stranger's draft, or the owner's rules signed by another account, stay inert. The relay pays for a join only when both match rules registered for that account. The LLM's output is range-checked and never prices a quote.
- **Discovery and stats:** at most 25 on-chain vault reads per refresh, empty vaults skipped, largest free vaults kept; `/stats` reports self-registered makers apart; calibration uses our makers' quotes only (tests in `shared/test`, `indexer/test`).
- **Gateway** (`shared/src/openmakers.ts`, tests in `shared/test/openmakers.test.ts`).
  - The URL is fetched only on https:443.
  - Every DNS answer must be public, and the socket connects to the checked address (no rebinding).
  - It follows only 307/308 redirects, at most 2, each re-checked.
  - 1.5 s and 16 KiB limits, JSON only.
  - Doubling cooldown (an isolated timeout is forgiven, DECISIONS E27), at most 4 strangers per RFQ, plus 4 hosted makers in places of their own.
  - Quotes are verified against the on-chain key, then dropped unless the maker's vault backs them.
  - `/api/makers/:id/*` proxies the team's makers only.

**oracle_guard** (`contracts/oracle_guard`)
- **Sources.**
  - Only the configured Reflector CEX (never the SDEX feed), Chainlink, RedStone and the Pyth verifier are called. Their addresses come from config, not from callers.
  - Each value is normalised to 1e14 and checked positive.
  - Push values are accepted only if ≤ now, not older than `max_age` (8 h) at T, and with a distinct timestamp. Lists are bounded at 24.
  - Pyth must verify on-chain and fall in [T − 60 s, T].
- **Settlement procedure.**
  - Pyth is used only if corroborated within 1.5 %.
  - Otherwise: median, with all sources within 1.5 % (≥ 2 sources), then drop the outlier once (≥ 3 sources), then the extended window, then the Reflector CEX TWAP alone after 24 h, flagged `Degraded`.
  - Otherwise settlement is delayed. From T + 48 h, the late rule (DECISIONS E23, on testnet since 25 December): inputs are frozen from then on, `submit_pyth` included, so the caller chooses neither the price nor a better moment.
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

### Off-chain services, 2026-12-23
| # | Severity | Where | Finding | Fix |
|---|---|---|---|---|
| O1 | Medium | gateway | A malformed RFQ (no series, for example) made every maker answer with an error the aggregator read as an outage. All makers were then skipped for 30 s, for everyone, and a stranger could repeat it. | The gateway checks the request and that the series is live before any maker sees it. A 400 or 422 from a maker never counts as an outage. The same holds for self-registered makers and for a 400 that isn't JSON, and concurrent unknown-series checks share one indexer read. Tests: `a malformed RFQ stops at the gateway`, `a maker that refuses the request as malformed is healthy`, `requestQuoteSafe: a self-registered maker's 400/422 is a rejection`, `a team maker's 400 that isn't JSON`, `series check: concurrent misses share one indexer read`. |

## Known limitations
- **The quantum-safe key covers what the owner signs, not the agent's or the makers' keys,** which are Ed25519 and bounded by the limits and vaults they act on ([docs/quantum.md](docs/quantum.md)). Its verifier has 5 tests and no external review.

- **The admin key is fully trusted.** It is one ed25519 key (`ombrelle-admin`). It can upgrade both contracts, repoint the oracle sources and the market's `oracle_guard`, pause fills, register or rotate maker keys (including the key that spends a maker's vault, by re-registering it), and remove makers. Production would need a multisig or smart account with a timelock on `upgrade`, `set_config` and `register_maker`, plus maker co-signature on key changes.
- **Open maker registration has no slashing.** Anyone with 100 USDC can join, and the bond only prices spam. Collateral, not the bond, guarantees every payout. A maker can still quote badly or go offline: it only loses its own order flow. **The makers listed at launch are ours** (Reference, Mistral, Sirocco, and the self-registered maker-min hosted on Aiven), which DECISIONS E18 explains.
- **Hosted makers trust our program with their quotes, not with their funds.** We hold a master secret that derives one quote key per set of rules (DECISIONS E24). Stolen, or with a bug in our pricing, it can sign bad quotes for every hosted maker: each owner can lose its whole vault, never more, and never its account or its bond. The contract enforces the vault balance only; the rules (size per quote, amount in use, length, prices) are applied by our program, and several quotes signed within the same minute can together exceed the amount in use. The site shows the vault as the maximum loss before the owner signs.
- **Oracles are testnet feeds.** Reflector, Chainlink, RedStone and Pyth on testnet are measured to be sparse: Chainlink gaps up to 4.7 h on XLM and 7.8 h on BTC, and no Pyth XLM entitlement. Settlement quality is bounded by them. The 24 h degraded rule relies on Reflector alone.
- **An expiry nobody records for 24 h settles late.** `record_fixing` and the Reflector capture close 24 h after T (Reflector keeps no more history). If no fixing was recorded by then, or if Reflector has no average and the two push feeds disagree, the collateral stays locked until T + 48 h, except for whoever holds both LONG and SHORT. Then anyone can settle with the late rule (DECISIONS E23). Recording is permissionless, so any one caller prevents the delay. The late rule is on testnet since 25 December 2026; no expiry with money at stake has needed it yet. It ran once, on 26 December, on an old expiry with no open position ([transaction](https://stellar.expert/explorer/testnet/tx/80aef1c1b7bd8317342d42724b00e7f9d6ba5b969939cf75e30df00e495cc4fc)). What it leaves:
  - It trusts Chainlink's round history more than the normal procedure does. When Chainlink and RedStone disagree, Chainlink's next round is the third value, so it has two votes of three. With nothing recorded, it is the only source.
  - If Chainlink's contract stops answering, the late rule waits, because a caller could provoke a failed read. The admin must then repoint it with `set_config` (no upgrade).
  - If Chainlink has no round for T either, the price is that of the first later day that has one (up to 60 days), which someone must have recorded.
- **The agent's limits don't bound a sale's price.** `market_limits` checks the kind of trade, asset, size, premium paid and end date. It can't read the strike, which isn't in the signed quote, and has no minimum for a premium received. A stolen agent key could therefore sell a covered call at a low strike for almost nothing to a colluding maker, up to the rule's size limit. The agent's own floor (70 % of the model price) is off-chain. A rule that only buys puts isn't exposed to this.
- **The loan guard counts a payout the user may not have received.** If the user sells or sends the put away, `loan_guard` can't see it, and after settlement would still allow repaying their own loan with that amount of their own USDC. Our agent checks the real holding first; a stolen key could do it. The money would still go to the user's debt, nowhere else.
- **The agent's key can waste its budget.** `transfer_to` allows a plain transfer to the market contract. Without a fill, the market credits nobody. The loss is bounded by the rule's budget.
- **Anyone can push a payout, without the client id.** After settlement, `claim` and `redeem_for` pay the holder itself, so a stranger can trigger them before a custodian calls `claim_to` or `redeem_long`. The money reaches the custodian, but untagged. Our keeper waits 24 h; a stranger needn't. A contract that holds LONG must expect this too.
- **Pyth needs one confirming source, not all of them.** A Pyth price within 1.5 % of any other source is used, even if another source disagrees; the disagreement is recorded.
- **A maker can empty its vault after quoting.** The gateway checks a self-registered maker's vault when it quotes. If the maker withdraws before the fill, the fill fails and the taker asks again: nothing is lost.
- **TEST MODE series.** `list_test_series` lets the admin list off-grid series with short expiries, flagged `test: true`. Indexers and UIs exclude them by default.
- **Agent policies: the proof is on-chain, not in the request.** Policy ids are public and the HTTP calls carry no user signature, so no call trusts the caller:
  - `cancel` is accepted only once the policy's market rule is gone from the account on-chain (`get_context_rule` answers `ContextRuleNotFound`, #3000). Only the owner can remove it (a passkey signature, relayed by `/api/relay`). The agent waits up to 20 s for the RPC to show the removal; an unreadable chain is a `503`, never an accept. A stranger's cancel gets `409 rule_still_installed`. The executor also stops any policy whose rule has disappeared.
  - `pause` and `resume` are operator-only: the agent accepts them with the internal token, and the gateway does not relay them.
  - `activate` takes only a draft. On a passkey account the rules it binds must carry the name derived from that policy's id, which only the owner signed. The demo account has standing rules, so the gateway refuses an activation that carries none (403): until 1 January 2027 anyone could start a policy there, and its sentence showed on the Protect page. Unsigned drafts are listed to nobody and forgotten after a day.
  - Tests: `API: a stranger's cancel is refused while the policy's rule is on the account; the owner's revoke works`, `API: a draft can't be cancelled, activate only takes drafts, pause/resume are the operator's`, `executor: a policy whose rule the owner removed is cancelled, not run`, gateway `pause`/`resume` → 404. All fail on the code before 2026-12-23.
  - Whatever happens off-chain, the agent can do only what the on-chain rule allows, and removing the rule is authoritative.
- **Fixed-floor budgets (2026-12-23, DECISIONS E19).** A protective put's budget is a total, enforced on-chain by the market_limits rule whose window covers the whole policy (`max_premium_per_period` = the total) and by the USDC `transfer_to` rule with the same window. The agent's own total check is a second line; the contract refuses anything past the rule.
  - The floor strike is fixed when the policy is drafted, and the agent never buys a lower strike: when the put is over budget, it buys nothing and says so.
  - `POST /policies/:id/refloor` (choose the expiry again, keep the strike, take what was paid off the total) is operator-only: the agent requires the internal token, and the gateway does not relay it. It can't raise any on-chain limit.
  - **The front end signs the exact rule** (`f5ff173`): Protect installs `required_limits.market_limits` / `usdc_transfer` / `xlm_transfer` as `/intent` returns them, so a user's total is enforced over the whole rule, not per 7 days. The operator's `POST /policies/:id/budget` changes only the agent's off-chain total, never below what was paid, and can't raise the on-chain cap.
- **On-demand listings (2026-12-24, DECISIONS E21).** Anyone can make the agent pay for a new option through the public `/intent`: at most one per answer, 150 a day, 300 live, none past 900 live series, at most 5 XLM each (0.03 measured), none when the agent's key is under 200 XLM. The count is saved before each transaction. The 10 a day per account is fairness only, since accounts are free.
- **The gateway's rate limits are not per visitor.** The hosting platform's proxy hides the visitor's IP, so each limit is shared by everyone behind the same front address (3 of them). They are sized for a crowd (DECISIONS E22), so one person can use up a class for the others on that front; what spends money has its own daily cap. A forged `X-Forwarded-For` is dropped by the proxy.
- **Hedge venue.** Noether is unaudited and uses its own test USDC. Hedging affects only the reference maker's own inventory, never user funds.
- **Off-chain services hold testnet keys.** Keeper, makers, agent and gateway keys are Aiven secret env vars. They can only sign as their own testnet accounts. The agent key is bounded by each user's on-chain policy.
