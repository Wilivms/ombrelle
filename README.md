# Ombrelle: shade for your XLM

**The first options venue on Stellar.** European, cash-settled calls and puts on **XLM and BTC**, **fully collateralised** and **settled in USDC**, on Stellar testnet.

There is no vanilla options market on XLM anywhere, on Stellar or on Deribit. People paid in XLM can't hedge it or earn yield on it. Ombrelle fixes that:
- **RFQ with signed quotes:** market makers sign quotes off-chain. The contract checks the signature, expiry and nonce, then moves premium and collateral atomically.
- **Multi-maker RFQ:** every request fans out to all registered makers in parallel (1.5 s timeout). Each quote is verified locally against the maker's **on-chain** key, and the best price wins. Three makers compete live on testnet, and anyone can [become a maker](docs/MAKERS.md).
- **A reference maker** that always gives a price: GARCH + smile for XLM, SVI calibrated on Deribit for BTC. It hedges its delta on Noether perps.
- **A manipulation-resistant settlement price:** median of independent oracles (Reflector CEX, Chainlink, RedStone, and a Pyth signed update for BTC). It uses a TWAP window, deviation checks and an explicit fallback chain, all recorded on-chain.
- **A protection agent:** type *"protect half my XLM until March"*. Claude turns the sentence into a policy. An agent then buys and rolls puts for you, inside limits that **your smart account enforces on-chain**, never the LLM.
- **No XLM needed for fees:** passkey smart accounts (OpenZeppelin smart account, Smart Account Kit compatible), with transactions relayed gaslessly by OpenZeppelin Channels.

Hackathon: Stellar Hacks: Full Orbit, category **Wild** ("an options venue, with proper oracle guards").

## Architecture
```mermaid
flowchart LR
  subgraph User
    U[User passkey smart account<br/>OZ v0.8.0]
  end
  subgraph Offchain["Off-chain services (pm2)"]
    AG[Protection agent<br/>Claude Opus 5.5 + executor]
    AGG[RFQ aggregator<br/>fan-out · verify · best price]
    Q[Makers: Reference · Mistral · Sirocco<br/>GARCH / SVI / Black-76]
    K[Keeper<br/>list · fix · settle · claim · TTL]
    I[Indexer<br/>events → SQLite + JSON API]
  end
  subgraph Soroban["Stellar testnet (Soroban)"]
    M[market<br/>series · RFQ fill · collateral · claim]
    OG[oracle_guard<br/>fixings · median/TWAP · fallbacks]
    PA[MarketLimitsPolicy<br/>rule A]
    PB[TransferToPolicy<br/>rules B/C]
  end
  O[(Reflector · Chainlink · RedStone · Pyth)]
  N[Noether perps]
  D[(Deribit · CEX candles)]
  CH[OpenZeppelin Channels]

  U -- "installs limits once" --> PA & PB
  AG -- RFQ --> AGG
  AGG -- "parallel RFQ" --> Q
  Q -- signed quotes --> AGG
  AGG -- "best verified quote" --> AG
  AG -- "fill_rfq, signed by agent key" --> CH --> M
  M -. "__check_auth" .-> PA & PB
  Q -- delta hedge --> N
  D --> Q
  O --> OG
  K -- record_fixing / settle / claim --> OG & M
  M -- spot / settlement --> OG
  M & OG -- events --> I
```

Details:
- `docs/architecture.md`: contracts, flows, risks, trust assumptions.
- `docs/DECISIONS.md`: every choice made autonomously, with alternatives.
- `docs/api.md`: indexer, maker and agent HTTP APIs.
- `docs/MAKERS.md`: become a maker (quote format, signing, RFQ HTTP contract, vaults, risks), with a ~50-line example in `examples/maker-min/`.
- `docs/STATUS.md`: live status, IDs, tx hashes.

