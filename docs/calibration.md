# Pricing calibration

_Generated 2026-12-22T18:39:41.000Z by `node scripts/calibration.ts` from public data (period 2026-12-16T22:11 → 2026-12-22T18:39 UTC). Raw numbers and every fill: [data/calibration.json](data/calibration.json). The gateway serves a compact version at `GET /api/calibration`._

## Read this first

- Few days of data: the venue went live on testnet on 2026-12-16, with daily expiries. Every number here has a wide error bar; none is statistically significant yet.
- Testnet: USDC and the options are test assets, and nobody trades to make money. Fills come from the protection agent, our demos, smoke tests and judges, not from an organic market.
- Our own makers: the Reference, Mistral and Sirocco makers are all operated by the Ombrelle team (Mistral and Sirocco use the reference model with other spreads and caps). Their competition is real, their independence is not.
- Implied vols are flat vols backed out of the filled premium (Black-76, forward = spot, r = 0, spot = the Kraken close before the fill); for spreads one vol prices both legs, and fills whose premium is outside the vol range are left out of the vol averages.
- Realised vol uses Kraken 15-minute closes over the option's life; payouts use the on-chain settlement price (median of the oracle sources).

## Quoted implied vol vs realised vol

Implied vol is backed out of each filled premium; realised vol is measured over the same option's life. A positive gap means buyers paid more than the move that followed.

IV and RV are compared on settled fills only (same options); the IV of every fill, open ones included, is in the first IV column.

| Underlying | Tenor | Fills | IV, all fills | Settled | IV, settled | RV, settled | IV − RV mean | IV − RV median | Premium (USDC) | Payout (USDC) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| XLM | ≤1d | 10 | 151.0 % | 8 | 164.2 % | 68.9 % | 95.3 % | 56.0 % | 5.1607 | 3.0478 |
| XLM | 1–3d | 17 | 93.7 % | 6 | 109.0 % | 80.3 % | 28.6 % | 9.0 % | 14.0862 | 0.0000 |
| XLM | 3–7d | 5 | 91.6 % | 1 | 79.3 % | 66.9 % | 12.4 % | 12.4 % | 5.1332 | 0.0000 |
| BTC | ≤1d | 4 | 108.2 % | 3 | 107.3 % | 57.1 % | 50.2 % | 70.4 % | 0.6234 | 0.0000 |
| BTC | 1–3d | 2 | 77.2 % | 2 | 77.2 % | 66.7 % | 10.5 % | 10.5 % | 1.0086 | 0.0000 |

## Quoted premium vs realised payout, per fill

