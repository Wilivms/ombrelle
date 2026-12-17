# Ombrelle HTTP APIs

These shapes are a contract with the front end: the front is built from them. A change here must be made in the code (`indexer/src/api.ts`, `agent/src/api.ts`) and in this file together.

## Conventions
- **JSON**, `GET` only on the indexer, CORS `*`.
- **Amounts and prices are decimal strings**, never floats.
  - Amounts and strikes have 7 decimals, the on-chain precision (`"110.0000000"`).
  - Oracle prices have 14 decimals (`"0.11299568962037"`). The raw integer is also in `*_14` fields.
- **Assets** are `"XLM"` or `"BTC"`. **Tokens** are `"USDC"` or `"XLM"`. **Accounts** are `G...` / `C...` strkeys.
- **Times**: expiries are unix seconds plus `expiry_iso`. Ledger times are ISO strings (`listed_at`, `opened_at`, ...).
- **TEST MODE**: test-mode series, their positions and their settlements are excluded everywhere unless `?include_test=1`. Every series, position and settlement carries `test: boolean`. `/stats` never includes them.
- **Tx hashes** are hex. Explorer link: `https://stellar.expert/explorer/testnet/tx/<hash>`.

## Indexer — `http://localhost:8782` (env `INDEXER_PORT`)

The indexer ingests `market` + `oracle_guard` events into its own database, so history outlives the RPC's 7-day event retention.

### `GET /health`
```json
{ "ok": true, "market": "C...", "oracle_guard": "C...", "started_at": "2026-12-17T00:06:07.095Z",
  "last_ingest": 1797466029, "latest_ledger": 6288474, "events_applied": 16, "errors": 0, "last_error": "" }
```
`ok` is false if nothing was ingested in the last 120 s.

### `GET /series`
Query parameters (all optional):
- `asset=XLM|BTC`
- `expiry=<unix>`
- `kind=call|put`
- `status=live|expired`
- `include_test=1`
- `limit` (default 200, max 1000)

Results are ordered by expiry, asset, kind, then strike.
```json
{ "series": [ {
  "id": 1, "asset": "XLM", "kind": "put", "strike": "0.1100000",
  "expiry": 1797494400, "expiry_iso": "2026-12-17T08:00:00.000Z",
  "test": false, "listed_at": "2026-12-16T22:11:39.000Z", "tx_hash": "fa66..." } ] }
```
### `GET /series/:id`
Returns one series object, or 404.

### `GET /expiries`
Upcoming expiries that have listed series (test excluded unless `include_test=1`).
```json
{ "expiries": [ { "asset": "XLM", "expiry": 1797494400, "expiry_iso": "2026-12-17T08:00:00.000Z", "series": 14 } ] }
```

### `GET /positions`
Query parameters (all optional):
- `account=G...` matches holder or writer.
- `status=open|claimed`
- `asset`
- `include_test=1`
- `limit`

Results are newest first.
```json
{ "positions": [ {
  "id": "2",
  "instrument": "CallSpread",
  "legs": [ { "id": 2, "asset": "XLM", "kind": "call", "strike": "0.1150000", "expiry": 1797494400, "...": "series object" },
            { "id": 3, "...": "series object" } ],
  "asset": "XLM", "expiry": 1797494400, "expiry_iso": "2026-12-17T08:00:00.000Z",
  "size": "1000.0000000",
  "premium": "3.0000000", "premium_token": "USDC",
  "holder": "G...", "writer": "G...", "maker": "G...", "taker": "G...",
  "taker_side": "buy",
  "collateral": "10.0000000", "collateral_token": "USDC",
  "status": "open",
  "holder_payout": null, "writer_payout": null, "payout_token": "USDC",
  "opened_at": "2026-12-16T22:12:09.000Z", "open_tx": "077b...",
  "claimed_at": null, "claim_tx": null,
  "test": false } ] }
```
Field notes:
- `instrument`:
  - `Put`: one leg.
  - `CoveredCall`: one call leg. Collateral and payout are in XLM.
  - `CallSpread`: legs `[K1, K2]`, long K1 call and short K2 call.
  - `PutSpread`: legs `[K1, K2]`, long K2 put and short K1 put.
