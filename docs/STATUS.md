# STATUS — handoff between sessions

_Last update: 2026-12-17 (overnight session 3). Deadline: 2026-12-29 20:00 UTC._

## Morning report (2026-12-17)
**All five phases are done, tested, committed and pushed.** Four services run under pm2 (`pm2 ls`), and `caffeinate -s` keeps the Mac awake.

| Phase | Result |
|---|---|
| 1 Keeper | Lists the 08:00 UTC grid 5 days ahead (hourly), records fixings every 5 min in each window, submits the BTC Pyth update at T, settles, claims, extends TTLs daily, and detects a testnet reset. 8 tests + date tests. |
| 2 Indexer | Cursor ingestion into SQLite, plus a JSON read API (`docs/api.md`): series, positions, settlements with sources and rule, stats (test mode excluded), quoter inventory. |
| 3 Smart-account policy | MarketLimitsPolicy + TransferToPolicy on OZ stellar-accounts 0.8.0. On testnet: the demo smart account with rules A/B/C, a gasless agent fill through Channels, every limit breach rejected (in simulation, plus **one FAILED on-chain tx**). |
| 4 Quoter | Pricing: GARCH + parametric SVI for XLM, Deribit SVI for BTC, Black-76 + Greeks. Signed 30 s RFQ quotes, inventory skew, caps, degraded mode. **Live Noether delta hedges.** 3 model-priced fills (XLM put, BTC put, covered-call sale). 35 tests (property tests incl.). |
| 5 Agent | Claude Opus 5.5 turns a sentence into a policy, a clarification or a refusal. Code validates it and checks the on-chain limits. The executor runs RFQ → best quote → smart-account fill via Channels. Live: "protect half my XLM until March" bought a put; a covered-call policy sold a call. 10 tests on recorded fixtures. |

- **Settlement of 2026-12-17 08:00 UTC** (positions 1 and 2): see "Settlement 2026-12-17" just below. The keeper handles it alone.
- **Decisions taken alone:** `docs/DECISIONS.md`:
  - A1–A13: keeper, indexer, smart account;
  - B1–B7: quoter;
  - C1–C5: agent.
  - The most important are A9 (the account is deployed directly, because Smart Account Kit needs a browser for WebAuthn), A10 (the quote now carries underlying + expiry; the market was upgraded in place), B5 (Noether collateral comes from their public faucet) and C2 (the LLM proposes, code validates, the chain enforces).
- **Docs:** README draft (pitch, mermaid diagram, How to run, trust assumptions, IDs, tx hashes), AGENTS.md, and "Trust assumptions" in `docs/architecture.md`.
- **Housekeeping:**
  - `uv init` had added the quoter to a workspace in `~/pyproject.toml`. That change was reverted, and `~/uv.lock` was re-locked to its empty dependency set.
  - A stray `package-lock 2.json` (empty, a sync-conflict copy) had been committed in an earlier session. It was removed.

**What I need from Wiliams:**
1. Review `docs/DECISIONS.md` (especially A9, B2, B5, C1–C5) and the README draft.
2. Aiven Runtime access, for 24/7 hosting through January (risk 15). Until then everything runs on this Mac, which must stay on and online.
3. The front-end, from the shapes in `docs/api.md`. The passkey flow must install rules A/B/C (C5).
4. Optional: a Channels fee-cap figure from OpenZeppelin (risk 13). The agent already falls back to paying its own fees.


## Overnight run 2026-12-16/17 — progress
- **Phase 1 Keeper**: DONE and running under pm2. Next: confirm the 08:00 UTC settlement of positions 1–2 (tx hashes go here).
- **Phase 2 Indexer**: DONE, running under pm2. API on :8782, shapes in `docs/api.md`, SQLite file `indexer/data/indexer-<market>.sqlite` (one DB per deployment).
- **Phase 3 Policy spike**: DONE. The agent bought a put gaslessly through Channels from a smart account, under on-chain limits, and every limit breach is rejected (see "Smart-account policy (Phase 3)" below). Run `node scripts/policy-e2e.ts` (idempotent; state in `deployments/testnet-agent.json`).
- **Phase 4 Quoter**: DONE, running under pm2 (`quoter`, :8783).
  - Models: GARCH + parametric SVI for XLM, SVI per Deribit expiry for BTC, Black-76 + Greeks.
  - Quotes: signed, valid 30 s. Inventory skew, caps and a degraded mode.
  - Hedging is **live on Noether** (real positions). See "Reference quoter (Phase 4)" below.
