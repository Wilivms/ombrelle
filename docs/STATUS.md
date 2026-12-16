# STATUS — handoff between sessions

_Last update: 2026-12-16 (session 1: setup + recon). Deadline: 2026-12-29 20:00 UTC._

## Done
- Repo initialised, remote `origin` = github.com/Wilivms/ombrelle, `.gitignore`, CLAUDE.md committed and pushed.
- Toolchain: stellar CLI upgraded 28.1.0 → **30.0.1**; libfaketime 0.9.14 installed; rustc 1.100.0 + `wasm32v1-none`; node 25.2.1; pnpm 10.24.0; python 3.14.2. Testnet = protocol 30 → soroban-sdk **30.0.0**.
- OZ skills + stellar-dev skills installed and read.
- Testnet identities (friendbot-funded, keys in `~/.config/stellar`): ombrelle-admin `GBPJCPTQ…7ZVA`, ombrelle-mm `GBXDBMMA…7XGA`, ombrelle-keeper `GBNIZ4AG…GVX5`, ombrelle-agent `GAAKY6ES…25I46`, ombrelle-user1 `GDVBXUCD…4V7` (full addresses in research.md §1).
- Recon: `docs/research.md`. Architecture: `docs/architecture.md`. Oracle poll log: `docs/data/oracle-poll-2026-12-16.csv`.

## Contract IDs (ours)
None deployed yet.

## External IDs we depend on (testnet)
- USDC (Circle) SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` (issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`)
- XLM native SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`
- Reflector CEX `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`
- RedStone multi-feed `CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3`
- Chainlink proxy `CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4` (XLM `017be2f55a000332…`, BTC `01a0b4d920000332…`)
- Pyth Pro verifier `CAYFT5JE3UQTKT4Q6ZOZK4FXVYVT6RE3MFC7STA4UB6WAEGBT65MRU52` (needs API key)
- Noether market `CBHHWFAYLB3SXJCE232DC6WNSK74IBEOROAGCI2AFBA2H5NQOH2KYKNN`, Noether test USDC `CA63EPM4EEXUVUANF6FQUJEJ37RWRYIXCARWFXYUMPP7RLZWFNLTVNR4`
- OZ spending-limit policy `CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5`; account WASM `c514d35e…b9e1`

## Tx hashes
None yet (recon was read-only).

## Blocked on Wiliams
See the decisions list in the session-1 report: Channels API key, Pyth key, LLM API key, hosting, Q1/Q2.

## Next (session 2)
1. Contracts workspace: `market` + `oracle_guard` (sdk 30) with unit tests; `ombrelle_policy` (sdk 28, stellar-accounts =0.8.0).
2. Seed Circle USDC via DEX path payment for mm/user1/agent.
3. Deploy to testnet, first RFQ fill end-to-end, record tx hashes here.
