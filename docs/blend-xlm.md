# Who needs a put on Stellar today: loans taken against XLM (mainnet)

Read on 2026-12-26, ledger 66190973, by `node scripts/blend-xlm.ts` (read-only, no key). Raw figures: [`data/blend-xlm.json`](data/blend-xlm.json).

**702 million XLM (84 million USD) is supplied to Blend's lending pools, nearly all of it as collateral.** If XLM falls far enough, that collateral is sold to liquidators at a discount.

| Pool | XLM supplied | USD | Borrowed in the pool, USD |
|---|---:|---:|---:|
| [`CBAKAZ…QWAO`](https://stellar.expert/explorer/public/contract/CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO) | 700,196,785 | 83,294,709 | 23,909,224 |
| [`CACSQW…MCY7`](https://stellar.expert/explorer/public/contract/CACSQWCMKG45TUHCQ3LXHOB7YEEJH4W376ZHQPXH2IZ3TE4NJHFZMCY7) | 1,271,991 | 151,600 | 316,182 |
| [`CAJJZS…BXBD`](https://stellar.expert/explorer/public/contract/CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD) | 604,642 | 71,928 | 56,506 |
| [`CAUTPS…VF4D`](https://stellar.expert/explorer/public/contract/CAUTPSQDAJEUV5XEU3EXFVYRGDJLEJGVTFJCFZCSPTDCREAMZ573VF4D) | 127,328 | 15,129 | 11,130 |
| [`CDOU4O…VSK2`](https://stellar.expert/explorer/public/contract/CDOU4OEOBWACSNAH7T72IAR4JXJDNS4ZFVHT7TWILVKVBOR3DZT3VSK2) | 77 | 9 | 6 |

**One account is 99.5 % of it.** Without it, the loans below hold 1,994,089 XLM. That is the honest size of the everyday market today, on this protocol, among people who did something this week.

## How far XLM can fall before they lose the collateral
13 borrowers with XLM behind their loan used these pools in the last 7 days. The other 12, nearest first:

| XLM posted | USD | Liquidated if XLM falls by |
|---:|---:|---:|
| 14,665 | 1,745 | 21.6 % |
| 23,478 | 2,793 | 23.1 % |
| 62,525 | 7,438 | 30.6 % |
| 762,000 | 90,818 | 31.3 % |
| 11,780 | 1,401 | 34.3 % |
| 70,555 | 8,393 | 35.9 % |
| 1,003,435 | 119,368 | 36.4 % |
| 16,005 | 1,904 | 36.7 % |
| 10,074 | 1,198 | 47.3 % |
| 10,988 | 1,307 | 56.9 % |
| 7,250 | 862 | 58.8 % |
| 1,335 | 159 | 99.4 % |

- 2 of them would be liquidated by a fall of 25 %, 8 by a fall of 40 %.
- On XLM's daily closes since 2018, a fall of 25 % came within 30 days of 19 % of all days, and one of 40 % within 30 days of 3 %.

## What Ombrelle does for them
On the [Loans page](https://ombrelle.vercel.app/#loans), *Already borrowing on Blend?* reads a Blend loan from its address and finds the put that keeps it healthy. The rule is one line: with a strike at or above the liquidation price, a put on **debt ÷ strike** XLM pays enough at expiry to repay what the fall made too heavy, whatever XLM's price, down to zero (checked on 2,000 random loans in [`loan.test.ts`](../app/test/loan.test.ts)).

**Before that day.** A loan can be liquidated the day before the option pays. On testnet, [the loan guard](loan-guard.md) handles it: an agent sells part of the put back when the loan nears its limit, and repays with it. **What it doesn't do:** act on a mainnet loan. Those are only read.

## Limits
- Pools are the ones where someone moved XLM collateral in the RPC's window (7 days). A pool nobody touched is missing.
- Borrowers are the ones seen in the same window: there are more loans than these.
- A liquidation price assumes only XLM moves.
