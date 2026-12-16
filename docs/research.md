# Ombrelle — Recon (2026-12-16)

Every fact below was verified on Stellar testnet with read-only calls (simulation, `--send=no`) or read from the cited source on 2026-12-16. Raw scratch logs: `docs/data/`.

## Summary table

| # | Item | Status | Key IDs / numbers | Recommendation |
|---|---|---|---|---|
| 1 | Toolchain | **usable** | rustc 1.100.0, stellar CLI 30.0.1, soroban-sdk 30.0.0, testnet = protocol 30 | Workspace on soroban-sdk 30.0.0; policy crate on 28 (see §5) |
| 2 | Testnet reset | **risk: no date announced** | No reset left in 2026; 2027 dates not announced; ≥2 weeks notice | One-command redeploy + reseed script; watch status page |
| 3a | Reflector CEX/DEX feed | **usable (primary)** | `CCYOZJ…RN63`, XLM+BTC, 14 dp, 5-min buckets, 24 h history, `price(asset, ts)` | On-chain TWAP source |
| 3b | RedStone multi-feed | **usable** | `CBIHT4…BK3`, XLM+BTC, 8 dp, ms timestamps, 3-signer threshold, only 10 history entries | Second source, spot read + staleness check |
| 3c | Chainlink Data Feeds | **usable** | proxy `CBUF6I…6O4`; XLM/USD `017be2f55a0003320…0`, BTC/USD `01a0b4d9200003320…0`; 18 dp | Third source |
| 3d | Pyth Pro (Lazer) | **partial (needs API key)** | verifier `CAYFT5…MRU52`; XLM id 23, BTC id 1; key from free Pyth Terminal account | Add as exact-time pull source if Wiliams gets a key |
| 3e | Band | **not available** | `CBRV5Z…MJF` not on ledger | Drop |
| 3f | DIA | **not available** | `CAEDPE…5IFP4` not loadable via RPC; no XLM anyway | Drop |
| 4 | Circle testnet USDC | **usable** | `USDC:GBBD47IF…FLA5`, SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`, 7 dp | Use real Circle USDC; acquire via faucet or DEX path payment |
| 5 | OZ Smart Account + policies | **usable, needs 1 custom policy** | stellar-accounts 0.8.0 (sdk 28); testnet spending-limit policy `CC3CEY…PA5` | Agent rule = CallContract(market) + custom Ombrelle policy |
| 6 | Smart Account Kit | **usable** | npm `smart-account-kit` 0.11.1, account WASM `c514d35e…b9e1` | Passkey wallets in app |
| 7 | OZ Channels (relayer) | **usable (needs API key)** | `https://channels.openzeppelin.com/testnet`, `@openzeppelin/relayer-plugin-channels` 0.21.1 | Server-side proxy |
| 8 | Event indexing | **build our own** | RPC retention 120,960 ledgers (~7 d); ≤10,000 ledgers scanned per getEvents call | Small TS indexer → SQLite |
| 9a | Noether (hedge) | **usable on testnet** | market `CBHHWFAYLB3SXJCE232DC6WNSK74IBEOROAGCI2AFBA2H5NQOH2KYKNN`, XLM+BTC perps, 25x, own test USDC | Primary hedge adapter |
| 9b | Zenex (hedge) | **not on testnet** | mainnet only (XLM-USD) | Adapter interface only if testnet appears; otherwise drop |
| 9c | Stellars Finance (hedge) | **dormant** | testnet contracts exist (Jan 2026), 0 events in 7 d, website down | Don't rely on it |
| 10 | Deribit public API | **usable** | 1,050 BTC options, 11 expiries, no auth; no XLM options | SVI calibration source for BTC |

---

## 1. Toolchain & versions

