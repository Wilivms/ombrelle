# What the first outside user did, and what we changed

One person so far: a friend of the team, on his own phone, with his own passkey account, on 25 December 2026. He got a short message with the steps, nothing else. That is one user, not a study. We write it down because each line below was a fault of ours that no test had found.

His trade: position 100, a put on 1,000 XLM for 0.879 USDC ([transaction](https://stellar.expert/explorer/testnet/tx/94f40b825243da826907d979b9b4c4d2b148c5be1c698b67f36b33ed69cdc11b)).

| What happened | What changed |
|---|---|
| He opened a market maker first. It took all of his 300 test USDC, so nothing was left to buy an option with. The sentence we offered by default put everything in | The default puts in 150 USDC. A buyer who is short is told how much is in their maker, and *Positions* shows it |
| Before his purchase, *Positions* showed him the demo account's options, on an account that had bought none | They are labelled "not yours", and the page says "No option bought yet" |
| The steps we had sent him stopped at *Get quotes*. Buying takes a second click | The steps are corrected, in our message and in the README |
| The only way in without a wallet was a passkey account | *Try it now with a test account*: one click, no passkey, no wallet |

He then closed his maker, got his money back, and bought the put.

## Next
The same test with other people, without a message to guide them. If you try it, tell us what stopped you: [open an issue](https://github.com/Wilivms/ombrelle/issues).
