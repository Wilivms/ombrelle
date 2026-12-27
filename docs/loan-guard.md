# The loan guard: a put that repays the loan before it is liquidated

**The problem.** People borrow USDC against their XLM on [Blend](https://www.blend.capital). If XLM falls far enough, the pool sells their XLM at a discount to whoever comes first. [How many are exposed on mainnet](blend-xlm.md).

**What we do.** The borrower buys a put that rises when XLM falls, and signs one rule. When the loan nears its limit, an agent sells part of the put to our competing makers and repays with that money. At expiry, what is left pays out and repays too. The borrower's own money is never used.

**Does it work?** On XLM's real prices since 2019, 278 of 2,722 two-week loans were liquidated alone and 16 with the guard, for 3.9 % of the debt ([replay, method and limits](replay-loans.md)).

**Seen for real.** On 26 December we opened three identical loans a hair above their limit. The guarded one was already under the trigger, so its put repaid part of it within seconds. Nine minutes later XLM had slipped 0.05 % by itself, and the one with no put was liquidated: 241 of its 800 XLM were sold. The third had a guard that started after its liquidation had opened: the repayment closed it. [Every transaction](PROOF.md).

## What the user signs
One rule on their own smart account, checked by one contract: [`loan_guard`](../contracts/ombrelle_policy/loan_guard/src/lib.rs). It has no admin and can't be upgraded. The agent's key may make three calls; everything else is refused.

| The agent may | Only if |
|---|---|
| Sell the put (`market.fill_rfq`) | It is the put named in the rule. XLM is at or under a price the user signed, read on the oracle at that moment. The buyer pays at least 80 % of what the put would pay out at that price |
| Repay the loan (`pool.submit`) | The loan, the payer and the refund are all the user's account. The requests are repayments in USDC, or closing a liquidation of that same loan |
| Send USDC to the pool (`usdc.transfer`) | It is exactly the repayment just approved, **and the put earned that money**: past sales, plus the payout once the market has settled |

So a stolen agent key can't take anything out, borrow, spend the user's USDC, sell the cover while the loan is safe, or give it away. We tried seven of these on a live account, signed with the real key: [all refused](../deployments/testnet-loan-demo.json) (`node scripts/loan-demo.ts attack guarded`). They are run against the live contract without being sent, except one, sent so that the refusal is [on-chain](https://stellar.expert/explorer/testnet/tx/f109e9a1021b7819db069bee58547a1c5b1743e94406798f0b300c155833a6a9).

## When the agent acts
[`shared/src/loanguard.ts`](../shared/src/loanguard.ts) decides, with no AI in it:
1. **Health at 1.01 or under** (Blend liquidates under 1): sell the smallest part of the put that brings it back to 1.03, then repay.
2. **A liquidation is already open:** Blend blocks the loan, unless the repayment makes it healthy again and closes the liquidation in the same call. The agent sells enough for that. It works until someone fills the liquidation, whose discount grows over about 17 minutes.
3. **At expiry:** wait for the settlement, then repay with the payout.

Selling late and little keeps the most cover for the rest of the fall. It needs a strike 10 % above the liquidation price and 1.5 times the size a payout alone would need.

It looks every minute. The price a Blend pool reads changes every five.

## The pool
Blend's public test pool lends another test USDC, which our options don't pay in. So we opened our own with **Blend v2.1's unmodified code**, deployed by hash: the pool, factory and backstop code v2.1 shares with v2, and the Comet v1.1 token its backstop has taken since, copied from mainnet (v1.0 had an accounting bug). It has the factors of Blend's largest mainnet pool, Fixed v2.1 (XLM 0.75, USDC 0.95). Its prices are Reflector's; [`loan_oracle`](../contracts/loan_oracle/src/lib.rs) only translates token addresses into Reflector's symbols, and nobody can set a price. Its backstop holds test tokens we issued: Blend requires one to open a pool, and it protects nobody here.

```bash
node scripts/loan-pool.ts               # what is deployed, and whether it lends
node scripts/loan-demo.ts open mine 800 1.05 7   # a guarded loan of your own, on testnet
```

## Limits
- **A mainnet loan can be read here, not repaid.** The guard needs the borrower's account to be a smart account that accepts such a rule, and an options market on mainnet.
- **It isn't a guarantee.** In the replay, 1 loan in 17 that would have been liquidated still is. A very fast fall can use the put up, a maker may not be buying, and our agent may be down.
- **It isn't the cheapest way to lose nothing.** In that demonstration the put cost 12.67 USDC, most of which it was still worth afterwards, while the liquidation cost its owner about 1.49 USDC: XLM had barely moved and the buyer took a thin margin. The put pays when XLM falls further, it keeps the XLM, and on average it costs more than it gives back, like any insurance ([figures](replay.md)).
- **The makers who buy the put back are ours for now.** Each pays from its own vault and nothing forces it to quote.
- **If the user sells the put themselves,** the contract can't know it. It would count a payout they didn't get. The agent does check, and uses only what the put really paid.
- **One asset owed.** Loans in several assets are read, not guarded.
- **Not audited.** 14 tests on the contract, 13 on the agent against a model of Blend's and the market's rules.
