# Every transaction, by subject

The ones to open first are in the [README](../README.md#proof-on-testnet). `node scripts/verify.ts` checks both lists.

**From the live site (22 December 2026)**

| What | Transaction |
|---|---|
| Passkey account buys a 1,000 XLM put at 0.105 on the site, no fee | [`92668bf5…`](https://stellar.expert/explorer/testnet/tx/92668bf532ff69c1a4a71dbb4c8b4e173448383086933d0aa19257b4a9e70745) |
| The same put sold back to a maker 30 seconds later, before expiry | [`fbbfc7c0…`](https://stellar.expert/explorer/testnet/tx/fbbfc7c0101ab79dee59deff155ca404ebc9039a2d5669df7bd25d3a08995d92) |
| Agent's first trade for that account, seconds after its owner signed the limits | [`16149865…`](https://stellar.expert/explorer/testnet/tx/16149865560d646043a3a7d1a985e99db22b0154243d23dc322aea12a6fd4ab4) |
| Varial (ex-Freighter) extension buys a put, 0 XLM of fee in the wallet | [`0eb368ca…`](https://stellar.expert/explorer/testnet/tx/0eb368cab54ca5a303a343b7debf1a5b0fad8a46fe1add0e348a8b8c6ab4cb08) |
| Varial sells it back | [`60976a9c…`](https://stellar.expert/explorer/testnet/tx/60976a9c96885cf2119c701b167df8ff62004467bda85c2bff40b5b45dc46ce4) |
| Covered call sold from the site | [`f4580f0d…`](https://stellar.expert/explorer/testnet/tx/f4580f0d99149768aa6d223f938916a419ceedccfed9b31d9f9eec55725d3ac0) |
| Call spread bought from the site | [`72b987a2…`](https://stellar.expert/explorer/testnet/tx/72b987a2fd8e75bfcd745ba1e088b996870586db771e90a4b3f9375c11ed47a4) |

**Trading: signed quotes and competing makers**

| What | Transaction |
|---|---|
| RFQ fill: user buys a 1000 XLM put 0.110 for 2 USDC | [`4196295c…`](https://stellar.expert/explorer/testnet/tx/4196295cf3437c07194b4e70c371b75b066dd410636b5a3f8802d10e27954125) |
| RFQ fill: call spread 0.115/0.125, locks only the max loss (10 USDC) | [`077b14cf…`](https://stellar.expert/explorer/testnet/tx/077b14cf5c81b15cd3837903bad3e05a0572d751b2f1e6b3fb092f0767cb4671) |
| Model-priced fill: XLM put, GARCH vol 81 % | [`5918f88c…`](https://stellar.expert/explorer/testnet/tx/5918f88ce4bd4a4343acc4c21691205c5bd3ab605d24a724a2c96fafb7991587) |
| Model-priced fill: BTC put, Deribit-SVI vol 72.6 % | [`c881dccd…`](https://stellar.expert/explorer/testnet/tx/c881dccda07cde3c27002d7ac7afa23c2efd0a634cc5a9cd64a1d4635604d5dd) |
| Multi-maker, direct: **Mistral** wins an XLM put (0.2671 vs Reference 0.2790, Sirocco 0.3085) | [`ceb13d7a…`](https://stellar.expert/explorer/testnet/tx/ceb13d7aa4cb253aaa2aabb189c911aaa933229d0a71b92a00b0e9ac02e0b923) |
| Multi-maker, direct: **Sirocco** wins a BTC put (0.8229 vs Mistral 0.8274, Reference 0.8456) | [`a7078234…`](https://stellar.expert/explorer/testnet/tx/a7078234e90ae26de986f74dfa343609153f37b7ae2ed3b98d500aed4f089b35) |
| `examples/maker-min` (50-line maker) quote filled | [`6d8203bb…`](https://stellar.expert/explorer/testnet/tx/6d8203bba9f205cfb65d5d2df19a778cad792295199802bf22664c8ac0a525cf) |
| Quoter delta hedge on Noether (XLM short) | [`b13349b5…`](https://stellar.expert/explorer/testnet/tx/b13349b572015dac6ff1b492845147983af972ddb1502ba1c4cdfc6513c78f20) |

**Settlement**

| What | Transaction |
|---|---|
| Settlement: median of Reflector TWAP, Chainlink and RedStone (rule `median`) | [`01ffb57c…`](https://stellar.expert/explorer/testnet/tx/01ffb57cc9a0e51fc974ca2d91d00081354fc1f27cfe5ad27515923c364168e2) |
| Claim: holder paid (K − S) × size; collateral returned to the writer | [`622d8b51…`](https://stellar.expert/explorer/testnet/tx/622d8b51c3ff43f56a579ac0b9a18f4f96b47365a2d2103057cbf4d00f3fe940) |
| First daily expiry settled unattended: XLM (rule `median`) | [`139bf49a…`](https://stellar.expert/explorer/testnet/tx/139bf49a8e3c85072a46c88e36db36ebbcca4a79e6c7e953d76c4dbab513c931) |
| First daily expiry settled unattended: BTC (rule `pyth_preferred`) | [`a9b64790…`](https://stellar.expert/explorer/testnet/tx/a9b64790f3b32883682d9ee90db1e7fb0140df5f9947e83d80cf86400538ef60) |
| 25 December, one BTC put from purchase to payout, without Pyth. Bought: 0.001 BTC, strike 52,000 | [`6b59cc1f…`](https://stellar.expert/explorer/testnet/tx/6b59cc1f0d2217bbfba8456e1ca338c03bb4aa7529fc90115e5347bca04a1261) |
| Settled unattended 4 min 29 s after expiry: BTC = 50,064.87 (rule `median`, 3 sources) | [`bda09a3e…`](https://stellar.expert/explorer/testnet/tx/bda09a3ebcd104c514e8e33d83f461725de5de05e184e9b1797115abec3a5437) |
| Holder paid 1.9351334 USDC = (52,000 − 50,064.8666) × 0.001 | [`e50c8487…`](https://stellar.expert/explorer/testnet/tx/e50c8487da9bea346077686ca520c7e9e6343f51cebbf23d46ca7645f045d3f0) |
| 26 December, first settlements on the upgraded guard. Bought: 0.001 BTC put, strike 54,000 | [`a66c6516…`](https://stellar.expert/explorer/testnet/tx/a66c651682527f00738bc898a13b670711a174da80b10ed2f92fe5912d51442b) |
| Settled unattended 3 min 35 s after expiry: BTC = 49,043.27 (rule `median`, 3 sources) | [`963d6dae…`](https://stellar.expert/explorer/testnet/tx/963d6daefa0444d3aa1ff97293ccdbb3630311dc8b4ca9cc02c92731ab532bb2) |
| Holder paid 4.9567298 USDC = (54,000 − 49,043.2702) × 0.001 | [`045b6827…`](https://stellar.expert/explorer/testnet/tx/045b6827374a0cd5cf7ce5e086bce9c24e4cb689287f62b2d9f778a9a0a00f28) |
| XLM = 0.115329, settled 2 min 35 s after expiry (rule `median`, 3 sources); every put ended worthless | [`50d8f81c…`](https://stellar.expert/explorer/testnet/tx/50d8f81ca613c1eef1be420e22585e5ce8f7886cf9862fd78a9d8c15f3cdd654) |
| **Late rule, on the real feeds**: XLM, 20 December = 0.118169. An old expiry with no open position, settled six days later to prove the rule | [`80aef1c1…`](https://stellar.expert/explorer/testnet/tx/80aef1c1b7bd8317342d42724b00e7f9d6ba5b969939cf75e30df00e495cc4fc) |

Since then the keeper has settled, unattended, every expiry that had an open position; the others need no price. Two were late: XLM on 18 December by 38 minutes, and BTC on 24 December by two hours, because a refusal from Pyth blocked it. That cause is fixed ([E22](DECISIONS.md)). [Full list with each oracle's price](https://merry-measured-bulldog.eur-1.aiven.app/api/indexer/settlements).

**The loan guard (26 December 2026): three identical loans**

Each posted 800 XLM and borrowed 65.97 USDC on our Blend v2.1 pool, at a health of 1.0005 with XLM at 0.115763. That is under the guard's trigger of 1.01, so it acted at once, at 20:51 UTC. Nine minutes later XLM's real price was 0.115708, 0.05 % lower: the two loans that nobody had repaid could be liquidated. All the accounts, and the liquidator, are ours.

| What | Transaction |
|---|---|
| Guarded: the loan | [`c894299f…`](https://stellar.expert/explorer/testnet/tx/c894299f03ed7c3bfb26186e12556e8a4a961d83fc569e3f1f9738833aab673a) |
| Guarded: its put, 802 XLM at 0.130, 12.67 USDC | [`48e0b516…`](https://stellar.expert/explorer/testnet/tx/48e0b516d1d9e9b369d39bf3490b1c4edc3966a877825b5d71f7aa8de2a5fc49) |
| Guarded: the owner signs the one rule | [`e4c3147f…`](https://stellar.expert/explorer/testnet/tx/e4c3147f1af815351760a0a306ec2226f6a665f1bd20beaad164157ff206df52) |
| Guarded: the agent sells 127 XLM of the put to Mistral for 1.91 USDC | [`8621d121…`](https://stellar.expert/explorer/testnet/tx/8621d1211c72334a7d8dddbcd898ffc449c57cca14fbaa5ac48de409eac57bf8) |
| Guarded: it repays 1.91 USDC, health 1.030 | [`c1d57c44…`](https://stellar.expert/explorer/testnet/tx/c1d57c4466a8c6e7f307cacacb044f99098a399a8894e4357b9d846927e8f431) |
| Alone: the same loan, no put | [`62906eab…`](https://stellar.expert/explorer/testnet/tx/62906eabf6b011e34fc8265328c5d932f74b30c977c8b3f7e6454837f178da9d) |
| Alone: a liquidation of 40 % is opened, health just under 1 | [`9d11aeec…`](https://stellar.expert/explorer/testnet/tx/9d11aeec92667c6c15eaab3b6cb74f28efaf8b94a6db4f2a426ae760bd027424) |
| Alone: 241 XLM are sold for 26.39 USDC of debt, 30 % of the collateral | [`f5ebe70b…`](https://stellar.expert/explorer/testnet/tx/f5ebe70baaae2832edda725645c0e06b5232964ee2487b59409c24eed0f08352) |
| Late: the same loan with a put and a rule, but its agent is not running yet | [`a9aa6371…`](https://stellar.expert/explorer/testnet/tx/a9aa6371d79794cca54d214185343484832aa24bd61d6bd0df11e5fb89f1982c) |
| Late: a liquidation of 40 % is opened | [`1d30478f…`](https://stellar.expert/explorer/testnet/tx/1d30478f1c11eeef60d90afafd959b8c0fa77561008a078768f3e07007f6ade0) |
| Late: the agent starts and sells 129 XLM of the put | [`8be3cf28…`](https://stellar.expert/explorer/testnet/tx/8be3cf287c4d866f3c6be9abb92566fad2574956dfee148016aaf3bc6cdf54ff) |
| Late: the repayment closes the liquidation, health 1.030 | [`f84d0f3b…`](https://stellar.expert/explorer/testnet/tx/f84d0f3bcdaeb5544a7e3ba8ab58c4796c0cc20b04c8899b11ca9456697c6a08) |
| The agent's key tries to repay 1 USDC with the user's own money: refused, `loan_guard` error 18 (FAILED on purpose) | [`f109e9a1…`](https://stellar.expert/explorer/testnet/tx/f109e9a1021b7819db069bee58547a1c5b1743e94406798f0b300c155833a6a9) |

The same three loans had been run seven hours earlier on a first pool with Blend v2's backstop token, with the same outcome: [`testnet-loan-demo-v2.json`](../deployments/testnet-loan-demo-v2.json).

**A put that expires pays the loan back (27 December 2026, nobody at the keyboard)**

800 XLM posted, 60.13 USDC borrowed, a put on 792 XLM at 0.120, on the first pool. The hosted agent watched it from the evening before.

| What | Transaction |
|---|---|
| The owner signs the rule, for the hosted agent | [`d66bd277…`](https://stellar.expert/explorer/testnet/tx/d66bd277e7b54f9eef8fdf0503fa0f0707ca45826c300ffee9c6c059c70ce122) |
| 08:02:50 UTC: the keeper settles XLM at 0.115574, 4.4 thousandths under the strike | [`5eddb0f1…`](https://stellar.expert/explorer/testnet/tx/5eddb0f176afc843e1a4998d997627b8f69d534ee4d5456a4cb0e717d7badc3a) |
| 08:04:10 UTC: the agent repays 3.51 USDC, all the put paid; health goes from 1.099 to 1.167 | [`5aba4f2f…`](https://stellar.expert/explorer/testnet/tx/5aba4f2fbd50a5ee7afe11984058dc61bc45b85b36d8412444da951a66b32bbb) |

**The protection agent**

| What | Transaction |
|---|---|
| Agent fill from a smart account, gasless via Channels | [`2258375c…`](https://stellar.expert/explorer/testnet/tx/2258375c93c8073deca148d1b5785969632813bb38275b94afbe2ddd53ba3436) |
| **Over-cap agent fill rejected on-chain by the policy** (FAILED tx) | [`ccde8c27…`](https://stellar.expert/explorer/testnet/tx/ccde8c279f5712399bbecd12b4acbeddd129f0eb55adb337cd8a7fc8403f0bff) |
| "protect half my XLM until March" (old rolling agent, before 2026-12-23): the agent buys a 750 XLM put | [`6b518c79…`](https://stellar.expert/explorer/testnet/tx/6b518c797601790da083f4e1c52deec398f9b73c909ebad25bade3d745de355e) |
| **Fixed floor**: "protect half my XLM until March" is one put, 1250 XLM, strike 0.100 USD, to 26 Feb 2027, 12.85 USDC paid once (Mistral won among 3 quotes) | [`792903d8…`](https://stellar.expert/explorer/testnet/tx/792903d8528ec7ea47cd20835c538b3df74e13bccc31b93194400b543cd0defe) |
| **A floor to the exact date**: "protect 300 XLM until January 20". Nothing expired that day, so the agent listed the put (strike 0.100, 20 Jan 2027 08:00 UTC) while answering | [`0bae323c…`](https://stellar.expert/explorer/testnet/tx/0bae323c4e00f2b9cbb8b5d0883f072314940ebfa57b63a6855821fe4ff4e619) |
| …three makers quoted it, the owner signed the limits, and the agent bought it: 1.46 USDC paid once (Mistral won) | [`cd1c5f25…`](https://stellar.expert/explorer/testnet/tx/cd1c5f258b395e9afaa3eda6d999bd66d961b5df27f86785b33626662e983ea3) |
| "protect 0.002 BTC I hold on an exchange until March": the agent listed the put at the exact strike, 44,500, on the last listed day (26 Feb 2027) | [`50631822…`](https://stellar.expert/explorer/testnet/tx/50631822c19707ebbcc354e2a83e5e67865e7f3808d96b18313af9b3902eb2cf) |
| …and bought it for 5.84 USDC paid once (Sirocco won among 3 quotes) | [`d26f4014…`](https://stellar.expert/explorer/testnet/tx/d26f401415b667cd9ca43440c78154b5ccbd448362b75509f2712912f4f44aff) |
| An option the keeper didn't list, bought at 01:41 UTC on 24 December (BTC put 47,500 for 08:00) | [`44d6bb99…`](https://stellar.expert/explorer/testnet/tx/44d6bb999445d70118641f97c074be1ecfc69d56bd878a146659f5316ea07b35) |
| …settled by the keeper at 10:00 UTC at 47,775 (median of 3 sources): out of the money, so it paid 0 | [`91112b94…`](https://stellar.expert/explorer/testnet/tx/91112b943dfc9688d22fc047e0f456e5aaf45a4ea1f907cb6e5db660887c21da) |
| …and the 95 USDC of collateral went back to the maker | [`deccda8e…`](https://stellar.expert/explorer/testnet/tx/deccda8eefec9518cf00b3e2725109a3ed266063b98e5d9f810206bd4ea0bfaf) |
| Market horizon raised to 70 days for the long expiries (`set_config`, no WASM change) | [`4f366020…`](https://stellar.expert/explorer/testnet/tx/4f366020a01e312b1e0033e0e397ae2d4e3bec07abacd4d9e985231b6b1fabb8) |
| "sell a covered call every week…": the agent sells a 1000 XLM covered call | [`e9f349af…`](https://stellar.expert/explorer/testnet/tx/e9f349af0f7c663024bb6569c4616586e0a13c59a45dcc920cd9a08b6c9468a9) |
| Multi-maker, agent (old rolling agent): **Mistral** wins the XLM put roll | [`9e5bb65a…`](https://stellar.expert/explorer/testnet/tx/9e5bb65a904df5585bea405004e66e6a90dd9597c2a7c03ec5f4dfc01697bf3e) |
| Multi-maker, agent: **Sirocco** wins a BTC put | [`42f48a47…`](https://stellar.expert/explorer/testnet/tx/42f48a4791de8d5814743dfabf9841096ab8f89bbf3bd3447f92065de73ec2a4) |

**A maker of your own, from one sentence (24 December 2026)**

A new passkey account wrote "Sell XLM protection, carefully, with 200 USDC" and ran its own maker: **its vault and its rules, on our program** ([API](api.md#a-maker-of-your-own-apihosted), DECISIONS E24). This account is our test, so our stats leave it out. Do it yourself on the [Maker page](https://ombrelle.vercel.app/#maker), or repeat it with `node scripts/hosted-maker-check.ts`.

| What | Transaction |
|---|---|
| Deposit 300 USDC (100 for the bond) | [`b7086da4…`](https://stellar.expert/explorer/testnet/tx/b7086da4e373778b96b4f467f9676f02934c3b89f41b0261df2f9cb28360c253) |
| Join, which puts the rules in force | [`8e5b2f33…`](https://stellar.expert/explorer/testnet/tx/8e5b2f331e1cf3b31378025f6f6768d548be3b18320cd193b9e47b3f0f652e65) |
| New rules, signed again by the owner | [`454337b1…`](https://stellar.expert/explorer/testnet/tx/454337b1623c846989ce3719db9bba354c99a47f285c1353c49c12dafc4365c5) |
| Its quote wins against four other makers and is filled: 100 XLM puts, strike 0.115 | [`f2878845…`](https://stellar.expert/explorer/testnet/tx/f28788450653c28bc5137a81a4d39f9ddeaa1ab6f6a2b3e49fb61915e264b1e4) |
| Pause | [`1b33ebc0…`](https://stellar.expert/explorer/testnet/tx/1b33ebc0a2e051f25f508ddefa9e3705885a5f13e8bb43af08dd8f39a91463f2) |
| Leave | [`c6939cde…`](https://stellar.expert/explorer/testnet/tx/c6939cde7d3d63dc8a6e0aa7324262624f68d196b4c1599b7e8667379baf695d) |
| Withdraw everything not locked behind the option sold | [`d2f78aaf…`](https://stellar.expert/explorer/testnet/tx/d2f78aaf9b39855129309d7257a4637e0a400d944eb9a4bd5d3fed5ea6d7602a) |

**Open maker registration (23 December 2026)**

Anyone can join as a maker with a 100 USDC bond. The first self-registered maker is ours: `examples/maker-min`, first run from our Mac behind a temporary tunnel, now hosted on Aiven (`ombrelle-mm-open`) and quoting through 2027-02-28 ([MAKERS.md](MAKERS.md#6-the-makers-we-run-testnet)).

| What | Transaction |
|---|---|
| Market upgraded in place to the open-maker code (WASM `f2870de6…`, built by x86_64 CI); state compared before and after | [`3d920f0d…`](https://stellar.expert/explorer/testnet/tx/3d920f0d6bb096386360c72023da1a2af8060130f19a9817a42d9e987b41e37e) |
| New market code kept alive until 15 March 2027 (45 XLM) | [`2580cfd6…`](https://stellar.expert/explorer/testnet/tx/2580cfd60377039315400317c5210305d5f781d912cbcef5a9dce280ab4cec9d) |
| Oracle guard upgraded to its reproducible Linux build (`a59b2214…`) | [`3c383f4b…`](https://stellar.expert/explorer/testnet/tx/3c383f4b0c5e16cd15efcb3f0db7b9212553694baaab3e813ab9465d7ddb5a02) |
| Guard code kept alive until 15 March 2027 | [`460b2d15…`](https://stellar.expert/explorer/testnet/tx/460b2d1547b94e22523e3cc6f627ca1af6fff74c537af7ba2743b487712a8d6b) |
| 25 December: oracle guard upgraded to the late settlement rule (`d1849201…`, built by x86_64 CI); state compared before and after | [`d03296a5…`](https://stellar.expert/explorer/testnet/tx/d03296a5ffa8e0d21cd1c8f8192fa102df3c7d90a56670f5be8fd3009b3321dd) |
| That code kept alive until 15 March 2027 (25.65 XLM) | [`b9cf0009…`](https://stellar.expert/explorer/testnet/tx/b9cf00097510d9c5db41f055c88b3e6dd29e1e968fb195755b937d2e525e7150) |
| `join_as_maker`: 100 USDC moved from the maker's vault into a bond, RFQ URL stored on-chain | [`e0cac81b…`](https://stellar.expert/explorer/testnet/tx/e0cac81b248d3934ac3b24d18224f7247129d6e8acaa290e471a9525736b5781) |
| Found by the indexer, quoted through the public gateway, beats our three makers on a small put (0.00091 USDC vs 0.0020 / 0.0022 / 0.0028) and is filled | [`f3a80a3f…`](https://stellar.expert/explorer/testnet/tx/f3a80a3f71d899a99d94298f1b1bcda8f50d86c819a27e8a19c958d63b133a31) |
| The same maker wins a request on the live site: 1,000 XLM put for 1.51 USDC | [`7f443c83…`](https://stellar.expert/explorer/testnet/tx/7f443c8327b45cc88d77c0d9611d2518ccec0432b3f8b6b7d4e2b3509ce9e2df) |
| `leave_as_maker`: the bond goes back to the vault; its open positions still settle | [`82385a8f…`](https://stellar.expert/explorer/testnet/tx/82385a8fbee50eadd801f7e06fcf416adfe10239cdf8383ef83d58ebfff71f17) |

**Option tokens, muxed payouts and contract lifetime**

| What | Transaction |
|---|---|
| **Option tokens**: a buy mints LONG to the buyer, SHORT to the maker (`oXLM-P-0.1127-22DEC26-L/S`, SEP-41) | [`276ba516…`](https://stellar.expert/explorer/testnet/tx/276ba5160dfe4615fd85e4983f84214894afb5f3ffc566bd8b365ac18a2dcb91) |
| LONG sent to another wallet with a plain SEP-41 `transfer` | [`2dd81fda…`](https://stellar.expert/explorer/testnet/tx/2dd81fda5308024e264bff17bf8dedae2e34fddb2384cd56bd48295486f592ca) |
| Early exit: LONG sold back to a maker by RFQ (`sell_long`) | [`72582043…`](https://stellar.expert/explorer/testnet/tx/725820436a919e167c40fc6029995df92e98970ed76286df9516faf7b7d03d80) |
| After expiry: LONG redeemed to a muxed address (`redeem_long`) | [`787c2695…`](https://stellar.expert/explorer/testnet/tx/787c2695370dacd52db5084ae385ef8502623d2f157ea159a44dd66086b4a9a1) |
| **`claim_to` to `W…:1`**: custodian client 1 paid, SAC event `to_muxed_id: 1` | [`67ad8795…`](https://stellar.expert/explorer/testnet/tx/67ad879534de0d580721564fe131c245ce489eb18b7784b9756a06b958853193) |
| Market upgraded in place with `claim_to` (CAP-84 muxed payouts) | [`cf88ca78…`](https://stellar.expert/explorer/testnet/tx/cf88ca7838dbf286eef3d64b06321355ab7ca2de7e8f02517c4c010266c95f7d) |
| Market + guard upgraded in place: option tokens, no call pays a code/instance TTL bump | [`3a812c05…`](https://stellar.expert/explorer/testnet/tx/3a812c054552ae027b3fc6dccbd6f88ec7ab18706a3467269dcdc49fe93d92f0) |
| Keeper `ExtendFootprintTTL` step on the market code (fee-bumped, rent paid by the keeper) | [`956c3662…`](https://stellar.expert/explorer/testnet/tx/956c366276aa4792e749548b7e2d88996a6f210db5b067a59eb95b4166f2f936) |

## The quantum-safe key (27 December 2026)
Account `CBLF2GMG…4PYR`, a software passkey, `scripts/quantum-demo.ts`. [What it covers](quantum.md).

| What | Transaction |
|---|---|
| Before: the passkey alone sends 1 XLM | [`c6259f7c…`](https://stellar.expert/explorer/testnet/tx/c6259f7c4a96dd2a939ad4610884689d42649b3e0d8317a90d2cad836f266baa) |
| The second key is added to the owner's rule | [`82e2d7f1…`](https://stellar.expert/explorer/testnet/tx/82e2d7f12d1ee9ddb828725038833eb32d7d861d2a5b7dd614ae7ea32ef8f309) |
| Both keys send 1 XLM | [`b5e3a68f…`](https://stellar.expert/explorer/testnet/tx/b5e3a68f939783a56b58e2d1caa93b4272f07d05c8a91f28cb115cc4d537852f) |
| The passkey alone tries the same: refused (FAILED on purpose) | [`157c4698…`](https://stellar.expert/explorer/testnet/tx/157c4698b2e01873f7f10a72f3b3607b99006b1972c1188b2f87b12ad6ab58e8) |
| From the site's code, run on our machine before it went online: a put bought by an account that has the second key | [`845e283f…`](https://stellar.expert/explorer/testnet/tx/845e283f58cd3b642b6b6ae9185df9d52feec13d18b15233a9a132730d65ea7f) |

## Payouts to muxed contract addresses
Custodial smart accounts receive each client's payout like a normal client deposit (`W…:id`), with no Ombrelle-specific code.

- **How it works:**
  - `claim_to(position, to)` takes a CAP-84 `MuxedAddress`: the owner's own `C…` (or `G…`) plus a u64 client id, written `W…` (or `M…`).
  - It pays through the USDC SAC `transfer`, so the standard SAC event carries `to_muxed_id`. That is the same signal an exchange already uses to credit a tagged deposit.
- **Limits:**
  - Only the position's owner can call it, and only to its own address (`InvalidPayoutAddress` otherwise).
  - Nothing muxed is stored.
  - `claim` is unchanged.
- **Indexer:** it exposes the per-client statement at `GET /custodians/:address/payouts`.

Demo on testnet: the "Ombrelle Custodian demo" smart account is operated by us. It bought 100 XLM puts for client ids 1, 2 and 3 through the normal RFQ, each with its own floor (102 / 100 / 98 % of spot). After settlement it claimed each payout to `W…:id`:

| Step | Tx |
|---|---|
| Settlement, XLM 09:15 UTC = 0.11707609 (median of 3 sources) | [`d7e2e273…`](https://stellar.expert/explorer/testnet/tx/d7e2e273c90686835f1ac91bf8af11de8dd94d0c2180671baa692c28b05a3688) |
| `claim_to` client 1: 0.2524 USDC, SAC event `to_muxed_id: 1` | [`67ad8795…`](https://stellar.expert/explorer/testnet/tx/67ad879534de0d580721564fe131c245ce489eb18b7784b9756a06b958853193) |
| `claim_to` client 2: 0.0124 USDC | [`edfd8740…`](https://stellar.expert/explorer/testnet/tx/edfd8740183174d5b3da60ccc035131c4bf105a6b1f73590c0df45ce6d669563) |
| `claim_to` client 3: 0 (out of the money), payout still recorded for id 3 | [`9f5e092f…`](https://stellar.expert/explorer/testnet/tx/9f5e092fed537848f2d18a277103bdbbc1dbee39d68674ad4bd3a5a8d99dfb35) |

Replay it with `node scripts/custodian-demo.ts --new`. All the transactions (deploy, fund, listings, fills) are in `docs/STATUS.md`.

**Why it matters:** exchange-tagged accounts on mainnet hold **4.03 B XLM, 11.31 % of circulating supply**: a lower bound, from the stellar.expert directory and Horizon (`docs/market-data.md`, reproducible with `node scripts/exchange-xlm.ts`). That is the XLM that custodians, not end users, would hedge.