- **Phase 5 Agent**: DONE, running under pm2 (`agent`, :8784).
  - Claude Opus 5.5 turns a sentence into a policy (or a clarification / refusal); code validates it and checks it against the on-chain limits.
  - The executor buys or sells through the smart account, gasless.
  - Live end-to-end on testnet: see "Protection agent (Phase 5)" below.
- Decisions taken alone: `docs/DECISIONS.md`.

## Operating the services (pm2, this Mac)
```bash
pm2 ls                                  # status of keeper / indexer / quoter / agent
pm2 logs keeper --lines 50              # live logs (JSON lines); files in keeper/logs/
curl -s localhost:8781/health           # keeper health (503 if stale or contracts missing)
curl -s localhost:8782/health           # indexer health;  curl -s localhost:8782/stats
curl -s localhost:8783/health           # quoter health;   curl -s localhost:8783/book (inventory + hedge)
curl -s localhost:8784/health           # agent health;    curl -s localhost:8784/policies
pm2 restart keeper                      # restart (state in keeper/data/state.json)
pm2 stop keeper                         # stop;  pm2 start ecosystem.config.cjs --only keeper  to start
node keeper/src/main.ts --once          # one manual tick
pgrep -fl caffeinate                    # the Mac must not sleep (caffeinate -s)
```

## Done
- **Session 1**: repo, toolchain (stellar CLI 30.0.1, soroban-sdk 30.0.0, rustc 1.100.0, node 25.2.1, libfaketime), identities, recon (`docs/research.md`), architecture (`docs/architecture.md`), oracle poll logs (`docs/data/`).
- **Decisions D1–D6** from Wiliams recorded in CLAUDE.md and architecture.md. `.env` holds ANTHROPIC_API_KEY, PYTH_API_KEY and CHANNELS_API_KEY (generated this session); `.env.example` lists the names.
- **Contracts** (Cargo workspace, soroban-sdk 30.0.0): `contracts/common`, `contracts/oracle_guard`, `contracts/market`. See architecture.md "as built" and "Divergences".
- **Tests**: 63 Rust tests (`cargo test`, market 36 + oracle_guard 27), all passing; `cargo clippy --all-targets -D warnings` and `cargo fmt` clean.
  - oracle_guard (27): normalisation per source, median/outlier/deviation, stale source, Pyth preferred/uncorroborated/out-of-window, extended window, delayed, degraded after 24 h (Reflector CEX only), fallback order, record_fixing window + dedupe, auth, events, TTL, upgrade.
  - market (35): every RFQ failure path (bad signature, tampered quote, replayed nonce, expired quote, TTL too long, wrong taker, self trade, unknown/removed maker, size bounds, OI cap, insufficient maker/taker collateral, fill cutoff, paused, invalid spreads), digest bound to the contract, auth (taker only; maker vault; admin test mode), events, settle + claim for put / spreads / covered call / OTM, permissionless claim, TTL.
  - Property tests: payoff ≤ collateral, spreads lock exactly max loss, monotone payoff (proptest, 4096 cases), and conservation of funds over random multi-instrument fills + settlement.
  - Time travel: a test runs every day from 2026-12-16 to 2027-01-29 (45 days). Each day it lists the next 08:00 UTC series, fills, records fixings, settles and claims, with ledger sequence advancing so TTLs are exercised.
  - Script date tests: `scripts/date-test.sh` runs the expiry-grid tests under faketime for every day to 2027-01-29 at 4 times of day (180 runs).
  - Line coverage (cargo llvm-cov): market lib 92 %, payoff 100 %, oracle_guard lib 90 %, aggregate 97 %, pyth parser 78 %; 95 % overall.
- **Scripts** (`scripts/`): `deploy.sh` (idempotent deploy / upgrade / redeploy after reset), `get-usdc.sh` (trustline + DEX path payment), `rfq-fill.ts` (model-priced quote from the quoter + fill; replaced the fixed-price `quote.mjs`), `test-series.mjs` (TEST MODE end-to-end), `date-test.sh`.

