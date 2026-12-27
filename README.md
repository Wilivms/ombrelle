# Ombrelle: shade for your XLM

[![tests](https://github.com/Wilivms/ombrelle/actions/workflows/tests.yml/badge.svg)](https://github.com/Wilivms/ombrelle/actions/workflows/tests.yml) [![live site](https://github.com/Wilivms/ombrelle/actions/workflows/live.yml/badge.svg)](https://github.com/Wilivms/ombrelle/actions/workflows/live.yml) · **[ombrelle.vercel.app](https://ombrelle.vercel.app)** · Stellar testnet · Stellar Hacks: Full Orbit, category **Wild**

**An options market for Stellar. Protect your XLM against a fall, get paid on the XLM you hold, bet on its price with a known maximum loss, or let an option repay your loan before it is liquidated.**

Market makers compete for every trade. Everything that could be owed is locked in a contract from the start. An AI agent can do the work, inside limits your own account enforces.

### ▶ [Play it: the whole product in 2 minutes, one button per step](https://ombrelle.vercel.app/#play)
No wallet, no sign-up. *Play it all for me* does it in one click.

### ▶ [Watch the demo, 2 min 20](https://youtu.be/H9LhbAyM5QM)
The app is filmed on the live site; the animated scenes use real figures and transactions.

[![Ombrelle](docs/img/home.jpg)](https://ombrelle.vercel.app)

## The idea in 2 minutes
**The problem.** XLM is what people on Stellar hold and borrow against, and it can lose [a third of its value in a day](docs/replay.md) (−35.8 % on 19 May 2021). There is little they can do about it:
- **If you hold XLM,** a 20 % fall costs you 20 %. On bigger coins you would buy a put, an insurance against a fall. Deribit, the largest crypto options exchange, lists [none for XLM](https://www.deribit.com/api/v2/public/get_instruments?currency=XLM&kind=option).
- **If you borrowed against XLM,** the same fall lets the pool sell your XLM at a discount. Borrowers have posted [701 million XLM](docs/blend-xlm.md) on Blend, nearly all of it from one account; 7 of the 10 other active loans would be liquidated by a 40 % fall.
- **Options are the known answer, and they are hard to offer well.** One seller alone sets the price it likes, a seller who can't pay ruins the buyer, one bad price feed can decide the payout, and most people don't know which option to buy.

**The solution.** Ombrelle takes these one by one, and every line runs on testnet today:

| What goes wrong | What Ombrelle does |
|---|---|
| One seller sets the price | **Makers compete on each request** with signed quotes. Anyone can become one, from a program or from a sentence |
| The seller can't pay | **Everything is locked first.** No margin, no liquidation, and one transaction for the whole trade |
| One bad price feed decides | **An oracle guard**: the median of independent sources, and it waits when they disagree |
| Your loan is liquidated while you sleep | **An option repays it**, through an agent that can only use the money the option earned |
| Options are complicated | **An AI agent** turns a sentence into limits. You sign them once, and your account refuses the rest |
| Wallets and fees get in the way | **A passkey account or a one-click test account**, network fees paid for you, and a quantum-safe second key if you want one |
| You are stuck until the end | **Options are tokens**: send them to any wallet, sell them back to a maker before expiry, or have a payout sent to a client's own address |

**A real example,** [bought on 25 December](https://stellar.expert/explorer/testnet/tx/94f40b825243da826907d979b9b4c4d2b148c5be1c698b67f36b33ed69cdc11b) with XLM near 0.118:

> 1,000 XLM, floor at 0.110, until 29 December. Price: **0.88 USDC**.
> If XLM ends at 0.100, the contract pays **10 USDC**. If it ends above 0.110, the 0.88 is all it cost.

**How a trade works**
1. **Makers compete.** You ask for a price, and several market makers answer within 1.5 seconds with a signed quote. The best one wins. (We run most of them; [anyone can join](docs/MAKERS.md).)
2. **One signature settles it.** The contract checks the maker's signature, takes your payment, locks the maker's money and gives you the option, all in one transaction. Everything that could be owed is locked from the start, so nobody can fail to pay.
3. **Several oracles decide the final price.** At expiry the contract takes the median of independent sources and drops any that strays more than 1.5 %. If they still disagree, it waits instead of guessing; after 24 hours it uses one exchange feed and flags it. Anyone can trigger the settlement, and the payout is in USDC.

[![Makers compete on one request](docs/img/trade.jpg)](https://ombrelle.vercel.app/#trade)

**A put can also save a loan.** The borrower buys a put and signs one rule: when the loan nears its limit, an agent sells part of the put and repays with that money. **Replayed on XLM's prices since 2019, 278 of 2,722 two-week loans were liquidated alone, 16 with the guard**, for 3.9 % of the debt. Repaying that same 3.9 % on day one would have left 181 ([how it works](docs/loan-guard.md), [method and limits](docs/replay-loans.md)). It runs on testnet, on Blend v2.1's own code.

**Where the AI comes in.** Options are hard to use, so two agents turn a sentence into rules:
- *"Protect half my XLM until March"* buys and manages your protection.
- *"Sell XLM protection with 150 USDC"* opens your own market maker, which competes with ours.

The AI only writes the rules. You read them and sign them, and the chain enforces them: your own account refuses any agent trade that is too big, too dear, too late or of another kind ([a refused one, FAILED on purpose](https://stellar.expert/explorer/testnet/tx/ccde8c279f5712399bbecd12b4acbeddd129f0eb55adb337cd8a7fc8403f0bff); [what the limits don't cover](#trust-assumptions-summary)), and your maker can never lose more than you put in.

**What is real.** Every trade, price, settlement and limit is a transaction on Stellar testnet; nothing is simulated. We also say what isn't there yet: we run all the makers but one, a family member's, and there is no organic volume ([known limits](#known-limits)).

## Try it in 2 minutes
Nothing to install and nothing to pay: test money is given to you and network fees are paid for you.

**The short way: [Play](https://ombrelle.vercel.app/#play).** Eight steps, one button each, or all of them with *Play it all for me*:

| Step | What happens | Real? |
|---|---|---|
| 1. Buy a floor | A test account opens, the makers compete, the best price wins | A transaction |
| 2. Sell it back | The makers bid for your option before its expiry | A transaction |
| 3. Get paid on your XLM | You sell a covered call | A transaction |
| 4. Ask the agent | One sentence becomes limits | The live AI. You sign them on *Protect*, with a passkey |
| 5. Turn the agent bad | It asks for 100 times its limit: refused | The live contract's answer, nothing is sent |
| 6. Cheat a maker | You halve a signed price: refused | The live contract's answer, nothing is sent |
| 7. Save a loan | An option repaid one of our loans on 27 December, unattended | Its transactions, read again from Stellar |
| 8. Check us | Your browser compares our figures with Stellar and GitHub | Public servers, not ours |

**Or by hand:**

1. **Get an account.** Open [ombrelle.vercel.app](https://ombrelle.vercel.app), press *Connect*, then *Try it now with a test account*. One click, no wallet, no sign-up: you receive 100 test USDC and 20 XLM. For the AI agent, choose *Create an account with a passkey* instead (Touch ID, Face ID or a security key).
2. **Buy protection.** Open *Trade* and press *Get quotes*. The makers answer side by side. Press *Buy for … USDC* within 30 seconds; the test account signs by itself.
3. **See it.** *Positions* opens with what your option is worth now and a link to the transaction.

You have now used the core of Ombrelle. The other features take about a minute each:

| Feature | Where | What to do | What you should see |
|---|---|---|---|
| **Sell before expiry** | *Positions* | Press *Sell it back before expiry*, then accept the best offer | Makers bid for your option, and you are paid at once |
| **AI protection agent** (passkey accounts) | *Protect* | Keep the sentence, press *Write the rule*, read the limits, sign | Its first trade within a minute or so. *Revoke* ends it |
| **Earn on your XLM** | *Trade* → *Earn* | Press *Get quotes*, then *Sell for … USDC* | You are paid now, and your XLM stays locked until expiry |
| **Bet on a rise or a fall** | *Trade* → *Bet up* or *Bet down* | Press *Get quotes*, then *Buy for … USDC* | The most you can win and lose, before you sign |
| **A loan that repays itself** (passkey accounts) | *Loans* | Press *Borrow*, then *Buy the put and sign the guard* | Your loan on Blend's code, its liquidation price, and the agent watching it every minute. *Repay it all* gives your XLM back |
| **Check a real loan** (no account) | *Loans*, *Already borrowing on Blend?* | Paste a mainnet address with a Blend loan, or type the amounts | The price where it is liquidated, and the put that would cover it |
| **Bitcoin** | *Trade* → *BTC* | Same as step 2 | A BTC put, settled in USDC |
| **Your own market maker** | *Maker* | Keep the sentence, press *Write the rules*, compare its prices with ours, then *Sign and start* (two signatures) | Your maker answers price requests. *Close and withdraw* gives your money back |
| **Try to cheat it** (no account) | Home, *Try to cheat it* | Halve a maker's price, reuse an old quote, settle too early, overspend as the agent | The live contracts refuse, in their own words |
| **Oracle guard** | Home, *The last fixings* | Pick a past expiry | The price each oracle gave, and the one used |
| **Quantum-safe key** (passkey accounts) | Your balance, top right | Press *Add it* | Every signature of yours now needs two keys, with the same touch. *Remove it* goes back |
| **Check us** (no account) | *Ledger*, *Check us* | Press *Run the checks* | Contract code, collateral, last settlements and a refused trade, read from Stellar by your browser |
| **Public ledger** | *Ledger* | Open any proof | Every trade, and what the makers earned |

**Good to know.** Earn locks your XLM, so try the agent first: it protects the XLM you hold. Your maker needs 250 USDC with its bond, so the site gives you 200 more test USDC, once per account and while the day's budget lasts. Varial (the former Freighter), xBull, Albedo and Lobstr work too, set to testnet. Everything except the agent, the loan and the quantum-safe key works without a passkey.

## Check it yourself
This checks every transaction, contract and service named in this README, with no key and no setup beyond Node 24:
```bash
git clone https://github.com/Wilivms/ombrelle && cd ombrelle && npm install && node scripts/verify.ts
```
**Every claim has its evidence**, and all but two have an automatic check. [CLAIMS.md](CLAIMS.md) lists what we claim, by judging criterion, with the evidence for each and what we don't claim. The same list for programs: [`claims.json`](https://ombrelle.vercel.app/claims.json), [`llms.txt`](https://ombrelle.vercel.app/llms.txt).

**Or without installing anything:** open [*Ledger*](https://ombrelle.vercel.app/#ledger) and press *Run the checks*. Your browser asks Stellar's public servers and GitHub, not ours.

The deployed contracts are built and signed by GitHub: `gh attestation verify <file.wasm> --repo Wilivms/ombrelle` ([build job](.github/workflows/attest.yml)). To rebuild the contracts yourself and compare them with the deployed ones: [`scripts/verify-build.sh`](scripts/verify-build.sh). To deploy your own copy and run a full cycle on a private network, without testnet: [`scripts/drill-local.sh`](scripts/drill-local.sh) (Docker).

| Criterion | Where to look |
|---|---|
| **Working product** (30) | [The live site](https://ombrelle.vercel.app) · [service status](https://merry-measured-bulldog.eur-1.aiven.app/api/status) · [every settlement and its oracle sources](https://merry-measured-bulldog.eur-1.aiven.app/api/indexer/settlements) · [proof on testnet](#proof-on-testnet) |
| **Innovation** (25) | [A put that repays a loan](docs/loan-guard.md) · [what is different here](#what-is-different-here) · [agent limits enforced on-chain](#the-agent-can-only-do-what-you-signed) · [oracle guard](#the-oracle-guard) · [a quantum-safe key](docs/quantum.md) · [Protocol 30 payouts](#built-on-bell-protocol-30-payouts-to-muxed-contract-addresses) |
| **Market fit** (25) | [Who it is for](#who-it-is-for) · [who borrows against XLM, read on mainnet](docs/blend-xlm.md) · [2,722 loans replayed](docs/replay-loans.md) · [seven years of XLM replayed](docs/replay.md) · [measured XLM held by exchanges](docs/market-data.md) · [pricing against what really happened](docs/calibration.md) · [what the first testers did, and what we changed](docs/users.md) |
| **Code quality** (20) | [Tests](#tests) · [cost of each operation](docs/costs.md) · [security review and fixes](SECURITY.md) · [architecture](docs/architecture.md) · [every decision and its alternatives](docs/DECISIONS.md) |

## Contents
[The idea](#the-idea-in-2-minutes) · [Try it](#try-it-in-2-minutes) · [Check it](#check-it-yourself) · [Who it is for](#who-it-is-for) · [Seven years replayed](#would-it-have-helped-seven-years-replayed) · [What is different here](#what-is-different-here) · [What is new](#built-on-what-stellar-shipped-in-2026) · [How it works](#how-it-works) · [Proof on testnet](#proof-on-testnet) · [Protocol 30](#built-on-bell-protocol-30-payouts-to-muxed-contract-addresses) · [How to run](#how-to-run) · [Tests](#tests) · [Trust assumptions](#trust-assumptions-summary) · [Known limits](#known-limits) · [Repo layout](#repo-layout) · [Roadmap](#roadmap)

## Who it is for
| Who | What they do here | What they get |
|---|---|---|
| **Someone who borrowed against XLM** | Buys a put and signs one rule (testnet); or pastes a mainnet address to see the put their real loan would need | The loan is repaid by the put before it is liquidated ([how](docs/loan-guard.md)) |
| **Someone holding or paid in XLM** | Buys a put | A floor price until a chosen date. The most they can lose on the option is its price, known before signing |
| **A long-term holder** | Sells a covered call | A premium in USDC today, in exchange for the gains above a chosen price |
| **Someone with a view on the price** | Buys a call spread or a put spread | A gain if XLM rises, or if XLM or BTC falls, with a known maximum loss |
| **A market maker** | Joins by itself with a 100 USDC bond (plus working capital) and runs a small server that signs quotes ([guide](docs/MAKERS.md), [one-command example](examples/maker-min/maker.ts)) | Order flow, without sending a transaction per trade |
| **A custodian or exchange** | Buys puts per client, and is paid to one tagged address per client | Payouts that look like any client deposit |

On mainnet, accounts tagged as exchanges hold **4.03 B XLM, 11.31 % of the circulating supply** (a lower bound, [method](docs/market-data.md)). **701 million XLM (81 million USD) sits in Blend's lending pools**, 99.9 % of it in Fixed v2.1 and nearly all as collateral. One account is 99.7 % of that; of the 10 other loans active this week, 7 would be liquidated if XLM fell by 40 % ([every figure](docs/blend-xlm.md), reproducible with `node scripts/blend-xlm.ts`).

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
Options on XLM already exist on Stellar testnet, and we are not the first. This is how two of the earlier ones compare, from their public READMEs on 22 December 2026:

| | [Lusty](https://github.com/utkurock/Lusty) | [Writ](https://github.com/caxtonacollins/writ) | **Ombrelle** |
|---|---|---|---|
| What a user can do | Sell covered calls and puts | Write, buy and trade calls and puts | **Buy puts and spreads, sell covered calls** |
| Where the price comes from | One quote engine | Asks posted by writers on an order book | **Several makers answer each request; the best signed price wins** |
| If nobody has posted an offer | The engine quotes | Wait for a writer | **The reference maker quotes** |
| Settlement price | Reflector | Reflector, cross-checked by RedStone | **Reflector, Chainlink and RedStone, plus Pyth for BTC when it answers** |
| Automation | – | – | **An agent with limits enforced by the user's account** |
| Used by another protocol's users | – | – | **A put that repays a Blend loan before it is liquidated** |
| Underlyings | XLM, BTC | XLM | XLM, BTC |

## Built on what Stellar shipped in 2026
| New this year | What it does here |
|---|---|
| **Protocol 30, muxed contract addresses** ([CAP-84](https://stellar.org/blog/developers/bell-protocol-30-upgrade-guide), mainnet on 23 November) | A custodian's smart account receives each client's payout on its own `W…:id` address ([details](#built-on-bell-protocol-30-payouts-to-muxed-contract-addresses)) |
| **Protocol 30, ML-DSA signatures** ([CAP-87](https://developers.stellar.org/docs/build/quantum-readiness)) | A passkey account can add a second key made to resist quantum computers, signed with the same touch ([what it covers](docs/quantum.md)) |
| **Chainlink on Stellar** ([14 October](https://stellar.org/blog/foundation-news)) and **RedStone** ([March](https://www.crowdfundinsider.com/2026/03/265236-redstone-launches-stellar-network-oracle-infrastructure/)) | Two of the independent sources behind every settlement price |
| **Smart accounts with policies** (OpenZeppelin 0.8.0, Smart Account Kit) | The agent's limits live in the user's account, not in our server |

The oracle guard answers a real event: early in 2026, [a $10M exploit on Stellar](https://halborn.com/blog/post/explained-the-yieldblox-hack-february-2026) showed what a weak price feed can cost.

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
    PA[market_limits + transfer_to<br/>loan_guard: limits on the agent]
    BL[Blend v2.1 pool<br/>loans against XLM]
    PQ[mldsa_verifier<br/>optional second key]
  end
  O[(Reflector · Chainlink<br/>RedStone · Pyth)]
  N[Noether perps]

  F --> GW
  GW -- request --> Q -- signed quotes --> GW
  F -- one signature --> U --> M
  U -- installs limits --> PA
  U -. second signature .-> PQ
  AG -- trades --> M
  AG -- repays with the put's money --> BL
  M & BL -. checked by .-> PA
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
- **How old a price can be:** Reflector's average is taken at the expiry. Chainlink and RedStone publish only when the price moves enough, so their last value can be older: up to 3 h 47 in the 17 settlements from 17 to 26 December, 8 hours at most in the contract. In those settlements the price was never more than 0.8 % from Reflector's average, and the home page shows the age of every source.
- **BTC:** a Pyth price signed for the exact expiry time, if there is one and at least one other source confirms it within 1.5 %. Otherwise the same median. Pyth priced every BTC settlement from 17 to 23 December 2026; it has refused our free key since the 24th (its trial lasts 7 days), so BTC now settles on the median.
- **If sources disagree:** drop the outlier, then widen the window, then delay. After 24 hours, the Reflector exchange average alone, flagged as degraded. The Stellar DEX feed is never used, because it is the easiest to move.
- **Anyone can settle.** Prices are recorded on-chain around expiry, so settlement doesn't depend on our servers or on a feed's short history.

### The agent can only do what you signed
The LLM (Claude Opus 5.5) turns a sentence into a structured policy. Code validates it, and you sign the limits as rules on your own smart account. From then on the agent trades with its own key, and [`market_limits`](contracts/ombrelle_policy/market_limits) and [`transfer_to`](contracts/ombrelle_policy/transfer_to) refuse anything outside those limits: another kind of trade, a bigger size, a bigger budget, a later date, or a payment to anyone but the market. A prompt can't change that. We tried: [this over-the-limit trade](https://stellar.expert/explorer/testnet/tx/ccde8c279f5712399bbecd12b4acbeddd129f0eb55adb337cd8a7fc8403f0bff) was rejected on-chain (a FAILED transaction, on purpose).

### The loan guard
One rule, checked by one contract without an admin ([`loan_guard`](contracts/ombrelle_policy/loan_guard)). The agent may sell the put that covers the loan, only when XLM is near the liquidation price on the oracle and never for less than 80 % of what it would pay; and it may repay the loan, **only with money the put earned**. The user's own USDC is out of reach, and every other call is refused. If a liquidation has already started, the repayment closes it. [Full description, settings and limits](docs/loan-guard.md).

### The quantum-safe key
Signatures used today, passkeys included, could be forged by a large enough quantum computer. None exists yet. A passkey account can add a second key, ML-DSA-65, which Stellar can check since Protocol 30. The account then refuses anything its owner signs without both. The browser derives this key from the passkey at each touch and stores nothing; [`mldsa_verifier`](contracts/mldsa_verifier/src/lib.rs), a contract with no admin, checks it. It is off by default. [What it covers, and what it doesn't](docs/quantum.md).

### Pricing
- **BTC:** a volatility smile (SVI) fitted to live Deribit prices.
- **XLM:** no listed option to fit, so a GARCH(1,1) volatility forecast with a parametric smile.
- **The reference maker** hedges its delta on Noether perps, widens its prices with its inventory, and is there so nobody has to wait for someone to post an offer.
- **Are the prices fair?** [docs/calibration.md](docs/calibration.md) compares what buyers were charged with what the market then did, trade by trade, and says what a few days of data can't show.

### Fees and accounts
Passkey accounts are OpenZeppelin smart accounts created with Smart Account Kit; OpenZeppelin Channels relays their transactions. Classic wallets sign a zero-fee transaction that the gateway wraps in a fee-bump. When testnet rent spiked on 22 December 2026, one trade went from 0.4 to about 590 XLM of network fee: the gateway paid it, and users still saw 0.

## Built during the hackathon
Everything in this repository was written for Stellar Hacks: Full Orbit. The first commit is from 16 December 2026, two days after submissions opened, and no code comes from an earlier project. AI coding agents wrote much of it; the history shows each step. Third-party code comes in as declared dependencies: OpenZeppelin contracts, Smart Account Kit, Stellar Wallets Kit, the Stellar SDKs, `@noble/post-quantum`. The loan pool runs Blend's own code.

**Nothing in the product is mocked.** Trades, oracle prices, settlements, agent limits and hedges are real testnet transactions. Two things in the repository exist only for testing, and are named so: `contracts/local_oracles`, used on a private network where the real oracles don't exist, and TEST series, short expiries that are flagged on-chain and left out of every statistic.

## Proof on testnet
Every transaction below and in [docs/PROOF.md](docs/PROOF.md) is checked by `node scripts/verify.ts`. More hashes are in [docs/STATUS.md](docs/STATUS.md).

| Contract | ID |
|---|---|
| market | [`CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P`](https://stellar.expert/explorer/testnet/contract/CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P) |
| oracle_guard | [`CBESKFPLBVPYJKEBOMU5WY6HWUY4ZKCEF4Z4T3JG237KCNIHS4K7XSJJ`](https://stellar.expert/explorer/testnet/contract/CBESKFPLBVPYJKEBOMU5WY6HWUY4ZKCEF4Z4T3JG237KCNIHS4K7XSJJ) |
| MarketLimitsPolicy (rule A) | [`CC2VQZMGPF5RTI7QET4TQZNB2PG4KIGLDFTIZAQBXVJVN63YGODQXOHY`](https://stellar.expert/explorer/testnet/contract/CC2VQZMGPF5RTI7QET4TQZNB2PG4KIGLDFTIZAQBXVJVN63YGODQXOHY) |
| TransferToPolicy (rules B/C) | [`CDKLWKK7PMSGQQLGODXVIW6WOPBTI7A5QZWACVTBSUYJ4KVJMXBC7RQK`](https://stellar.expert/explorer/testnet/contract/CDKLWKK7PMSGQQLGODXVIW6WOPBTI7A5QZWACVTBSUYJ4KVJMXBC7RQK) |
| makers (registered on-chain, own vaults) | Reference `GBXDBMMA…7XGA` · Mistral `GCXNGYEW…AHPC` · Sirocco `GASWUNBC…H226` · maker-min `GBPKSCWD…DKOF` (all operated by us, see `deployments/makers.json`) · self-registered: maker-min `GANRSEU6…7QF5` (ours, hosted on Aiven, joined [`cc99ecb7…`](https://stellar.expert/explorer/testnet/tx/cc99ecb74f773c890f587990db335bb0c7222e0fbbcc452de656dbfbe6701dbb)) |
| LoanGuardPolicy | [`CCKVUKCEQ45JFIDKMQ6RAGBRO2TDUN5NCWMJIE72SDZBUNPWIN2DFULI`](https://stellar.expert/explorer/testnet/contract/CCKVUKCEQ45JFIDKMQ6RAGBRO2TDUN5NCWMJIE72SDZBUNPWIN2DFULI) |
| ML-DSA verifier (quantum-safe key) | [`CBP35TDADSDXE3BFCWKXROQCEJFT2UEWML4JWC334EJEFM6FRIOT53DB`](https://stellar.expert/explorer/testnet/contract/CBP35TDADSDXE3BFCWKXROQCEJFT2UEWML4JWC334EJEFM6FRIOT53DB) |
| Blend v2.1 pool for the loans (Blend's code, opened by us) | [`CANTLS4WDQBYQF3VJUSQSZOXDAZ7Y3IRBWALJM7PC3BF7CLGXPPKYKDN`](https://stellar.expert/explorer/testnet/contract/CANTLS4WDQBYQF3VJUSQSZOXDAZ7Y3IRBWALJM7PC3BF7CLGXPPKYKDN) |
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
| **A put repays a loan.** Opened a hair above its limit (health 1.0005; under 1, it can be liquidated): the agent sells 127 XLM of an 802 XLM put for 1.91 USDC | [`8621d121…`](https://stellar.expert/explorer/testnet/tx/8621d1211c72334a7d8dddbcd898ffc449c57cca14fbaa5ac48de409eac57bf8) |
| …and repays with it five seconds later: health back to 1.030 | [`c1d57c44…`](https://stellar.expert/explorer/testnet/tx/c1d57c4466a8c6e7f307cacacb044f99098a399a8894e4357b9d846927e8f431) |
| **A liquidation stopped.** It was already open on the same loan of another account… | [`1d30478f…`](https://stellar.expert/explorer/testnet/tx/1d30478f1c11eeef60d90afafd959b8c0fa77561008a078768f3e07007f6ade0) |
| …the repayment, paid by the put, closes it | [`f84d0f3b…`](https://stellar.expert/explorer/testnet/tx/f84d0f3bcdaeb5544a7e3ba8ab58c4796c0cc20b04c8899b11ca9456697c6a08) |
| The same loan without a put, once XLM had slipped 0.05 %: 241 of its 800 XLM are sold | [`f5ebe70b…`](https://stellar.expert/explorer/testnet/tx/f5ebe70baaae2832edda725645c0e06b5232964ee2487b59409c24eed0f08352) |
| **At expiry, unattended.** The hosted agent repays a fourth loan with the 3.51 USDC its put paid out, 80 seconds after the settlement | [`5aba4f2f…`](https://stellar.expert/explorer/testnet/tx/5aba4f2fbd50a5ee7afe11984058dc61bc45b85b36d8412444da951a66b32bbb) |
| **The agent's key tries to repay with the user's own USDC**: refused by the contract (FAILED tx) | [`f109e9a1…`](https://stellar.expert/explorer/testnet/tx/f109e9a1021b7819db069bee58547a1c5b1743e94406798f0b300c155833a6a9) |
| **Quantum-safe key**: an account that asks for both keys accepts a transfer signed by both… | [`b5e3a68f…`](https://stellar.expert/explorer/testnet/tx/b5e3a68f939783a56b58e2d1caa93b4272f07d05c8a91f28cb115cc4d537852f) |
| …and refuses the same one signed by the passkey alone (FAILED tx) | [`157c4698…`](https://stellar.expert/explorer/testnet/tx/157c4698b2e01873f7f10a72f3b3607b99006b1972c1188b2f87b12ad6ab58e8) |
| Settlement: median of Reflector TWAP, Chainlink and RedStone (rule `median`) | [`01ffb57c…`](https://stellar.expert/explorer/testnet/tx/01ffb57cc9a0e51fc974ca2d91d00081354fc1f27cfe5ad27515923c364168e2) |
| Claim: holder paid (K − S) × size; collateral returned to the writer | [`622d8b51…`](https://stellar.expert/explorer/testnet/tx/622d8b51c3ff43f56a579ac0b9a18f4f96b47365a2d2103057cbf4d00f3fe940) |
| A maker that registered by itself (ours) wins a request on the live site: 1,000 XLM put for 1.51 USDC | [`7f443c83…`](https://stellar.expert/explorer/testnet/tx/7f443c8327b45cc88d77c0d9611d2518ccec0432b3f8b6b7d4e2b3509ce9e2df) |

**[All the others, by subject](docs/PROOF.md)**: trades from the site, competing makers, settlement, the agent, open makers, option tokens.

Options are listed for the next five days, the next four Fridays and the last Friday of each month, all at 08:00 UTC, up to 26 February 2027 (computed from the clock, never written as dates; [DECISIONS E19](docs/DECISIONS.md)). For any other end date up to then, the agent lists the put for that day when someone asks, within daily caps ([E21](docs/DECISIONS.md)). The services are meant to run through 28 February 2027: their testnet XLM is topped up automatically, and `/api/status` shows how long each contract stays alive ([DECISIONS E12, E17](docs/DECISIONS.md)). Contract code and instances are paid until 15 March 2027.

## Built on Bell (Protocol 30): payouts to muxed contract addresses
Custodial smart accounts receive each client's payout like a normal client deposit (`W…:id`), with no Ombrelle-specific code.

Demo on testnet: one smart account bought puts for three clients, each with its own floor, and claimed each payout to that client's address. [How it works, its limits and the transactions](docs/PROOF.md#payouts-to-muxed-contract-addresses).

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
curl -s "$G/api/indexer/series?asset=XLM&status=live"  # listed options: take an id
curl -s -X POST $G/api/rfq -H 'content-type: application/json' \
     -d '{"instrument":{"type":"Put","legs":[<id>]},"side":"buy","size":"500"}'
curl -s -X POST $G/api/agent/intent -H 'content-type: application/json' \
     -d '{"sentence":"protect half my XLM until March"}'
```

**Trade from a script, with a throwaway wallet:** `npm install && node scripts/wallet-smoke.ts` creates a testnet account, gets funds, asks the makers and buys a put.

**Your own copy of the contracts, on testnet** (about 5 minutes; tried on 27 December with new keys). You need Rust with the `wasm32v1-none` target, the [Stellar CLI](https://developers.stellar.org/docs/tools/cli) ≥ 30, Node ≥ 24 and `jq`.
```bash
npm install
stellar keys generate ombrelle-admin --network testnet --fund
stellar keys generate ombrelle-mm --network testnet --fund
mv deployments/testnet.json /tmp/        # ours: without this, the script tries to upgrade our contracts and is refused
scripts/deploy.sh                        # builds, deploys, configures, and writes your ids in deployments/testnet.json
```

**A full cycle on a private network, contracts and all:** `scripts/drill-local.sh` (Docker, Stellar CLI, `jq`, Node). It deploys, registers makers, trades, settles and pays, without touching testnet.

**The services.** `cp .env.example .env`, fill in the keys it lists, `(cd quoter && uv sync)`, then `docker compose up` (Postgres, indexer, makers, gateway; `--profile singletons` adds the keeper and the agent) or `pm2 start ecosystem.config.cjs`. A maker also needs USDC in its vault ([docs/MAKERS.md](docs/MAKERS.md), section 4). Against our contracts you can only read: the signing keys are ours.

**Other flows**
```bash
node scripts/rfq-fill.ts Put <series-id> buy 500   # ask every maker, fill the best quote
node scripts/policy-e2e.ts                         # smart account, limits, agent trade, rejected trades
node scripts/custodian-demo.ts --new               # custodian: 3 clients, settlement, one payout per client (about 30 min)
node scripts/calibration.ts                        # rebuild the pricing report from public data
(cd quoter && PYTHONPATH=src uv run python ../scripts/replay.py)   # rebuild docs/replay.md
(cd quoter && PYTHONPATH=src uv run python ../scripts/replay-loans.py)   # rebuild docs/replay-loans.md
node scripts/loan-demo.ts open mine 800 1.05 7     # a loan on testnet, its put and its guard
```

Hosting, deploys and rollback: [docs/DEPLOY.md](docs/DEPLOY.md). HTTP API: [docs/api.md](docs/api.md). SDF can reset testnet with two weeks' notice: the keeper detects it, and `scripts/deploy.sh` rebuilds everything (rehearsed on a local network with `scripts/drill-local.sh`).

## Tests
638 tests, run on every push by [GitHub Actions](https://github.com/Wilivms/ombrelle/actions/workflows/tests.yml). Once a day, [another job](.github/workflows/live.yml) reads the live site's data through the site's own code: every date has a price, each of our three makers sells, buys and signs, no maker buys above another's selling price, and the day's options are settled.

| Suite | Command | Tests |
|---|---|---:|
| `market`, `oracle_guard`, `loan_oracle`, `mldsa_verifier`, shared types | `cargo test` | 166 |
| Smart-account limits, loan guard | `cd contracts/ombrelle_policy && cargo test` | 27 |
| Option token | `cd contracts/option_token && cargo test` | 6 |
| RFQ, keeper, indexer, agent, gateway, scripts | `npm test` | 260 |
| Front: option logic, positions, loans, maker page, calendar, second key | `cd app && npm install && npm test` | 35 |
| Pricing: put-call parity, no-arbitrage bounds, Greeks, 30- and 65-day term structure | `cd quoter && PYTHONPATH=src uv run pytest -q` | 144 |

- **In a real browser**, on every push: each page on a computer and a phone, with live data, for script errors, overflow and accessibility ([`browser.check.ts`](app/test/browser.check.ts)).
- 3 of the 260, and one pricing test, need a PostgreSQL server (`TEST_DATABASE_URL`) and are skipped without one.
- **The tests are tested.** We broke the two contracts' code in 1,014 ways with `cargo mutants`: 20 go unnoticed, and none of them changes a price, a payout or who gets paid ([what we found](docs/DECISIONS.md#e32-breaking-the-contracts-on-purpose-to-find-untested-behaviour-2026-12-26)).
- **Every day until 28 February 2027.** Options expire daily, so `scripts/date-test.sh` replays the TypeScript suites and the maker's date tests with the clock set to each coming day, at four times of day (needs `libfaketime`).
- **Security.** Our own reviews found three issues in the contracts and one in the services, all fixed and tested ([SECURITY.md](SECURITY.md)). There has been no external audit.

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
- **We run all the makers but one.** On 27 December the builder's brother opened his from the site: [his rules and his test money](https://merry-measured-bulldog.eur-1.aiven.app/api/hosted/makers/CAXOAZFRM7ZDNAZ6MURSBDG2P5BTF4BZANZ3LUYUVMNFXONOU7YDXZPJ), our program. It answers requests and has not won one yet. The others are ours: Reference, Mistral and Sirocco (admin-registered), and two that registered by themselves: a maker-min we host on Aiven, and a hosted maker opened from the site to test it. They have separate keys and vaults, but one operator. On XLM, Mistral prices from the distribution of real past returns and Reference and Sirocco from a volatility model; on BTC all three use the same Deribit curve. Nobody outside has joined with a program of their own yet. A maker a visitor creates from a sentence uses their rules and funds but **our program and our reference model**: we label it that way, count it apart, and don't call it independent.
- **The 100 USDC bond isn't slashable.** It sits outside the maker's tradable vault, so one bond backs one maker and fills never touch it; a maker needs 100 USDC plus working capital. Self-registered makers can open at most half of each series' cap (10 % each), and our headline stats count them apart. Takers are protected by full collateral, not by the bond.
- **Almost all trades so far are ours.** Positions 1 to 99 are our checks and the agent's demo account. The first from another person is position 100 (25 December, [transaction](https://stellar.expert/explorer/testnet/tx/94f40b825243da826907d979b9b4c4d2b148c5be1c698b67f36b33ed69cdc11b)): a friend of the team, on his own phone and account, who also opened and closed his own maker ([what we learned](docs/users.md)). The public stats leave our checks out; they stay visible on-chain ([list](deployments/testnet-accounts.json)). A friend and the builder's brother have tried it on their phones; the brother's account runs the maker above, and holds a loan with a put and a guard. Eight purchases on 26 and 27 December, and one agent policy, come from accounts we don't know, opened on the site with free test money: no sign of demand. [Each one, with its transaction](docs/users.md).
- **XLM pricing is a model**, since there is no listed XLM option to compare with. A few days of data can't prove it right.
- **The agent needs a passkey account.** Classic wallets can trade but can't carry its limits. It exits early only to save a loan.
- **The quantum-safe key covers the owner's signature only.** The agent's key, makers' quotes and the network itself still use Ed25519. One person has added it with a real Touch ID so far ([27 December](https://stellar.expert/explorer/testnet/tx/78de144e87f8fe7977d895009bc76e3a5e6e68da0a3781f6e2943b4848a94c3c)), nobody with Face ID, and a lost passkey can't be recovered. Other Stellar wallets offer ML-DSA accounts too.
- **The loan guard works on testnet loans.** A mainnet loan is read, not repaid. It isn't a guarantee either: in the replay, 1 liquidation in 17 still happens, and [what could make it worse](docs/replay-loans.md#what-could-make-it-worse-than-this) is written down.
- **No floor after 26 February 2027.** Up to that day, a floor lasts until 08:00 UTC on the date you ask for. "Until March" is held by one put to 26 February at the exact strike, the last day we list before the services' end date; the days after it have no floor, and the agent's answer says so with the dates.
- **An early exit needs a maker's bid.** There is no pool behind it.
- **Someone must record prices within 24 hours of an expiry.** Anyone can, and our keeper does within minutes. If nobody did, that expiry settles 48 hours late, on Chainlink's own price history, and is flagged ([SECURITY.md](SECURITY.md#known-limitations)). Run once on testnet, on 26 December: [`80aef1c1…`](https://stellar.expert/explorer/testnet/tx/80aef1c1b7bd8317342d42724b00e7f9d6ba5b969939cf75e30df00e495cc4fc), an old expiry with no open position, settled to prove the rule on the real feeds.

## Repo layout
```
contracts/market         options market: signed quotes, collateral, tokens, settlement    soroban-sdk 30
contracts/oracle_guard   settlement price from several oracles                            soroban-sdk 30
contracts/option_token   SEP-41 option token (OpenZeppelin 0.8.0)                         soroban-sdk 28
contracts/ombrelle_policy  limits on the agent, loan guard (OpenZeppelin account policies) soroban-sdk 28
contracts/loan_oracle    Reflector's prices for the Blend test pool                       soroban-sdk 30
contracts/mldsa_verifier  checks the quantum-safe key's signatures                         soroban-sdk 30
app/         site: trade, protect, loans, maker, positions, ledger (TypeScript, Vite), on Vercel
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
- The loan guard for mainnet loans: borrowers there need an account that accepts such a rule.
- A second hedge venue (Zenex) once it has a testnet.

## License
[Apache 2.0](LICENSE)