- `size` is in units of the underlying.
- `holder` has the option and `writer` posted the collateral. `taker_side` is from the user's (taker's) point of view.
- After `claim`: `holder_payout + writer_payout = collateral`, in `payout_token`.

### `GET /positions/:id`
Returns one position object, or 404.

### `GET /settlements`
Query parameters: `asset`, `limit`, `include_test=1`. Results are newest expiry first.
```json
{ "settlements": [ {
  "asset": "XLM", "expiry": 1797459600, "expiry_iso": "2026-12-16T22:20:00.000Z",
  "price": "0.11299568962037", "price_14": "11299568962037",
  "rule": "median",
  "used": [ { "source": "reflector_cex", "price": "0.11303257062488", "price_14": "11303257062488", "ts": 1797459600 },
            { "source": "chainlink", "...": "..." }, { "source": "redstone", "...": "..." } ],
  "rejected": [],
  "settled_at": "2026-12-16T22:22:49.000Z", "tx_hash": "01ff...", "market_tx": "01ff...",
  "test": true } ] }
```
Field notes:
- `rule` is one of `pyth_preferred`, `median`, `outlier_dropped`, `extended_window` or `degraded`.
- `source` is one of `reflector_cex`, `chainlink`, `redstone` or `pyth_pro`.
- The Reflector `ts` is the TWAP's end time. For the push feeds, `ts` is the feed's own timestamp.
- `rejected` lists values that were valid but discarded: an outlier, or a Pyth value that no other source corroborated.

### `GET /settlements/:asset/:expiry`
Returns the settlement (or `null` if not settled yet) plus every fixing recorded on chain for that expiry: the audit trail.
```json
{ "settlement": { "...": "as above" },
  "fixings": [ { "source": "chainlink", "price": "0.11299568962037", "price_14": "11299568962037", "ts": 1797457979,
                 "recorded_at": "2026-12-16T22:18:02.000Z", "tx_hash": "ccdc..." } ] }
```
Returns 404 if there is neither a settlement nor any fixing.

### `GET /stats`
For the public dashboard. Test mode is always excluded.
```json
{ "open_interest": { "XLM": "2000.0000000", "BTC": "0.0000000" },
  "open_positions": 2,
  "locked_collateral": { "USDC": "120.0000000" },
  "fills": 2, "premium_volume_usdc": "5.0000000", "traders": 1,
  "settled_expiries": 0, "live_series": 76, "excludes_test_mode": true }
```
`open_interest` is the sum of open position sizes per underlying. A spread counts once at its size.

