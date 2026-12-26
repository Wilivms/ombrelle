# Who needs a put on Stellar today: loans taken against XLM (mainnet)

Read on 2026-12-26, ledger 66205444, by `node scripts/blend-xlm.ts` (read-only, no key). Raw figures: [`data/blend-xlm.json`](data/blend-xlm.json).

**701 million XLM (81 million USD) is supplied to Blend's lending pools, nearly all of it as collateral.** If XLM falls far enough, that collateral is sold to liquidators at a discount.

| Pool | Blend | XLM supplied | USD | Borrowed in the pool, USD |
|---|---|---:|---:|---:|
| [`CBAKAZ…QWAO`](https://stellar.expert/explorer/public/contract/CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO) | v2.1 | 700,199,642 | 81,024,442 | 23,912,219 |
| [`CAJJZS…BXBD`](https://stellar.expert/explorer/public/contract/CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD) | v2 | 603,473 | 69,832 | 56,475 |

**One account is 99.7 % of it.** Without it, the loans below hold 1,232,604 XLM. That is the honest size of the everyday market today, on this protocol, among people who did something this week.

## How far XLM can fall before they lose the collateral
11 borrowers with XLM behind their loan used these pools in the last 7 days. The other 10, nearest first:

| XLM posted | USD | Liquidated if XLM falls by |
|---:|---:|---:|
| 62,525 | 7,235 | 4.5 % |
| 23,478 | 2,717 | 20.9 % |
| 15,663 | 1,812 | 25.0 % |
| 15,005 | 1,736 | 30.6 % |
| 13,632 | 1,577 | 32.7 % |
| 70,555 | 8,164 | 34.1 % |
| 1,003,435 | 116,114 | 34.5 % |
| 10,074 | 1,166 | 45.8 % |
| 10,988 | 1,271 | 55.7 % |
| 7,250 | 839 | 57.7 % |

- 3 of them would be liquidated by a fall of 25 %, 7 by a fall of 40 %.
- On XLM's daily closes since 2018, a fall of 25 % came within 30 days of 19 % of all days, and one of 40 % within 30 days of 3 %.

## What Ombrelle does for them
On the [Loans page](https://ombrelle.vercel.app/#loans), *Already borrowing on Blend?* reads a Blend loan from its address and finds the put that keeps it healthy. The rule is one line: with a strike at or above the liquidation price, a put on **debt ÷ strike** XLM pays enough at expiry to repay what the fall made too heavy, whatever XLM's price, down to zero (checked on 2,000 random loans in [`loan.test.ts`](../app/test/loan.test.ts)).

**Before that day.** A loan can be liquidated the day before the option pays. On testnet, [the loan guard](loan-guard.md) handles it: an agent sells part of the put back when the loan nears its limit, and repays with it. **What it doesn't do:** act on a mainnet loan. Those are only read.

## Limits
- Pools are the ones where someone moved XLM collateral in the RPC's window (7 days). A pool nobody touched is missing.
- Only pools made by one of Blend's own factories count. 3 other pools with XLM collateral, from protocols derived from Blend, were seen and left out.
- Borrowers are the ones seen in the same window: there are more loans than these.
- A liquidation price assumes only XLM moves.
