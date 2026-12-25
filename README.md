# Ombrelle: shade for your XLM

[![tests](https://github.com/Wilivms/ombrelle/actions/workflows/tests.yml/badge.svg)](https://github.com/Wilivms/ombrelle/actions/workflows/tests.yml) [![live site](https://github.com/Wilivms/ombrelle/actions/workflows/live.yml/badge.svg)](https://github.com/Wilivms/ombrelle/actions/workflows/live.yml) · **[ombrelle.vercel.app](https://ombrelle.vercel.app)** · Stellar testnet · Stellar Hacks: Full Orbit, category **Wild**

**An options venue on Stellar where market makers compete to price every trade, and an agent can keep you covered from one sentence.**

[![Ombrelle](docs/img/home.jpg)](https://ombrelle.vercel.app)

## The idea in 2 minutes
**The problem.** If you hold XLM, a 20 % fall costs you 20 %. On bigger coins you would buy a put, which is insurance against a fall: you pay a small price today, and someone pays you if the market ends below a floor you chose. For XLM no listed market sells one. Deribit, the largest crypto options exchange, lists [none](https://www.deribit.com/api/v2/public/get_instruments?currency=XLM&kind=option).

**What Ombrelle does.** It sells that insurance on Stellar, and lets anyone be the insurer. A real example, [bought on 25 December](https://stellar.expert/explorer/testnet/tx/94f40b825243da826907d979b9b4c4d2b148c5be1c698b67f36b33ed69cdc11b) with XLM near 0.118:

> 1,000 XLM, floor at 0.110, until 29 December. Price: **0.88 USDC**.
> If XLM ends at 0.100, the contract pays **10 USDC**. If it ends above 0.110, the 0.88 is all it cost.

**How a trade works**
1. **Makers compete.** You ask for a price, and several market makers answer within 1.5 seconds with a signed quote. The best one wins.
2. **One signature settles it.** The contract checks the maker's signature, takes your payment, locks the maker's money and gives you the option, all in one transaction. Everything that could be owed is locked from the start, so nobody can fail to pay.
3. **Several oracles decide the final price.** At expiry the contract takes the median of independent sources and drops any that strays more than 1.5 %. If they still disagree, it waits instead of guessing; after 24 hours it uses one exchange feed and flags it. Anyone can trigger the settlement, and the payout is in USDC.

**Where the AI comes in.** Options are hard to use, so two agents turn a sentence into rules:
- *"Protect half my XLM until March"* buys and manages your protection.
- *"Sell XLM protection with 150 USDC"* opens your own market maker, which competes with ours.

The AI only writes the rules. You read them and sign them, and the chain enforces them: your own account refuses any agent trade that is too big, too dear, too late or of another kind ([a refused one, FAILED on purpose](https://stellar.expert/explorer/testnet/tx/ccde8c279f5712399bbecd12b4acbeddd129f0eb55adb337cd8a7fc8403f0bff); [what the limits don't cover](#trust-assumptions-summary)), and your maker can never lose more than you put in.

**What is real.** Every trade, price, settlement and limit is a transaction on Stellar testnet; nothing is simulated. We also say what isn't there yet: we run the makers that are live today, and there is no organic volume ([known limits](#known-limits)).

## Try it in 2 minutes
Nothing to install and nothing to pay: test money is given to you and network fees are paid for you.

1. **Get an account.** Open [ombrelle.vercel.app](https://ombrelle.vercel.app), press *Connect*, then *Create an account with a passkey* (Touch ID, Face ID or a security key). You receive 100 test USDC and 20 XLM.
2. **Buy protection.** Open *Trade* and press *Get quotes*. The makers answer side by side. Press *Buy for … USDC* within 30 seconds and sign.
3. **See it.** *Positions* opens with what your option is worth now and a link to the transaction.

You have now used the core of Ombrelle. The other features take about a minute each:

| Feature | Where | What to do | What you should see |
|---|---|---|---|
| **Sell before expiry** | *Positions* | Press *Sell it back before expiry*, then accept the best offer | Makers bid for your option, and you are paid at once |
| **AI protection agent** (passkey accounts) | *Protect* | Keep the sentence, press *Write the rule*, read the limits, sign | Its first trade within a minute or so. *Revoke* ends it |
| **Earn on your XLM** | *Trade* → *Earn* | Press *Get quotes*, then *Sell for … USDC* | You are paid now, and your XLM stays locked until expiry |
| **Bet on a rise** | *Trade* → *Bet up* | Press *Get quotes*, then *Buy for … USDC* | The most you can win and lose, before you sign |
| **Bitcoin** | *Trade* → *BTC* | Same as step 2 | A BTC put, settled in USDC |
| **Your own market maker** | *Maker* | Keep the sentence, press *Write the rules*, compare its prices with ours, then *Sign and start* (two signatures) | Your maker answers price requests. *Close and withdraw* gives your money back |
| **Oracle guard** | Home, *The last fixings* | Pick a past expiry | The price each oracle gave, and the one used |
| **Public ledger** | *Ledger* | Open any proof | Every trade, and what the makers earned |

**Good to know.** Earn locks your XLM, so try the agent first: it protects the XLM you hold. Your maker needs 250 USDC with its bond, so the site gives you 200 more test USDC, once per account and while the day's budget lasts. No passkey? Varial (the former Freighter), xBull, Albedo and Lobstr work too, set to testnet, for everything except the agent.

## Check it yourself
This checks every transaction, contract and service named in this README, with no key and no setup beyond Node 24:
```bash
git clone https://github.com/Wilivms/ombrelle && cd ombrelle && npm install && node scripts/verify.ts
```
To rebuild the contracts and compare them with the deployed ones: [`scripts/verify-build.sh`](scripts/verify-build.sh). To deploy your own copy and run a full cycle on a private network, without testnet: [`scripts/drill-local.sh`](scripts/drill-local.sh) (Docker).

| Criterion | Where to look |
|---|---|
| **Working product** (30) | [The live site](https://ombrelle.vercel.app) · [service status](https://merry-measured-bulldog.eur-1.aiven.app/api/status) · [every settlement and its oracle sources](https://merry-measured-bulldog.eur-1.aiven.app/api/indexer/settlements) · [proof on testnet](#proof-on-testnet) |
| **Innovation** (25) | [What is different here](#what-is-different-here) · [agent limits enforced on-chain](#the-agent-can-only-do-what-you-signed) · [oracle guard](#the-oracle-guard) · [Protocol 30 payouts](#built-on-bell-protocol-30-payouts-to-muxed-contract-addresses) |
| **Market fit** (25) | [Who it is for](#who-it-is-for) · [seven years of XLM replayed](docs/replay.md) · [measured XLM held by exchanges](docs/market-data.md) · [pricing against what really happened](docs/calibration.md) |
| **Code quality** (20) | [Tests](#tests) · [security review and fixes](SECURITY.md) · [architecture](docs/architecture.md) · [every decision and its alternatives](docs/DECISIONS.md) |

## Contents
[The idea](#the-idea-in-2-minutes) · [Try it](#try-it-in-2-minutes) · [Check it](#check-it-yourself) · [Who it is for](#who-it-is-for) · [Seven years replayed](#would-it-have-helped-seven-years-replayed) · [What is different here](#what-is-different-here) · [What is new](#built-on-what-stellar-shipped-in-2026) · [How it works](#how-it-works) · [Proof on testnet](#proof-on-testnet) · [Protocol 30](#built-on-bell-protocol-30-payouts-to-muxed-contract-addresses) · [How to run](#how-to-run) · [Tests](#tests) · [Trust assumptions](#trust-assumptions-summary) · [Known limits](#known-limits) · [Repo layout](#repo-layout) · [Roadmap](#roadmap)

## Who it is for
| Who | What they do here | What they get |
|---|---|---|
| **Someone holding or paid in XLM** | Buys a put | A floor price until a chosen date. The most they can lose on the option is its price, known before signing |
| **A long-term holder** | Sells a covered call | A premium in USDC today, in exchange for the gains above a chosen price |
| **Someone with a view on the price** | Buys a call spread | A gain if XLM rises, with a known maximum loss |
| **A market maker** | Joins by itself with a 100 USDC bond (plus working capital) and runs a small server that signs quotes ([guide](docs/MAKERS.md), [one-command example](examples/maker-min/maker.ts)) | Order flow, without sending a transaction per trade |
| **A custodian or exchange** | Buys puts per client, and is paid to one tagged address per client | Payouts that look like any client deposit |

On mainnet, accounts tagged as exchanges hold **4.03 B XLM, 11.31 % of the circulating supply** (a lower bound, [method](docs/market-data.md)).

## Would it have helped? Seven years replayed
We priced a 5-day put 10 % under the market on each of 2,754 days since 2019, with the live quoter's code and only the data known that day. The XLM prices are real; the premiums are our model's, since no XLM option traded then.

| Crash (put already running that day) | Hold XLM | With the put, premium included |
|---|---:|---:|
| 12 March 2020 | −27.2 % | **−11.8 %** |
| 19 May 2021 | −35.8 % | **−12.9 %** |
| 10 October 2025 | −14.1 % | **−10.5 %** |
| 9 December 2024, after a fast rise | −12.5 % | −12.6 % |

**It isn't free.** The put costs 1.4 % of the XLM covered per 5 days on average and gave back 39 % of that. So it is made for a period you worry about, not for ever; rolled for seven years, it would have eaten almost everything. Selling a 5 % covered call paid 2.4 % per 5 days for 2.5 % of gains given up: about the same return as holding, with half the swings. Every result, the worst cases and the method: [docs/replay.md](docs/replay.md).

**Why Protect buys one put to the date.** Over 70 days, fourteen rolled 5-day puts kept the first day's floor in 23 % of the falls beyond 10 %; one put to the date always keeps it, premium aside, and cost 13.7 % on average against 24.3 %. It is cover against a crash, not a way to earn: in those falls the median result was −24.0 % with the put against −26.2 % without, and the worst −46.4 % against −68.5 % ([replay](docs/replay.md#why-protect-buys-one-put-to-the-date-not-a-new-one-every-week)).

## What is different here
Options on XLM already exist on Stellar testnet, and we are not the first. This is how they compare, from their public READMEs on 25 December 2026:

| | [Lusty](https://github.com/utkurock/Lusty) | [Writ](https://github.com/caxtonacollins/writ) | [Kairos](https://github.com/Teolhyn/kairos) | **Ombrelle** |
|---|---|---|---|---|
| What a user can do | Sell covered calls and puts | Write, buy and trade calls and puts | Trade options and spreads, deposit in vaults | **Buy puts and spreads, sell covered calls, open a maker** |
| Where the price comes from | One quote engine | Asks posted by writers on an order book | On-chain order book, quote requests, vault auctions | **Several makers answer each request; the best signed price wins** |
| Who quotes today | The engine | Writers | One demo market maker | **Three makers with their own models and vaults (ours), plus any maker a visitor opens** |
| Settlement price | Reflector | Reflector, cross-checked by RedStone | Reflector | **Median of Reflector, Chainlink and RedStone, plus Pyth for BTC when it answers** |
| Automation | – | – | Vaults that sell options every round | **An agent with limits enforced by the user's account** |
| Underlyings | XLM, BTC | XLM | **XLM, BTC, ETH, SOL, XRP** | XLM, BTC |

Kairos covers more assets and has an order book, which we don't. What we add is competition between makers on each request, a settlement price that doesn't rest on one oracle, and two ways in for people who don't know options: a sentence to be protected, a sentence to become a maker. [Flint](https://github.com/moudybk1/flint) takes another road: options on tokenised assets, with no expiry.

## Built on what Stellar shipped in 2026
| New this year | What it does here |
|---|---|
| **Protocol 30, muxed contract addresses** ([CAP-84](https://stellar.org/blog/developers/bell-protocol-30-upgrade-guide), mainnet on 23 November) | A custodian's smart account receives each client's payout on its own `W…:id` address ([details](#built-on-bell-protocol-30-payouts-to-muxed-contract-addresses)) |
| **Chainlink on Stellar** ([14 October](https://stellar.org/blog/foundation-news)) and **RedStone** ([March](https://www.crowdfundinsider.com/2026/03/265236-redstone-launches-stellar-network-oracle-infrastructure/)) | Two of the independent sources behind every settlement price |
| **Smart accounts with policies** (OpenZeppelin 0.8.0, Smart Account Kit) | The agent's limits live in the user's account, not in our server |

The oracle guard answers a real event: early in 2026, [a $10M exploit on Stellar](https://regional-front.cointelegraph.com/news/redstone-launches-stellar-price-oracles-defi-infrastructure) showed what a weak price feed can cost.

## How it works
```mermaid
flowchart LR
  subgraph User
    F[Site on Vercel]
    U[Passkey smart account<br/>or classic wallet]
  end
  subgraph Offchain["Services on Aiven"]
    GW[Gateway<br/>RFQ fan-out, checks, pays fees]
    AG[Protection agent<br/>LLM writes the policy, code trades]
    Q[Makers: Reference, Mistral, Sirocco]
    K[Keeper<br/>lists, records prices, settles]
    I[(Indexer<br/>PostgreSQL)]
  end
  subgraph Soroban["Stellar testnet"]
    M[market<br/>signed quotes, collateral, option tokens]
    OG[oracle_guard<br/>settlement price]
    PA[market_limits + transfer_to<br/>limits on the agent]
  end
  O[(Reflector · Chainlink<br/>RedStone · Pyth)]
  N[Noether perps]

  F --> GW
  GW -- request --> Q -- signed quotes --> GW
  F -- one signature --> U --> M
  U -- installs limits --> PA
  AG -- trades --> M
  M -. checked by .-> PA
  O --> OG --> M
  K --> OG & M
  Q -- hedge --> N
  M & OG -- events --> I --> F
```

### A trade
1. The site asks for a price. The gateway sends the request to every maker at once and waits at most 1.5 s ([`shared/src/rfq.ts`](shared/src/rfq.ts)). Makers that registered themselves on-chain (`join_as_maker`) are found from the chain's events and asked too, under strict rules for their URL ([`shared/src/openmakers.ts`](shared/src/openmakers.ts)).
2. Each maker signs its quote off-chain (ed25519): option, side, size, price, expiry, nonce. The gateway checks each signature against the key the **contract** holds for that maker, then ranks the quotes.
3. You sign once. [`fill_rfq`](contracts/market/src/lib.rs) checks the maker's signature, the deadline and the nonce, then moves premium and collateral and mints the option, all in one transaction. A quote can be filled once.

### Collateral
Everything is fully collateralised, so there are no margin calls and no liquidations. A put locks strike × size in USDC, a covered call locks the XLM, a spread locks exactly its maximum loss. Collateral rounds up and payouts round down ([`payoff.rs`](contracts/market/src/payoff.rs), property-tested).

### Options are tokens
Each option is a pair of SEP-41 tokens: LONG (the right to the payout) and SHORT (the obligation, backed by the locked collateral). They can be sent to any wallet or contract. Before expiry you can sell LONG back to the makers, buy SHORT back, or return a pair for its collateral. After settlement, each one is redeemed for its share.

### The oracle guard
[`oracle_guard`](contracts/oracle_guard/src/aggregate.rs) turns several feeds into one settlement price, and records every source it used or rejected:
- **XLM:** median of the Reflector exchange feed (30-minute average), Chainlink and RedStone.
- **How old a price can be:** Reflector's average is taken at the expiry. Chainlink and RedStone publish only when the price moves enough, so their last value can be older: up to 1 h 53 in the settlements so far, 8 hours at most in the contract. The settlement price has never been more than 0.8 % from Reflector's average, and the home page shows the age of every source.
- **BTC:** a Pyth price signed for the exact expiry time, if there is one and at least one other source confirms it within 1.5 %. Otherwise the same median. Pyth priced every BTC settlement from 17 to 23 December 2026; it has refused our free key since the 24th (its trial lasts 7 days), so BTC now settles on the median.
- **If sources disagree:** drop the outlier, then widen the window, then delay. After 24 hours, the Reflector exchange average alone, flagged as degraded. The Stellar DEX feed is never used, because it is the easiest to move.
- **Anyone can settle.** Prices are recorded on-chain around expiry, so settlement doesn't depend on our servers or on a feed's short history.

### The agent can only do what you signed
The LLM (Claude Opus 5.5) turns a sentence into a structured policy. Code validates it, and you sign the limits as rules on your own smart account. From then on the agent trades with its own key, and [`market_limits`](contracts/ombrelle_policy/market_limits) and [`transfer_to`](contracts/ombrelle_policy/transfer_to) refuse anything outside those limits: another kind of trade, a bigger size, a bigger budget, a later date, or a payment to anyone but the market. A prompt can't change that. We tried: [this over-the-limit trade](https://stellar.expert/explorer/testnet/tx/ccde8c279f5712399bbecd12b4acbeddd129f0eb55adb337cd8a7fc8403f0bff) was rejected on-chain (a FAILED transaction, on purpose).

### Pricing
- **BTC:** a volatility smile (SVI) fitted to live Deribit prices.
- **XLM:** no listed option to fit, so a GARCH(1,1) volatility forecast with a parametric smile.
- **The reference maker** hedges its delta on Noether perps, widens its prices with its inventory, and is there so nobody has to wait for someone to post an offer.
- **Are the prices fair?** [docs/calibration.md](docs/calibration.md) compares what buyers were charged with what the market then did, trade by trade, and says what a few days of data can't show.

### Fees and accounts
Passkey accounts are OpenZeppelin smart accounts created with Smart Account Kit; OpenZeppelin Channels relays their transactions. Classic wallets sign a zero-fee transaction that the gateway wraps in a fee-bump. When testnet rent spiked on 22 December 2026, one trade went from 0.4 to about 590 XLM of network fee: the gateway paid it, and users still saw 0.

## Built during the hackathon
Everything in this repository was written for Stellar Hacks: Full Orbit. The first commit is from 16 December 2026, two days after submissions opened, and no code comes from an earlier project. AI coding agents wrote much of it; the history shows each step. Third-party code comes in as declared dependencies: OpenZeppelin contracts, Smart Account Kit, Stellar Wallets Kit, the Stellar SDKs.

**Nothing in the product is mocked.** Trades, oracle prices, settlements, agent limits and hedges are real testnet transactions. Two things in the repository exist only for testing, and are named so: `contracts/local_oracles`, used on a private network where the real oracles don't exist, and TEST series, short expiries that are flagged on-chain and left out of every statistic.

## Proof on testnet
Every row below is checked by `node scripts/verify.ts`. More hashes are in [docs/STATUS.md](docs/STATUS.md).

| Contract | ID |
|---|---|
| market | [`CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P`](https://stellar.expert/explorer/testnet/contract/CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P) |
| oracle_guard | [`CBESKFPLBVPYJKEBOMU5WY6HWUY4ZKCEF4Z4T3JG237KCNIHS4K7XSJJ`](https://stellar.expert/explorer/testnet/contract/CBESKFPLBVPYJKEBOMU5WY6HWUY4ZKCEF4Z4T3JG237KCNIHS4K7XSJJ) |
| MarketLimitsPolicy (rule A) | [`CC2VQZMGPF5RTI7QET4TQZNB2PG4KIGLDFTIZAQBXVJVN63YGODQXOHY`](https://stellar.expert/explorer/testnet/contract/CC2VQZMGPF5RTI7QET4TQZNB2PG4KIGLDFTIZAQBXVJVN63YGODQXOHY) |
| TransferToPolicy (rules B/C) | [`CDKLWKK7PMSGQQLGODXVIW6WOPBTI7A5QZWACVTBSUYJ4KVJMXBC7RQK`](https://stellar.expert/explorer/testnet/contract/CDKLWKK7PMSGQQLGODXVIW6WOPBTI7A5QZWACVTBSUYJ4KVJMXBC7RQK) |
| makers (registered on-chain, own vaults) | Reference `GBXDBMMA…7XGA` · Mistral `GCXNGYEW…AHPC` · Sirocco `GASWUNBC…H226` · maker-min `GBPKSCWD…DKOF` (all operated by us, see `deployments/makers.json`) · self-registered: maker-min `GANRSEU6…7QF5` (ours, hosted on Aiven, joined [`cc99ecb7…`](https://stellar.expert/explorer/testnet/tx/cc99ecb74f773c890f587990db335bb0c7222e0fbbcc452de656dbfbe6701dbb)) |
| custodian demo smart account (CAP-84) | [`CCV2UGVIFVAYLK6HC2LELLREZGLMMOVCVSXWB267HY5BBACW6ORDJVH3`](https://stellar.expert/explorer/testnet/contract/CCV2UGVIFVAYLK6HC2LELLREZGLMMOVCVSXWB267HY5BBACW6ORDJVH3) |
| demo user smart account | [`CCACJR3B67DZZAPRMCI6ZHH375QXUREQV2AHFR25PALXJ4RWF5XJHKYD`](https://stellar.expert/explorer/testnet/contract/CCACJR3B67DZZAPRMCI6ZHH375QXUREQV2AHFR25PALXJ4RWF5XJHKYD) |

**The ones to open first**

| What | Transaction |
|---|---|
| Passkey account buys a 1,000 XLM put at 0.105 on the site, no fee | [`92668bf5…`](https://stellar.expert/explorer/testnet/tx/92668bf532ff69c1a4a71dbb4c8b4e173448383086933d0aa19257b4a9e70745) |
| The same put sold back to a maker 30 seconds later, before expiry | [`fbbfc7c0…`](https://stellar.expert/explorer/testnet/tx/fbbfc7c0101ab79dee59deff155ca404ebc9039a2d5669df7bd25d3a08995d92) |
| **A floor to the exact date**: "protect 300 XLM until January 20". Nothing expired that day, so the agent listed the put (strike 0.100, 20 Jan 2027 08:00 UTC) while answering | [`0bae323c…`](https://stellar.expert/explorer/testnet/tx/0bae323c4e00f2b9cbb8b5d0883f072314940ebfa57b63a6855821fe4ff4e619) |
| …three makers quoted it, the owner signed the limits, and the agent bought it: 1.46 USDC paid once (Mistral won) | [`cd1c5f25…`](https://stellar.expert/explorer/testnet/tx/cd1c5f258b395e9afaa3eda6d999bd66d961b5df27f86785b33626662e983ea3) |
| **Over-cap agent fill rejected on-chain by the policy** (FAILED tx) | [`ccde8c27…`](https://stellar.expert/explorer/testnet/tx/ccde8c279f5712399bbecd12b4acbeddd129f0eb55adb337cd8a7fc8403f0bff) |
| Settlement: median of Reflector TWAP, Chainlink and RedStone (rule `median`) | [`01ffb57c…`](https://stellar.expert/explorer/testnet/tx/01ffb57cc9a0e51fc974ca2d91d00081354fc1f27cfe5ad27515923c364168e2) |
| Claim: holder paid (K − S) × size; collateral returned to the writer | [`622d8b51…`](https://stellar.expert/explorer/testnet/tx/622d8b51c3ff43f56a579ac0b9a18f4f96b47365a2d2103057cbf4d00f3fe940) |
| The same maker wins a request on the live site: 1,000 XLM put for 1.51 USDC | [`7f443c83…`](https://stellar.expert/explorer/testnet/tx/7f443c8327b45cc88d77c0d9611d2518ccec0432b3f8b6b7d4e2b3509ce9e2df) |

<details>
<summary><b>All the others, by subject</b>: trades from the site, competing makers, settlement, the agent, open makers, option tokens</summary>

**From the live site (22 December 2026)**

| What | Transaction |
|---|---|
| Passkey account buys a 1,000 XLM put at 0.105 on the site, no fee | [`92668bf5…`](https://stellar.expert/explorer/testnet/tx/92668bf532ff69c1a4a71dbb4c8b4e173448383086933d0aa19257b4a9e70745) |
| The same put sold back to a maker 30 seconds later, before expiry | [`fbbfc7c0…`](https://stellar.expert/explorer/testnet/tx/fbbfc7c0101ab79dee59deff155ca404ebc9039a2d5669df7bd25d3a08995d92) |
| Agent's first trade for that account, seconds after its owner signed the limits | [`16149865…`](https://stellar.expert/explorer/testnet/tx/16149865560d646043a3a7d1a985e99db22b0154243d23dc322aea12a6fd4ab4) |
| Varial (ex-Freighter) extension buys a put, 0 XLM of fee in the wallet | [`0eb368ca…`](https://stellar.expert/explorer/testnet/tx/0eb368cab54ca5a303a343b7debf1a5b0fad8a46fe1add0e348a8b8c6ab4cb08) |
| Varial sells it back | [`60976a9c…`](https://stellar.expert/explorer/testnet/tx/60976a9c96885cf2119c701b167df8ff62004467bda85c2bff40b5b45dc46ce4) |
| Covered call sold from the site | [`f4580f0d…`](https://stellar.expert/explorer/testnet/tx/f4580f0d99149768aa6d223f938916a419ceedccfed9b31d9f9eec55725d3ac0) |
| Call spread bought from the site | [`72b987a2…`](https://stellar.expert/explorer/testnet/tx/72b987a2fd8e75bfcd745ba1e088b996870586db771e90a4b3f9375c11ed47a4) |

**Trading: signed quotes and competing makers**

| What | Transaction |
|---|---|
| RFQ fill: user buys a 1000 XLM put 0.110 for 2 USDC | [`4196295c…`](https://stellar.expert/explorer/testnet/tx/4196295cf3437c07194b4e70c371b75b066dd410636b5a3f8802d10e27954125) |
| RFQ fill: call spread 0.115/0.125, locks only the max loss (10 USDC) | [`077b14cf…`](https://stellar.expert/explorer/testnet/tx/077b14cf5c81b15cd3837903bad3e05a0572d751b2f1e6b3fb092f0767cb4671) |
| Model-priced fill: XLM put, GARCH vol 81 % | [`5918f88c…`](https://stellar.expert/explorer/testnet/tx/5918f88ce4bd4a4343acc4c21691205c5bd3ab605d24a724a2c96fafb7991587) |
| Model-priced fill: BTC put, Deribit-SVI vol 72.6 % | [`c881dccd…`](https://stellar.expert/explorer/testnet/tx/c881dccda07cde3c27002d7ac7afa23c2efd0a634cc5a9cd64a1d4635604d5dd) |
| Multi-maker, direct: **Mistral** wins an XLM put (0.2671 vs Reference 0.2790, Sirocco 0.3085) | [`ceb13d7a…`](https://stellar.expert/explorer/testnet/tx/ceb13d7aa4cb253aaa2aabb189c911aaa933229d0a71b92a00b0e9ac02e0b923) |
| Multi-maker, direct: **Sirocco** wins a BTC put (0.8229 vs Mistral 0.8274, Reference 0.8456) | [`a7078234…`](https://stellar.expert/explorer/testnet/tx/a7078234e90ae26de986f74dfa343609153f37b7ae2ed3b98d500aed4f089b35) |
| `examples/maker-min` (50-line maker) quote filled | [`6d8203bb…`](https://stellar.expert/explorer/testnet/tx/6d8203bba9f205cfb65d5d2df19a778cad792295199802bf22664c8ac0a525cf) |
| Quoter delta hedge on Noether (XLM short) | [`b13349b5…`](https://stellar.expert/explorer/testnet/tx/b13349b572015dac6ff1b492845147983af972ddb1502ba1c4cdfc6513c78f20) |

**Settlement**

| What | Transaction |
|---|---|
| Settlement: median of Reflector TWAP, Chainlink and RedStone (rule `median`) | [`01ffb57c…`](https://stellar.expert/explorer/testnet/tx/01ffb57cc9a0e51fc974ca2d91d00081354fc1f27cfe5ad27515923c364168e2) |
| Claim: holder paid (K − S) × size; collateral returned to the writer | [`622d8b51…`](https://stellar.expert/explorer/testnet/tx/622d8b51c3ff43f56a579ac0b9a18f4f96b47365a2d2103057cbf4d00f3fe940) |
| First daily expiry settled unattended: XLM (rule `median`) | [`139bf49a…`](https://stellar.expert/explorer/testnet/tx/139bf49a8e3c85072a46c88e36db36ebbcca4a79e6c7e953d76c4dbab513c931) |
| First daily expiry settled unattended: BTC (rule `pyth_preferred`) | [`a9b64790…`](https://stellar.expert/explorer/testnet/tx/a9b64790f3b32883682d9ee90db1e7fb0140df5f9947e83d80cf86400538ef60) |
| 25 December, one BTC put from purchase to payout, without Pyth. Bought: 0.001 BTC, strike 52,000 | [`6b59cc1f…`](https://stellar.expert/explorer/testnet/tx/6b59cc1f0d2217bbfba8456e1ca338c03bb4aa7529fc90115e5347bca04a1261) |
| Settled unattended 4 min 29 s after expiry: BTC = 50,064.87 (rule `median`, 3 sources) | [`bda09a3e…`](https://stellar.expert/explorer/testnet/tx/bda09a3ebcd104c514e8e33d83f461725de5de05e184e9b1797115abec3a5437) |
| Holder paid 1.9351334 USDC = (52,000 − 50,064.8666) × 0.001 | [`e50c8487…`](https://stellar.expert/explorer/testnet/tx/e50c8487da9bea346077686ca520c7e9e6343f51cebbf23d46ca7645f045d3f0) |

Since then the keeper has settled, unattended, every expiry that had an open position; the others need no price. Two were late: XLM on 18 December by 38 minutes, and BTC on 24 December by two hours, because a refusal from Pyth blocked it. That cause is fixed ([E22](docs/DECISIONS.md)). [Full list with each oracle's price](https://merry-measured-bulldog.eur-1.aiven.app/api/indexer/settlements).

**The protection agent**

| What | Transaction |
|---|---|
| Agent fill from a smart account, gasless via Channels | [`2258375c…`](https://stellar.expert/explorer/testnet/tx/2258375c93c8073deca148d1b5785969632813bb38275b94afbe2ddd53ba3436) |
| **Over-cap agent fill rejected on-chain by the policy** (FAILED tx) | [`ccde8c27…`](https://stellar.expert/explorer/testnet/tx/ccde8c279f5712399bbecd12b4acbeddd129f0eb55adb337cd8a7fc8403f0bff) |
| "protect half my XLM until March" (old rolling agent, before 2026-12-23): the agent buys a 750 XLM put | [`6b518c79…`](https://stellar.expert/explorer/testnet/tx/6b518c797601790da083f4e1c52deec398f9b73c909ebad25bade3d745de355e) |
| **Fixed floor**: "protect half my XLM until March" is one put, 1250 XLM, strike 0.100 USD, to 26 Feb 2027, 12.85 USDC paid once (Mistral won among 3 quotes) | [`792903d8…`](https://stellar.expert/explorer/testnet/tx/792903d8528ec7ea47cd20835c538b3df74e13bccc31b93194400b543cd0defe) |
| **A floor to the exact date**: "protect 300 XLM until January 20". Nothing expired that day, so the agent listed the put (strike 0.100, 20 Jan 2027 08:00 UTC) while answering | [`0bae323c…`](https://stellar.expert/explorer/testnet/tx/0bae323c4e00f2b9cbb8b5d0883f072314940ebfa57b63a6855821fe4ff4e619) |
| …three makers quoted it, the owner signed the limits, and the agent bought it: 1.46 USDC paid once (Mistral won) | [`cd1c5f25…`](https://stellar.expert/explorer/testnet/tx/cd1c5f258b395e9afaa3eda6d999bd66d961b5df27f86785b33626662e983ea3) |
| "protect 0.002 BTC I hold on an exchange until March": the agent listed the put at the exact strike, 44,500, on the last listed day (26 Feb 2027) | [`50631822…`](https://stellar.expert/explorer/testnet/tx/50631822c19707ebbcc354e2a83e5e67865e7f3808d96b18313af9b3902eb2cf) |
| …and bought it for 5.84 USDC paid once (Sirocco won among 3 quotes) | [`d26f4014…`](https://stellar.expert/explorer/testnet/tx/d26f401415b667cd9ca43440c78154b5ccbd448362b75509f2712912f4f44aff) |
| An option the keeper didn't list, bought at 01:41 UTC on 24 December (BTC put 47,500 for 08:00) | [`44d6bb99…`](https://stellar.expert/explorer/testnet/tx/44d6bb999445d70118641f97c074be1ecfc69d56bd878a146659f5316ea07b35) |
| …settled by the keeper at 10:00 UTC at 47,775 (median of 3 sources): out of the money, so it paid 0 | [`91112b94…`](https://stellar.expert/explorer/testnet/tx/91112b943dfc9688d22fc047e0f456e5aaf45a4ea1f907cb6e5db660887c21da) |
| …and the 95 USDC of collateral went back to the maker | [`deccda8e…`](https://stellar.expert/explorer/testnet/tx/deccda8eefec9518cf00b3e2725109a3ed266063b98e5d9f810206bd4ea0bfaf) |
| Market horizon raised to 70 days for the long expiries (`set_config`, no WASM change) | [`4f366020…`](https://stellar.expert/explorer/testnet/tx/4f366020a01e312b1e0033e0e397ae2d4e3bec07abacd4d9e985231b6b1fabb8) |
| "sell a covered call every week…": the agent sells a 1000 XLM covered call | [`e9f349af…`](https://stellar.expert/explorer/testnet/tx/e9f349af0f7c663024bb6569c4616586e0a13c59a45dcc920cd9a08b6c9468a9) |
| Multi-maker, agent (old rolling agent): **Mistral** wins the XLM put roll | [`9e5bb65a…`](https://stellar.expert/explorer/testnet/tx/9e5bb65a904df5585bea405004e66e6a90dd9597c2a7c03ec5f4dfc01697bf3e) |
| Multi-maker, agent: **Sirocco** wins a BTC put | [`42f48a47…`](https://stellar.expert/explorer/testnet/tx/42f48a4791de8d5814743dfabf9841096ab8f89bbf3bd3447f92065de73ec2a4) |

**A maker of your own, from one sentence (24 December 2026)**

A new passkey account wrote "Sell XLM protection, carefully, with 200 USDC" and ran its own maker: **its vault and its rules, on our program** ([API](docs/api.md#a-maker-of-your-own-apihosted), DECISIONS E24). This account is our test, so our stats leave it out. Do it yourself on the [Maker page](https://ombrelle.vercel.app/#maker), or repeat it with `node scripts/hosted-maker-check.ts`.

| What | Transaction |
|---|---|
| Deposit 300 USDC (100 for the bond) | [`b7086da4…`](https://stellar.expert/explorer/testnet/tx/b7086da4e373778b96b4f467f9676f02934c3b89f41b0261df2f9cb28360c253) |
| Join, which puts the rules in force | [`8e5b2f33…`](https://stellar.expert/explorer/testnet/tx/8e5b2f331e1cf3b31378025f6f6768d548be3b18320cd193b9e47b3f0f652e65) |
| New rules, signed again by the owner | [`454337b1…`](https://stellar.expert/explorer/testnet/tx/454337b1623c846989ce3719db9bba354c99a47f285c1353c49c12dafc4365c5) |
| Its quote wins against four other makers and is filled: 100 XLM puts, strike 0.115 | [`f2878845…`](https://stellar.expert/explorer/testnet/tx/f28788450653c28bc5137a81a4d39f9ddeaa1ab6f6a2b3e49fb61915e264b1e4) |
| Pause | [`1b33ebc0…`](https://stellar.expert/explorer/testnet/tx/1b33ebc0a2e051f25f508ddefa9e3705885a5f13e8bb43af08dd8f39a91463f2) |
| Leave | [`c6939cde…`](https://stellar.expert/explorer/testnet/tx/c6939cde7d3d63dc8a6e0aa7324262624f68d196b4c1599b7e8667379baf695d) |
| Withdraw everything not locked behind the option sold | [`d2f78aaf…`](https://stellar.expert/explorer/testnet/tx/d2f78aaf9b39855129309d7257a4637e0a400d944eb9a4bd5d3fed5ea6d7602a) |

**Open maker registration (23 December 2026)**

Anyone can join as a maker with a 100 USDC bond. The first self-registered maker is ours: `examples/maker-min`, first run from our Mac behind a temporary tunnel, now hosted on Aiven (`ombrelle-mm-open`) and quoting through 2027-02-28 ([MAKERS.md](docs/MAKERS.md#6-the-makers-we-run-testnet)).

| What | Transaction |
|---|---|
| Market upgraded in place to the open-maker code (WASM `f2870de6…`, built by x86_64 CI); state compared before and after | [`3d920f0d…`](https://stellar.expert/explorer/testnet/tx/3d920f0d6bb096386360c72023da1a2af8060130f19a9817a42d9e987b41e37e) |
| New market code kept alive until 15 March 2027 (45 XLM) | [`2580cfd6…`](https://stellar.expert/explorer/testnet/tx/2580cfd60377039315400317c5210305d5f781d912cbcef5a9dce280ab4cec9d) |
| Oracle guard upgraded to its reproducible Linux build (`a59b2214…`) | [`3c383f4b…`](https://stellar.expert/explorer/testnet/tx/3c383f4b0c5e16cd15efcb3f0db7b9212553694baaab3e813ab9465d7ddb5a02) |
| Guard code kept alive until 15 March 2027 | [`460b2d15…`](https://stellar.expert/explorer/testnet/tx/460b2d1547b94e22523e3cc6f627ca1af6fff74c537af7ba2743b487712a8d6b) |
| 25 December: oracle guard upgraded to the late settlement rule (`d1849201…`, built by x86_64 CI); state compared before and after | [`d03296a5…`](https://stellar.expert/explorer/testnet/tx/d03296a5ffa8e0d21cd1c8f8192fa102df3c7d90a56670f5be8fd3009b3321dd) |
| That code kept alive until 15 March 2027 (25.65 XLM) | [`b9cf0009…`](https://stellar.expert/explorer/testnet/tx/b9cf00097510d9c5db41f055c88b3e6dd29e1e968fb195755b937d2e525e7150) |
| `join_as_maker`: 100 USDC moved from the maker's vault into a bond, RFQ URL stored on-chain | [`e0cac81b…`](https://stellar.expert/explorer/testnet/tx/e0cac81b248d3934ac3b24d18224f7247129d6e8acaa290e471a9525736b5781) |
| Found by the indexer, quoted through the public gateway, beats our three makers on a small put (0.00091 USDC vs 0.0020 / 0.0022 / 0.0028) and is filled | [`f3a80a3f…`](https://stellar.expert/explorer/testnet/tx/f3a80a3f71d899a99d94298f1b1bcda8f50d86c819a27e8a19c958d63b133a31) |
| The same maker wins a request on the live site: 1,000 XLM put for 1.51 USDC | [`7f443c83…`](https://stellar.expert/explorer/testnet/tx/7f443c8327b45cc88d77c0d9611d2518ccec0432b3f8b6b7d4e2b3509ce9e2df) |
| `leave_as_maker`: the bond goes back to the vault; its open positions still settle | [`82385a8f…`](https://stellar.expert/explorer/testnet/tx/82385a8fbee50eadd801f7e06fcf416adfe10239cdf8383ef83d58ebfff71f17) |

**Option tokens, muxed payouts and contract lifetime**

| What | Transaction |
|---|---|
| **Option tokens**: a buy mints LONG to the buyer, SHORT to the maker (`oXLM-P-0.1127-22DEC26-L/S`, SEP-41) | [`276ba516…`](https://stellar.expert/explorer/testnet/tx/276ba5160dfe4615fd85e4983f84214894afb5f3ffc566bd8b365ac18a2dcb91) |
| LONG sent to another wallet with a plain SEP-41 `transfer` | [`2dd81fda…`](https://stellar.expert/explorer/testnet/tx/2dd81fda5308024e264bff17bf8dedae2e34fddb2384cd56bd48295486f592ca) |
| Early exit: LONG sold back to a maker by RFQ (`sell_long`) | [`72582043…`](https://stellar.expert/explorer/testnet/tx/725820436a919e167c40fc6029995df92e98970ed76286df9516faf7b7d03d80) |
| After expiry: LONG redeemed to a muxed address (`redeem_long`) | [`787c2695…`](https://stellar.expert/explorer/testnet/tx/787c2695370dacd52db5084ae385ef8502623d2f157ea159a44dd66086b4a9a1) |
| **`claim_to` to `W…:1`**: custodian client 1 paid, SAC event `to_muxed_id: 1` | [`67ad8795…`](https://stellar.expert/explorer/testnet/tx/67ad879534de0d580721564fe131c245ce489eb18b7784b9756a06b958853193) |
| Market upgraded in place with `claim_to` (CAP-84 muxed payouts) | [`cf88ca78…`](https://stellar.expert/explorer/testnet/tx/cf88ca7838dbf286eef3d64b06321355ab7ca2de7e8f02517c4c010266c95f7d) |
| Market + guard upgraded in place: option tokens, no call pays a code/instance TTL bump | [`3a812c05…`](https://stellar.expert/explorer/testnet/tx/3a812c054552ae027b3fc6dccbd6f88ec7ab18706a3467269dcdc49fe93d92f0) |
| Keeper `ExtendFootprintTTL` step on the market code (fee-bumped, rent paid by the keeper) | [`956c3662…`](https://stellar.expert/explorer/testnet/tx/956c366276aa4792e749548b7e2d88996a6f210db5b067a59eb95b4166f2f936) |

</details>

Options are listed for the next five days, the next four Fridays and the last Friday of each month, all at 08:00 UTC, up to 26 February 2027 (computed from the clock, never written as dates; [DECISIONS E19](docs/DECISIONS.md)). For any other end date up to then, the agent lists the put for that day when someone asks, within daily caps ([E21](docs/DECISIONS.md)). The services are meant to run through 28 February 2027: their testnet XLM is topped up automatically, and `/api/status` shows how long each contract stays alive ([DECISIONS E12, E17](docs/DECISIONS.md)). Contract code and instances are paid until 15 March 2027.

## Built on Bell (Protocol 30): payouts to muxed contract addresses
Custodial smart accounts receive each client's payout like a normal client deposit (`W…:id`), with no Ombrelle-specific code.

- **How it works:**
  - `claim_to(position, to)` takes a CAP-84 `MuxedAddress`: the owner's own `C…` (or `G…`) plus a u64 client id, written `W…` (or `M…`).
  - It pays through the USDC SAC `transfer`, so the standard SAC event carries `to_muxed_id`. That is the same signal an exchange already uses to credit a tagged deposit.
- **Limits:**
  - Only the position's owner can call it, and only to its own address (`InvalidPayoutAddress` otherwise).
  - Nothing muxed is stored.
  - `claim` is unchanged.
- **Indexer:** it exposes the per-client statement at `GET /custodians/:address/payouts`.

Demo on testnet: the "Ombrelle Custodian demo" smart account is operated by us. It bought 100 XLM puts for client ids 1, 2 and 3 through the normal RFQ, each with its own floor (102 / 100 / 98 % of spot). After settlement it claimed each payout to `W…:id`:

| Step | Tx |
|---|---|
| Settlement, XLM 09:15 UTC = 0.11707609 (median of 3 sources) | [`d7e2e273…`](https://stellar.expert/explorer/testnet/tx/d7e2e273c90686835f1ac91bf8af11de8dd94d0c2180671baa692c28b05a3688) |
| `claim_to` client 1: 0.2524 USDC, SAC event `to_muxed_id: 1` | [`67ad8795…`](https://stellar.expert/explorer/testnet/tx/67ad879534de0d580721564fe131c245ce489eb18b7784b9756a06b958853193) |
| `claim_to` client 2: 0.0124 USDC | [`edfd8740…`](https://stellar.expert/explorer/testnet/tx/edfd8740183174d5b3da60ccc035131c4bf105a6b1f73590c0df45ce6d669563) |
| `claim_to` client 3: 0 (out of the money), payout still recorded for id 3 | [`9f5e092f…`](https://stellar.expert/explorer/testnet/tx/9f5e092fed537848f2d18a277103bdbbc1dbee39d68674ad4bd3a5a8d99dfb35) |

Replay it with `node scripts/custodian-demo.ts --new`. All the transactions (deploy, fund, listings, fills) are in `docs/STATUS.md`.

**Why it matters:** exchange-tagged accounts on mainnet hold **4.03 B XLM, 11.31 % of circulating supply**: a lower bound, from the stellar.expert directory and Horizon (`docs/market-data.md`, reproducible with `node scripts/exchange-xlm.ts`). That is the XLM that custodians, not end users, would hedge.

## How to run
**The front only, against the live testnet services** (Node ≥ 24):
```bash
git clone https://github.com/Wilivms/ombrelle && cd ombrelle/app
npm install && npm run dev      # http://localhost:5173
```

**Ask for prices from a terminal, nothing to install:**
```bash
G=https://merry-measured-bulldog.eur-1.aiven.app
curl -s $G/api/status                      # services, makers, next expiry, contract lifetime
curl -s "$G/api/indexer/series?asset=XLM"  # listed options; take an id whose expiry is ahead
curl -s -X POST $G/api/rfq -H 'content-type: application/json' \
     -d '{"instrument":{"type":"Put","legs":[<id>]},"side":"buy","size":"500"}'
curl -s -X POST $G/api/agent/intent -H 'content-type: application/json' \
     -d '{"sentence":"protect half my XLM until March"}'
```

**Trade from a script, with a throwaway wallet:** `npm install && node scripts/wallet-smoke.ts` creates a testnet account, gets funds, asks the makers and buys a put.

**Everything on your machine.** You need Rust with the `wasm32v1-none` target, the [Stellar CLI](https://developers.stellar.org/docs/tools/cli) ≥ 30, Node ≥ 24, [uv](https://docs.astral.sh/uv/), `jq`, and Docker or `pm2`.
```bash
cp .env.example .env            # ANTHROPIC_API_KEY (agent), CHANNELS_API_KEY (relay), PYTH_API_KEY (optional: exact-time BTC price)
npm install                     # shared, scripts, keeper, indexer, agent, gateway
(cd quoter && uv sync)          # Python 3.12

# Contracts: idempotent, also rebuilds everything after a testnet reset
stellar keys generate ombrelle-admin --network testnet --fund   # same for ombrelle-mm, -mm-signer, -keeper, -agent, -hedge
scripts/deploy.sh
# maker vaults: scripts/get-usdc.sh <maker> 8000, then maker_deposit (docs/MAKERS.md §4)

# Services
docker compose up                       # Postgres, indexer, 3 makers, gateway (--profile singletons adds keeper + agent)
pm2 start ecosystem.config.cjs          # or without Docker
```

**Other flows**
```bash
node scripts/rfq-fill.ts Put <series-id> buy 500   # ask every maker, fill the best quote
node scripts/policy-e2e.ts                         # smart account, limits, agent trade, rejected trades
node scripts/custodian-demo.ts --new               # custodian: 3 clients, settlement, one payout per client (about 30 min)
node scripts/calibration.ts                        # rebuild the pricing report from public data
(cd quoter && PYTHONPATH=src uv run python ../scripts/replay.py)   # rebuild docs/replay.md
```

Hosting, deploys and rollback: [docs/DEPLOY.md](docs/DEPLOY.md). HTTP API: [docs/api.md](docs/api.md). SDF can reset testnet with two weeks' notice: the keeper detects it, and `scripts/deploy.sh` rebuilds everything (rehearsed on a local network with `scripts/drill-local.sh`).

## Tests
513 tests, run on every push by [GitHub Actions](https://github.com/Wilivms/ombrelle/actions/workflows/tests.yml). Once a day, [another job](.github/workflows/live.yml) reads the live site's data through the site's own code: every date has a price, makers return signed quotes, and the day's options are settled.

| Suite | Command | Tests |
|---|---|---:|
| `market`, `oracle_guard`, shared types | `cargo test` | 125 |
| Smart-account limits | `cd contracts/ombrelle_policy && cargo test` | 13 |
| Option token | `cd contracts/option_token && cargo test` | 6 |
| RFQ, keeper, indexer, agent, gateway, scripts | `npm test` | 223 |
| Front: option logic, positions, maker page | `cd app && npm install && npm test` | 22 |
| Pricing: put-call parity, no-arbitrage bounds, Greeks, 30- and 65-day term structure | `cd quoter && PYTHONPATH=src uv run pytest -q` | 124 |

- 3 of the 223, and one pricing test, need a PostgreSQL server (`TEST_DATABASE_URL`) and are skipped without one.
- **Every day until 28 February 2027.** Options expire daily, so `scripts/date-test.sh` replays the TypeScript suites and the maker's date tests with the clock set to each coming day, at four times of day (needs `libfaketime`).
- **Security.** Our own review found three issues, all fixed and each covered by a test that fails on the old code ([SECURITY.md](SECURITY.md)). There has been no external audit.

## Trust assumptions (summary)
Full list in `docs/architecture.md` → *Trust assumptions*.
- **Admin (single testnet key) can:**
  - upgrade `market` and `oracle_guard`;
  - pause new fills (settlement and claims keep working while paused);
  - list TEST MODE series (flagged on-chain, excluded from every user-facing stat, never quoted);
  - register, rotate and remove market-maker keys. A removed maker can't rejoin by itself. **Registration is also open:** any maker can `join_as_maker` by locking a 100 USDC bond (DECISIONS E18);
  - change oracle sources and parameters.
- **So the admin key is fully trusted.** No function lets it move collateral or set a price directly, but with an upgrade, a new oracle or a re-registered maker key it could do either.
- **For mainnet:** a multisig behind a timelock longer than the listing horizon, a guardian-only pause, and the test-mode and upgrade entry points removed.
- **The agent's key** can only trade inside the limits the owner installed on the smart account: kind of trade, asset, size, premium paid, end date, and payments to the market only. Those policy contracts are immutable and have no admin. They don't check the strike or the premium *received*, so a stolen agent key could sell a covered call too cheaply, within the size limit ([SECURITY.md](SECURITY.md#known-limitations)).
- **Keeper, indexer, makers and the RFQ aggregator** hold no privileged role. Settlement and claims are permissionless. The maker list (`deployments/makers.json`) only names endpoints: signatures are checked against the contract's keys.

## Known limits
- **Testnet only, not audited.** The USDC and the options have no value.
- **We run all the makers so far.** Registration is open, but every maker live today is ours: Reference, Mistral and Sirocco (admin-registered), and the first self-registered one, a maker-min we host on Aiven. They have separate keys and vaults, but one operator. On XLM, Mistral prices from the distribution of real past returns and Reference and Sirocco from a volatility model; on BTC all three use the same Deribit curve. No outside maker has joined yet. A maker a visitor creates from a sentence uses their rules and funds but **our program and our reference model**: we label it that way, count it apart, and don't call it independent.
- **The 100 USDC bond isn't slashable.** It sits outside the maker's tradable vault, so one bond backs one maker and fills never touch it; a maker needs 100 USDC plus working capital. Self-registered makers can open at most half of each series' cap (10 % each), and our headline stats count them apart. Takers are protected by full collateral, not by the bond.
- **Almost all trades so far are ours.** Positions 1 to 99 are our checks and the agent's demo account. The first from another person is position 100 (25 December, [transaction](https://stellar.expert/explorer/testnet/tx/94f40b825243da826907d979b9b4c4d2b148c5be1c698b67f36b33ed69cdc11b)): a friend of the team, on his own phone and account, who also opened and closed his own maker. The public stats leave our checks out; they stay visible on-chain ([list](deployments/testnet-accounts.json)). There is no organic volume to report.
- **XLM pricing is a model**, since there is no listed XLM option to compare with. A few days of data can't prove it right.
- **The agent needs a passkey account.** Classic wallets can trade but can't carry its limits. It buys and sells; it doesn't exit early.
- **No floor after 26 February 2027.** Up to that day, a floor lasts until 08:00 UTC on the date you ask for. "Until March" is held by one put to 26 February at the exact strike, the last day we list before the services' end date; the days after it have no floor, and the agent's answer says so with the dates.
- **An early exit needs a maker's bid.** There is no pool behind it.
- **Someone must record prices within 24 hours of an expiry.** Anyone can, and our keeper does within minutes. If nobody did, that expiry settles 48 hours late, on Chainlink's own price history, and is flagged ([SECURITY.md](SECURITY.md#known-limitations)).

## Repo layout
```
contracts/market         options market: signed quotes, collateral, tokens, settlement    soroban-sdk 30
contracts/oracle_guard   settlement price from several oracles                            soroban-sdk 30
contracts/option_token   SEP-41 option token (OpenZeppelin 0.8.0)                         soroban-sdk 28
contracts/ombrelle_policy  limits on the agent (OpenZeppelin smart-account policies)      soroban-sdk 28
app/         site: trade, protect, positions, ledger (TypeScript, Vite), on Vercel
gateway/     public API: RFQ, relay, faucet, sponsored fees
quoter/      market maker (Python 3.12): pricing, RFQ server, hedging
agent/       protection agent: sentence → policy → trades
keeper/      lists options, records prices, settles, extends lifetimes
indexer/     chain events → PostgreSQL → read API
shared/      quotes, signatures, RFQ aggregation, smart-account helpers
examples/maker-min/   a maker in about 50 lines
scripts/     deploy, verify, end-to-end flows, date tests
docs/        architecture, decisions, API, makers, calibration, replay, deployment, status
```

## Roadmap
- Makers we don't run, now that registration is open; a bond slashable for provable on-chain faults.
- Mainnet governance: a multisig behind a timelock longer than the listing horizon.
- An external audit.
- A second hedge venue (Zenex) once it has a testnet.

## License
[Apache 2.0](LICENSE)