| Tool | Found | Now | Source |
|---|---|---|---|
| rustc / cargo | 1.100.0 | 1.100.0 (≥1.84 needed for `wasm32v1-none`) | skill `smart-contracts/SKILL.md` |
| wasm target | `wasm32v1-none` installed | ok | same |
| stellar CLI | 28.1.0 | **30.0.1** (`brew upgrade stellar-cli`) | https://developers.stellar.org/docs/networks/software-versions |
| soroban-sdk (crates.io latest) | — | 30.0.0 | https://crates.io/crates/soroban-sdk |
| @stellar/stellar-sdk | — | 17.5.0 on npm (docs list 17.4.0) | npm, software-versions page |
| node / pnpm / python3 | 25.2.1 / 10.24.0 / 3.14.2 | ok (SAK needs node ≥22.12) | https://github.com/stellar/smart-account-kit |
| faketime | missing | libfaketime 0.9.14 (`brew install libfaketime`) | — |

Testnet runs **protocol 30** (RPC `getVersionInfo`: `30.0.1`, captive core 30.0.0). Note: SDK major tracks protocol; building with sdk 30 requires CLI ≥ 30 (`smart-contracts/SKILL.md`).

**faketime on macOS**: works for Homebrew binaries (`node`, `python3`): verified `faketime '2027-01-31 12:00:00' node -e …` → `2027-01-31T11:00:01Z`. Does **not** work on SIP-protected `/bin/*` (e.g. `/bin/date`). Date tests must therefore run through node/python entry points. Soroban contract tests use `env.ledger().set_timestamp()` instead of faketime.

Skills: `openzeppelin/openzeppelin-skills` installed/updated in `~/.claude/skills` (setup-stellar-contracts, develop-secure-contracts, upgrade-stellar-contracts…) and stellar-dev skills (smart-contracts, dapp, data, assets…). Read and followed: pin OZ crates with `=`, build with `stellar contract build`, extend instance TTL ourselves.

Testnet identities (keys in `~/.config/stellar`, never in repo), all friendbot-funded:

| Name | Address |
|---|---|
| ombrelle-admin | `GBPJCPTQDC4IYV3PNDNMZPXUUOHGE65NV4VDBL6K5TREIRZFEJGY7ZVA` |
| ombrelle-mm | `GBXDBMMABVGUF6BGCDHT4XY2N4XMUURTS3DRXAWNAS4S7LFS2GIB7XGA` |
| ombrelle-keeper | `GBNIZ4AGONFPOTJX6JQRHO3SL76N4CWYKW7O3GTVTK63CU4LYSQCGVX5` |
| ombrelle-agent | `GAAKY6ESRGUGNPTICEXP36JZVSAZ5KBAAZIXAEFE5GXXHXVQ4Q625I46` |
| ombrelle-user1 | `GDVBXUCDYX5INKEK47R674IDX67LIJ2NLNVW4SPQIDEJ27BPXB4QB4V7` |

## 2. Testnet reset

- "Testnet resets typically happen 2-4 times per year at 17:00 UTC and are announced at least two weeks in advance on the Stellar Dashboard and through several developer community channels."
- "**There are no more resets scheduled for 2026. Scheduled reset dates have not yet been announced for 2027.**"
  Source: https://developers.stellar.org/docs/networks#testnet-and-futurenet-data-reset (also https://developers.stellar.org/docs/build/guides/basics/automate-reset-data: "approximately quarterly").
- A Raven/Lumenloop news search for a 2027 reset announcement found nothing.
- Status page for announcements: https://developers.stellar.org/docs/tools/developer-tools/network-status