## Smart-account policy (Phase 3)
Policies live in their own workspace, `contracts/ombrelle_policy` (soroban-sdk 28 + OZ stellar-accounts 0.8.0, 13 tests).
| Contract | ID |
|---|---|
| MarketLimitsPolicy (rule A) | `CC2VQZMGPF5RTI7QET4TQZNB2PG4KIGLDFTIZAQBXVJVN63YGODQXOHY` |
| TransferToPolicy (rules B, C) | `CDKLWKK7PMSGQQLGODXVIW6WOPBTI7A5QZWACVTBSUYJ4KVJMXBC7RQK` |
| user1 smart account (OZ v0.8.0 WASM, ed25519 owner as the passkey stand-in) | `CCACJR3B67DZZAPRMCI6ZHH375QXUREQV2AHFR25PALXJ4RWF5XJHKYD` |

The agent signer (`ombrelle-agent`) holds three rules:
- **rule 1 (A)**: `market.fill_rfq`. Buy put + sell covered call only. XLM 2000 per fill / 5000 per week; BTC 0.01 per fill. Premium 20 USDC per fill / 50 per week. Expiry ≤ 2027-01-15.
- **rule 2 (B)**: USDC `transfer` to the market only, 25 per transfer / 60 per week.
- **rule 3 (C)**: XLM `transfer` to the market only, 2000 / 5000.

| What | Tx |
|---|---|
| deploy smart account | `40398a3b6d6eba05345bf3e2cb8cf2ab5dfef25238cc43a4774ab520f8b7bfa5` |
| add rule A / B / C (owner-signed) | `cb260709…ff555` / `bde860b8…b6166f` / `49bd89a0…21d1d` |
| fund the account with USDC / XLM | `96026b89…e024fb` / `80e815bf…a8def7` |
| **agent fill via Channels (gasless)**: 500 XLM put 0.11, 2026-12-18, premium 2 USDC → position 4 | `2258375c93c8073deca148d1b5785969632813bb38275b94afbe2ddd53ba3436` |
| **over-cap fill submitted on-chain → FAILED** (policy panics in `__check_auth`) | `ccde8c279f5712399bbecd12b4acbeddd129f0eb55adb337cd8a7fc8403f0bff` |

Rejections, all decoded from simulation diagnostics:
- size over cap → `MarketLimitsPolicy.SizePerFillExceeded`
- premium over cap → `PremiumPerFillExceeded`
- sell put (side not allowed) → `TradeNotAllowed`
- USDC transfer to another address → `TransferToPolicy.RecipientNotAllowed`
- agent tries the owner's rule 0 → `SmartAccount#3002 UnvalidatedContext`

## Reference quoter (Phase 4)
`quoter/` is Python 3.12 (uv). To run it: `cd quoter && uv sync && PYTHONPATH=src uv run python -m ombrelle_quoter.server`, or `pm2 start ecosystem.config.cjs --only quoter`.

**Tests:** 35 pytest/hypothesis tests:
- put-call parity, bounds, strike monotonicity and convexity, Greeks signs + finite differences, implied-vol round trip;
- SVI no-butterfly (Durrleman g ≥ 0), SVI fit recovery, GARCH parameter recovery and term structure;
- engine spreads, skew, caps and degraded mode; hedger; the cross-language digest vs TypeScript; the HTTP API.

The date tests (`scripts/date-test.sh`) also run the quoter suites under faketime for every day to 2027-01-29.

**Model-priced fills on testnet** (`node scripts/rfq-fill.ts …`, taker user1):
| What | Premium | Tx |
|---|---|---|
| buy 500 XLM put 0.11 (2026-12-18), GARCH vol 81 % | 0.5025 USDC | `5918f88ce4bd4a4343acc4c21691205c5bd3ab605d24a724a2c96fafb7991587` |
| buy 0.002 BTC put 44,000 (2026-12-17), SVI vol 72.6 % | 0.5162 USDC | `c881dccda07cde3c27002d7ac7afa23c2efd0a634cc5a9cd64a1d4635604d5dd` |
| **sell** 1000 XLM covered call 0.12 (2026-12-18): the quoter's bid | 0.2567 USDC | `39bbc6a358f7d16b534793b1f071e2d1b5a84d36d3907b6194837a6c18401a66` |

**Delta hedge on Noether** (account `ombrelle-hedge` GBG7WREX…FYV7B, collateral from the Noether faucet, tx `f8395df1b248dbfe03b5ef0baf54c17744f4480e7de2187a76721e0b0cd86779`):
| What | Tx |
|---|---|
| BTC short 0.00073 BTC (offsets the short BTC put) | `18f56204120c93103eadd801323749d08cb20ac5a2309b95e4c9bc8b158c691e` |
| XLM short 269 XLM (offsets the short XLM puts) | `b13349b572015dac6ff1b492845147983af972ddb1502ba1c4cdfc6513c78f20` |

