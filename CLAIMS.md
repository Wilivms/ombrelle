# What we claim, and how to check it

Written from [`claims.json`](claims.json) by `scripts/claims.ts`. Run every check yourself, no key needed: `npm install && node scripts/claims.ts --check`.

## Working product

**The site and every service behind it are up, on Stellar testnet, and three makers are quoting.**

- `services_ok` in [/api/status](https://merry-measured-bulldog.eur-1.aiven.app/api/status) is `true`
- `makers_online` in [/api/status](https://merry-measured-bulldog.eur-1.aiven.app/api/status) is `3/3`
- See: <https://ombrelle.vercel.app>, <https://merry-measured-bulldog.eur-1.aiven.app/api/status>

**The contracts on testnet run the code of this repository.**

- [`CCQV33D3…`](https://stellar.expert/explorer/testnet/contract/CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P) runs code `f2870de6a167…` (market)
- [`CBESKFPL…`](https://stellar.expert/explorer/testnet/contract/CBESKFPLBVPYJKEBOMU5WY6HWUY4ZKCEF4Z4T3JG237KCNIHS4K7XSJJ) runs code `d184920111e4…` (oracle guard)
- [`CC2VQZMG…`](https://stellar.expert/explorer/testnet/contract/CC2VQZMGPF5RTI7QET4TQZNB2PG4KIGLDFTIZAQBXVJVN63YGODQXOHY) runs code `7b28fa2acf01…` (policy market limits)
- [`CDKLWKK7…`](https://stellar.expert/explorer/testnet/contract/CDKLWKK7PMSGQQLGODXVIW6WOPBTI7A5QZWACVTBSUYJ4KVJMXBC7RQK) runs code `b1699b592e09…` (policy transfer to)
- [`CCKVUKCE…`](https://stellar.expert/explorer/testnet/contract/CCKVUKCEQ45JFIDKMQ6RAGBRO2TDUN5NCWMJIE72SDZBUNPWIN2DFULI) runs code `2af7a6a4f500…` (policy loan guard)
- [`CAXORL5T…`](https://stellar.expert/explorer/testnet/contract/CAXORL5TWBQHI32YMKYG3HMDAI5BI3CCDGUTFUWOUHQQAKCEVFOBVKD6) runs code `08f765ac34b6…` (loan oracle)
- See: [scripts/verify-build.sh](scripts/verify-build.sh), <https://github.com/Wilivms/ombrelle/attestations>

**A passkey account buys an option with one signature and no fee, and can sell it back before expiry.**

- [transaction `92668bf5…`](https://stellar.expert/explorer/testnet/tx/92668bf532ff69c1a4a71dbb4c8b4e173448383086933d0aa19257b4a9e70745) succeeded
- [transaction `fbbfc7c0…`](https://stellar.expert/explorer/testnet/tx/fbbfc7c0101ab79dee59deff155ca404ebc9039a2d5669df7bd25d3a08995d92) succeeded
- See: [docs/PROOF.md](docs/PROOF.md)

**Options settle by themselves every day on the median of several oracles, and holders are paid.**

- `settled_expiries` in [/api/indexer/stats](https://merry-measured-bulldog.eur-1.aiven.app/api/indexer/stats) ≥ 17
- [transaction `01ffb57c…`](https://stellar.expert/explorer/testnet/tx/01ffb57cc9a0e51fc974ca2d91d00081354fc1f27cfe5ad27515923c364168e2) succeeded
- [transaction `e50c8487…`](https://stellar.expert/explorer/testnet/tx/e50c8487da9bea346077686ca520c7e9e6343f51cebbf23d46ca7645f045d3f0) succeeded
- See: <https://merry-measured-bulldog.eur-1.aiven.app/api/indexer/settlements>, [contracts/oracle_guard/src/aggregate.rs](contracts/oracle_guard/src/aggregate.rs)

**Someone outside the team bought an option on his own phone, and opened and closed his own maker.**
<br>A friend and a family member, on testnet: a usability test, not market demand.

- [transaction `94f40b82…`](https://stellar.expert/explorer/testnet/tx/94f40b825243da826907d979b9b4c4d2b148c5be1c698b67f36b33ed69cdc11b) succeeded
- See: [docs/users.md](docs/users.md)

**When a put expires, the hosted agent repays the loan with the payout by itself: on 27 December, 80 seconds after the settlement.**
<br>On testnet; the account is ours, and nobody touched the services.

- [transaction `5eddb0f1…`](https://stellar.expert/explorer/testnet/tx/5eddb0f176afc843e1a4998d997627b8f69d534ee4d5456a4cb0e717d7badc3a) succeeded
- [transaction `5aba4f2f…`](https://stellar.expert/explorer/testnet/tx/5aba4f2fbd50a5ee7afe11984058dc61bc45b85b36d8412444da951a66b32bbb) succeeded
- See: [docs/PROOF.md](docs/PROOF.md), [agent/src/loans.ts](agent/src/loans.ts)

## Innovation

**A put repays its owner's Blend loan before it is liquidated, with no action from the owner. An identical loan without it was liquidated nine minutes later: 30 % of its collateral was sold.**
<br>On testnet, on a pool we opened with Blend v2.1's own code; the accounts and the liquidator are ours, the price is XLM's real one. The loans were opened a hair above their limit. The sale also cleared 26.39 USDC of debt, so its net cost was 1.49 USDC: the fall was tiny. Mainnet loans are only read.

- [transaction `8621d121…`](https://stellar.expert/explorer/testnet/tx/8621d1211c72334a7d8dddbcd898ffc449c57cca14fbaa5ac48de409eac57bf8) succeeded
- [transaction `c1d57c44…`](https://stellar.expert/explorer/testnet/tx/c1d57c4466a8c6e7f307cacacb044f99098a399a8894e4357b9d846927e8f431) succeeded
- [transaction `f5ebe70b…`](https://stellar.expert/explorer/testnet/tx/f5ebe70baaae2832edda725645c0e06b5232964ee2487b59409c24eed0f08352) succeeded
- See: [docs/loan-guard.md](docs/loan-guard.md), [docs/PROOF.md](docs/PROOF.md), [agent/src/loans.ts](agent/src/loans.ts), <https://ombrelle.vercel.app/#loans>

**It also stops a liquidation that has already started: opened on Blend, then closed 55 seconds later by a repayment the put paid for.**
<br>Until someone fills the liquidation. The loans were opened close to their limit; XLM's real price did the rest.

- [transaction `1d30478f…`](https://stellar.expert/explorer/testnet/tx/1d30478f1c11eeef60d90afafd959b8c0fa77561008a078768f3e07007f6ade0) succeeded
- [transaction `8be3cf28…`](https://stellar.expert/explorer/testnet/tx/8be3cf287c4d866f3c6be9abb92566fad2574956dfee148016aaf3bc6cdf54ff) succeeded
- [transaction `f84d0f3b…`](https://stellar.expert/explorer/testnet/tx/f84d0f3bcdaeb5544a7e3ba8ab58c4796c0cc20b04c8899b11ca9456697c6a08) succeeded
- See: [deployments/testnet-loan-demo.json](deployments/testnet-loan-demo.json)

**The agent can repay only with money the put earned. We used its real key to repay with the user's own USDC: the contract refused, on-chain. It also refuses to move the collateral, borrow, or make any other call.**

- [transaction `f109e9a1…`](https://stellar.expert/explorer/testnet/tx/f109e9a1021b7819db069bee58547a1c5b1743e94406798f0b300c155833a6a9) **failed, on purpose**
- [`CCKVUKCE…`](https://stellar.expert/explorer/testnet/contract/CCKVUKCEQ45JFIDKMQ6RAGBRO2TDUN5NCWMJIE72SDZBUNPWIN2DFULI) runs code `2af7a6a4f500…` (policy loan guard)
- See: [contracts/ombrelle_policy/loan_guard/src/lib.rs](contracts/ombrelle_policy/loan_guard/src/lib.rs), [contracts/ombrelle_policy/loan_guard/src/test.rs](contracts/ombrelle_policy/loan_guard/src/test.rs), [scripts/loan-demo.ts](scripts/loan-demo.ts)

**The AI only writes rules. The user's own account enforces them: a trade over the limit failed on-chain.**

- [transaction `ccde8c27…`](https://stellar.expert/explorer/testnet/tx/ccde8c279f5712399bbecd12b4acbeddd129f0eb55adb337cd8a7fc8403f0bff) **failed, on purpose**
- See: [contracts/ombrelle_policy/market_limits/src/lib.rs](contracts/ombrelle_policy/market_limits/src/lib.rs), [docs/architecture.md](docs/architecture.md)

**Several makers compete on every request with signed quotes, and anyone can join as a maker without asking us.**
<br>We run every maker live today but one: the builder's brother's, opened from the site with his rules and test money, on our program.

- [transaction `cc99ecb7…`](https://stellar.expert/explorer/testnet/tx/cc99ecb74f773c890f587990db335bb0c7222e0fbbcc452de656dbfbe6701dbb) succeeded
- [transaction `7f443c83…`](https://stellar.expert/explorer/testnet/tx/7f443c8327b45cc88d77c0d9611d2518ccec0432b3f8b6b7d4e2b3509ce9e2df) succeeded
- `ours` in [/api/hosted/makers/CAXOAZFRM7ZDNAZ6MURSBDG2P5BTF4BZANZ3LUYUVMNFXONOU7YDXZPJ](https://merry-measured-bulldog.eur-1.aiven.app/api/hosted/makers/CAXOAZFRM7ZDNAZ6MURSBDG2P5BTF4BZANZ3LUYUVMNFXONOU7YDXZPJ) is `false`
- See: [docs/MAKERS.md](docs/MAKERS.md), [shared/src/rfq.ts](shared/src/rfq.ts)

**The settlement price drops a source that strays, waits rather than guesses, and records every source it used.**

- `settlements.0.used.1.source` in [/api/indexer/settlements](https://merry-measured-bulldog.eur-1.aiven.app/api/indexer/settlements?limit=1) is filled in
- See: [contracts/oracle_guard/src/aggregate.rs](contracts/oracle_guard/src/aggregate.rs), <https://merry-measured-bulldog.eur-1.aiven.app/api/indexer/settlements>

**Payouts can go to Protocol 30 muxed contract addresses, one per client of a custodian.**

- [transaction `67ad8795…`](https://stellar.expert/explorer/testnet/tx/67ad879534de0d580721564fe131c245ce489eb18b7784b9756a06b958853193) succeeded
- [`CCQV33D3…`](https://stellar.expert/explorer/testnet/contract/CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P) runs code `f2870de6a167…` (market)
- See: [docs/PROOF.md](docs/PROOF.md), [contracts/market/src/lib.rs](contracts/market/src/lib.rs)

**A passkey account can add a second key made to resist quantum computers (ML-DSA-65, new in Protocol 30). It then refuses anything its owner signs with the passkey alone. One touch gives both signatures.**
<br>It protects what the owner signs. The agent's key, the makers' quotes and the network's own signatures are still Ed25519. No quantum computer can forge them today. Other Stellar wallets offer ML-DSA accounts too. Added on real devices on 27 December: Touch ID on a Mac, Face ID on an iPhone.

- [transaction `b5e3a68f…`](https://stellar.expert/explorer/testnet/tx/b5e3a68f939783a56b58e2d1caa93b4272f07d05c8a91f28cb115cc4d537852f) succeeded
- [transaction `157c4698…`](https://stellar.expert/explorer/testnet/tx/157c4698b2e01873f7f10a72f3b3607b99006b1972c1188b2f87b12ad6ab58e8) **failed, on purpose**
- [`CBP35TDA…`](https://stellar.expert/explorer/testnet/contract/CBP35TDADSDXE3BFCWKXROQCEJFT2UEWML4JWC334EJEFM6FRIOT53DB) runs code `3aa6e7b326e9…` (mldsa verifier)
- See: [docs/quantum.md](docs/quantum.md), [contracts/mldsa_verifier/src/lib.rs](contracts/mldsa_verifier/src/lib.rs), [app/src/wallet/quantum.ts](app/src/wallet/quantum.ts), [deployments/testnet-quantum.json](deployments/testnet-quantum.json)

## Market fit

**On XLM's real prices since 2019, 278 of 2,722 two-week loans were liquidated alone and 16 with the put and the guard, for 3.9 % of the debt. The same money repaid on day one would have left 181.**
<br>Loans liquidated if XLM falls 26 %. The option prices are our model's: nobody traded XLM options then.

- `rows.2.liquidated_alone` in [docs/data/replay-loans.json](docs/data/replay-loans.json) is `278`
- `rows.2.liquidated_guarded` in [docs/data/replay-loans.json](docs/data/replay-loans.json) is `16`
- `rows.2.prepaid` in [docs/data/replay-loans.json](docs/data/replay-loans.json) is `181`
- See: [docs/replay-loans.md](docs/replay-loans.md), [scripts/replay-loans.py](scripts/replay-loans.py)

**701 million XLM sits in Blend's lending pools on mainnet, nearly all of it as collateral.**
<br>One account is 99.7 % of it. The other loans we saw hold 1.2 million XLM. Pools of protocols derived from Blend are left out.

- `pools.0.xlm_supplied` in [docs/data/blend-xlm.json](docs/data/blend-xlm.json) ≥ 700000000
- See: [docs/blend-xlm.md](docs/blend-xlm.md), [scripts/blend-xlm.ts](scripts/blend-xlm.ts)

**Deribit, the largest crypto options exchange, lists no XLM option.**
<br>Two other Stellar testnet projects, Lusty and Writ, offer XLM options: we are not the first.

- `result.length` in [/api/v2/public/get_instruments](https://www.deribit.com/api/v2/public/get_instruments?currency=XLM&kind=option) is `0`
- See: <https://www.deribit.com/api/v2/public/get_instruments?currency=XLM&kind=option>

**Seven years of 5-day puts replayed, with what they cost when nothing happens: 1.4 % of the XLM covered each time.**
<br>Protection for a period, not for ever: rolled for seven years it costs almost everything.

- `trades` in [docs/data/replay.json](docs/data/replay.json) is `2754`
- `average.cost` in [docs/data/replay.json](docs/data/replay.json) ≤ 0.015
- See: [docs/replay.md](docs/replay.md)

## Code quality

**639 automated tests run on every push, and the live site is checked once a day.**

- `workflow_runs.0.conclusion` in [/repos/Wilivms/ombrelle/actions/workflows/tests.yml/runs](https://api.github.com/repos/Wilivms/ombrelle/actions/workflows/tests.yml/runs?branch=main&status=completed&per_page=1) is `success`
- See: [.github/workflows/tests.yml](.github/workflows/tests.yml), <https://github.com/Wilivms/ombrelle/actions>

**We broke the two main contracts in 1,014 ways to test the tests. 20 changes go unnoticed, and none changes a price, a payout or who is paid.**

- No automatic check: read the document
- See: [docs/DECISIONS.md](docs/DECISIONS.md)

**GitHub builds the contracts from this repository and signs where they came from.**

- `attestations.0.repository_id` in [/repos/Wilivms/ombrelle/attestations/sha256:f2870de6a1673b62d9e4b92e96ae330d9e2528c31e13743f5e18590a98ab5598](https://api.github.com/repos/Wilivms/ombrelle/attestations/sha256:f2870de6a1673b62d9e4b92e96ae330d9e2528c31e13743f5e18590a98ab5598) ≥ 1
- See: [.github/workflows/attest.yml](.github/workflows/attest.yml), <https://github.com/Wilivms/ombrelle/attestations>

**Every design decision is written down with what was rejected and why, and so are the known weaknesses.**

- No automatic check: read the document
- See: [docs/DECISIONS.md](docs/DECISIONS.md), [SECURITY.md](SECURITY.md), [docs/architecture.md](docs/architecture.md)

## What we don't claim

- Being the first options venue on Stellar: Lusty and Writ exist on testnet.
- Organic volume: almost every trade so far is ours, and the public stats leave our checks out.
- Independent makers: we run all of them but one, the builder's brother's, which runs on our program.
- An audit, or readiness for mainnet. The admin key is trusted.
- That the loan guard saves every loan, or that it can act on a mainnet loan.