| Position | Underlying | Instrument | Strikes | Tenor (d) | Maker | Taker | Premium | Payout | Maker P&L | IV | RV |
|---:|---|---|---|---:|---|---|---:|---:|---:|---:|---:|
| 49 | XLM | Put | 0.105 | 2.56 | mistral | buy | 1.2101 | – | – | 87.2 % | – |
| 48 | XLM | CoveredCall | 0.115 | 2.58 | mistral | sell | 0.0256 | – | – | 81.9 % | – |
| 47 | XLM | Put | 0.105 | 0.58 | mistral | buy | 0.0022 | – | – | 98.3 % | – |
| 46 | XLM | CallSpread | 0.11/0.12 | 2.58 | mistral | buy | 2.8559 | – | – | 88.8 % | – |
| 45 | XLM | CoveredCall | 0.115 | 2.58 | mistral | sell | 0.0264 | – | – | 82.8 % | – |
| 44 | XLM | Put | 0.095 | 3.59 | mistral | buy | 0.0031 | – | – | 101.0 % | – |
| 43 | XLM | Put | 0.105 | 2.59 | mistral | buy | 1.2365 | – | – | 88.9 % | – |
| 42 | XLM | Put | 0.105 | 0.60 | mistral | buy | 0.0022 | – | – | 97.7 % | – |
| 41 | XLM | CoveredCall | 0.115 | 2.62 | mistral | sell | 0.1366 | – | – | 82.4 % | – |
| 40 | XLM | CallSpread | 0.11/0.12 | 2.63 | mistral | buy | 2.9262 | – | – | 83.3 % | – |
| 39 | XLM | CallSpread | 0.11/0.12 | 2.63 | mistral | buy | 0.0585 | – | – | 83.3 % | – |
| 38 | XLM | CoveredCall | 0.115 | 2.63 | mistral | sell | 0.0276 | – | – | 80.9 % | – |
| 37 | XLM | Put | 0.105 | 2.63 | mistral | buy | 1.2158 | – | – | 90.2 % | – |
| 36 | XLM | Put | 0.105 | 2.63 | mistral | buy | 1.2137 | – | – | 90.1 % | – |
| 32 | XLM | Put | 0.1 | 3.71 | mistral | buy | 0.8671 | – | – | 95.6 % | – |
| 31 | XLM | Put | 0.1 | 3.71 | mistral | buy | 1.0406 | – | – | 95.6 % | – |
| 30 | BTC | Put | 40000 | 1.00 | sirocco | buy | 0.0422 | – | – | 111.0 % | – |
| 29 | XLM | CoveredCall | 0.12 | 4.00 | mistral | sell | 1.6724 | – | – | 86.8 % | – |
| 28 | BTC | Put | 40000 | 1.00 | sirocco | buy | 0.0353 | 0.0000 | 0.0353 | 125.5 % | 55.1 % |
| 27 | BTC | Put | 40000 | 1.00 | sirocco | buy | 0.0297 | 0.0000 | 0.0297 | 131.9 % | 53.0 % |
| 26 | XLM | Put | 0.11 | 0.70 | mistral | buy | 0.0024 | 0.0000 | 0.0024 | 97.9 % | 71.6 % |
| 25 | XLM | Put | 0.11 | 0.71 | mistral | buy | 0.0026 | 0.0000 | 0.0026 | 98.8 % | 71.1 % |
| 20 | XLM | Put | 0.1 | 0.90 | mistral | buy | 0.0004 | 0.0000 | 0.0004 | 139.7 % | 71.6 % |
| 19 | XLM | Put | 0.1 | 0.92 | mistral | buy | 0.0004 | 0.0000 | 0.0004 | 141.6 % | 71.1 % |
| 18 | XLM | Put | 0.105 | 0.97 | mistral | buy | 0.1349 | 0.0000 | 0.1349 | 113.8 % | 69.8 % |
| 14 | XLM | Put | 0.11 | 2.00 | maker-min | buy | 0.0543 | 0.0000 | 0.0543 | 87.7 % | 78.5 % |
| 13 | BTC | Put | 40000 | 3.00 | sirocco | buy | 0.1857 | 0.0000 | 0.1857 | 87.8 % | 61.8 % |
| 12 | XLM | Put | 0.105 | 1.00 | mistral | buy | 0.0154 | 0.0000 | 0.0154 | 112.8 % | 86.8 % |
| 11 | BTC | Put | 44000 | 2.00 | sirocco | buy | 0.8229 | 0.0000 | 0.8229 | 66.5 % | 71.5 % |
| 10 | XLM | Put | 0.11 | 2.00 | mistral | buy | 0.2671 | 0.0000 | 0.2671 | 87.2 % | 78.5 % |
| 9 | XLM | CoveredCall | 0.12 | 4.30 | reference | sell | 1.5500 | 0.0000 | -1.5500 | 79.3 % | 66.9 % |
| 8 | XLM | Put | 0.1 | 1.30 | reference | buy | 0.0725 | 0.0000 | 0.0725 | 115.3 % | 81.5 % |
| 7 | XLM | CoveredCall | 0.12 | 1.31 | reference | sell | 0.2567 | 0.0000 | -0.2567 | 76.7 % | 81.3 % |
| 6 | BTC | Put | 44000 | 0.31 | reference | buy | 0.5162 | 0.0000 | 0.5162 | 64.4 % | 63.2 % |
| 5 | XLM | Put | 0.11 | 1.31 | reference | buy | 0.5025 | 0.0000 | 0.5025 | 84.2 % | 81.3 % |
| 4 | XLM | Put | 0.11 | 1.32 | reference | buy | 2.0000 | 0.0000 | 2.0000 | 202.6 % | 81.0 % |
| 2 | XLM | CallSpread | 0.115/0.125 | 0.41 | reference | buy | 3.0000 | 3.0478 | -0.0478 | 393.0 % | 54.6 % |
| 1 | XLM | Put | 0.11 | 0.41 | reference | buy | 2.0000 | 0.0000 | 2.0000 | 216.3 % | 54.6 % |

