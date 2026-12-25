# Become an Ombrelle maker

Ombrelle is an RFQ venue. A taker (a wallet, the app or the protection agent) asks every registered maker for a price. Each maker answers with a quote it signs off-chain, and the taker fills the best one on-chain with `fill_rfq`. The maker never sends a transaction to trade. It pre-funds a **vault** inside the market contract, and the contract moves premium and collateral from that vault when one of its quotes is filled.

**No server?** From one sentence, the site can run a maker for you, with your vault and your rules ([`/api/hosted`](api.md#a-maker-of-your-own-apihosted), DECISIONS E24). This page is for makers that run their own program.

This page is the whole contract between a maker and the venue. Registration is **open**: anyone who locks a 100 USDC bond can join, with no permission from us. A working maker that does everything in one command is in [`examples/maker-min/`](../examples/maker-min/maker.ts) (section 7). **The makers running today are all ours** (section 6), including the first one that registered itself.

## 1. Steps

1. **Two ed25519 keys.**
   - A Stellar account (the *maker address*) owns the vault and signs deposits, withdrawals and its registration.
   - A *quote key* signs quotes. It can be the same key (as in maker-min) or a separate hot key (as for the makers we run), so that the vault key can stay cold.
2. **Vault funding.** Deposit at least **100 USDC** with `maker_deposit` (section 4). Deposits are accepted before you register.
3. **Run an RFQ endpoint** that implements section 3, on a public **https** URL on port 443.
4. **Register yourself**, in one transaction signed by the maker address:
   ```bash
   stellar contract invoke --network testnet --source <maker> --id $MARKET -- \
     join_as_maker --maker <G...> --quote_key <32-byte hex ed25519 public key> --rfq_url https://quotes.example.com
   ```
   - The URL must be `https://`, printable ASCII, at most 128 bytes.
   - **The bond.** Your first join moves **100 USDC** from your vault into a separate bond (`maker_bond`); with less than 100 USDC free it fails (`MakerBondTooLow`, #32). Fills can't touch the bond, and it comes back to your vault when you leave (or if the admin removes or re-registers you). It isn't a fee, and nothing slashes it. **You need 100 USDC plus working capital**: the bond backs no quote, your vault does.
   - **Your share of a series.** Self-registered makers may open at most **10 %** of a series' cap each and **50 %** together, counted gross: closing or netting does not give it back (`OpenMakerCapExceeded`, #33; `open_maker_oi(series_id, maker)`). Price your quotes knowing a fill over your share fails.
   - Calling it again rotates your key and URL and keeps the one bond. `leave_as_maker(maker)` unregisters you and returns the bond to your vault: your open positions still settle and pay, and the whole vault can be withdrawn.
   - You can't overwrite a maker the admin registered (`AlreadyMaker`, #30). If the admin removed you with `remove_maker`, you can't rejoin or deposit by yourself (`MakerBanned`, #29).
5. **You are discovered from the chain.** The indexer reads your `maker_joined` event. Within a minute the gateway reads your key and URL back from the contract (`maker_key`, `maker_url`) and starts asking you, with the rules in section 3. Nothing to file with us.

The makers we run are admin-registered (`register_maker`) and listed in [`deployments/makers.json`](../deployments/makers.json) with a name and a strategy. That file can add an endpoint, never a key: every signature is verified against the key the contract holds.

## 2. Quote format and signing

A quote is the contract type `Quote`, a Soroban map with these fields (XDR keys are sorted):

| field | type | meaning |
|---|---|---|
| `maker` | Address | your maker address (the vault owner) |
| `instrument` | enum | `Put(series)`, `CoveredCall(series)`, `CallSpread(lower, upper)` or `PutSpread(lower, upper)` |
| `side` | enum | taker's side: `Buy` (0, the taker pays the premium), `Sell` (1, the taker writes and receives it), `sell_long` (2, the taker sells its LONG tokens back and receives the premium) or `buy_back` (3, the taker buys its SHORT tokens back and pays it) |
| `size` | i128 | underlying units, 7 decimals |
| `premium` | i128 | total premium in USDC, 7 decimals |
| `valid_until` | u64 | unix seconds; at most `max_quote_ttl` (600 s) ahead of the fill. We use 30 s |
| `nonce` | u64 | unique per maker. A filled nonce can never fill again (replay guard) |
| `taker` | Option<Address> | if set, only this address can fill. Set it to the requester's `taker` |
| `underlying` | enum | `XLM` (0) or `BTC` (1); must match the series |
| `expiry` | u64 | the series expiry; must match the series |

**Domain-separated digest.** The quote key signs this 32-byte digest (ed25519, raw 64-byte signature):

```
digest = sha256( "ombrelle.quote.v1"            // ASCII domain tag
               ‖ sha256(network passphrase)     // network id: no cross-network replay
               ‖ XDR(ScVal::Address(market))    // this market only: no cross-deployment replay
               ‖ XDR(ScVal(quote)) )            // the quote above, as a Soroban map
```

The contract exposes this computation as `quote_digest(quote)`, so you can check your encoder by simulating that call. These implementations give identical results:

- TypeScript: [`shared/src/quote.ts`](../shared/src/quote.ts) (`quoteDigest` / `signQuote`)
- Python: [`quoter/src/ombrelle_quoter/quote.py`](../quoter/src/ombrelle_quoter/quote.py)

Test vector: a `Put(25)` quote with taker `null` against market `CCQV33…RT2P` on testnet digests to `a8ff81e5d5098b148be04d6611e05062d1b050a61ad90d7a4577c4c0f5faeb31` (pinned in both test suites).

## 3. RFQ HTTP contract

`POST {rfq_url}/rfq` with a JSON body:

```json
{ "instrument": { "type": "Put", "legs": [39] }, "side": "buy", "size": "500", "taker": "C...or G...or null" }
```

`side` is the **taker's** side and `size` is a decimal string in underlying units.

**200: a signed quote.** `quote` uses the TypeScript JSON form of `Quote` (camelCase, i128/u64 as strings):

```json
{
  "quote": { "maker": "G...", "instrument": { "type": "Put", "legs": [39] }, "side": 0, "size": "5000000000",
             "premium": "2670874", "validUntil": 1797494777, "nonce": "1797494747000001", "taker": "C...",
             "underlying": 0, "expiry": 1797667200 },
  "signature": "<128 hex chars>",
  "digest": "<64 hex chars, optional>",
  "market": "CCQV33...",
  "premium": "0.2670874",
  "unit_price": "0.0005342",
  "pricing": { "free-form": "shown to the user for our makers only" },
  "degraded": false
}
```

`premium` and `unit_price` are informational: the gateway always shows the premium and unit price computed from the signed `quote`, for every maker.

**422: a priced "no".** Return `{"detail": {"error": "<code>", "detail": "<text>"}}`. For a self-registered maker only the code is relayed, and only if it is snake_case (`[a-z][a-z0-9_]{0,39}`), else it shows as `rejected`; the detail is never shown. Codes we use include:
- `series_cap`, `expiry_cap`, `maker_collateral`, `maker_premium`;
- `too_close_to_expiry`, `size_out_of_range`, `unknown_series`, `test_series`, `no_bid`;
- `model_unavailable`, `premium_too_small`, `bad_request`.

A 422 counts as a healthy answer.

`GET {rfq_url}/health` should return `{"ok": true, ...}` (optional): it keeps you shown as online in `/api/status` when nobody has asked you for a quote lately.

**What the aggregator does** ([`shared/src/rfq.ts`](../shared/src/rfq.ts), used by the agent and `scripts/rfq-fill.ts`):

- **Fan-out.** It sends the request to every enabled, verified maker in parallel, with a **1.5 s timeout** per maker (`RFQ_TIMEOUT_MS`).
- **Verification.** It checks every answer locally:
  - the quote names your address and this market;
  - it answers the request exactly (instrument, side, size, taker);
  - it has not expired;
  - its signature verifies against your **on-chain** key.
- **Dropped answers.** Anything else is dropped with a reason.
- **Cooldown.** A timeout, a transport error or a forged answer (bad signature, wrong maker or wrong market) puts the maker on a **30 s cooldown**, so one slow maker cannot slow every request.
- **Self-registered makers** ([`shared/src/openmakers.ts`](../shared/src/openmakers.ts)) are treated as hostile until they answer correctly:
  - your URL is fetched only over https on port 443, and every address its host resolves to must be public (no private, loopback, link-local or internal range). The connection goes to the address that was checked;
  - redirects: only 307/308, at most 2, each checked again;
  - **1.5 s** for the whole exchange, responses up to **16 KiB**, `content-type: application/json`;
  - an invalid answer or a connection error starts a cooldown that **doubles** each time in a row (30 s up to 15 min);
  - a **timeout** is forgiven when it is isolated: at least 20 good answers and 60 s since the last one. Otherwise you are not asked for 60 s, then 120 s, doubling up to 15 min until you have given 20 good answers in a row (DECISIONS E27);
  - each RFQ asks at most **4** self-registered makers, picked at random among the healthy ones (the team's makers are always asked). Makers we host for visitors have 4 places of their own and never take yours;
  - after the usual checks, your quote is dropped if your vault can't back it (the collateral for a fill you write, or the premium you pay), or if it charges the taker more than the option can ever pay (strike × size for a put, width × size for a spread);
  - discovery reads at most 25 vaults per minute, largest first by the indexer's event-derived balance, skips vaults under 1 USDC and 10 XLM, and keeps the 20 largest free vaults: keep your vault funded to be asked;
  - your `pricing` object is not shown to takers.
- **Ranking.** Valid quotes are ranked best first: lowest premium for a buying taker, highest for a selling taker.
  - **Ties** go to the quote valid longer (more time to fill), then to the maker id in alphabetical order. Arrival order never matters.
- **Result.** It returns all valid quotes, the winner, the dropped makers, and a one-line `why`, such as `Mistral won: lowest premium 0.2671 USDC of 3 valid quote(s) vs Ombrelle Reference 0.2790, Sirocco 0.3085`.

The agent writes that line into its decision log.

## 4. Vault: deposit and withdraw

```bash
MARKET=CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P
USDC=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA   # Circle testnet USDC (SAC)
XLM=CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC    # native XLM (SAC)
stellar contract invoke --network testnet --source <maker> --id $MARKET -- \
  maker_deposit --maker <G...> --token $USDC --amount 150000000000          # 15,000 USDC (7 dp)
stellar contract invoke --network testnet --source <maker> --id $MARKET -- \
  maker_withdraw --maker <G...> --token $USDC --amount 10000000000
stellar contract invoke --network testnet --source <maker> --id $MARKET --send=no -- \
  maker_balance --maker <G...> --token $USDC                                 # free balance
```

On testnet, `scripts/get-usdc.sh <identity> <xlm>` buys Circle USDC on the DEX, and friendbot funds the XLM.

**What a fill takes from your vault:**

| you (maker) | you pay | you lock until expiry |
|---|---|---|
| sell a put (taker buys) | — (you receive the premium) | strike × size USDC |
| sell a covered call (taker buys) | — | size XLM |
| sell a call/put spread (taker buys) | — | (upper − lower) × size USDC, the max loss |
| buy any of these (taker sells) | the premium, USDC | nothing (the taker locks the collateral) |

At expiry, anyone can call `settle` and then `claim`, and the keeper does both. The payoff goes to the holder and the rest of the collateral to the writer. The maker's share is credited to its **vault**, not its wallet, while the taker's share goes to the taker's wallet. Locked collateral can't be withdrawn before the position is claimed.

## 5. Risks to understand before quoting

- **Collateral is locked until expiry and settlement.** You can't cancel a filled quote. You are released early only when you hold both legs again, for example by buying LONG back from a taker (`sell_long`): the market then nets the pair and credits its collateral to your vault.
- **A signed quote is a firm offer** until `valid_until`. Any taker it names (or anyone, if `taker` is null) can fill it once. Keep TTLs short, and check your vault before signing: a fill that your vault can't cover fails on-chain.
- **The settlement price is the oracle guard's,** not yours: the median of independent feeds with a TWAP, deviation checks and documented fallbacks ([architecture](architecture.md#oracle_guard-as-built)). You carry the basis between your hedge venue and that price.
- **Admin powers** (pause, upgrade, test-mode series, maker removal) are listed in [Trust assumptions](architecture.md#trust-assumptions).
- **Testnet resets** wipe everything. On a reset, the admin redeploys and re-registers the makers in `makers.json` (`scripts/deploy.sh`); a self-registered maker runs maker-min (or its own setup) again.

## 6. The makers we run (testnet)

All are **operated by the Ombrelle team** to show competition, including the first self-registered one. Each has its own keys and its own vault.

| id | name | strategy | port |
|---|---|---|---|
| `reference` | Ombrelle Reference | GARCH+SVI smile (XLM), Deribit SVI (BTC), Black-76; delta hedged on Noether | 8783 |
| `mistral` | Mistral | XLM from the distribution of its real past returns, BTC from the same Deribit SVI (DECISIONS E25), 0.6× spread, 0.25× inventory caps, unhedged | 8785 |
| `sirocco` | Sirocco | BTC-focused: 0.5× spread on BTC, 2× on XLM, smaller caps, unhedged | 8786 |
| `maker-min` | maker-min (example, 2026-12-17) | fixed 80 % vol, mid ± 15 %; admin-registered, `enabled: false` (kept for its fill proof) | 8787 |
| `open-ganrs7qf5` | maker-min, self-registered, `GANRSEU6…7QF5` (ours) | the same example (fixed 80 % vol, mid ± 15 %), **self-registered** with `join_as_maker`. First run 2026-12-23 from our Mac through a temporary tunnel: joined ([`e0cac81b…`](https://stellar.expert/explorer/testnet/tx/e0cac81b248d3934ac3b24d18224f7247129d6e8acaa290e471a9525736b5781)), filled through the public gateway ([`f3a80a3f…`](https://stellar.expert/explorer/testnet/tx/f3a80a3f71d899a99d94298f1b1bcda8f50d86c819a27e8a19c958d63b133a31)) and from the live site ([`7f443c83…`](https://stellar.expert/explorer/testnet/tx/7f443c8327b45cc88d77c0d9611d2518ccec0432b3f8b6b7d4e2b3509ce9e2df)), left ([`82385a8f…`](https://stellar.expert/explorer/testnet/tx/82385a8fbee50eadd801f7e06fcf416adfe10239cdf8383ef83d58ebfff71f17)). Since 2026-12-23 10:05 UTC it is **hosted on Aiven** (`ombrelle-mm-open`, `https://rapid-fancy-drake.eur-1.aiven.app`, kept up through 2027-02-28) and joined again: deposit ([`253bc6bc…`](https://stellar.expert/explorer/testnet/tx/253bc6bc0548bfed3b884394bea2b71702016ddd1a68d02435022aaf66c50ba6)), `join_as_maker` ([`cc99ecb7…`](https://stellar.expert/explorer/testnet/tx/cc99ecb74f773c890f587990db335bb0c7222e0fbbcc452de656dbfbe6701dbb)). Its `/health` says `operator: Ombrelle team` | 8080 (Aiven) |

A strategy is a `spread_mult` / `cap_mult` per asset in `makers.json`, applied by the quoter (`MAKER_ID=<id> python -m ombrelle_quoter.server`). Live state is at `GET /makers` on the indexer: on-chain key, vault balances, fills and premium volume (test-mode excluded).

## 7. Run the example: from nothing to quoting in one command

```bash
cloudflared tunnel --url http://localhost:8787                 # or any https endpoint that reaches port 8787
node examples/maker-min/maker.ts https://<your-host>          # in a second terminal
```

The script:
1. creates a key (`examples/maker-min/.maker-secret`, mode 0600, git-ignored; `MAKER_SECRET` overrides) and prints only its public address;
2. gets test funds: friendbot XLM, a USDC trustline, then XLM → USDC on the testnet DEX (`SWAP_XLM`, default 500);
3. deposits the USDC and 3,000 XLM (for covered calls) into its vault;
4. calls `join_as_maker` with its key and your URL;
5. serves `POST /rfq` and `GET /health` on `PORT` (default 8787).

While a taker waits, it reads nothing from the network: the spot (every 8 s) and the live series (every minute) are read in the background, and it prices 20 quotes for nobody before it starts serving, because a program's first quotes are its slowest. Do the same in your own maker: 1.5 s covers the internet both ways, and a chain read costs you 100 to 200 ms.

Every step is skipped when already done, so running it again just serves. Within a minute the public gateway asks it for quotes (`POST /api/rfq`), and it shows in `GET /api/makers` with `self_registered: true`.

To stop for good: `node examples/maker-min/maker.ts --leave` calls `leave_as_maker`. The bond goes back to the vault, open positions still settle, and `maker_withdraw` takes the vault out.