## What is live on testnet (verifiable)
| Contract | ID |
|---|---|
| market | [`CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P`](https://stellar.expert/explorer/testnet/contract/CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P) |
| oracle_guard | [`CBESKFPLBVPYJKEBOMU5WY6HWUY4ZKCEF4Z4T3JG237KCNIHS4K7XSJJ`](https://stellar.expert/explorer/testnet/contract/CBESKFPLBVPYJKEBOMU5WY6HWUY4ZKCEF4Z4T3JG237KCNIHS4K7XSJJ) |
| MarketLimitsPolicy (rule A) | [`CC2VQZMGPF5RTI7QET4TQZNB2PG4KIGLDFTIZAQBXVJVN63YGODQXOHY`](https://stellar.expert/explorer/testnet/contract/CC2VQZMGPF5RTI7QET4TQZNB2PG4KIGLDFTIZAQBXVJVN63YGODQXOHY) |
| TransferToPolicy (rules B/C) | [`CDKLWKK7PMSGQQLGODXVIW6WOPBTI7A5QZWACVTBSUYJ4KVJMXBC7RQK`](https://stellar.expert/explorer/testnet/contract/CDKLWKK7PMSGQQLGODXVIW6WOPBTI7A5QZWACVTBSUYJ4KVJMXBC7RQK) |
| makers (registered on-chain, own vaults) | Reference `GBXDBMMA…7XGA` · Mistral `GCXNGYEW…AHPC` · Sirocco `GASWUNBC…H226` · maker-min `GBPKSCWD…DKOF` (all operated by us, see `deployments/makers.json`) |
| demo user smart account | [`CCACJR3B67DZZAPRMCI6ZHH375QXUREQV2AHFR25PALXJ4RWF5XJHKYD`](https://stellar.expert/explorer/testnet/contract/CCACJR3B67DZZAPRMCI6ZHH375QXUREQV2AHFR25PALXJ4RWF5XJHKYD) |

Key transactions. The full list is in `docs/STATUS.md`; links go to `https://stellar.expert/explorer/testnet/tx/<hash>`.

| What | Tx |
|---|---|
| RFQ fill: user buys a 1000 XLM put 0.110 for 2 USDC | `4196295cf3437c07194b4e70c371b75b066dd410636b5a3f8802d10e27954125` |
| RFQ fill: call spread 0.115/0.125, locks only the max loss (10 USDC) | `077b14cf5c81b15cd3837903bad3e05a0572d751b2f1e6b3fb092f0767cb4671` |
| Settlement: median of Reflector TWAP, Chainlink and RedStone (rule `median`) | `01ffb57cc9a0e51fc974ca2d91d00081354fc1f27cfe5ad27515923c364168e2` |
| Claim: holder paid (K − S) × size; collateral returned to the writer | `622d8b51c3ff43f56a579ac0b9a18f4f96b47365a2d2103057cbf4d00f3fe940` |
| Model-priced fill: XLM put, GARCH vol 81 % | `5918f88ce4bd4a4343acc4c21691205c5bd3ab605d24a724a2c96fafb7991587` |
| Model-priced fill: BTC put, Deribit-SVI vol 72.6 % | `c881dccda07cde3c27002d7ac7afa23c2efd0a634cc5a9cd64a1d4635604d5dd` |
| Quoter delta hedge on Noether (XLM short) | `b13349b572015dac6ff1b492845147983af972ddb1502ba1c4cdfc6513c78f20` |
| Agent fill from a smart account, gasless via Channels | `2258375c93c8073deca148d1b5785969632813bb38275b94afbe2ddd53ba3436` |
| **Over-cap agent fill rejected on-chain by the policy** (FAILED tx) | `ccde8c279f5712399bbecd12b4acbeddd129f0eb55adb337cd8a7fc8403f0bff` |
| "protect half my XLM until March": the agent buys a 750 XLM put | `6b518c797601790da083f4e1c52deec398f9b73c909ebad25bade3d745de355e` |
| "sell a covered call every week…": the agent sells a 1000 XLM covered call | `e9f349af0f7c663024bb6569c4616586e0a13c59a45dcc920cd9a08b6c9468a9` |
| First daily expiry settled unattended: XLM (rule `median`) | `139bf49a8e3c85072a46c88e36db36ebbcca4a79e6c7e953d76c4dbab513c931` |
| First daily expiry settled unattended: BTC (rule `pyth_preferred`) | `a9b64790f3b32883682d9ee90db1e7fb0140df5f9947e83d80cf86400538ef60` |
| Multi-maker, direct: **Mistral** wins an XLM put (0.2671 vs Reference 0.2790, Sirocco 0.3085) | `ceb13d7aa4cb253aaa2aabb189c911aaa933229d0a71b92a00b0e9ac02e0b923` |
| Multi-maker, direct: **Sirocco** wins a BTC put (0.8229 vs Mistral 0.8274, Reference 0.8456) | `a7078234e90ae26de986f74dfa343609153f37b7ae2ed3b98d500aed4f089b35` |
| Multi-maker, agent: **Mistral** wins the XLM put roll | `9e5bb65a904df5585bea405004e66e6a90dd9597c2a7c03ec5f4dfc01697bf3e` |
| Multi-maker, agent: **Sirocco** wins a BTC put | `42f48a4791de8d5814743dfabf9841096ab8f89bbf3bd3447f92065de73ec2a4` |
| `examples/maker-min` (50-line maker) quote filled | `6d8203bba9f205cfb65d5d2df19a778cad792295199802bf22664c8ac0a525cf` |

The keeper lists new series every day (08:00 UTC expiries, about 5 days ahead) and settles every expiry. It keeps running through January 2027.

## How to run
**Prerequisites:**
- Rust and `stellar` CLI ≥ 30 (`wasm32v1-none` target)
- Node ≥ 24 (it runs `.ts` natively)
- [uv](https://docs.astral.sh/uv/) (it installs Python 3.12)
- `jq`, and `libfaketime` (only for the date tests)
- `pm2` (`npm i -g pm2`) for the services

```bash
git clone https://github.com/Wilivms/ombrelle && cd ombrelle
cp .env.example .env            # ANTHROPIC_API_KEY, PYTH_API_KEY, CHANNELS_API_KEY
npm install                     # TS workspaces: shared, scripts, keeper, indexer, agent
(cd quoter && uv sync)          # Python 3.12 quoter

# Tests
cargo test                                          # market + oracle_guard (63 tests)
(cd contracts/ombrelle_policy && cargo test)        # smart-account policies (13)
npm test                                            # RFQ aggregator, keeper, indexer, agent, scripts
(cd quoter && PYTHONPATH=src uv run pytest -q)      # pricing property tests (37)
scripts/date-test.sh                                # every suite, faked to each day until 2027-01-29

# Deploy (idempotent; also redeploys everything after a testnet reset)
stellar keys generate ombrelle-admin --network testnet --fund   # + ombrelle-mm, ombrelle-mm-signer, ombrelle-keeper, ombrelle-agent, ombrelle-hedge
scripts/deploy.sh               # also registers every maker in deployments/makers.json whose keys are here
# maker vaults: scripts/get-usdc.sh <maker> 8000, then maker_deposit (docs/MAKERS.md §4)

# Run the services
pm2 start ecosystem.config.cjs     # keeper :8781, indexer :8782, agent :8784, makers :8783 (reference) :8785 (Mistral) :8786 (Sirocco)
curl -s localhost:8782/stats       # dashboard numbers (test mode excluded)
curl -s localhost:8782/makers      # makers: on-chain key, vaults, fills
curl -s -X POST localhost:8784/intent -H 'content-type: application/json' \
     -d '{"sentence":"protect half my XLM until March"}'

# One-off flows
node scripts/rfq-fill.ts Put <series-id> buy 500   # multi-maker RFQ, best verified quote filled as a classic account
ONLY=mistral node scripts/rfq-fill.ts Put <id> buy 500   # ask a single maker
node scripts/policy-e2e.ts                         # smart account + rules + agent fill + rejection proofs
```

> **Testnet reset:** SDF may reset testnet with two weeks' notice. `scripts/deploy.sh` recreates every contract and re-applies the config. The keeper detects a reset (contracts gone), alerts, and resumes listing once `deployments/testnet.json` changes. `scripts/policy-e2e.ts` recreates the demo smart account and its rules.

## Trust assumptions (summary)
Full list in `docs/architecture.md` → *Trust assumptions*.
- **Admin (single testnet key) can:**
  - upgrade `market` and `oracle_guard`;
  - pause new fills (settlement and claims keep working while paused);
  - list TEST MODE series (flagged on-chain, excluded from every user-facing stat, never quoted);
  - register, rotate and remove market-maker keys. **Maker registration is admin-gated for now**, and all registered makers are operated by us. Roadmap: permissionless registration with a slashable bond;
  - change oracle sources and parameters.
- **Admin cannot:** move collateral, set a settlement price, or touch a maker's vault.
- **For mainnet:** a multisig behind a timelock longer than the listing horizon, a guardian-only pause, and the test-mode and upgrade entry points removed.
- **The agent's key** can only trade inside the limits the owner installed on the smart account. Those policy contracts are immutable and have no admin.
- **Keeper, indexer, makers and the RFQ aggregator** hold no privileged role. Settlement and claims are permissionless. The maker list (`deployments/makers.json`) only names endpoints: signatures are checked against the contract's keys.

## Repo layout
```
contracts/market, oracle_guard, common   Soroban (soroban-sdk 30)
contracts/ombrelle_policy                OZ smart-account policies (sdk 28 + stellar-accounts 0.8.0, own workspace)
quoter/      Python 3.12 market maker (one process per maker): pricing, RFQ server, Noether hedging
examples/maker-min/   a ~50-line TypeScript maker (fixed spread around the model mid at the oracle spot)
agent/       protection agent: Claude → policy, executor, HTTP API
keeper/      settlement bot          indexer/   event indexer + read API
shared/      TS chain helpers (quotes, smart-account auth, RFQ client + multi-maker aggregator, maker registry)
scripts/     deploy, e2e flows, date tests
docs/        STATUS, DECISIONS, architecture, api, research
```

## Roadmap
- Front-end (designed separately).
- Permissionless maker registration with a slashable USDC bond (today: admin-gated).
- Hosting on Aiven: Runtime for the services, PostgreSQL for the indexer.
- A Zenex hedge adapter once Zenex has a testnet.
- Early close of positions.
- Mainnet governance (timelock and multisig).