Check it with `curl -s localhost:8783/book` and `curl -s localhost:8783/health`. Every quote and hedge decision is a JSON line in `quoter/logs/quoter.out.log`.

## Protection agent (Phase 5)
`agent/` (TypeScript). The HTTP API is in `docs/api.md`. Tests: 10, replaying recorded Claude fixtures plus a fake chain; they also run in `scripts/date-test.sh`.

**Live run on testnet** (account `CCACJR3B…KYD`, agent signer `ombrelle-agent`, rules A/B/C, submitted through OpenZeppelin Channels):
| Sentence | Claude's policy | Agent's action | Tx |
|---|---|---|---|
| "protect half my XLM until March" | protective_put, 1,250 XLM, puts at 90 %, until 2027-03-01, budget 1.42 USDC/week | 500 XLM were already covered → bought **750 XLM put 0.10** (2026-12-18) for 0.0725 USDC, best of 4 quotes by premium per day. The next cycle skipped: fully covered. | `6b518c797601790da083f4e1c52deec398f9b73c909ebad25bade3d745de355e` |
| "sell a covered call every week on 1000 XLM, 5% above the price" | covered_call_weekly, 1,000 XLM, calls at 105 %, until 2027-01-14 | **sold 1,000 XLM covered call 0.12** (2026-12-21) for 1.55 USDC, the highest premium per day. XLM collateral moved under rule C. | `e9f349af0f7c663024bb6569c4616586e0a13c59a45dcc920cd9a08b6c9468a9` |

The decision log is in `agent/data/decisions.jsonl` and at `GET /policies/:id/decisions`.

