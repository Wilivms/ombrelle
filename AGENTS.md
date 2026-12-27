# AGENTS.md: working on Ombrelle with an AI coding agent

Read `README.md` (what the product is and claims), then `docs/STATUS.md` (current state and handoff). Decisions taken without the human are in `docs/DECISIONS.md`. Add to it whenever you choose between real alternatives.

## Ground rules
- **Testnet only.** There is no mock or simulation mode in the product: if something can't be real, remove it.
- **Secrets** stay in `.env` (git-ignored) or the `stellar keys` store. Never print, log or commit them. `.env.example` lists the variable names.
- Verify tool and SDK versions against the official docs before using them. Stellar docs pages are available as markdown by appending `.md` to the URL.
- Make small, meaningful commits. Push once the tests pass. After each piece of work, update `docs/STATUS.md` (done / IDs / tx hashes / next).
- Every transaction hash added to README.md or docs/PROOF.md must pass `node scripts/verify.ts` (a row for a rejected transaction says FAILED). Never claim to be the first options venue on Stellar: Lusty and Writ exist.
- A new claim goes in `claims.json` with a check a program can run, and `node scripts/verify.ts` must pass. Copy it to `app/public/` with `node scripts/claims.ts`.
- `docs/api.md` is a contract with the front-end: change the code and the doc together.

## Layout and toolchains
| Path | What | Toolchain | Test |
|---|---|---|---|
| `contracts/{common,market,oracle_guard}` | Soroban contracts | Rust, soroban-sdk 30 | `cargo test` |
| `contracts/ombrelle_policy` | OZ smart-account policies (own workspace) | soroban-sdk 28 + stellar-accounts 0.8.0 | `cd contracts/ombrelle_policy && cargo test` |
| `shared/` | TS chain helpers: quotes, smart-account auth, RFQ client + multi-maker aggregator, maker registry, grid, Pyth | Node ≥ 24 (native `.ts`), @stellar/stellar-sdk 17 | used by the others |
| `keeper/`, `indexer/`, `agent/` | services | TypeScript, erasable syntax only | `npm test -w <pkg>` |
| `quoter/` | market maker, one process per entry of `deployments/makers.json` (`MAKER_ID`) | Python 3.12 via uv (`PYTHONPATH=src`) | `cd quoter && PYTHONPATH=src uv run pytest -q` |
| `gateway/` | public API: RFQ, relay, faucet, sponsored fees, status | TypeScript | `npm test -w gateway` |
| `contracts/loan_oracle` | Reflector prices for the Blend test pool | soroban-sdk 30 | `cargo test -p loan-oracle` |
| `contracts/option_token` | SEP-41 option token (own workspace; the market's tests build it with the Stellar CLI) | soroban-sdk 28 + stellar-tokens 0.8.0 | `cd contracts/option_token && cargo test` |
| `scripts/` | deploy, `verify.ts` (checks the README's on-chain claims), e2e flows, date tests | bash / TS | `scripts/date-test.sh` |
| `app/` | front end: trade, protect, loans, maker, positions, ledger (own package-lock, not a workspace) | TS / Vite | `cd app && npm test && npm run build` |
| `examples/maker-min/` | ~50-line third-party maker example | TS | see `docs/MAKERS.md` |

- Typecheck TS with `npx tsc -p tsconfig.json`.
- `@stellar/stellar-sdk` 17 uses a property-based XDR model: `entry.credentials`, not `entry.credentials()`.
- Contract enums with integer values are `u32` ScVals.

## Invariants not to break
- Full collateralisation: a writer's collateral ≥ the max payoff at any settlement price. Spreads lock exactly their max loss.
- Settlement and claims are permissionless and must work while the market is paused.
- The quote digest is domain-separated (`ombrelle.quote.v1` ‖ network id ‖ market ‖ quote). Python (`quoter/src/ombrelle_quoter/quote.py`) and TS (`shared/src/quote.ts`) must produce the same bytes; `quoter/tests/test_quote.py` pins vectors.
- TEST MODE series are excluded from user-facing stats and never quoted.
- **Our own checks never count as users.** From position 100 on, every buyer counts in the public stats by default. If you buy on testnet to check something, add the wallet to `test_takers` in `deployments/testnet-accounts.json`, and a hosted maker you create to `test_hosted_makers` (an account that does both goes in both), **in the same commit** as the work it checks. The check scripts print the entry to add (`scripts/lib/our-accounts.ts`; call it in any new script that buys). Each service deploys with its own copy of the list, so a change counts only once deployed: `test_takers` → redeploy the **indexer**; `test_hosted_makers` → redeploy the **indexer and the gateway** (`/api/status` and `ours`). People outside the team, friends included, never go in these lists. The agent's demo account (`agent_accounts`) stays counted: it is the product running.
- No hard-coded dates. Expiries come from the daily 08:00 UTC grid, and date tests cover every day until 2027-02-28.
- The protection agent acts only through smart-account rules A/B/C. The LLM output is always validated in code.
- The loan guard repays only with what the put earned, and refuses every call it doesn't list. The settings in `shared/src/loanguard.ts` come from `scripts/replay-loans.py`: change both together.
- Maker quote keys come only from the chain (`maker_key`). `deployments/makers.json` lists endpoints and names, never keys. Every quote is verified before it is ranked (`shared/src/rfq.ts`).
- `claim_to` (CAP-84) pays only the caller's own side, to its own address with an optional muxed id. It never stores the muxed address, and `claim` stays permissionless and unchanged. The keeper's grace for self-claiming custodians (`deployments/testnet-custodian.json`) must end in a plain claim.

## Services
pm2, `ecosystem.config.cjs`:
- keeper :8781
- indexer :8782
- makers: quoter (reference) :8783, quoter-mistral :8785, quoter-sirocco :8786
- agent :8784

Logs are in `<pkg>/logs/`. The commands to check and operate them are in `docs/STATUS.md`.