### `GET /quoter/inventory`
Query parameters: `maker=G...` (default: the deployment's maker) and `include_test=1`.
```json
{ "maker": "G...",
  "vault": [ { "token": "USDC", "balance": "9885.2795600", "updated_at": "..." }, { "token": "XLM", "balance": "1000.0000000", "updated_at": "..." } ],
  "locked_as_writer": [ { "token": "USDC", "amount": "120.0000000" } ],
  "net": [ { "series": { "id": 1, "asset": "XLM", "kind": "put", "strike": "0.1100000", "...": "series object" }, "net_size": "-1000.0000000" } ] }
```
`net_size` is the maker's net option exposure per series: positive means long, negative means short. Each spread is split into its two legs.

## Quoter: `http://localhost:8783` (env `QUOTER_PORT`)
This is the reference market maker (`quoter/`, Python 3.12, FastAPI). Quotes are signed by the maker's quote key and are valid for **30 s**. CORS is `*`.

Unlike the indexer, prices from the quoter are **USD per 1 unit of underlying**, as decimal strings. `premium` is the total, in USDC. The quote object inside a response uses the on-chain shape: 7-dp integer strings, the same as `quoteToJson` in `shared/src/quote.ts`.

### `POST /rfq`
Request:
```json
{ "instrument": { "type": "Put", "legs": [25] }, "side": "buy", "size": "500", "taker": "G... | C... | null" }
```
- `type` is one of `Put`, `CoveredCall`, `CallSpread` or `PutSpread`.
- `legs` are series ids. Spreads take `[K1, K2]` with K1 < K2.
- `side` is the **taker's** side: `buy` or `sell`.
- `size` is in underlying units, within the market's `[min_size, max_size_per_fill]`.
- `taker` is optional. When set, only that address can fill the quote.

200:
```json
{ "quote": { "maker": "G...", "instrument": { "type": "Put", "legs": [25] }, "side": 0, "size": "5000000000",
             "premium": "5245525", "validUntil": 1797467714, "nonce": "1797467684633901", "taker": null,
             "underlying": 0, "expiry": 1797580800 },
  "signature": "<64-byte ed25519 hex>", "digest": "<32-byte hex>", "market": "C...", "valid_for_s": 30,
  "premium": "0.5245525", "unit_price": "0.0010491",
  "pricing": { "mid": "0.0009806", "bid": "0.0009122", "ask": "0.0010491", "half_spread": "0.0000685", "skew": "0.0000000",
               "spot": "0.1130108", "vols": [0.8111], "t_years": 0.003587,
               "greeks": { "delta": -0.280891, "gamma": 61.4, "vega": 0.0022819, "theta": -0.2579897 } },
  "degraded": false }
```
- To fill, pass `quote` + `signature` to `fill_rfq(taker, quote, signature)`. `shared/src/rfq.ts` has `requestQuote`, `verifyQuote` and `fillInvocation`.
- `greeks` are the holder's, per unit. `vols` has one value per vanilla leg.
- `degraded: true` means no hedge venue answered. Spreads are then ×2 and caps ×0.5.

422 (rejected, no quote):
```json
{ "detail": { "error": "series_cap", "detail": "series 19: maker net would be 100000 (cap 20000)" } }
```
`error` is one of:
- `bad_request`, `invalid_instrument`, `unknown_series`, `size_out_of_range`
- `test_series`: TEST MODE series are never quoted.
- `too_close_to_expiry`: less than 10 min left.
- `series_cap`, `expiry_cap`
- `maker_collateral`, `maker_premium`: the maker's vault can't fund the trade.
- `no_bid`, `premium_too_small`, `model_unavailable`

### `GET /surface?asset=XLM|BTC[&expiry=<unix>]`
Indicative (unsigned) prices for every live listed series: puts, and calls as covered calls (XLM only).
```json
{ "asset": "XLM", "spot": "0.1130108", "asof": 1797467700, "indicative": true,
  "series": [ { "series": 25, "kind": "put", "strike": "0.1100000", "expiry": 1797580800,
                "vol": 0.8111, "delta": -0.2809, "bid": "0.0009122", "mid": "0.0009807", "ask": "0.0010492" } ] }
```
`bid` is `null` when the model's bid is not positive.

### `GET /book`
The maker's inventory and risk: vault, net size per series, option delta, hedge delta and the last hedge decision per asset.
```json
{ "maker": "G...", "degraded": false, "degraded_reason": "",
  "vault": { "USDC": "9832.2795600", "XLM": "1000.0000000" },
  "positions": [ { "series": 25, "net_size": "-1000.0000000" } ],
  "assets": { "XLM": { "spot": "0.1130108", "option_delta": 269.08, "hedge_delta": -269.08, "net_delta": 0.0,
                       "hedge": { "book_delta": 269.08, "target": -269.08, "current": -269.08, "actions": [], "degraded": false,
                                  "reason": "within band", "venues": { "noether": { "available": true, "reason": "", "free_collateral": 845.2, "fee_bps": 10.0 } } } } } }
```

### `GET /model`
Current model parameters:
- XLM: GARCH ω/α/β, long-run vol, next-day vol, Reflector 24 h realised vol, vol risk premium, floor, smile η/ρ, data source.
- BTC: one SVI slice per Deribit expiry (a, b, ρ, m, s, ATM vol).

### `GET /health`
```json
{ "ok": true, "maker": "G...", "market": "C...", "signer": "G...", "models": { "xlm_asof": 1797467880.3, "btc_asof": 1797467880.3 },
  "book_age_s": 7.2, "degraded": false, "degraded_reason": "", "errors": {} }
```
