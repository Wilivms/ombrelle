# Become an Ombrelle maker

Ombrelle is an RFQ venue. A taker (a wallet, the app or the protection agent) asks every registered maker for a price. Each maker answers with a quote it signs off-chain, and the taker fills the best one on-chain with `fill_rfq`. The maker never sends a transaction to trade. It pre-funds a **vault** inside the market contract, and the contract moves premium and collateral from that vault when one of its quotes is filled.

This page is the whole contract between a maker and the venue. A working ~50-line maker is in [`examples/maker-min/`](../examples/maker-min/maker.ts), and it has been filled on testnet ([tx `6d8203bb…`](https://stellar.expert/explorer/testnet/tx/6d8203bba9f205cfb65d5d2df19a778cad792295199802bf22664c8ac0a525cf)).

## 1. Steps

1. **Two ed25519 keys.**
   - A Stellar account (the *maker address*) owns the vault and signs deposits and withdrawals.
   - A *quote key* signs quotes. It can be the same key (as in maker-min) or a separate hot key (as for the makers we run), so that the vault key can stay cold.
2. **Registration.** The market admin calls `register_maker(maker, pubkey)`, where `pubkey` is the 32-byte raw ed25519 quote key. For now, registration is admin-gated (see [Trust assumptions](architecture.md#trust-assumptions)).
   - Rotating the quote key is the same call with a new key.
   - `remove_maker(maker)` deactivates the maker. Its open positions still settle, and its vault can still be withdrawn.
3. **Vault funding.** Deposit with `maker_deposit` (section 4).
4. **Run an RFQ endpoint** that implements section 3.
5. **Get listed.** Add an entry to [`deployments/makers.json`](../deployments/makers.json) with your id, name, operator, address, `rfq_url` and a one-line strategy.
   - The aggregator and the indexer read this file.
   - An entry is used **only if** the contract holds an active quote key for that address. The aggregator verifies every signature against that on-chain key, never against anything in the file. The file can add an endpoint, never a key.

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
  "pricing": { "free-form": "shown to the user" },
  "degraded": false
}
```

**422: a priced "no".** Return `{"detail": {"error": "<code>", "detail": "<text>"}}`. Codes we use include:
- `series_cap`, `expiry_cap`, `maker_collateral`, `maker_premium`;
- `too_close_to_expiry`, `size_out_of_range`, `unknown_series`, `test_series`, `no_bid`;
- `model_unavailable`, `premium_too_small`, `bad_request`.

A 422 counts as a healthy answer.

`GET {rfq_url}/health` should return `{"ok": true, ...}` (optional, for monitoring).

**What the aggregator does** ([`shared/src/rfq.ts`](../shared/src/rfq.ts), used by the agent and `scripts/rfq-fill.ts`):

- **Fan-out.** It sends the request to every enabled, verified maker in parallel, with a **1.5 s timeout** per maker (`RFQ_TIMEOUT_MS`).
- **Verification.** It checks every answer locally:
  - the quote names your address and this market;
  - it answers the request exactly (instrument, side, size, taker);
  - it has not expired;
  - its signature verifies against your **on-chain** key.
- **Dropped answers.** Anything else is dropped with a reason.
- **Cooldown.** A timeout, a transport error or a forged answer (bad signature, wrong maker or wrong market) puts the maker on a **30 s cooldown**, so one slow maker cannot slow every request.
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
- **Testnet resets** wipe everything. On a reset, the admin redeploys and re-registers the makers in `makers.json` (`scripts/deploy.sh`), and you re-fund your vault.

## 6. The makers we run (testnet)

All are **operated by the Ombrelle team** to show competition. Each has its own keys, its own vault and its own pm2 process (`pm2 ls`).

| id | name | strategy | port |
|---|---|---|---|
| `reference` | Ombrelle Reference | GARCH+SVI smile (XLM), Deribit SVI (BTC), Black-76; delta hedged on Noether | 8783 |
| `mistral` | Mistral | same model, 0.6× spread, 0.25× inventory caps, unhedged | 8785 |
| `sirocco` | Sirocco | BTC-focused: 0.5× spread on BTC, 2× on XLM, smaller caps, unhedged | 8786 |
| `maker-min` | maker-min (example) | fixed 80 % vol, mid ± 15 % ([examples/maker-min](../examples/maker-min/maker.ts)); registered but `enabled: false` | 8787 |

A strategy is a `spread_mult` / `cap_mult` per asset in `makers.json`, applied by the quoter (`MAKER_ID=<id> python -m ombrelle_quoter.server`). Live state is at `GET /makers` on the indexer: on-chain key, vault balances, fills and premium volume (test-mode excluded).

## 7. Run the example

```bash
MAKER_SECRET=S... PORT=8787 node examples/maker-min/maker.ts   # or with the ombrelle-mmin identity in the stellar keystore
curl -s -X POST localhost:8787/rfq -d '{"instrument":{"type":"Put","legs":[39]},"side":"buy","size":"100"}'
ONLY=maker-min node scripts/rfq-fill.ts Put 39 buy 100          # fill it on testnet through the aggregator
```
