# What the first testers did, and what we changed

## A friend, 25 December 2026

A friend of the team, on his own phone, with his own passkey account. He got a short message with the steps, nothing else. That is one user, not a study. We write it down because each line below was a fault of ours that no test had found.

His trade: position 100, a put on 1,000 XLM for 0.879 USDC ([transaction](https://stellar.expert/explorer/testnet/tx/94f40b825243da826907d979b9b4c4d2b148c5be1c698b67f36b33ed69cdc11b)).

| What happened | What changed |
|---|---|
| He opened a market maker first. It took all of his 300 test USDC, so nothing was left to buy an option with. The sentence we offered by default put everything in | The default puts in 150 USDC. A buyer who is short is told how much is in their maker, and *Positions* shows it |
| Before his purchase, *Positions* showed him the demo account's options, on an account that had bought none | They are labelled "not yours", and the page says "No option bought yet" |
| The steps we had sent him stopped at *Get quotes*. Buying takes a second click | The steps are corrected, in our message and in the README |
| The only way in without a wallet was a passkey account | *Try it now with a test account*: one click, no passkey, no wallet |

He then closed his maker, got his money back, and bought the put.

## People we don't know, 26 December 2026
Between 13:46 and 16:05 UTC, eight accounts were opened with *Try it now with a test account*. Four of them then bought the put the site opens on, 1,000 XLM at 0.110: positions [111](https://stellar.expert/explorer/testnet/tx/7f26832d5ab53c32abb215f7bc5cfd00063719c5cb8a0e3c2269221cedb09bbd), [112](https://stellar.expert/explorer/testnet/tx/af985d5cb21c258633b1ad13d27ce20fcfe6789bf532d27c7cfe83035a7275ed), [117](https://stellar.expert/explorer/testnet/tx/c0679a79380e267c1973288bdaf176820ab431b038f7366bce5a7db2a5eafdbd), [118](https://stellar.expert/explorer/testnet/tx/1e0b6e6194d77755b510d88e80b4ff9184638a2138b1c1c73937d34c1c512e7b). A fifth person, or the same, did it at 16:32 ([119](https://stellar.expert/explorer/testnet/tx/625426aee0c242b5492fa9759715e8350c8a99a04d451e429f1adccc8dc50f09)). They took 20 to 35 seconds from the account to the purchase. The other four stopped before.

What we know: none of our scripts opens an account that way, and neither we nor the friend above did it, as far as we know. What we don't know: who they are, whether they are eight people or one, or whether a program was driving. They used free test money, so this isn't demand.

We walked the same path to see what could have stopped the four, and found two faults:

| What happens | What changed |
|---|---|
| On a phone, once the quotes arrive, *Buy* was hidden under the bottom bar while the 30 seconds ran | The page scrolls to it |
| Mistral had sold all it allows itself on that option. The site still showed its price, 0.88 USDC, and the best signed quote was then 1.13 | Makers publish the size they have left (`ask_size`, `bid_size`), and the site passes over a maker with no room |

## More people we don't know, 27 December 2026
Between 10:43 and 10:57 UTC, three more accounts bought the put the site opens on, 1,000 XLM at 0.110 until 30 December: positions [136](https://stellar.expert/explorer/testnet/tx/31cd116f4816c99d4837867360ab6e9e7f5715ad377b9a2812ed28aaab8bffc1), [137](https://stellar.expert/explorer/testnet/tx/14eb10ee5faae1ef74b1d662e8d292938860eff12be085e373c9ed49f12835fc) and [139](https://stellar.expert/explorer/testnet/tx/e2559c45a097a0ff071124e79611d673ab34841f5521372bf626db0dcfc2c424). At 10:58, a passkey account signed an agent's rules, and the agent bought its first put: position [140](https://stellar.expert/explorer/testnet/tx/061d3f4a36a60a32700421adf9dc95141f0810de502298035cabd1d82da896f8), 10 XLM.

It wasn't us. We don't know who they are, whether they are four people or one, or whether a friend passed the link on. The same caution applies: free test money, so no sign of demand.

## The builder's brother, 27 December 2026

On his phone, with his own passkey account, without a wallet. He bought position 133, a call spread on 1,000 XLM for 2.66 USDC ([transaction](https://stellar.expert/explorer/testnet/tx/91f7fe03637f077efbe02b8f30e3faecb961b5117e3f26cffe607b4d339c5a7c)). The account and the passkey worked, and he found the waiting times acceptable. The phone version was the weak point:

| What he said | What changed |
|---|---|
| Too much text, everything is big | At 390 px wide the home page went from 6,006 px to 1,761, and from 1,075 words to 265. The rest is one tap away, folded under its title |
| Hard to find one's way | The bottom bar has icons, four pages and *More*, in place of six words. The home page asks what you want to do. On *Trade*, the dates and strikes come before the ticket, so an option is chosen and quoted on one screen |
| The animations are not smooth | The sea was redrawn on every frame of a scroll. It now stops while the page moves, and pages change in a third of a second. While scrolling, the median frame went from 52 to 17 ms, on the same test machine, without a graphics card. We have not measured it on his phone |

The same day at 12:21 UTC, he opened his own market maker from the site, with the sentence it offers: 150 USDC to sell XLM puts, and a 100 USDC bond. It is [live](https://merry-measured-bulldog.eur-1.aiven.app/api/hosted/makers/CAXOAZFRM7ZDNAZ6MURSBDG2P5BTF4BZANZ3LUYUVMNFXONOU7YDXZPJ) and answers every request with his rules. The first friend had opened one on 25 December and closed it the same day; this one stays open. The money and the rules are his. The program and the reference prices are still ours. On the same account, at 13:22 UTC, a put on 1,000 XLM at 0.110 was bought from the reference maker (position 150, [transaction](https://stellar.expert/explorer/testnet/tx/027c86604534c7a96b3bb0108fc57d01771aa0c045cf9561093622f31cd3aa96)), then 15 XLM were posted for a loan of 0.91 USDC and the guard was signed. [The hosted agent watches it](https://merry-measured-bulldog.eur-1.aiven.app/api/agent/guards?account=CAXOAZFRM7ZDNAZ6MURSBDG2P5BTF4BZANZ3LUYUVMNFXONOU7YDXZPJ). It has had nothing to repay so far.

He is family, so this is a usability test on somebody else's phone and account, not outside demand. Position 157 on that account is ours: the builder borrowed the phone to try *Play*, and found two faults.

| What happened | What changed |
|---|---|
| *Play* used the account already connected. It had 5 XLM left, step 3 locks 10, and the message was a raw contract error | *Play* always opens its own throwaway account, and the error is said in words |
| On another friend's phone, *Connect* said "Importing a module script failed": we had put a new version online while he had the page open | The page fetches its files ahead, and takes the new version by itself |

## Next
The same test with other people, without a message to guide them. If you try it, tell us what stopped you: [open an issue](https://github.com/Wilivms/ombrelle/issues).