## Contract IDs (testnet)
| Contract | ID | WASM hash |
|---|---|---|
| oracle_guard | [`CBESKFPLBVPYJKEBOMU5WY6HWUY4ZKCEF4Z4T3JG237KCNIHS4K7XSJJ`](https://stellar.expert/explorer/testnet/contract/CBESKFPLBVPYJKEBOMU5WY6HWUY4ZKCEF4Z4T3JG237KCNIHS4K7XSJJ) | `966b3e42…a595a2ea` |
| market | [`CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P`](https://stellar.expert/explorer/testnet/contract/CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P) | `0daf0a80…ad960016` |

These IDs are also in `deployments/testnet.json`. The maker is `ombrelle-mm` (GBXDBMMA…7XGA); its quote-signing key is `ombrelle-mm-signer`.

## Tx hashes (testnet)
| What | Tx |
|---|---|
| mm USDC trustline / swap 7000 XLM → 16 054 USDC | [9c5ab300…](https://stellar.expert/explorer/testnet/tx/9c5ab300c19e2ff2292d6ed4e5cb3680edec5add8e69f48f25fcfbe5cbf30989) / [af8410e2…](https://stellar.expert/explorer/testnet/tx/af8410e217e939bb94c249363bd747bd424b0329db8750ea035565957d7e314a) |
| user1 USDC trustline / swap 3000 XLM → 6 879 USDC | [46734509…](https://stellar.expert/explorer/testnet/tx/46734509d8034fe19541a9e0444c3937774dcbd9522ddc3df7df33b91288b77a) / [5138479d…](https://stellar.expert/explorer/testnet/tx/5138479dc0b1428b15b96a119ec1315f28bca2f0b4ca38d9830aaecd185a5196) |
| maker vault deposit 10 000 USDC / 1 000 XLM | [2b639268…](https://stellar.expert/explorer/testnet/tx/2b6392681dd90fa91f091c8eadca89578787b2c9cd35acf3546ad09ed57ea557) / [3ac34f44…](https://stellar.expert/explorer/testnet/tx/3ac34f441233efe86f2ef44e0f95dd6396ef723296cd0c472ee4263b10031c34) |
| list XLM put 0.110, 2026-12-17 08:00 (series 1) | [fa666e52…](https://stellar.expert/explorer/testnet/tx/fa666e52c0518a24c8db1131bafec97cb523b096915255f6a9e7d2a30c1f447e) |
| list XLM calls 0.115 / 0.125 (series 2, 3) | [d1a849da…](https://stellar.expert/explorer/testnet/tx/d1a849da4f59487ce94343f01981e4ec5289cbeb661c2e6383014ba3c3cddafa) / [5ed603a4…](https://stellar.expert/explorer/testnet/tx/5ed603a42865a024c95d068e7fd5cc39d1a0b08a3b28010aa698de64e6f3cfdb) |
| **RFQ fill: user1 buys 1000 XLM put 0.110 for 2 USDC** (position 1) | [4196295c…](https://stellar.expert/explorer/testnet/tx/4196295cf3437c07194b4e70c371b75b066dd410636b5a3f8802d10e27954125) |
| **RFQ fill: user1 buys 1000 XLM call spread 0.115/0.125 for 3 USDC** (position 2, locks 10 USDC) | [077b14cf…](https://stellar.expert/explorer/testnet/tx/077b14cf5c81b15cd3837903bad3e05a0572d751b2f1e6b3fb092f0767cb4671) |
| **TEST MODE** list_test_series XLM put 0.1152, expiry 2026-12-16 22:20 UTC (series 4, `test: true`) | [08eaf30e…](https://stellar.expert/explorer/testnet/tx/08eaf30e1cd7d6921533209b17fa103abf2a5002f93ec3236d855e8749d52aa9) |
| TEST MODE fill: user1 buys 100 XLM put for 0.5 USDC (position 3) | [f1a71b2d…](https://stellar.expert/explorer/testnet/tx/f1a71b2d34152c46f44e5f3ac8935c151535769fd0be9f528e6c69997c80f14e) |
| record_fixing T−2 min / T+159 s (keeper) | [ccdc9554…](https://stellar.expert/explorer/testnet/tx/ccdc95541b98ad152edf13fb56379d96dfca99789fdcdd00da32ad12afa8b11a) / [05a53b1a…](https://stellar.expert/explorer/testnet/tx/05a53b1af58d620104a383c2849e0c9b66596ebf851417cc2a6746de80773176) |
| **settle_series**: 0.1129957 = median(Reflector TWAP 0.113033, Chainlink 0.112996, RedStone 0.112941), rule Median, nothing rejected | [01ffb57c…](https://stellar.expert/explorer/testnet/tx/01ffb57cc9a0e51fc974ca2d91d00081354fc1f27cfe5ad27515923c364168e2) |
| **claim** position 3: holder 0.22044 USDC = (0.1152 − 0.1129957) × 100, writer (maker vault) 11.29956 USDC | [622d8b51…](https://stellar.expert/explorer/testnet/tx/622d8b51c3ff43f56a579ac0b9a18f4f96b47365a2d2103057cbf4d00f3fe940) |

Positions 1 and 2 expire 2026-12-17 08:00 UTC. The keeper settles and claims them (see the morning report).

## External IDs we depend on (testnet)
- USDC (Circle) SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` (issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`)
- XLM native SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`
- Reflector CEX `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`
- RedStone multi-feed `CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3`
- Chainlink proxy `CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4` (XLM `017be2f55a000332…`, BTC `01a0b4d920000332…`)
- Pyth Pro verifier `CAYFT5JE3UQTKT4Q6ZOZK4FXVYVT6RE3MFC7STA4UB6WAEGBT65MRU52` (our token: BTC/ETH only, not XLM)
- Noether market `CBHHWFAYLB3SXJCE232DC6WNSK74IBEOROAGCI2AFBA2H5NQOH2KYKNN`, Noether test USDC `CA63EPM4EEXUVUANF6FQUJEJ37RWRYIXCARWFXYUMPP7RLZWFNLTVNR4`
- OZ spending-limit policy `CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5`; account WASM `c514d35e…b9e1`

## Divergences from the design
See `docs/architecture.md` → "Divergences from the design".

## Blocked on Wiliams
- Aiven Runtime access confirmation (limited availability) before deploying services. Pyth XLM is not pursued (review note): XLM settles on the median of Reflector, Chainlink and RedStone.

## Next
1. Front-end (designed separately) on `docs/api.md`: trade (RFQ via the quoter), protect (agent `/intent` → passkey installs rules → activate), dashboard (indexer `/stats`, `/settlements`, quoter `/book`).
2. Hosting on Aiven: Runtime for keeper / indexer / quoter / agent, PostgreSQL for the indexer (`INDEXER_STORE=postgres` is not implemented yet).
3. A BTC TEST MODE run end to end with `submit_pyth` (the keeper does it for any BTC expiry with positions; one BTC position now expires 2026-12-17 08:00).
4. Watch the first days of automatic settlement: `curl -s localhost:8782/settlements`.
5. Optional: a passkey (WebAuthn verifier) owner for the demo account, created from the front with Smart Account Kit.
