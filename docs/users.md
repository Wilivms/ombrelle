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

## A second friend, 27 December 2026

On his phone, with his own passkey account, without a wallet. He bought position 133, a call spread on 1,000 XLM for 2.66 USDC ([transaction](https://stellar.expert/explorer/testnet/tx/91f7fe03637f077efbe02b8f30e3faecb961b5117e3f26cffe607b4d339c5a7c)). The account and the passkey worked, and he found the waiting times acceptable. The phone version was the weak point:

| What he said | What changed |
|---|---|
| Too much text, everything is big | At 390 px wide the home page went from 6,006 px to 1,761, and from 1,075 words to 265. The rest is one tap away, folded under its title |
| Hard to find one's way | The bottom bar has icons, four pages and *More*, in place of six words. The home page asks what you want to do. On *Trade*, the dates and strikes come before the ticket, so an option is chosen and quoted on one screen |
| The animations are not smooth | The sea was redrawn on every frame of a scroll. It now stops while the page moves, and pages change in a third of a second. While scrolling, the median frame went from 52 to 17 ms, on the same test machine, without a graphics card. We have not measured it on his phone |

The same day at 12:21 UTC, he opened his own market maker from the site, with the sentence it offers: 150 USDC to sell XLM puts, and a 100 USDC bond. It is [live](https://merry-measured-bulldog.eur-1.aiven.app/api/hosted/makers/CAXOAZFRM7ZDNAZ6MURSBDG2P5BTF4BZANZ3LUYUVMNFXONOU7YDXZPJ) and answers every request with his rules. It is the first maker whose money and rules aren't ours. The program and the reference prices still are.

## Next
The same test with other people, without a message to guide them. If you try it, tell us what stopped you: [open an issue](https://github.com/Wilivms/ombrelle/issues).