**Consequence:** no reset can hit before 30 Dec 2026 (it would need 2 weeks' notice, and none is scheduled for 2026). A reset in January 2027 is possible with ≥14 days' notice. **Status: risk.** **Recommendation:** `scripts/redeploy.sh` (deploy all contracts, reseed identities, USDC, series, quoter inventory), a README note, and a keeper check that alerts if the deployed contract IDs vanish.

## 3. Oracles (testnet)

Interfaces were fetched with `stellar contract info interface`, and values read on 2026-12-16 ~21:00 UTC (ledger time 1797454804).

### 3a. Reflector — External CEXs & DEXs — `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63` — **usable**
- SEP-40. `base()` = `{"Other":"USD"}`, `decimals()` = **14**, `resolution()` = **300 s**, `history_retention_period()` = **86400 s**, `cache_size()` = 2, `version()` = 7.
- Assets include `{"Other":"XLM"}` and `{"Other":"BTC"}` (16 total).
- `lastprice(XLM)` = 11313684921346 → **$0.113137** @ 1797454800; `lastprice(BTC)` = 4378654585023555518 → **$43,786.55**.
- `last_timestamp` = current 5-min bucket, so it is live. Every 5-min bucket is filled (`prices(XLM, 20)` gaps all = 300 s).
- `prices(asset, n)` returns at most ~20 records (n ≥ 50 → `null`). **`price(asset, ts)` works for any bucket within 24 h** (verified 20 h back). That makes an on-chain TWAP over 5-min buckets possible, **but only within 24 h of expiry**.
- Docs: https://developers.stellar.org/docs/data/oracles/oracle-providers · https://reflector.network/docs
- The Reflector "Stellar Mainnet DEX" feed `CAVLP5…6HLP` is live too (same interface), but it is not independent from SDEX and isn't counted as a separate source.

### 3b. RedStone multi-feed adapter — `CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3` — **usable**
- `read_price_data_for_feed("XLM")` → `{price: 11295351, package_timestamp: 1797453650000 (ms), write_timestamp: …}` → **$0.11295**; BTC → 4385480000000 → **$43,854.80**. 8 decimals (per BTC feed `decimals()` = 8).
- `unique_signer_threshold()` = 3. `read_price_history(feed, limit)` keeps only **10** entries.
- Per-asset BTC feed `CA4ANRUJ…PC3L`: `read_price_data` returns the same data as the multi-feed.
- Docs: https://docs.redstone.finance/docs/technical-reference/non-evm-chains/stellar/

### 3c. Chainlink Data Feeds proxy — `CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4` — **usable**
- Not SEP-40. `latest_round(data_id: BytesN<32>, decimals: u32) -> Round {answer: I256, round_id, timestamp}`; answers are stored at 18 dp, so pass 18 (https://developers.stellar.org/docs/data/oracles/oracle-providers#chainlink).
- Chainlink's own docs pages (docs.chain.link/data-feeds/stellar) returned 404. I found the **data_ids on-chain**: the proxy's `get_cache()` = `CAVLZXJDRGOS6UZ7BHYTYW7STQMZIOCUJIVRMT7JE7T5F6JIA3LPAOVW`, whose `FeedUpdated` events carry `data_id` as a topic. `description()` was then called on each:
  - **XLM/USD**: `017be2f55a000332000000000000000000000000000000000000000000000000` → 112985892304462800 → **$0.112986** @ 1797453599
  - **BTC/USD**: `01a0b4d920000332000000000000000000000000000000000000000000000000` → **$43,806.50** @ 1797450584
  - also ETH/USD `01d585327c…`, LINK/USD `0101199b3b…`, XAUM `0197aabf9c…`
- `get_round(data_id, round_id, decimals)` gives history by round.

### 3d. Pyth Pro (Lazer) verifier — `CAYFT5JE3UQTKT4Q6ZOZK4FXVYVT6RE3MFC7STA4UB6WAEGBT65MRU52` — **partial**
- Pull model: `verify_update(data: Bytes) -> Result<Bytes, ContractError>`. One trusted signer is live (`list_trusted_signers` → `03a4380f…155b`, expires 9999999999).
- **An access token is needed to fetch signed updates**: "API keys are required for Pyth Pro websocket connections and for authenticated HTTP endpoints". To get one: "Sign up for a free Pyth Terminal account" (https://app.pyth.com), then "View your API key" (https://docs.pyth.network/pro/acquire-api-key). Whether the free account has a usable data tier is not stated (pricing: https://www.pyth.network/pricing).
- Feed IDs from the public symbols endpoint `https://pyth.dourolabs.app/v1/symbols`: **BTC/USD = 1**, **XLM/USD = 23** (exponent −8).
- Format `leEcdsa` (secp256k1, verified host-side). Stellar fee = 0 (https://docs.pyth.network/pro/on-chain-fees).
- **Historical exact-time signed update**: `POST https://pyth-lazer.dourolabs.app/v1/price` with `timestamp` in µs (https://docs.pyth.network/pro/use-prices-on-blockchain). This is ideal for settlement at exactly T.
- Crate `pyth-lazer-stellar-sdk` 0.5.0 depends on **soroban-sdk ^26.1**, which won't build with our sdk 30 workspace. The fix is to call the verifier via `env.invoke_contract` and parse the documented payload ourselves.
- Docs: https://docs.pyth.network/price-feeds/pro/integrate-as-consumer/stellar

### 3e/3f. Band `CBRV5ZEQ…MJF` / DIA `CAEDPEZD…5IFP4` — **not available**
- Band: `Contract not found` from the CLI, and stellar.expert says "Contract was not found on the ledger".
- DIA: the CLI cannot load the contract (stellar.expert has a record with 0 invocations). It has no XLM feed anyway (https://developers.stellar.org/docs/data/oracles/oracle-providers).

### Measured update frequency
1. **Long window (on-chain history)**:
   - Chainlink, from all `FeedUpdated` events in the RPC's 7-day window:
     - XLM/USD: n=272 over 167 h, median gap **18 min**, p90 **90 min**, max **4.7 h**
     - BTC/USD: n=243 over 166 h, median **24 min**, p90 **93 min**, max **7.8 h**
   - RedStone, stored history (last 10 updates): XLM median **19 min**, p90 73 min, max 1.9 h; BTC median 16.5 min, max 57 min.
   - Reflector: every 5-min bucket present (fixed cadence).
2. **Live poll** (every ~50 s for 60 min, `docs/data/oracle-poll-2026-12-16.csv`): see "Live poll results" below.

Agreement at 21:00 UTC, XLM: Reflector 0.113137 / RedStone 0.112954 / Chainlink 0.112986 (spread 0.16 %); BTC: 43,786.55 / 43,854.80 / 43,806.50 (0.16 %).

**Recommendation:** Reflector (TWAP via `price(asset, ts)`) + Chainlink + RedStone as three independent sources; Pyth as a fourth, exact-time source if we get a key. Push feeds are deviation-triggered, so a value up to several hours old is normal and does not by itself mean the feed has failed. See the staleness rules in architecture.md.


**Run 2** (60 min, 2026-12-16 21:23–22:23 UTC, `docs/data/oracle-poll-2026-12-16-run2.csv`):
- Reflector CEX updated every 300 s exactly (13 buckets) for XLM and BTC.
- Chainlink XLM had 2 updates (gaps 50 and 23 min); RedStone XLM matched them within about 30 s.
- Chainlink BTC and RedStone BTC each had 1 update in the hour; the gap to the previous one was 97 and 83 min.
- At the end of the run, the deviation-triggered feeds were 30 min old (XLM) and 56 min old (BTC). This confirms the per-source `max_age` of 8 h and the Reflector TWAP as backbone.
- The same three sources settled the TEST MODE series at 22:20 UTC within 0.08 % of each other.

## 4. Testnet USDC (Circle)

- Circle testnet USDC on Stellar: `USDC-GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` (https://developers.circle.com/stablecoins/usdc-contract-addresses).
- SAC (computed with `stellar contract id asset`, then verified live with `name()` and `decimals()` = 7): **`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`**.
- Faucet https://faucet.circle.com: "20 USDC on testnet every 2 hours, per address, and per blockchain", no account needed. Stellar's presence in the dropdown is unverified (the page is JS-rendered), and the recipient needs a USDC trustline first (https://developers.circle.com/stablecoins/quickstarts/setup-usdc-trustline-stellar.md).
- **Alternative found, no captcha:** testnet SDEX has liquidity (best bid 50,626 USDC @ 0.108 USDC/XLM; Horizon strict-send path 1,000 XLM → 2,295 USDC via an AMM pool). Friendbot XLM can be swapped for real Circle test USDC with a path payment. This was not yet executed (recon only).
- **Recommendation:** use Circle USDC (more credible than our own token). Seed the MM, users and agent by trustline + path payment from friendbot XLM. Fall back to our own SAC token only if the DEX liquidity disappears (trade-off: we'd control the supply, but it looks less real to judges).

## 5. Soroban contract facts

- **ed25519**: `env.crypto().ed25519_verify(&BytesN<32> pk, &Bytes msg, &BytesN<64> sig)` panics on failure (https://developers.stellar.org/docs/build/smart-contracts/example-contracts/simple-account, https://developers.stellar.org/docs/build/guides/auth/check-auth-tutorials). Quote message = canonical XDR of a `Quote` struct (network id + contract id + fields). The MM key is registered in the market contract.
- **Auth**: `addr.require_auth()` / `require_auth_for_args`. Atomic multi-party moves follow the atomic-swap example: taker auth + signed quote, with MM funds pulled under a pre-approved allowance or MM vault balance (https://developers.stellar.org/docs/build/smart-contracts/example-contracts/atomic-swap).
- **Live testnet limits** (`stellar network settings`; page https://developers.stellar.org/docs/networks/resource-limits-fees points there):
  - WASM ≤ **131,072 B**
  - tx ≤ **400M instructions**, 40 MiB memory
  - ≤ **200 read and 200 write entries** per tx, 400 footprint entries, read ≤ 200 KB, write ≤ 132 KB
  - entry ≤ 64 KiB, key ≤ 250 B
  - events ≤ **16 KiB** per tx
  - persistent TTL min **120,960** ledgers (~7 d), max **3,110,400** ledgers (~180 d)
  - temporary TTL min 720
  - 5 s ledgers

  What could bite: settlement over many positions in one tx means **settle per series and let holders claim per position** (pull model), or batch.
- **Storage**: instance storage for config and admin (bounded). Persistent for series, positions, quote nonces and fixings. Temporary for used-nonce replay protection, with TTL ≥ quote expiry (https://developers.stellar.org/docs/build/guides/storage/choosing-the-right-storage). Positions open until end of Jan 2027 need ~45 d of TTL: extend to ≥60 d on creation (well under the ~180 d max), and the keeper re-extends. Archived entries are auto-restored by simulation (restore footprint).
- **OZ smart account** v0.8.0 pins **soroban-sdk 28.0.0**. Only main / v0.9.0-rc.1 (unaudited) uses 30.0.0 (`OpenZeppelin/stellar-contracts` tag v0.8.0 Cargo.toml).

## 6. Smart accounts (OZ Smart Account + Smart Account Kit)

Sources: https://docs.openzeppelin.com/stellar-contracts/accounts/{smart-account,context-rules,signers-and-verifiers,policies,agent-wallet}, https://github.com/stellar/smart-account-kit.
- **ContextRuleType**: `Default`, `CallContract(Address)`, `CreateContract(BytesN<32>)`, `CreateContractExternalRef(Address, String)`.
  - A rule has a name (≤20 B), `valid_until: Option<u32>` (**ledger sequence**), ≤15 signers and ≤5 policies.
  - The client picks the rule ids explicitly in `AuthPayload { signers, context_rule_ids }`.
- **Signer**: `Delegated(Address)` | `External(verifier: Address, key: Bytes)` (ed25519 32 B key; WebAuthn secp256r1 65 B key).
- **Policy trait**: `enforce(e, context, authenticated_signers, context_rule, smart_account)`, `install(...)`, `uninstall(...)`. Panic = deny. Storage is keyed by (account, rule id).
- **Built-in policies**:
  - `simple_threshold`
  - `weighted_threshold`
  - `spending_limit`: `SpendingLimitAccountParams { spending_limit: i128, period_ledgers: u32 }`. It only allows `transfer` calls, and only on a `CallContract` rule, as a rolling window with ≤815 history entries.
- **Testnet deployments** (SAK `docs/deployments-stellar-accounts-0.8-2026-10-25.md`): account WASM hash `c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1`; spending-limit policy `CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5`; threshold `CAZ2WFUD…VS4S`; weighted `CDBYLFLU…2LCKE`.
- **Can the agent get a restricted signer? Yes**, as in the OZ "agent wallet" walkthrough: a rule `CallContract(X)` + `valid_until` + agent `External(ed25519_verifier, agent_pk)` + policy.
  - **Gap:** `spending_limit` understands only token `transfer`, not "notional/premium per period" on *our* market call.
  - Because the market pulls USDC from the account, the account's `__check_auth` also sees the USDC `transfer` sub-context, which needs its own rule.
  - **Plan:** rule A = `CallContract(market)` + custom **`ombrelle_policy`** (decodes `fill_rfq` args: max notional / max premium per period, allowed underlyings, side). Rule B = `CallContract(USDC SAC)` + custom transfer-to-allowlist check (`to == market`) + amount cap. Both have `valid_until` = policy expiry and the same agent signer. Built-in `spending_limit` alone on USDC is not safe: it would let the agent transfer to itself within the limit.
- **Smart Account Kit**: npm `smart-account-kit` **0.11.1**, Node ≥22.12, deploys the v0.8.0 account, passkey (WebAuthn) signers, `kit.rules`, `kit.policies`, `relayerUrl` for gasless. The SAK README says "Unaudited integration software".
- Guestbook tutorial (https://developers.stellar.org/docs/build/apps/guestbook/overview, code https://github.com/ElliotFriend/ye-olde-guestbook) is the reference for passkey + SAK + Channels, with the API key kept in server-only code.

## 7. Fees: OpenZeppelin Channels (managed relayer)

- Testnet endpoint `https://channels.openzeppelin.com/testnet`. API key: a GET on `https://channels.openzeppelin.com/testnet/gen` returns a fresh key (HTTP 201).
- Client: `@openzeppelin/relayer-plugin-channels` **0.21.1**, with `submitSorobanTransaction({func, auth})` (recommended) or `submitTransaction({xdr})`.
- Fee-bumped from OZ's fund account. "Free to use (fair use)". Per-key **fee cap in stroops, reset 24 h after first tx** (`FEE_LIMIT_EXCEEDED`); `POOL_CAPACITY` → retry; timeout ≤30 s.
- **Server-side only**: the SDK triggers CORS errors in the browser, and the key must stay secret.
- Sources: https://developers.stellar.org/docs/tools/openzeppelin-relayer, https://docs.openzeppelin.com/relayer/guides/stellar-channels-guide, status https://status.channels.openzeppelin.com/
- Note: while researching, a fetch of `/testnet/gen` minted one unused key that was not stored. A key for the project still has to be generated and saved in `.env`.

## 8. Event indexing

- RPC keeps events for `history-retention-window`, default **120,960 ledgers ≈ 7 days**. `getHealth` returns the oldest ledger. One `getEvents` call "scans at most 10,000 ledgers" and returns 100 events by default, so follow the `cursor` (https://developers.stellar.org/docs/build/guides/events/ingest).
- **Recommendation:** a small TS indexer that polls `getEvents` with a cursor, filters on our contract IDs, stores rows idempotently by event `id` in SQLite, and serves the dashboard API. The dashboard reconciles current state (OI, locked collateral) from contract storage (`getLedgerEntries` / view functions), so events are history, not truth. Third-party alternatives (Mercury, indexers page) are not needed.

## 9. Hedge venues

| Venue | Testnet | Evidence | Markets | Programmatic |
|---|---|---|---|---|
| **Noether** | **live** | Gateway `/v1/health` (https://noether-api.proudmeadow-533cf0d8.germanywestcentral.azurecontainerapps.io/v1/health): network testnet, market **`CBHHWFAYLB3SXJCE232DC6WNSK74IBEOROAGCI2AFBA2H5NQOH2KYKNN`**, vault `CBSWA5P7…BSYE`, router `CBDVQKYE…T44LG`, test USDC **`CA63EPM4EEXUVUANF6FQUJEJ37RWRYIXCARWFXYUMPP7RLZWFNLTVNR4`** (their own token, not Circle), 52 open positions | `get_asset_risk(XLM)` / `get_asset_risk(BTC)` both configured: max_leverage 25, im 4 %, mm 2 % | Direct: `open_position(trader, asset: Symbol, collateral: i128, leverage: u32, direction: Long/Short, acceptable_price: i128)`, `close_position(trader, position_id, acceptable_price)`. REST: `POST /v1/orders/prepare` → unsigned XDR → `POST /v1/tx/submit` (https://docs.noether.exchange/developers). Last market event in window: 2026-12-11. Unaudited (Zellic audit in progress, per its README). |
| **Zenex** | **no** | Docs list mainnet only: factory `CAAV74JF…KBR3`, XLM-USD market `CCFAGINF…P5ZB` (https://zenex-docs.pages.dev/deployments/contract-addresses). No testnet IDs published. | XLM-USD only | n/a on testnet |
| **Stellars Finance** | **dormant** | `deployments/testnet.json` (2026-01-21) in https://github.com/quinn-eschenbach/stellars-finance: position-manager `CC7FNQ3T…LK5BM`, market-manager `CDMLRIQT…RDZT` (interfaces load), but **0 events in the 7-day window**; stellars.finance DNS fails | BTC/ETH/XLM planned | `open_position`, `close_position` exist |

**Recommendation:** hedge-venue interface with a **Noether adapter** (real, testnet, XLM+BTC). Keep Zenex and Stellars Finance as documented "unavailable" adapters that report `unavailable` at runtime (no fake fills). Noether uses its own test USDC, so the quoter needs a separate Noether collateral balance: get it from Noether's faucet or ask them. The quoter must cap hedge size and degrade (wider spreads, tighter caps) when Noether is down, which is plausible given an unaudited testnet.

## 10. Deribit public API (BTC smile for SVI)

- `GET https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=BTC&kind=option` (no auth) returned **1,050 instruments**, all with `mark_iv` (in %), 988 with bid & ask. Expiries: 17/18/19/20/25 DEC26, 1JAN27, 29JAN27, 26FEB27, 26MAR27, 25JUN27, 24SEP27. `underlying_price` = per-expiry forward.
- `public/get_instruments?currency=BTC&kind=option` gives strikes and expiries (1 req/s limit). `public/ticker` gives bid/ask IV and greeks (1 req/s per IP, burst 5). `public/get_index_price?index_name=btc_usd`. `public/get_volatility_index_data` gives DVOL.
- Default unauthenticated limit ≈20 req/s; error 10028 if exceeded (https://docs.deribit.com/articles/rate-limits.md).
- `currency=XLM`: empty result, so **no XLM options exist**. That confirms the GARCH approach for XLM.
- Data-quality caveats: some wing strikes show capped `mark_iv` = 168.52 (filter these out), and deep OTM rows can have null bid/ask.

## Live poll results

Run 1 (`docs/data/oracle-poll-2026-12-16.csv`): 36 polls over **19 min** (cut short by a session restart).

| Source | Asset | Distinct updates in 19 min | Gap | Age of value seen (max) |
|---|---|---|---|---|
| Reflector CEX | XLM / BTC | 5 / 5 | exactly 300 s | 323 s |
| RedStone | XLM | 1 (no new update) | — | 41 min |
| RedStone | BTC | 1 (no new update) | — | 78 min |
| Chainlink | XLM | 1 (no new update) | — | 42 min |
| Chainlink | BTC | 1 (no new update) | — | 92 min |

This is consistent with the 7-day history above: Reflector runs on a fixed 5-min cadence, while RedStone and Chainlink are deviation-triggered and often an hour or more old. Run 2 (full 60 min, `oracle-poll-2026-12-16-run2.csv`) is in progress, and STATUS.md will note its result.