`*` no implied vol: see `iv_note` in the JSON (e.g. a premium below the zero-vol value).

## Maker P&L

Options P&L counts settled fills only (premium kept minus payout when the maker sold, the reverse when it bought). The reference maker's hedge P&L is its Noether account: free balance + open position equity − net deposits, in Noether's test USDC.

| Maker | Fills | Settled | Premium sold | Premium bought | Net payouts | Options P&L | Hedge P&L | Total |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Ombrelle Reference | 8 | 8 | 8.0912 | 1.8068 | 3.0478 | 3.2366 | 5.5238 | 8.7604 |
| Mistral | 24 | 7 | 13.0553 | 1.8887 | 0.0000 | 0.4233 | – | 0.4233 |
| Sirocco | 5 | 4 | 1.1159 | 0.0000 | 0.0000 | 1.0736 | – | 1.0736 |
| maker-min (example) | 1 | 1 | 0.0543 | 0.0000 | 0.0000 | 0.0543 | – | 0.0543 |

Hedge account (2026-12-22T18:39:51.000Z): deposits 1000, free 993.5495963, 1 open position(s) worth 11.9742292 (Noether test USDC).

## RFQ competition

8645 RFQs with at least one valid quote (28 through the gateway, 8617 by the protection agent), 8628 with two or more. Spread between the best and the worst quote of the same RFQ: median 27.5 %, mean 52.7 %.

| Maker | Quoted | Best quote | Hit rate | Median gap to best | Mean gap to best |
|---|---:|---:|---:|---:|---:|
| reference | 8611 | 49 | 0.6 % | 7.9 % | 15.2 % |
| mistral | 8596 | 8581 | 99.8 % | 0.0 % | 0.0 % |
| sirocco | 8585 | 15 | 0.2 % | 27.5 % | 52.8 % |
| maker-min | 0 | 0 | – | – | – |

## BTC: SVI fit error against Deribit

The reference maker fits one SVI slice per Deribit expiry (up to 45 days). Error is SVI vol minus the Deribit mark vol at each strike, in vol points. Fit as of 2026-12-22T18:39:34.003Z; mean RMSE 1.4956 vol pts.

| Expiry | ATM vol | Marks | RMSE (vol pts) | Max error (vol pts) |
|---|---:|---:|---:|---:|
| 2026-12-23 | 57.3 % | 18 | 1.6768 | 3.2957 |
| 2026-12-24 | 57.3 % | 18 | 0.7946 | 2.4102 |
| 2026-12-25 | 54.7 % | 34 | 6.1043 | 11.7772 |
| 2026-12-26 | 51.9 % | 16 | 0.2518 | 0.5618 |
| 2027-01-01 | 56.7 % | 21 | 1.3789 | 2.0326 |
| 2027-01-08 | 60.2 % | 12 | 0.0304 | 0.0688 |
| 2027-01-29 | 60.2 % | 41 | 0.2326 | 0.5029 |

## XLM: no market to fit

We found no listed XLM options to calibrate against, so XLM is priced from a GARCH(1,1) forecast on Kraken/Coinbase/Binance daily closes plus a parametric smile (`GET /api/makers/reference/model`). The implied-vs-realised table above is its only test: it is the number to watch as days accumulate.
