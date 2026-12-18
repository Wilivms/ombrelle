# Pricing calibration

_Generated 2026-12-18T15:18:15.000Z by `node scripts/calibration.ts` from public data (period 2026-12-16T22:11 → 2026-12-18T15:18 UTC). Raw numbers and every fill: [data/calibration.json](data/calibration.json). The gateway serves a compact version at `GET /api/calibration`._

## Read this first

- Few days of data: the venue went live on testnet on 2026-12-16, with daily expiries. Every number here has a wide error bar; none is statistically significant yet.
- Testnet: USDC and the options are test assets, and nobody trades to make money. Fills come from the protection agent, our demos, smoke tests and judges, not from an organic market.
- Our own makers: the Reference, Mistral and Sirocco makers are all operated by the Ombrelle team (different models and spreads, same operator). Their competition is real, their independence is not.
- Implied vols are flat vols backed out of the filled premium (Black-76, forward = spot, r = 0, spot = the Kraken close before the fill); for spreads one vol prices both legs, and fills whose premium is outside the vol range are left out of the vol averages.
- Realised vol uses Kraken 15-minute closes over the option's life; payouts use the on-chain settlement price (median of the oracle sources).

## Quoted implied vol vs realised vol

Implied vol is backed out of each filled premium; realised vol is measured over the same option's life. A positive gap means buyers paid more than the move that followed.

IV and RV are compared on settled fills only (same options); the IV of every fill, open ones included, is in the first IV column.

| Underlying | Tenor | Fills | IV, all fills | Settled | IV, settled | RV, settled | IV − RV mean | IV − RV median | Premium (USDC) | Payout (USDC) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| XLM | ≤1d | 8 | 164.2 % | 3 | 240.7 % | 65.3 % | 175.4 % | 161.7 % | 5.1563 | 3.0478 |
| XLM | 1–3d | 6 | 109.0 % | 4 | 119.7 % | 81.3 % | 38.4 % | 18.4 % | 3.1531 | 0.0000 |
| XLM | 3–7d | 1 | 79.3 % | 0 | – | – | – | – | 1.5500 | 0.0000 |
| BTC | ≤1d | 1 | 64.4 % | 1 | 64.4 % | 63.2 % | 1.2 % | 1.2 % | 0.5162 | 0.0000 |
| BTC | 1–3d | 2 | 77.2 % | 0 | – | – | – | – | 1.0086 | 0.0000 |

## Quoted premium vs realised payout, per fill

| Position | Underlying | Instrument | Strikes | Tenor (d) | Maker | Taker | Premium | Payout | Maker P&L | IV | RV |
|---:|---|---|---|---:|---|---|---:|---:|---:|---:|---:|
| 26 | XLM | Put | 0.11 | 0.70 | mistral | buy | 0.0024 | – | – | 97.9 % | – |
| 25 | XLM | Put | 0.11 | 0.71 | mistral | buy | 0.0026 | – | – | 98.8 % | – |
| 20 | XLM | Put | 0.1 | 0.90 | mistral | buy | 0.0004 | – | – | 139.7 % | – |
| 19 | XLM | Put | 0.1 | 0.92 | mistral | buy | 0.0004 | – | – | 141.6 % | – |
| 18 | XLM | Put | 0.105 | 0.97 | mistral | buy | 0.1349 | – | – | 113.8 % | – |
| 14 | XLM | Put | 0.11 | 2.00 | maker-min | buy | 0.0543 | – | – | 87.7 % | – |
| 13 | BTC | Put | 40000 | 3.00 | sirocco | buy | 0.1857 | – | – | 87.8 % | – |
| 12 | XLM | Put | 0.105 | 1.00 | mistral | buy | 0.0154 | 0.0000 | 0.0154 | 112.8 % | 86.8 % |
| 11 | BTC | Put | 44000 | 2.00 | sirocco | buy | 0.8229 | – | – | 66.5 % | – |
| 10 | XLM | Put | 0.11 | 2.00 | mistral | buy | 0.2671 | – | – | 87.2 % | – |
| 9 | XLM | CoveredCall | 0.12 | 4.30 | reference | sell | 1.5500 | – | – | 79.3 % | – |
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
| Ombrelle Reference | 8 | 7 | 8.0912 | 1.8068 | 3.0478 | 4.7866 | 2.1067 | 6.8933 |
| Mistral | 7 | 1 | 0.4233 | 0.0000 | 0.0000 | 0.0154 | – | 0.0154 |
| Sirocco | 2 | 0 | 1.0086 | 0.0000 | 0.0000 | 0.0000 | – | 0.0000 |
| maker-min (example) | 1 | 0 | 0.0543 | 0.0000 | 0.0000 | 0.0000 | – | 0.0000 |

Hedge account (2026-12-18T15:18:18.000Z): deposits 1000, free 982.6333332, 1 open position(s) worth 19.473366 (Noether test USDC).

## RFQ competition

20 RFQs with at least one valid quote (1 through the gateway, 19 by the protection agent), 20 with two or more. Spread between the best and the worst quote of the same RFQ: median 16.5 %, mean 33.4 %.

| Maker | Quoted | Best quote | Hit rate | Median gap to best | Mean gap to best |
|---|---:|---:|---:|---:|---:|
| reference | 20 | 0 | 0.0 % | 13.9 % | 23.9 % |
| mistral | 20 | 16 | 80.0 % | 0.0 % | 0.7 % |
| sirocco | 20 | 4 | 20.0 % | 15.9 % | 30.0 % |
| maker-min | 0 | 0 | – | – | – |

## BTC: SVI fit error against Deribit

The reference maker fits one SVI slice per Deribit expiry (up to 45 days). Error is SVI vol minus the Deribit mark vol at each strike, in vol points. Fit as of 2026-12-18T15:15:22.604Z; mean RMSE 0.7542 vol pts.

| Expiry | ATM vol | Marks | RMSE (vol pts) | Max error (vol pts) |
|---|---:|---:|---:|---:|
| 2026-12-19 | 61.8 % | 22 | 2.3247 | 5.8115 |
| 2026-12-20 | 51.8 % | 22 | 1.0971 | 2.0136 |
| 2026-12-21 | 56.1 % | 18 | 0.2103 | 0.481 |
| 2026-12-22 | 62.3 % | 17 | 0.1471 | 0.3051 |
| 2026-12-25 | 66.0 % | 33 | 1.5094 | 3.7743 |
| 2027-01-01 | 66.9 % | 21 | 0.5204 | 1.11 |
| 2027-01-08 | 66.8 % | 10 | 0.0199 | 0.0494 |
| 2027-01-29 | 66.4 % | 41 | 0.2046 | 0.5666 |

## XLM: no market to fit

There are no listed XLM options anywhere to calibrate against, so XLM is priced from a GARCH(1,1) forecast on Kraken/Coinbase/Binance daily closes plus a parametric smile (`GET /api/makers/reference/model`). The implied-vs-realised table above is its only test: it is the number to watch as days accumulate.
