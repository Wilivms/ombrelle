# Ombrelle — project brief for Claude Code

Read this file fully before any action. It is the source of truth for the project.

## Context
- Hackathon: **Stellar Hacks: Full Orbit** (DoraHacks, SDF). Category: **Wild** ("an options venue, with proper oracle guards").
- Submission deadline: **29 Dec 2026, 21:00 Paris (20:00 UTC)**. Only work done during the submission period counts.
- Judging: Working product 30 · Innovation 25 · Market fit 25 · Code quality 20.
- **Unverifiable claims count as not done.** Every feature must be live on **Stellar testnet**, with contract IDs and tx hashes in the README.
- Submission needs: public repo (github.com/Wilivms/ombrelle), README with a **"How to run"** section, AGENTS.md, contract IDs + tx hashes. Video optional.
- Goal: **1st place**. Quality over quantity, but the scope below is the target.

## The idea (one paragraph)
No exchange we found lists vanilla XLM options (Deribit's API returns none). On Stellar testnet, Lusty and Writ already offer options on XLM (checked 2026-12-22), so never claim to be first.
**Ombrelle** is an options venue on Stellar where several makers compete on every request: European, cash-settled calls/puts on **XLM and BTC**, **fully collateralized**, **settled in USDC**.
Market makers quote via **RFQ** (signed quotes, filled atomically on-chain); our own **reference quoter** guarantees there is always a price.
Settlement uses a **manipulation-resistant multi-oracle price**. An **AI protection agent** lets anyone hedge or earn in one sentence.
Tagline: *"Ombrelle. Shade for your XLM."*

## Core features (all must be real on testnet)
1. **RFQ with signed quotes** — MMs sign quotes off-chain (ed25519: series, side, size, price, expiry, nonce, taker optional). The Soroban contract verifies signature, expiry, nonce, then atomically moves premium + collateral and mints/records the position.
2. **Full collateralization** — calls/puts fully collateralized in USDC (covered calls may use XLM). **Spreads** (call/put verticals, same underlying & expiry) lock only **max loss**; legs open atomically; a leg can't be closed alone without re-checking collateral.
3. **Oracle guard / settlement** — settlement price = median of ≥2–3 independent sources (Reflector *CEX/external* feed, RedStone, + Pyth/Chainlink if available on testnet), TWAP over a window around expiry, max-deviation check between sources, explicit fallback rule (e.g. drop outlier, else extend window, else delayed settlement). Settlement is permissionless (anyone can call).
4. **Reference quoter (autonomous agent, not LLM)** — prices with **GARCH + smile for XLM** (no listed XLM options to calibrate on) and **SVI for BTC** (calibrated on Deribit public data). Greeks, per-strike/per-expiry caps, inventory-aware skew, wide-enough spreads. Hedges delta through a **pluggable hedge-venue interface**: adapters for **Zenex, Noether, Stellars Finance** (whichever have callable testnet contracts), picks the cheapest, capped size; degrades gracefully (tighter caps / wider spreads) if no venue answers.
5. **Protection agent (LLM)** — user writes e.g. "protect half my XLM until March" or "sell a covered call every week". LLM turns it into a **structured policy** the user signs once; the agent then requests RFQs, picks the best quote, executes and rolls positions. **Limits (max notional, max premium, duration, allowed assets) are enforced on-chain by the smart account policy, never by the LLM.**
6. **Frictionless UX** — passkey login (Stellar **Smart Account Kit**), gasless via **OpenZeppelin Relayer** (no XLM needed for fees).
7. **Keeper** (plain bot, not marketed as AI) — triggers settlement at expiry, retries, alerts.
8. **Public dashboard** — open interest, locked collateral, settlement history, quoter inventory; all read from chain.

## Decisions log (Wiliams)
- 2026-12-16 D1:
  - Cash-settled calls exist only as call spreads.
  - Plain calls are XLM-covered only.
  - Puts are USDC-secured.
- 2026-12-16 D2:
  - Oracle params: window 30 min, max_age 8 h (Chainlink/RedStone), max_dev 1.5 %.
  - Fallbacks: drop outlier → extend window → delayed → degraded after 24 h.
  - A Pyth signed update for T is the preferred source when available.
  - The degraded fallback uses the Reflector EXTERNAL CEX feed only, never SDEX.
- 2026-12-16 D3: no dead adapters. HedgeVenue interface + Noether only; Zenex goes in the README roadmap.
- 2026-12-16 D4: quoter pinned to Python 3.12 with uv.
- 2026-12-16 D5: Claude may create and hold testnet keys. The `.env` at the repo root (ANTHROPIC_API_KEY, PYTH_API_KEY, CHANNELS_API_KEY) must never be overwritten, printed or committed. `.env.example` lists the names.
- 2026-12-16 D6: hosting on Aiven (Runtime for long-running services, Aiven for PostgreSQL for the indexer). Not deployed yet.

## Explicitly OUT of scope (do not add)
ZK, T-bill / RWA collateral, cross-chain bridges, options AMM / pool that quotes by formula, decorative agents.

## Expiries
Judging happens after the deadline: series must keep expiring and settling **every day through end of January 2027** (short daily/weekly expiries, auto-listed). No hard-coded dates.

## Engineering rules
- Testnet only. **No simulation/mock mode in the product**: what can't be real is removed, not faked.
- Secrets (keys, API keys) only in `.env` files on this Mac, git-ignored. Never commit secrets. Never print them.
- Verify current versions of every tool/SDK before using them (Stellar CLI, soroban-sdk, @stellar/stellar-sdk, Smart Account Kit, OZ Relayer, oracle SDKs) from official docs — don't trust memory.
- Use the skills: `stellar/stellar-dev-skill` and `openzeppelin/openzeppelin-skills` (install via `npx skills add ...` if not present; read SKILL.md before trusting).
- Tests: unit tests for contracts (Rust), pricing (property tests: put-call parity, no-arbitrage bounds, Greeks sanity), integration tests on testnet. **Date tests**: run the full verification with the clock advanced (e.g. `faketime`) for **every day from today until one month after the deadline**, checking expiries, auto-listing and settlement still work.
- Commit small, meaningful commits. Push to `origin main` yourself once tests pass.
- Keep `docs/STATUS.md` updated (what's done, contract IDs, tx hashes, what's left) — it is the handoff between sessions.
- Ask the human (Wiliams) only for things you cannot do: funding accounts that need a faucet captcha, API keys, approvals.

## Repo layout (target, adjust if research says otherwise)
```
contracts/        Soroban (Rust): market (series, RFQ fill, collateral, spreads), oracle_guard, (policy if not covered by Smart Account Kit)
quoter/           reference market maker: pricing (GARCH, SVI, Greeks), RFQ server, hedge adapters
agent/            protection agent: NL -> policy, executor
keeper/           settlement bot
app/              Next.js front: trade, protect (agent), dashboard
docs/             STATUS.md, research.md, architecture.md
AGENTS.md, README.md
```

## Documentation & tooling access (use these, never guess)
Always ground Stellar facts in the official docs. Every docs page is available as raw markdown by appending `.md` to its URL.
- **Stellar Docs MCP** (no sign-in): `claude mcp add --transport http --scope user stellar-docs "https://developers.stellar.org/mcp"`
- **Raven MCP** (docs + live ecosystem data, OAuth sign-in by Wiliams): `claude mcp add --transport http stellar-raven "https://raven.stellar.org/mcp"` then `/mcp` → Authenticate
- **Stellar skills**: `/plugin marketplace add stellar/stellar-dev-skill` then `/plugin install stellar-dev@stellar-dev` (fallback: `npx skills add https://github.com/stellar/stellar-dev-skill`). Also `npx skills add openzeppelin/openzeppelin-skills`.
- **Docs index**: https://developers.stellar.org/llms.txt · build pages: https://developers.stellar.org/_llms/build.txt · data/RPC pages: https://developers.stellar.org/_llms/data.txt
- **Docs search API**: `curl "https://developers.stellar.org/.well-known/search?q=<query>"`
- CLI manual: https://developers.stellar.org/docs/tools/cli/stellar-cli.md · Stellar CLI for agents: https://developers.stellar.org/docs/tools/cli/agent-cli/index.md (incl. guides/delegate-spending.md, reference/authority-model.md)

### Must-read pages for this project
- Contracts: fundamentals/contract-development/{authorization,environment-concepts,rust-dialect}.md · storage/state-archival.md · build/guides/storage/choosing-the-right-storage.md + storage-strategies.md · build/guides/archival/* (TTL extension, restore)
- Examples: build/smart-contracts/example-contracts/{auth,atomic-swap,timelock,cross-contract-call,events,errors,upgradeable-contract,fuzzing,workspace,simple-account,complex-account,delegate-auth}.md
- Testing: build/guides/testing/{unit-tests,test-contract-auth,test-contract-events,integration-tests,fork-testing,fuzzing,mutation-testing,code-coverage,ledger-snapshot-testing}.md
- Tokens/USDC: docs/tokens/stellar-asset-contract.md · build/guides/tokens/stellar-asset-contract.md
- Events & indexing: build/guides/events/{publish,ingest,consume}.md · data/apis/rpc/api-reference/methods/{getEvents,getLedgerEntries,simulateTransaction}.md
- Fees: build/guides/fees/analyzing-smart-contract-cost.md · networks/resource-limits-fees.md · build/guides/transactions/fee-sponsorship.md
- Smart accounts: build/guides/contract-accounts/{smart-wallets,advanced-patterns,examples}.md · build/apps/guestbook/* (passkeys + Smart Account Kit + relayer tutorial) · https://docs.openzeppelin.com/stellar-contracts/accounts/smart-account · https://github.com/stellar/smart-account-kit · https://github.com/OpenZeppelin/stellar-contracts
- Relayer: docs/tools/openzeppelin-relayer.md · Stellar Channels (managed, testnet API key: https://channels.openzeppelin.com/testnet/gen, server-side only because of CORS) · status: https://status.channels.openzeppelin.com/
- Oracles: docs/data/oracles/oracle-providers.md · SEP-40: https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0040.md
- Testnet resets: build/guides/basics/automate-reset-data.md · networks/index.md · networks/software-versions.md

### Testnet oracle contracts (from docs, verify they are live and updating)
| Provider | Model | Testnet contract |
|---|---|---|
| Reflector — External CEXs & DEXs (use for XLM/BTC) | push, SEP-40 | CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63 |
| Reflector — Stellar Mainnet DEX (NOT independent of SDEX, don't count as separate source) | push, SEP-40 | CAVLP5DH2GJPZMVO7IJY4CVOD5MWEFTJFVPD2YY2FQXOQHRGHK4D6HLP |
| RedStone — multi-feed adapter (BTC, ETH, XLM, USDC…) | push (deviation 0.01–0.5%, heartbeat 12–24h) | CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3 |
| RedStone — BTC/USD feed | push | CA4ANRUJLWRNEY6JT46LP2O7YM2R7HJWYWWIQUPW3WQEYXTV7GHIPC3L |
| Chainlink Data Feeds proxy (select feed by 32-byte data_id) | push | CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4 |
| Pyth Pro (Lazer) verifier — signed updates fetched off-chain, verified on-chain (crate pyth-lazer-stellar-sdk; may need an access token) | pull | CAYFT5JE3UQTKT4Q6ZOZK4FXVYVT6RE3MFC7STA4UB6WAEGBT65MRU52 |
| Band | push | CBRV5ZEQSSCQ4FFO64OF46I3UASBVEJNE5C2MCFWVIXL4Z7DMD7PJJMF |
| DIA (BTC, USDC only — no XLM) | push | CAEDPEZDRCEJCF73ASC5JGNKCIJDV2QJQSW6DJ6B74MYALBNKCJ5IFP4 |
Docs: Reflector https://reflector.network/docs · RedStone https://docs.redstone.finance/docs/technical-reference/non-evm-chains/stellar/ · Chainlink https://docs.chain.link/data-feeds/stellar · Pyth https://docs.pyth.network/price-feeds/pro/integrate-as-consumer/stellar · Band https://github.com/bandprotocol/band-std-reference-contracts-soroban

## Known risks to design around (keep this list updated)
1. **Testnet reset**: SDF periodically resets testnet, wiping all contracts. Find the next scheduled reset date. If it falls before end of Jan 2027, we need a one-command redeploy + reseed script and must say so in the README.
2. **Sparse push oracles**: push feeds only update on deviation or heartbeat, so "price at expiry" may be minutes/hours old. The settlement TWAP must use each feed's own timestamps, reject stale values, and prefer a pull source (Pyth) for an exact-time price when available.
3. **Testnet feed liveness**: some testnet feeds may be stale or unmaintained. Measure the actual update frequency of each before relying on it.
4. **RPC event retention (~7 days)**: the dashboard and history can't rely on getEvents alone; we need our own small indexer that ingests and stores events.
5. **State archival**: positions and series live in persistent storage with a TTL. The keeper must extend TTLs; tests must cover expired-TTL restore.
6. **Agent authority**: the protection agent must act through a smart-account policy (spending limit + allow-list restricted to the Ombrelle market contract + expiry), never with a key that can move funds freely.
7. **Reset timing (checked 2026-12-16)**: no testnet reset left in 2026; 2027 dates not announced, but ≥2 weeks' notice is given. A January reset is possible, so the redeploy script is mandatory.
8. **Reflector history = 24 h, RedStone history = 10 entries**: settlement data disappears. Fixings must be recorded on-chain (permissionless `record_fixing`) in the window around expiry.
9. **Measured push-feed gaps**: Chainlink XLM up to 4.7 h and BTC up to 7.8 h (deviation-triggered). Staleness limits must be per source and per asset, not a single short value.
10. **SDK version split**: OZ `stellar-accounts` 0.8.0 (audited) pins soroban-sdk 28, and `pyth-lazer-stellar-sdk` 0.5 pins 26, while testnet and our contracts are on 30. The policy crate lives in its own workspace, and the Pyth verifier is called raw.
11. **OZ `spending_limit` policy only understands token `transfer`**, and the market's USDC pull is a separate auth context on the user's smart account. A custom policy is needed both for market-call limits and for USDC transfers restricted to `to == market`.
12. **Hedge venues**: only Noether is live on testnet (unaudited, uses its own test USDC). Zenex is mainnet-only and Stellars Finance is dormant.
13. **Channels relayer fee cap** per API key per 24 h (number unpublished): keep a self-funded fee-bump fallback.
14. **faketime does not work on SIP-protected `/bin/*` binaries on macOS**: run date tests through node/python.
15. **Uptime through Jan 2027**: keeper, quoter, agent and indexer need 24/7 hosting, not this Mac.
16. **Testnet rent spike (measured 2026-12-22)**: a 58 KB WASM upload cost 9.5k XLM (vs ~100 on 12-17), and extending a code entry costs ~350–1,500 XLM/day. New code gets 7 days of TTL, and `bump_instance` extends code to 60 days when under 30, so an in-place upgrade makes every fill pay ~80k XLM. Watch code TTLs (market/guard threshold ~2027-01-17, policies ~2026-12-30).
