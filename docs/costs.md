# What each operation costs

Read on 2026-12-26 from 150 real transactions of the last 7 days on testnet, by `node scripts/costs.ts`. For each operation, the heaviest one seen.

**The heaviest uses 3.6 % of the CPU a mainnet transaction may use** (14.4 of 400.0 million instructions), 10.0 % of the entries it may write, and 5.4 % of the bytes. Limits are read from the network's own settings; testnet's are the same.

| Operation | Seen | CPU, million instructions | Of the limit | Entries written | Bytes written | Median fee, XLM |
|---|---:|---:|---:|---:|---:|---:|
| Buy a put, passkey account or agent | 43 | [14.4](https://stellar.expert/explorer/testnet/tx/f2e38baa6f03a9ff790cf67f87c38ead9dc3781db89b3c577da49e90964fa806) | 3.6 % | 18 | 6,992 | 0.120 |
| Buy a call spread, passkey account or agent | 4 | [14.3](https://stellar.expert/explorer/testnet/tx/4534ee727b73a5b008220b6624ceb0bb41579699ed82aa4e4a40ae7a1bd5b9f3) | 3.6 % | 17 | 5,080 | – |
| Sell a covered call, passkey account or agent | 6 | [14.0](https://stellar.expert/explorer/testnet/tx/1898d4cebfd327dea7bd5a34f80ac687f1172d49c25ad83061842272082192f5) | 3.5 % | 20 | 7,072 | 0.113 |
| Buy back a covered call, passkey account or agent | 2 | [12.5](https://stellar.expert/explorer/testnet/tx/5e1852edc794daf7604122d72ec5ba2712da5f79235dc62daad2203100bf613c) | 3.1 % | 15 | 2,852 | – |
| Sell back a call spread, passkey account or agent | 1 | [11.9](https://stellar.expert/explorer/testnet/tx/5a3fe3946fb9c131bc758234c21d90601e881571f779ef47ee568e7fafe38c65) | 3.0 % | 13 | 2,340 | – |
| Sell back a put, passkey account or agent | 10 | [11.7](https://stellar.expert/explorer/testnet/tx/fbbfc7c0101ab79dee59deff155ca404ebc9039a2d5669df7bd25d3a08995d92) | 2.9 % | 12 | 2,208 | 0.014 |
| Buy a put spread | 1 | [8.7](https://stellar.expert/explorer/testnet/tx/87ca55f7e9aee023e7adc7c89fbadcb308ab8b8a4b3bba28b25916b282cfa564) | 2.2 % | 16 | 4,768 | 0.055 |
| Buy a put | 15 | [8.6](https://stellar.expert/explorer/testnet/tx/f28788450653c28bc5137a81a4d39f9ddeaa1ab6f6a2b3e49fb61915e264b1e4) | 2.1 % | 17 | 5,020 | 0.053 |
| Sell a put | 1 | [7.7](https://stellar.expert/explorer/testnet/tx/da1985315870bedadb21e522621a0f8b9e9dd6d9f42da6f73ebe5c5e3a9ed392) | 1.9 % | 14 | 4,100 | – |
| Settle an expiry (three or four oracles) | 6 | [7.4](https://stellar.expert/explorer/testnet/tx/b63cee8b9a22721df939afb2c6ddd139b39097ac32868a5e4e978e190dc08849) | 1.9 % | 3 | 1,592 | 0.122 |
| Sell a covered call | 1 | [6.2](https://stellar.expert/explorer/testnet/tx/e48f06fd77a26bf97ff59da690a010ded4ca91d751126724c032302a641b2e89) | 1.6 % | 15 | 4,396 | – |
| Sell back a put | 3 | [6.2](https://stellar.expert/explorer/testnet/tx/60976a9c96885cf2119c701b167df8ff62004467bda85c2bff40b5b45dc46ce4) | 1.5 % | 11 | 2,032 | 0.013 |
| Buy back a put | 1 | [4.7](https://stellar.expert/explorer/testnet/tx/706b83a914eb725b864e082cd5e4ed45a1d5520ba9f547d79e529340fc28f607) | 1.2 % | 6 | 972 | – |
| Sell back a put spread | 1 | [4.6](https://stellar.expert/explorer/testnet/tx/989de954453cc122184c0105c53a15063268528c600a8bb30f1be3b7ae1fa81d) | 1.1 % | 6 | 972 | 0.013 |
| Pay a holder of option tokens, after expiry | 40 | [3.5](https://stellar.expert/explorer/testnet/tx/01a64702210edf78776b93d0fc58337e1bcdb2762e62551e855edaa1a3cd4686) | 0.9 % | 5 | 1,296 | 0.007 |
| Burn both sides, take the collateral back | 1 | [3.0](https://stellar.expert/explorer/testnet/tx/5081fc401f7778c5d9e1fb86b2b081945b58e6e8e62859daa5a8845f5e67ad47) | 0.8 % | 8 | 1,548 | – |
| Collect with option tokens | 2 | [2.3](https://stellar.expert/explorer/testnet/tx/787c2695370dacd52db5084ae385ef8502623d2f157ea159a44dd66086b4a9a1) | 0.6 % | 5 | 1,176 | – |
| Collect a payout | 12 | [1.6](https://stellar.expert/explorer/testnet/tx/30e7088e7f8c374baeaadc7ae603386b776ffd65899328f46037669dcc01ef4e) | 0.4 % | 4 | 1,304 | – |

- **A trade does all of this in one transaction:** checks the maker's ed25519 signature, the quote's expiry and nonce, and the caps; moves the premium; locks the collateral; mints two option tokens per series.
- **A passkey account costs about 6 million more:** its contract checks the P-256 signature, and the agent's limits when the agent trades.
- **Fees** leave out the days before 24 December 2026, when testnet's storage rent rose about a thousandfold for everyone: the same trade then cost 200 to 900 XLM. Users paid 0 even then, the gateway paid. Most of the fee is that rent, so these amounts say little about mainnet, whose rent price is its own.
