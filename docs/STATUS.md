# STATUS — handoff between sessions

_Last update: 2027-01-01 15:00 UTC. Deadline: 2027-01-01 17:00 UTC (extended)._

## A second cold review (2027-01-01, 15:30–16:10 UTC)
DECISIONS E38. Each finding has a test.
- **Online:** the site, and the indexer on `8f366d6` (healthy, no error). Against the live RPC, its new reading of token events found 32 transfers over the week kept.
- **Deployed:** agent (16:30 UTC) and gateway (16:32) on `d61c936`, both healthy, no error in their logs. mm-open was off twice, about two minutes each time, to free a node, and is on again. Makers (`1acadf8`), keeper and hosted makers unchanged.
- **Seen live at 16:40 UTC:** the 16 active policies each find the options they hold, and none traded (33 decisions, all "skip"). `POST /api/agent/policies/x/activate` without a body answers 403 `rules_required`; 1.5 XLM on an open series answers 400 `size_too_small`, and 10 XLM gets a signed quote. `npm run check:live` passes (38 checks).
- **Live check** of the site at 16:14 UTC: nothing failed.

## Full check before the judging (2027-01-01, 13:28–15:00 UTC)
DECISIONS E37. By us first, then by a reviewer starting from the public links only.
- **Agent:** it forgot its own trades after 3.5 days, and traded again. Fixed on `711258f`; a first trade now follows the signature at once. The demo account had no free XLM left, which broke step 4 of Play: 5,000 test XLM added at 13:52 UTC ([`6a2a20de…`](https://stellar.expert/explorer/testnet/tx/6a2a20deaee001bfd1c5f33d078a529fe24f35d3da4731e6e6aa6a2b07f49588)).
- **Site:** a decimal comma in the size field; the ledger reads 1,000 positions instead of 200. Online.
- **Deployed:** indexer on `c44d997` (14:38 UTC); agent (14:46), gateway (14:48), Mistral (14:50), Reference (14:53) and Sirocco (14:55) on `1acadf8`. Keeper, hosted makers and mm-open unchanged.
- **Seen live at 14:59 UTC:** the 16 active policies each find the options they hold (the covered call names its three calls), and none traded.
- **To watch:** Mistral's memory, which grew by about 10 MB a day before.
- **Runs until 28 February, read today:** contracts paid to 15 March; the demo account's agent rules valid to 3 March; every account funded; hosting credits valid to November 2027. The database has a maintenance restart on 8 January, 22:33 UTC: services reconnect or restart by themselves.
- **No testnet reset announced for 2027** (developers.stellar.org, 1 January). If one is, `scripts/deploy.sh`.
- **Play**, end to end on the live site, on a computer and at phone size: 8 steps of 8.

## The demo was filmed on the live site (2026-12-27, 15:37–17:09 UTC)
Every flow in one take on a Mac, by the builder, with a real Touch ID; Play on an iPhone. Nothing was replayed or simulated. The accounts are in `deployments/testnet-accounts.json`, so the statistics leave them out.
- **Quantum-safe key with a real Touch ID, for the first time:** signer added at 17:08:15 UTC ([`78de144e…`](https://stellar.expert/explorer/testnet/tx/78de144e87f8fe7977d895009bc76e3a5e6e68da0a3781f6e2943b4848a94c3c)). Then with Face ID on an iPhone, at 19:23:40 UTC ([`9f6d9e3e…`](https://stellar.expert/explorer/testnet/tx/9f6d9e3eccfabdb6e0ddadf8c582a0e470dcf39bd27138bcc9be693ce627e421)).
- **Agent's rule** signed ([`ada0c23b…`](https://stellar.expert/explorer/testnet/tx/ada0c23b3d8f54a9854799fe78940711f75635d502f0de3a1ddd1436340cb754), [`7e189661…`](https://stellar.expert/explorer/testnet/tx/7e189661d376472b3ffc9819dde0d33c87459f72da86c9d1cf826c7ac34a9097)); its put was bought at 17:03:25 (position 176).
- **Loan guard** signed ([`c619a779…`](https://stellar.expert/explorer/testnet/tx/c619a779971ff1d41c67144048fc4888cc51e661241cd91fb628ec03b73fc662)) and removed ([`a71376fd…`](https://stellar.expert/explorer/testnet/tx/a71376fd071cf7ca9d1be7c28e57c0c4de4f134face2e43c065b1152601dd3a4)).
- A hosted maker of ours more ("Buy covered calls on XLM with 50 USDC").
- **The film is online:** [youtu.be/sxCDSPgmtMg](https://youtu.be/sxCDSPgmtMg), 2 min 27.

## Gateway on `6080543`, one test maker removed (2026-12-27, 15:13–15:19 UTC)
- **Gateway:** `roll`, healthy at 15:17:26 UTC; mm-open was off for about two minutes to free a node, and is on again. No other service changed. Before: `41fb50a`.
- **Four new accounts opened at the same second** through `POST /api/faucet`: four times 200, in 2.4 to 9.1 s, 20 XLM each on-chain. One went alone ([`8d0d2800…`](https://stellar.expert/explorer/testnet/tx/8d0d28003cc16e5aabcdd1c76ff8a85278e1c43945dcf8e6b42eeb8f1d668d50)), the other three together in one transaction ([`9fac69cc…`](https://stellar.expert/explorer/testnet/tx/9fac69cc69df08682105ed3f8acb29040afbb8fd28ebc1c33684f3b9bea4a9ce)). The USDC part, which needs the wallet to sign a trustline, was not part of this test.
- **`remove_maker`** by the market's admin on `CAGN5OZR…Z2CG`, our own test of 26 December ([`a2a0d4b9…`](https://stellar.expert/explorer/testnet/tx/a2a0d4b9f937d9c2a6af98be8016aa8485f89c917c9b23c363ca7139fd61c684), 15:13:40 UTC). It no longer quotes and can't join again. Its 100 USDC bond went back to its vault, 150 test USDC that only its owner can withdraw. The maker of the builder's brother, `CAXOAZFR…XZPJ`, is untouched and live.
- **Makers left:** Reference, Mistral, Sirocco, mm-open, one hosted maker of ours (`CCPZPIWP…5YP2`) and the brother's.

## Play: the whole product, one button per step (2026-12-27)
`#play` (`app/src/play.ts`, `app/src/pages/play.ts`). Eight steps on a throwaway test account, or on the account already connected; *Play it all for me* runs them in a row (about 1 min 40). **Online** since 27 December, 14:02 UTC (`b2a1a42`), and played there to the end.
- **Real:** a put bought, sold back, a covered call sold. The agent's answer is the live AI's, on the demo account. The two cheats are simulations answered by the live contracts. The loan's three transactions are read again from Horizon.
- **A step that fails** says why, stops the automatic run, and can be tried again or skipped. The game survives a reload (session storage).
- **Fixed the same day, after Wiliams tried it on his iPhone:** Play used the account already connected, which had 5 XLM left where step 3 locks 10. It now always plays on its own throwaway account. An error of the token contract (`#10`) is said in words.
- **"Importing a module script failed"** (a friend, on his phone): a deploy had replaced the files of the page he had open. The site now fetches those files ahead, and takes the new version by itself when one is missing.
- **Two visitors at the same second:** the faucet's transactions carried the same sequence number, and all but one timed out (3 of 4 in our test). `gateway/src/batch.ts` groups them in one transaction (8 accounts in 4 s). **Deployed on `6080543`** (gateway, 27 December, 15:17 UTC).
- **Checked** with WebKit (Safari's engine) at iPhone size: two games in a row; with a passkey account connected: one game, no signature asked.
- **Home, on the way:** the headline went under the menu on laptops 720 to 768 px high, and the parasol covered the text around 1,024 px wide. Both fixed.

## A quantum-safe key for passkey accounts (2026-12-27)
[quantum.md](quantum.md), DECISIONS E36. New contract `mldsa_verifier` `CBP35TDADSDXE3BFCWKXROQCEJFT2UEWML4JWC334EJEFM6FRIOT53DB`, code and instance paid to 15 March 2027. The site only: no service and no other contract changed.
- **Checked against testnet with a virtual passkey that supports PRF:** key added, page reloaded, a put bought, agent rules signed, a loan opened, guarded and repaid, a hosted maker opened and closed, key removed. With a passkey without PRF: a clear message, nothing changed, the account still trades.
- **Not checked:** a physical Touch ID or Face ID.
- **Online** since 27 December, 12:48 UTC (`bfef103`), and the same flows checked there.
- After a testnet reset, `scripts/deploy.sh` deploys it too.

## Computer version, simplified (2026-12-27)
- **Trade:** dates and strikes first, then the ticket, with the payoff chart under it: all three on one screen. The option on the ticket is in the address (`#trade/XLM/protect/<expiry>/<strike>/<size>`), so a reload, the back button or a shared link finds it.
- **Home:** the four things one can do come right after the quick quote, and replace the separate section on loans. *Live strikes* and *Updated* are gone from the strip.
- **Positions:** six past positions, then *Show all*. **Protect:** an agent waiting for a price is amber, no longer red. **Ledger:** results are plain text, no yellow badge on every row.
- **Online** since 27 December, 11:41 UTC (`6619e86`), and checked there at 1440 px: account, purchase, position, rules.
- **Everywhere:** a section's text sits under its title; less empty space between sections.

## Phone version (2026-12-27)
Asked for by a friend who tested on his phone (`docs/users.md`). Under 600 px only.
- **Layout:** last blocks of `app/src/style.css`. Secondary sections start with a `.foldh` title (`index.html`), opened in `main.ts`. `#more` opens Maker and Ledger.
- **Sea:** `L.stop` in `beach.js`. On a phone the canvas covers the top of the page only, and is not redrawn while the page scrolls or once out of sight.
- **Checked:** no overflow from 320 to 1440 px; accessibility with every section open (`check:browser`); on testnet at 390 px, an account with a passkey, a purchase, and a sentence turned into rules (not signed).
- **Online** since 27 December, 10:46 UTC (`7e8d5fe`), and checked there at 390 px: account, purchase, position, rules.
- **Tablets:** the tables of *Positions* and *Ledger* overflowed between 640 and 900 px; they now stack.

## The loan pool moves to Blend v2.1 (2026-12-26, 20:15–21:45 UTC)
DECISIONS E35. New pool `CANTLS4WDQBYQF3VJUSQSZOXDAZ7Y3IRBWALJM7PC3BF7CLGXPPKYKDN` (`deployments/testnet-loans.json`; the first one is in `testnet-loans-v2.json`), 5,600 USDC lent, rent paid to 15 March 2027. The three loans and the attack were run again on it.
- **Deployed on `41fb50a`** (27 December): gateway (10:17 UTC), agent (10:20). Both read `loan_pool` from `deployments/testnet.json`.
- **Checked on the live site** (27 December, 10:32 UTC): a passkey account borrowed 0.91 USDC against 15 XLM, bought the put, signed the guard; the hosted agent read the loan on its next pass (health 1.362); the guard was stopped and the loan repaid. The hosted agent has not had to repay a loan on this pool yet.
- The loan on the first pool was repaid at expiry on 27 December, before the switch.

## Full check of the live site (2026-12-26, 17:35–19:15 UTC)
Every flow, on the live site, to the end: the four trades with a test account and with a passkey, the four early exits, a sentence to the agent up to its purchase (position 128), a maker opened and closed. All worked. Fixed on the way:
- **Hedge collateral** (Noether test USDC): claimed 1,000 (`d0930f97e4899b6eaecd7735c5cff5495d27c725e3f826bbec96c884e68902f4`), and the reference maker now claims by itself when it has under 500 free (`NoetherVenue.refill`, one try every six hours). `/api/status` counted margin moved into a hedge as spent, so it announced an empty reserve on 30 December: it now counts free balance plus the equity of open hedges.
- **Maker page:** between the two signatures it said "Closed" and offered to withdraw the deposit.
- **Protect page:** an example named a fixed date (January 31); it is now five weeks ahead.
- **README:** a dead link.
- **Deployed on `223718e`:** gateway (19:02 UTC) and mm-reference (19:05); indexer on `285e9ee`. `runway.ok` is true, 1,812 Noether USDC free. The automatic claim has not been needed yet.

## Two faults found by following unknown visitors (2026-12-26, 16:10–16:50 UTC)
- **Four puts from accounts we don't know** (positions 111, 112, 117, 118), and four accounts that stopped before buying: `docs/users.md`. They count in `fills_by.others`; don't add them to `test_takers`.
- **Phone:** the page scrolls to *Buy* when the quotes arrive.
- **Full makers:** `/surface` gives `ask_size` and `bid_size` (`Engine.room`, tested against `Engine.check`); the site passes over a maker with no room. The site works with or without the fields.
- **Deployed on `b264d6f`:** mm-reference (17:06 UTC), mm-mistral (17:08), mm-sirocco (17:11). Mistral is full on the 0.110 put of 29 December: the site now shows Reference's price, and it is the one signed.
- **`check:live`** accepts a maker that says it is full, and now fails when a price shown is more than 10 % from the one signed. It found spreads shown up to 48 % too dear (nine quotes in ten): the site added the margins of both legs, the makers take one. Fixed (`spreadAsk`): 1.9 % on 117 signed quotes.
- **Deployed at 19:02 UTC:** `/api/status` stops repeating an error a self-registered maker has recovered from.

## The loan guard: a put that repays a Blend loan (2026-12-26, 13:20–14:25 UTC)
[docs/loan-guard.md](loan-guard.md), DECISIONS E33 and E34.
- **On testnet:** `loan_guard` policy `CCKVUKCE…DFULI`, `loan_oracle`, and a Blend v2 pool of our own, `CBGSWC4G…2IJK2` (Blend's code by hash; 6,000 test USDC lent; ids and transactions in `deployments/testnet-loans.json`; rent paid to 15 March 2027). No deployed contract changed.
- **Proven with XLM's real price** (`deployments/testnet-loan-demo.json`): a guarded loan sold part of its put and repaid ([`9f9c1759…`](https://stellar.expert/explorer/testnet/tx/9f9c175949b4f1650e1c1ccc42c2fd08acef7bbdbb9c1773289c8305855d547f)); a guard started after a liquidation had opened closed it ([`10a5fe6d…`](https://stellar.expert/explorer/testnet/tx/10a5fe6df65ddf6931e9381c461775d2b0fb641c5572175d26c38e2085dc66ae)); the agent's key repaying with the user's own USDC was refused on-chain ([`b18eeb36…`](https://stellar.expert/explorer/testnet/tx/b18eeb36a0bb6fd73434b40a201d4d1117844158518de1ab92360d652364e8cb), FAILED on purpose).
- **Replay** (`scripts/replay-loans.py`, 900,000 prices): 278 of 2,722 loans liquidated alone, 16 guarded.
- **Agent:** `agent/src/loans.ts` (what to do), `loanchain.ts` (reads and sends), a pass every 60 s, `GET`/`POST /guards`. **Gateway:** relays `submit` on our pool, and `/api/agent/guards`.
- **Deployed on `0149eaf`:** indexer (14:34 UTC), gateway (14:42) and agent (14:50; mm-open was off for three minutes to free a node). Makers stay at `a98bb4b`, keeper at `cd3148c`, mm-open at `45f26c7`. The loan that settles on 27 December at 08:00 UTC was repaid by the hosted agent at 08:04:10, by itself ([`5aba4f2f…`](https://stellar.expert/explorer/testnet/tx/5aba4f2fbd50a5ee7afe11984058dc61bc45b85b36d8412444da951a66b32bbb); `GET /api/agent/guards?account=CCDSUZRF…3QRVQ`).

## Competing prices on the home page, *Check us*, attested builds (2026-12-26, 12:10–12:55 UTC)
- **Home:** the first card shows each maker's price, the best one first. README opens on the same promise.
- **Ledger, *Check us*:** eight claims compared with Stellar's public RPC, Horizon and GitHub from the visitor's browser (`app/src/proof.ts`): code of three contracts, build record, collateral, last two settlements, the agent's refused trade.
- **`.github/workflows/attest.yml`** rebuilds the contracts, compares the hashes with `deployments/testnet.json` and has GitHub sign where they came from.
- **Live:** 8 of 8 true on ombrelle.vercel.app; five contracts attested ([record](https://github.com/Wilivms/ombrelle/attestations/87095258)).
- **README:** the details of muxed payouts moved to `docs/PROOF.md`.
- **Next, to decide with Wiliams:** a mandatory delay before any contract or oracle change (it changes the deployed contracts).

## Hosted makers, gateway and our three makers on `a98bb4b` (2026-12-26, 11:39–11:49 UTC)
- **Deployed** with `aiven.ts roll`, one at a time, `mm-open` off meanwhile and on again: mm-hosted 11:41, gateway 11:42, Reference 11:44, Mistral 11:46, Sirocco 11:48. `HOSTED_MASTER_SECRET` was on the Mac and is unchanged.
- **Hosted makers:** `/health` has `started_at` (11:41:04) and no errors. The maker that was live still is: same rules version, same quote key, same vault, and it still bids on a covered call.
- **`npm run check:live`** passes, each maker's buying prices included (XLM: 272, 276 and 269 of 282; BTC: 138, 140 and 140 of 147). No crossed price.
- **`/stats`:** `fills_by.others` = 1, 22 fills.
- **Seen:** `roll` announced Sirocco 5 s before its new program answered, because the old one had no `started_at` to compare. All the apps rolled here have it now.

## Bought and sold back for real; stricter checks; hosted makers capped (2026-12-26, 11:08–11:35 UTC)
- **On the live site**, with a new one-click account (`GAGUFOKN…ZE5AWA`, in `test_takers`), a minute between the two:
  - XLM put 0.110, 1,000 XLM: bought at 1.08 (Mistral, position 105), sold back at 1.03 (Reference): −0.057 USDC;
  - BTC *Bet up* 50,000 to 54,000, 0.002 BTC: bought at 1.25 (Sirocco, position 106), sold back at 1.19: −0.061 USDC. First BTC call spread from the site.
- **`npm run check:live`** fails when one of our three makers stops selling, buying (under 80 % of its list) or signing. It passes on the live site.
- **`aiven.ts roll`** waits for a program started after the deploy (`started_at` in `/health`), healthy and with no error.
- **`aiven.ts`** no longer makes a new `HOSTED_MASTER_SECRET` when it is missing, except in `create`.
- **Hosted makers** never buy above our models (DECISIONS E29); their image has the price history. Run locally from the files of the image: both models load, 132 MB.
- **Deployed:** indexer on `b221d31` with the new `roll` (one outside user in the stats).
- **To deploy, from the Mac** (it has the secrets): `node scripts/aiven.ts roll HEAD mm-hosted gateway mm-reference mm-mistral mm-sirocco`. Only `mm-hosted` changes a price; the others gain `started_at`.

## Makers and gateway redeployed, no more crossed prices (2026-12-26, 10:32–11:05 UTC)
- **Deployed** with `aiven.ts roll`, `mm-open` off meanwhile and on again both times:
  - 10:32–10:37: Mistral, Reference, Sirocco and the gateway on `64a2415`;
  - 10:51–10:53: Reference and Sirocco again, on `ba36598`.
- **Why twice.** After the first pass Reference and Sirocco bought no XLM option at all (0 bids on 282), so nobody could sell to them. The rule of E29 needs both XLM models, and the price history of the second one was only in Mistral's image. `/health` said so under `errors`, with `ok: true`. Fixed by one `COPY` line in each image; `quoter/tests/test_containers.py` checks the three of them.
- **Crossed prices:** 165 of 358 options before; now 0 of 282 on XLM and 0 of 147 on BTC, with all three makers buying (274, 276 and 268 bids on XLM). `npm run check:live` passed three times on the final code, about four minutes apart.
- **RFQs:** each of the three makers signs in 41 to 123 ms (XLM and BTC puts). A BTC call spread gets three signed quotes, and each maker's BTC list has 71 calls marked `leg_only`.
- **`gateway-smoke.ts`** crashed before asking for a quote: it looked for a live XLM put in the first 200 series of every kind. It now asks for live XLM series.
- **Unchanged:** one outside user in the stats, every service healthy, `filigrane-keep` untouched.
- **Known then:** `roll` could call the old program healthy (fixed, section above). The hosted makers' program was updated at 11:41 UTC (section above).

## First settlements on the new guard, first late settlement (2026-12-26, 08:02–10:20 UTC)
Read from the contracts and checked on Horizon. The guard runs `d1849201…`.

- **BTC** settled at 08:03:35: 49,043.27, rule `median`, 3 sources, none rejected [`963d6dae…`](https://stellar.expert/explorer/testnet/tx/963d6daefa0444d3aa1ff97293ccdbb3630311dc8b4ca9cc02c92731ab532bb2). Position 98 (strike 54,000) paid 4.9567298 USDC to the holder at 08:03:40 [`045b6827…`](https://stellar.expert/explorer/testnet/tx/045b6827374a0cd5cf7ce5e086bce9c24e4cb689287f62b2d9f778a9a0a00f28); 49.0432702 back to Sirocco's vault [`231c6fde…`](https://stellar.expert/explorer/testnet/tx/231c6fde61312bb968ef3f082984e8fb7287248e9c22d3b09447ba17a7fb70ff). Together, the 54 USDC locked.
- **XLM** settled at 08:02:35: 0.11532919559082, rule `median`, 3 sources [`50d8f81c…`](https://stellar.expert/explorer/testnet/tx/50d8f81ca613c1eef1be420e22585e5ce8f7886cf9862fd78a9d8c15f3cdd654). All nine positions (strikes 0.095 to 0.110) ended worthless; the collateral went back to the makers.
- **Late rule:** XLM 20 December, no open position, finalized at 10:17:25 [`80aef1c1…`](https://stellar.expert/explorer/testnet/tx/80aef1c1b7bd8317342d42724b00e7f9d6ba5b969939cf75e30df00e495cc4fc) for 0.09 XLM. Equal to the preview; `late: true` in `/settlements` (DECISIONS E23). It proves the price, not a payout: there was nothing to pay.
- **Hosted test account `CBT45JGN…Q7PB`:** its last 11.50 USDC was paid automatically on 25 December at 08:04 [`a58f1463…`](https://stellar.expert/explorer/testnet/tx/a58f1463618e5959b15f4c5f062a79dc74b4d63b0550d40379857fb39304064f).
- **Next:** 29 December, 08:06 UTC, position 87.

## Crossed makers, Cover a loan, BTC calls, measured costs (2026-12-26, 00:20–02:45 UTC)
- **Our makers crossed each other** on 156 of 286 XLM options: buy from one, sell to another, keep the difference. Fixed in the quoter (DECISIONS E29). Live since 26 December (section above).
- **BTC calls** are in the makers' price list (E30). Live since 26 December.
- **Cover a loan** is live on the Protect page: it reads a Blend loan on mainnet and finds the put (E31). Measured demand: `docs/blend-xlm.md`.
- **Costs of every operation:** `docs/costs.md`. **First outside user:** `docs/users.md` (position 100; `fills_by.others` = 1).
- **Tests:** 559 that night. The two contracts were mutation-tested (E32).
- **CI** also runs clippy, `npm audit` and the site in a real browser (accessibility included). The daily live check looks for crossed prices.
- **Deployed:** indexer on `1754a79` (01:24 UTC; our new test accounts are out of the stats).
- **The Aiven project has no spare node:** another project (`filigrane-keep`) runs in it. `deploy` answers 403; use `roll` (`docs/DEPLOY.md`).
- **26 Dec, settlements on the new guard:** done, section above.

## Our own checks are out of the public stats (2026-12-25, 14:16 UTC, DECISIONS E28)
Our own checks are excluded from the public counts and still visible on-chain.

- **Buyers read from the market contract**, positions 1 to 99, and equal to the indexer's: 78 positions from 42 accounts of ours (now in `test_takers`), 21 from the agent's demo account (counted).
- **Live `/stats`, before → after:** fills 74 → 21, premium 73.1352408 → 36.0386891 USDC, traders 38 → 1; self-registered makers' fills 9 → 0; hosted makers 1 → 0 (the one running is Wiliams's own test, not stopped). Open interest, open positions and collateral unchanged.
- **New field** `fills_by` (`agent_demo` 21, `others` 0) in `/stats` (`docs/api.md`).
- **From position 100 on**, a buyer counts by default; the rule for our checks is in `AGENTS.md`, and the check scripts print the entry to add.
- **Deployed:** indexer on `2d6dca4`. CI green; date sweep of the changed suites 25 Dec → 28 Feb: 66 of 66 days.
- **Gateway** on `0ae273a` (14:36 UTC, only its copy of the list changed): `/api/status` hosted makers 1 → 0, Wiliams's maker `ours: true`, still live under the same rules version and still quoting a covered call next to our three makers.
- **The site's ledger page** (`c79d148`) counts our own checks as the number of `/positions` minus `fills`, `self_registered_makers.fills` and `hosted_makers.fills` from `/stats`: keep those fields as they are.
- **Next:** two friends of the team will trade on their own accounts. They count as users and go in no test list. Once they have (positions from 100 on, `fills_by.others` above 0), change the README line "All trades so far are ours" and say that they are friends of the team.

## Late flag in the indexer; a BTC put for the first settlements on the new guard (2026-12-25, from 11:10 UTC)
- **Bought** through the public gateway with a fresh wallet: 0.001 BTC put, series 633, strike 54,000 (spot 50,208), expiry 26 Dec 08:00 UTC, 3.9031449 USDC from Sirocco [`a66c6516…`](https://stellar.expert/explorer/testnet/tx/a66c651682527f00738bc898a13b670711a174da80b10ed2f92fe5912d51442b). Without it no BTC position expired that day. Holder `GAK5WO44…HIZCZ`.
- **Stats:** `test_takers` in `deployments/testnet-accounts.json` leaves our check buyers out of fills, volume and traders (complete since the section above).
- **Deployed:** indexer on `fdd450c` (11:55 UTC). CI green; date sweep of the indexer suite 25 Dec → 28 Feb: 66 of 66 days.
- **`/settlements`** has `late`, `price_from` and `price_from_iso`, read from the guard's `settled_late` event (`docs/api.md`).
- **Next:** 26 Dec 08:07 UTC, check XLM and BTC settled and paid; if so, finalize ONE old expiry that nobody recorded, with no open position, and compare it with the preview.

## Late settlement rule live on testnet (2026-12-25, 10:07–10:30 UTC)
**Oracle guard `CBESKFPL…XSJJ` now runs `d1849201…`** (x86_64 CI build of this source; DECISIONS E23). Market untouched.

- **Condition met:** position 91 settled and paid (section below).
- **Cost:** 32.04 XLM simulated, 28.10 charged: upload 2.45 [`9daa9fad…`](https://stellar.expert/explorer/testnet/tx/9daa9fad8ad987f667812950b9227d8e372dd922807f6ad4a947d40e3eef3c45), upgrade 0.0004 [`d03296a5…`](https://stellar.expert/explorer/testnet/tx/d03296a5ffa8e0d21cd1c8f8192fa102df3c7d90a56670f5be8fd3009b3321dd), code lifetime to 2027-03-15 25.65 [`b9cf0009…`](https://stellar.expert/explorer/testnet/tx/b9cf00097510d9c5db41f055c88b3e6dd29e1e968fb195755b937d2e525e7150).
- **Guard before and after:** admin, config, both assets, 62 fixings and 62 settlement reads (21 settled): 128 of 128 identical.
- **Everything else:** the full dump (709 series, 97 positions, vaults, balances, open interest) is byte-for-byte the same before and after.
- **Checks:** CI green on `cd3148c`, `verify-build` included (it rebuilds `d1849201…`); `scripts/verify.ts` passes. Keeper redeployed on `cd3148c` (10:27 UTC), because it follows the lifetime of the guard's code by its hash; no other service reads it.
- **New views:** `late` answers (none for normal settlements), `spot` works, and `preview` prices three old unrecorded expiries on the real feeds.
- **Late settlement:** only previewed that day; the first was stored on 26 December (section above).
- **Rollback:** `upgrade` back to `a59b2214…`, live until 2027-03-15.
- **Next:** 26 Dec after 08:00 UTC, check that XLM and BTC settle normally on this guard.

## BTC settled and paid without Pyth (2026-12-25, 08:00–08:10 UTC)
Position 91 (series 325, 0.001 BTC put, strike 52,000), bought [`6b59cc1f…`](https://stellar.expert/explorer/testnet/tx/6b59cc1f0d2217bbfba8456e1ca338c03bb4aa7529fc90115e5347bca04a1261). Transactions and amounts checked on Horizon.

- **Settled** at 08:04:29 UTC, 4 min 29 s after expiry: [`bda09a3e…`](https://stellar.expert/explorer/testnet/tx/bda09a3ebcd104c514e8e33d83f461725de5de05e184e9b1797115abec3a5437), BTC = 50,064.86656391, rule `median`. Reflector 49,667.81 · RedStone 50,064.87 · Chainlink 50,109.26, none rejected.
- **Paid** at 08:04:34: 1.9351334 USDC to the holder [`e50c8487…`](https://stellar.expert/explorer/testnet/tx/e50c8487da9bea346077686ca520c7e9e6343f51cebbf23d46ca7645f045d3f0); the writer's 50.0648666 USDC went back to its vault at 08:04:39 [`f9c4b45f…`](https://stellar.expert/explorer/testnet/tx/f9c4b45f93531f2625516f798006c007d0b06778e7269c19de7f5e83d8a5b11e). Together, the 52 USDC locked.
- **Pyth:** the path without it is now proven live and on time (E22).

## Outside makers dropped for our own slowness; treasury alert (2026-12-25, 02:50–03:50 UTC)
**Deployed:** gateway and mm-open on `45f26c7` (03:37 UTC). Contracts untouched.

- **Cause:** the gateway's tenth of a core froze for up to 1.8 s and the maker took the blame. The example maker was also slow on its first quote and on series it hadn't seen. Both fixed (DECISIONS E27).
- **200 live RFQs, self-registered maker:** 199 → 200 answered, p50 238 → 101 ms, p95 555 → 265 ms, max 1,538 → 1,197 ms.
- **Timeout rule:** an isolated timeout is forgiven; any other costs 60 s, doubling. Only the gateway asks self-registered makers, so nothing else needs this deploy.
- **Faucet treasury alert** under 10,000 USDC, checked every 10 min: `runway.faucet_treasury` in `/api/status` and an `alert` line in the gateway's log. Nobody is notified: no webhook is set.
- **Tests:** 515; CI green on the code (`verify-build` included); date sweep of the shared and gateway suites 25 Dec → 28 Feb: 66 of 66 days.

## Room for a crowd of makers (2026-12-25, 01:20–02:25 UTC)
**Deployed:** mm-mistral and indexer on `a7d8f33` (01:23 UTC), gateway on `99dff9e` (02:21 UTC). Contracts untouched.

- **Mistral's XLM surface** answered 502 (19 s of work, the gateway gives up at 10): now 200 in 0.5–0.7 s, same prices. 14 live RFQs: it won 6 and lost 8.
- **Working capital:** a day's grants spend at most half of what the treasury holds above its 10,000 USDC reserve, at most 75 (65 a day at 36,000 USDC; it was 10). DECISIONS E26.
- **Fair places:** an RFQ asks 4 outside makers and 4 hosted ones, and discovery ranks the two groups apart.
- **Load, private network:** 20 hosted makers, 20 RFQs in parallel, 2,000 in all: p95 423 ms, max 1,757 ms, every RFQ quoted. The code before lost 193 of 200.
- **After the gateway's deploy:** one request got the proxy's 502 at the second of the switch, then 100 of 100 polls and 14 of 14 RFQs answered 200.
- **Tests:** 512; CI green on `99dff9e`; date sweep of the shared, gateway and indexer suites 25 Dec → 28 Feb: 66 of 66 days.

## Makers from one sentence, live; late settlement ready (2026-12-24, 23:38–23:58 UTC)
**Deployed:** agent and the three makers on `e365c31`; indexer, gateway and the new `ombrelle-mm-hosted` (startup-20-512, `https://huge-meet-dinosaur.eur-1.aiven.app`) on `1111992`. Keeper stays at `24e6290`, mm-open at `162f699`. Contracts untouched.

- **Hosted makers** (DECISIONS E24, `docs/api.md` → `/api/hosted`). Checked live with a new passkey account, `CBT45JGN…Q7PB`, listed in `test_hosted_makers` so stats leave it out:
  - sentence → rules in 2.3 s; grant [`a0a8142d…`](https://stellar.expert/explorer/testnet/tx/a0a8142de0dd0c61a749149fb0a9c35a0c2a40a353eed6184d95b46329ac72db), deposit [`b7086da4…`](https://stellar.expert/explorer/testnet/tx/b7086da4e373778b96b4f467f9676f02934c3b89f41b0261df2f9cb28360c253), join [`8e5b2f33…`](https://stellar.expert/explorer/testnet/tx/8e5b2f331e1cf3b31378025f6f6768d548be3b18320cd193b9e47b3f0f652e65), new rules [`454337b1…`](https://stellar.expert/explorer/testnet/tx/454337b1623c846989ce3719db9bba354c99a47f285c1353c49c12dafc4365c5), fill [`f2878845…`](https://stellar.expert/explorer/testnet/tx/f28788450653c28bc5137a81a4d39f9ddeaa1ab6f6a2b3e49fb61915e264b1e4), pause [`1b33ebc0…`](https://stellar.expert/explorer/testnet/tx/1b33ebc0a2e051f25f508ddefa9e3705885a5f13e8bb43af08dd8f39a91463f2), leave [`c6939cde…`](https://stellar.expert/explorer/testnet/tx/c6939cde7d3d63dc8a6e0aa7324262624f68d196b4c1599b7e8667379baf695d), withdraw [`d2f78aaf…`](https://stellar.expert/explorer/testnet/tx/d2f78aaf9b39855129309d7257a4637e0a400d944eb9a4bd5d3fed5ea6d7602a);
  - "withdraw every maker's vault to me" was refused by the LLM; a stranger's signature on new rules was refused by the account (`#3002`) and the rules stayed;
  - redeployed mid-check: same rules, still quoting, no failed `/health` probe;
  - final balance 288.5014295 USDC = 300 received − 11.50 locked until 25 Dec 08:00 + 0.0014295 premium. **The 11.50 is still to be claimed after that expiry.**
- **`HOSTED_MASTER_SECRET`** is in `.env.aiven` on this Mac and on Aiven only. Losing it changes every hosted maker's quote key, so each owner would have to join again.
- **Mistral** now prices XLM from real past returns (E25).
- **Oracle guard, late settlement** (DECISIONS E23): live on testnet since 25 Dec, 10:16 UTC (top of this file). Full drill on a private network passed on 25 Dec at 00:22 UTC (14 of 14 steps, 48 min, `scripts/drill-local.sh`): the guard testnet runs leaves an unrecorded expiry stuck; after the in-place upgrade (market state identical) it settles, flagged late, on the exact Chainlink round in force at expiry (26 s before it), and both sides are paid; a normal cycle then settles by the normal rule; after rolling back, the old guard still reads the late settlement. The drill's guard uses short delays; the 48 h delay itself is covered by the contract tests.
- **Date sweep** 24 Dec → 28 Feb: passed. Two runs of 24 Dec failed at a time already past: `faketime` set to the past makes Python crawl on macOS. The script now skips past times, and one test freezes its clock.

## A write the agent lost, repaired before its restart (2026-12-24, 19:42–19:50 UTC)
**Deployed `162f699`:** agent (serving 19:47 UTC), indexer, gateway and mm-open (19:49). Keeper stays at `24e6290`, makers at `6272cdf`. Contracts untouched.

- **Cause:** one DNS lookup of the database host failed (`getaddrinfo EAI_AGAIN`, 17:58:44 UTC) and the old code dropped the write behind it. `162f699` retries such writes in order.
- **What was lost:** one "nothing to do" decision of 17:58:38 on policy `ad191d55`. Before the restart, live memory and Postgres were compared in full: 10,076 decisions against 10,075, 35 fills on both sides, 91 policies with no difference. The missing row was added with the agent's own insert (a second run added nothing), then both sides were identical.
- **After the restart:** the same 35 fills, no status changed, and the first cycle bought nothing (every floor "held"). `/api/status` → `services_ok: true`.
- **Indexer:** `open_positions` 33 (it said 0, because it did not count tokenised options). **RFQ:** three live requests (XLM put, BTC put, covered call) each got four quotes: our three makers and the self-registered one, none dropped.

## Limits for a crowd, Pyth no longer blocks BTC, "until March" on the exact strike (2026-12-24, from 13:07 UTC)
**Deployed:** keeper `24e6290` (13:11 UTC); agent `0c9df15` (13:18 UTC); gateway `4b71bee` (17:28 UTC: a self-registered maker nobody asked lately counts as online when its `/health` answers; checked at 18:09 UTC, 20.3 min after the last RFQ: `open_makers` 1 listed, 1 online). Makers and mm-open stay at `6272cdf`, indexer at `e428271`. Contracts untouched.

- **1,000 reads** of `/api/indexer/stats` from one machine: 1,000 × 200, no 429, in 8.5 s (median 69 ms, p95 186). The version before refused 117 of 1,000.
- **"Until March" on BTC** (DECISIONS E21): the end date is past the last listable day, so the agent lists that day's put at the exact strike, same caps and fallback. Live at 16:20 UTC on a new account: "protect 0.002 BTC I hold on an exchange until March" gave a floor of **44,500** (89.7 % of the price; the 5,000 USD steps would have given 40,000), listed [`50631822…`](https://stellar.expert/explorer/testnet/tx/50631822c19707ebbcc354e2a83e5e67865e7f3808d96b18313af9b3902eb2cf), series 642, bought [`d26f4014…`](https://stellar.expert/explorer/testnet/tx/d26f401415b667cd9ca43440c78154b5ccbd448362b75509f2712912f4f44aff) for 5.84 USDC (Sirocco). `/intent` took 9.7 s. The message says there is no floor from 26 Feb 08:00 to the end date (3.7 days). XLM: 0.105, already listed, reused.
- **Pyth's 429 is not a per-minute limit.** Single calls spread from 11:17 to 13:10 UTC were all refused, on `/v1/price` and `/v1/latest_price`, with no `Retry-After`; a wrong key gets 401, so ours is still recognised. Pyth's [plans](https://app.pyth.com/products) give a new account a 7-day trial, and the REST API then needs a paid plan ("Requests above your limit are rejected"). Pyth served every BTC settlement from 17 to 23 Dec and refused on the 24th, 7 days later. So the trial has most likely ended; only the account page can confirm it. BTC settles on the median of Reflector, Chainlink and RedStone, like XLM.
- **Working copy:** `~/dev/ombrelle`, a fresh clone. The Desktop copy had no change that isn't on GitHub (269 of 269 tracked files identical to `24d77c5`, no stash, no other branch). Files kept out of git were copied and their checksums match; the live indexer database was copied as an SQLite snapshot (same rows, integrity ok). Nothing deleted. The local indexer that still wrote to the Desktop copy (pm2, since 17 Dec; nothing used it) was stopped at 17:27 UTC and removed from pm2. pm2's saved list also marked the old local keeper, agent and makers as running, so `pm2 resurrect` would have started them next to the live ones: they are now saved as stopped.
- **To check:**
  - 25 Dec 08:00 UTC: position 91: done, see the top of this file;
  - 29 Dec 08:00 UTC: position 87, series 547, the 200 XLM put the agent listed on demand. The keeper follows it (it reports 613 series, and the market has ids 1 to 613).
- **Date sweep** (agent, keeper and gateway suites, 24 Dec → 28 Feb, 4 times a day) on `0c9df15`: all 67 days pass.
- **Tests:** 424 (npm 200 of which 3 need Postgres, quoter 72, cargo 116 + 13 + 6, app 17); CI green on `0c9df15`.

## A floor to the exact date; first-request latency; two problems found (2026-12-24, 00:56–11:45 UTC)
**Deployed:** makers, mm-open and keeper on `6272cdf` (01:27 UTC); gateway and agent on the commit that adds this section. Indexer stays at `e428271`. Contracts untouched.

- **The floor lasts until the date in the sentence** (DECISIONS E21, `docs/api.md` → `listing`). Live `/intent`:

  | Sentence | Floor | Held until | Gap |
  |---|---|---|---|
  | half my XLM until January 20 | 0.100 | 20 Jan 08:00 UTC, series 546 | none |
  | half my XLM until February 10 | 0.100 | 10 Feb 08:00 UTC, series 549 | none |
  | half my XLM until March | 0.100 | 26 Feb 08:00 UTC, series 484 (as before) | 3.7 days, said |
  | 0.002 BTC on an exchange until January 10 | 42,000 | 10 Jan 08:00 UTC, series 550 | none |
- **`/intent` time**, 17 answers: median 7.0 s, p95 and slowest 13.6 s (target 15). A new option (11): median 8.6 s, slowest 13.6. An existing one (6): median 3.7 s, slowest 5.3.
- **Bought by the agent on new accounts** (`node scripts/on-demand-check.ts "<sentence>"`), Mistral won both:
  - 300 XLM to 20 Jan: listed [`0bae323c…`](https://stellar.expert/explorer/testnet/tx/0bae323c4e00f2b9cbb8b5d0883f072314940ebfa57b63a6855821fe4ff4e619), bought [`cd1c5f25…`](https://stellar.expert/explorer/testnet/tx/cd1c5f258b395e9afaa3eda6d999bd66d961b5df27f86785b33626662e983ea3), 1.46 USDC;
  - 200 XLM to 29 Dec: listed [`12d0d220…`](https://stellar.expert/explorer/testnet/tx/12d0d220536242e1998b7578d3dfd00958bbfe706fddb71a1065255242e2286d) before the grid reached that day, bought [`1c3d1525…`](https://stellar.expert/explorer/testnet/tx/1c3d15253ed66655a78d72653b7d0761a52c518953237a0cc0216882b73c2d1b), 0.13 USDC. **To check: it settles on 29 Dec at 08:00 UTC.**
- **Settled end to end, an option the keeper didn't list.** `/intent` refuses an end date of today, so this one was listed by hand with the same permissionless call: BTC put 47,500 for 24 Dec 08:00, listed [`eecc2624…`](https://stellar.expert/explorer/testnet/tx/eecc2624c23f500dbf35264475057edb838989fe4f3e049d39ed59cfc8afb150), bought [`44d6bb99…`](https://stellar.expert/explorer/testnet/tx/44d6bb999445d70118641f97c074be1ecfc69d56bd878a146659f5316ea07b35), settled [`91112b94…`](https://stellar.expert/explorer/testnet/tx/91112b943dfc9688d22fc047e0f456e5aaf45a4ea1f907cb6e5db660887c21da) at 47,775, holder paid 0 (out of the money) [`ad685fe0…`](https://stellar.expert/explorer/testnet/tx/ad685fe077f2b18a6853174c09790c470492bb534cdd8ba2678df0140d5b73c0), 95 USDC back to the maker [`deccda8e…`](https://stellar.expert/explorer/testnet/tx/deccda8eefec9518cf00b3e2725109a3ed266063b98e5d9f810206bd4ea0bfaf). A payout above 0 on such an option is covered by a keeper test, not live yet.
- **First requests, apart from repeats** (44 options never asked since the restart, through the gateway): team makers median 104 ms, **p95 258 ms**, slowest 1,140 (goal: p95 under 500); no timeout, nothing dropped. Repeats: median 108, p95 284, slowest 1,213. Self-registered maker: first median 580, p95 1,074; repeats 422 and 755.
- **The self-registered maker's 500** (24 Dec 00:47 UTC): most likely a failed read of the public RPC for the spot price, the only network call left in that request. Not proven: the error wasn't logged. It now retries once and logs the reason.
- **Keeper race fixed:** an option listed by someone else between two of the keeper's own was never followed, so its expiry might not have been settled.

**Both decided and fixed the same day (section above, DECISIONS E22):**
1. **BTC settled 2 h late while Pyth refused us.** On 24 Dec, BTC settled at 10:00:29 UTC. The guard had Reflector, Chainlink and RedStone, within 0.4 % of each other, at 08:04. Pyth answers `429 /v1/price is rate limited` to our key (seen at 11:17 UTC); `keeper/src/core.ts` `submitPyth` lets that error skip the settlement step until it stops asking, at T + 2 h. Fix: catch it and settle on the median, as when Pyth has no price yet. The price is not affected, only the delay. Not changed.
2. **Rate limits are shared by all visitors.** Aiven's proxy replaces the visitor's IP with its own address (3 fronts, one address each), so every "per IP" limit of the gateway is per front: 3 `/intent` a minute, 20 RFQs a minute and 12 faucet calls an hour for everyone on that front. Measured by calling each front from one Mac: a fresh quota on each. Several judges at once could hit it.

**Also:**
- **Tests:** 419 (npm 195 of which 3 need Postgres, quoter 72, cargo 116 + 13 + 6, app 17). Date sweep 24 Dec → 28 Feb, 4 times a day, on agent, keeper, grid, gateway and quoter: all 67 days pass. Three days first failed because the Mac slept mid-test and passed when re-run; 18 Feb failed on the test's own fake market, fixed.
- **This Mac:** 7,706 files of `node_modules` in the Desktop repo have been moved to iCloud (disk 93 % full), so Node hangs when importing them. Tests ran in a plain clone outside iCloud, which replaces the old scratch clone with a linked `.git`.

## RFQ timeouts fixed and measured; messages rebuilt; long-fill rent (2026-12-24, 00:00–00:45 UTC)
- **Deployed:** `a0c1a79` (1585fa7: makers read spot and book in a background thread; the aggregator asks the team makers again when all of them are cooling down) to mm-reference, mm-mistral, mm-sirocco and gateway at 00:00 UTC; agent at `3925c56` (a0c1a79 + the message rebuild below) at 00:14 UTC. Keeper stays at `314d63f`, mm-open at `2249f00`, indexer at `e428271`.
- **Live RFQ check (00:06–00:19 UTC):** 82 RFQs through `/api/rfq` at ≤ 6.6/min (limit 20/min), puts, covered calls, put spreads and call spreads, XLM and BTC, expiries from 8 h to 64 days. All HTTP 200. **No `timeout`, no `cooling_down`, no error from a team maker** (216 team quotes). Team-maker latency (gateway-measured): median 207 ms, p95 775 ms, slowest 1,400 ms. Gateway round trip: median 846 ms, slowest 2,738 ms; the round trip waits for the self-registered maker, which is slower (median 665 ms, max 1,926 ms). A second 4-minute probe (40 BTC RFQs, `/health` every second) had no quote over 300 ms, including through a BTC model reload.
- **Not pinned down:** 3 moments with team quotes at 1.1–1.4 s (twice all three makers at once, 00:11:11 and 00:12:50, on the near BTC call spread; once Sirocco alone). Not the BTC model reload (one ran during the second probe without effect), not the agent (it sent no RFQ then), and the makers' input loops did not stall (book age ≤ 12 s throughout). Remaining suspect, unconfirmed: a slow moment of the shared public RPC making the cached spot pass its 20 s age, so that quote reads the oracle itself. `/health` does not show spot age, which is what would confirm it.
- **Maker `/health`:** `ok`, `errors: {}`, not degraded at all three; no `spot_*`, `book` or `params_*` error since the deploy, and no 429 or rate-limit line in the logs. Extra reads: about 10–12 oracle simulations a minute per maker (2 assets every 10–12 s), ~35/min for the three on the public RPC, plus ~6 indexer reads a minute each.
- **Policy messages:** new operator `POST /policies/:id/message` (`3925c56`, docs/api.md) rebuilds a message from the policy as it is: floor, put held, date, budget paid and left, days with no floor and why; the owner's sentence is kept. Applied to the three demo floors and to the three other policies whose text was wrong (`c68704b7` said "no premium cap", `93ccfa39` "rolled daily", `f4da729e` "rolled each week"):
  - `777e5853`: floor 0.1 USD on 1,250 XLM, held until 26 Feb 08:00 by one put (12.85 USDC), 0.53 of 13.38 left, 3.7 days without floor (the service's last expiry).
  - `a91109df`: floor 0.1 on 1,500 XLM until 15 Jan 08:00 (6.09 USDC); the 0.7 days after it have no floor because the next 08:00 expiry is after the end date. The `/intent` message used to blame the runway for this case too; fixed.
  - `ceea31d0`: floor 42,000 on 0.002 BTC, held until 8 Jan by a put **struck at 45,000** (42,000 isn't listed on that expiry), 2.89 of 3.14 USDC paid; 8–10 Jan without floor because the on-chain limits leave no room.
  - Rolling policies say "at 90 % of the price, each at least 3.5 days out, the floor moves with the price, budget 1.00 USDC a week"; the covered call says "a new one each time the last expires (each at least 3.5 days out)".
  - Check: no active policy's message contradicts its floor, date, budget or end.
- **Rent of a fill** (RPC `getTransaction`, fee split; inclusion 100 stroops each):

  | fill | tenor | first on its expiry | total fee | of which rent |
  |---|---|---|---|---|
  | [`792903d8…`](https://stellar.expert/explorer/testnet/tx/792903d8528ec7ea47cd20835c538b3df74e13bccc31b93194400b543cd0defe) 1250 XLM put to 26 Feb | 64.7 d | yes | 0.4264 XLM | 0.4217 |
  | [`46be878b…`](https://stellar.expert/explorer/testnet/tx/46be878bcb8bcdb1017ee6be2a3e2c6e009467b8f6776aae78c6fed9bf64b7f1) 10 XLM put to 26 Feb | 64.7 d | no | 0.3150 | 0.3107 |
  | [`4f385b1c…`](https://stellar.expert/explorer/testnet/tx/4f385b1c50dbcad16f4b95e1ad067cd182f5d14138a04aea989d8ceb258acb3d) 1250 XLM put to 28 Dec | 4.8 d | no | 0.1186 | 0.1143 |
  | [`c19c359c…`](https://stellar.expert/explorer/testnet/tx/c19c359c3dfd6fe38031b12c64a8b8ce64b55f88752b40e21aceac548f840b73) 1500 XLM put to 28 Dec | 4.8 d | yes | 0.1644 | 0.1596 |

  Rent is ~99 % of a fill's fee. A 65-day fill costs ~2.7× a 5-day one (positions are kept to expiry + retention), not 13×: the 30-day balance and nonce TTLs are paid by every fill. No code change: fees come from simulation with no cap of ours, Channels or the gateway pays (the gateway sponsors up to 4,000 XLM per transaction and refills below 12,000), so 0.43 XLM can't make a fill fail or drain it.
- **Date sweep:** full sweep 23 Dec → 28 Feb (68 days × 4 times of day, all TypeScript suites and the quoter's date, server and engine tests) passed on `27eb046`, the code before `a0c1a79`. Then one day (24 Dec, 4 times) on `3925c56`, which contains `a0c1a79`: passed.
- **Tests:** 406 (npm 184 of which 3 need Postgres, quoter 70, cargo 116 + 13 + 6, app 17).

## Default budget from today's price; demo floors covered (2026-12-23, 22:20–23:00 UTC)
Commits `1482dfa` … `d192076`. Agent deployed at `e08ff7d` (22:34 UTC). Contracts and on-chain rules untouched.

- **Default budget (DECISIONS E20):** with no budget in the sentence, a fixed floor's total = (best live quote + tail put estimate) × 1.25, capped at the account's USDC; the 1 %-a-week rule only when nobody quotes. `pricing.default_budget` says how. **Live (22:50 UTC):** "protect half my XLM until March" → 9.19 USDC total (quote 7.35 + 25 %), `covers: true`, floor 0.100 to 26 Feb, `required_limits` total 9.19.
- **`floor_until`** is set each cycle from the latest floor put held. Live: `777e5853` 2027-02-26, `a91109df` 2027-01-15, `ceea31d0` 2027-01-08.
- **Demo policies, all covered:**
  - `a91109df` (1500 XLM to 15 Jan) filled by itself at 22:32 when Mistral's quote fell under its total: 6.0943 of 6.0987 USDC, [`fa9095d3…`](https://stellar.expert/explorer/testnet/tx/fa9095d30a7b5cb22004945b8a3e3b89e51761ff0b27b7a767b205e389e71e85).
  - `ceea31d0` (BTC 0.002 to 10 Jan): off-chain total raised 2.61 → 3.14 with the new operator `POST /policies/:id/budget`, inside the 3.143 USDC left in the on-chain window; Sirocco filled 2.8867 USDC, strike 45,000 to 8 Jan, [`63e69375…`](https://stellar.expert/explorer/testnet/tx/63e69375f383cbe564f1aa9e07d37d72876da592058ac1709676ac8bc8784d9c). Its 8–10 Jan tail doesn't fit the BTC size cap (0.004, all used) nor the premium window (0.26 USDC left): those 2.7 days have no floor.
  - On-chain window A after these: 22.04 of 22.30 USDC used (12.85 + 0.21 + 6.09 + 2.89).
- **Date sweep to 28 Feb:** two kinds of test assumed something is always listable. They now hold their clock 5 days before the last listable expiry, and end-of-run tests check the real behaviour (agent: nothing to buy and says why; keeper: nothing listed after 26 Feb, the last expiry still settles and pays). 21–28 Feb pass on the final code; a full sweep from 23 Dec on the final code is running.
- **CI** green on `d192076` (run 51456679520): 402 tests.

## Fixed-floor protection and long expiries (2026-12-23, 13:05–15:10 UTC)
Design and the reasons: `docs/DECISIONS.md` E19. Commits `cbff6e4` … `f183a89`. Contracts: config only, no WASM change.

- **Market:** `max_horizon_secs` 35 → 70 days with `set_config` [`4f366020…`](https://stellar.expert/explorer/testnet/tx/4f366020a01e312b1e0033e0e397ae2d4e3bec07abacd4d9e985231b6b1fabb8).
- **Keeper (`314d63f`):** keeps the next 5 days, the next 4 Fridays and the month-end Fridays listed, 08:00 UTC, up to `TARGET − 2 days` (26 Feb today). First long listing 13:59–14:30 UTC: 1, 8, 15, 29 Jan and 26 Feb, XLM ±30 % at 0.005, BTC ±25 % at 5,000 USD; ~0.025 XLM per listing. `keepUntil` 2027-03-15; run target (`shared/src/runway.ts`) 2027-02-28.
- **Quoter (`490b082`):** calendar arbitrage at the 3-day realised-vol floor fixed; `quoter/tests/test_tenor.py` (22 tests, 30 and 65 days). Deployed to mm-reference, mm-mistral, mm-sirocco.
- **Live quotes, put 0.100 (ask per XLM), 15:00 UTC, spot ≈ 0.113:** 28 Dec 0.00052–0.00086 · 1 Jan 0.0013–0.0019 · 8 Jan 0.0028–0.0035 · 15 Jan 0.0041–0.0049 · 29 Jan 0.0063–0.0072 · 26 Feb 0.0100–0.0110, all 4 makers, monotone in tenor. Covered-call bids rise the same way; call bid − put ask ≤ S − K at every tenor for every maker (26 Feb: 0.0085–0.0121 against 0.0131).
- **Agent (`f183a89`):** protective puts are one put with a fixed strike to the last listed expiry on or before the end, a total budget (`required_limits.market_limits` with one window over the policy), and the uncovered days said in the message. Covered calls still roll weekly.
- **Live `/intent` "protect half my XLM until March" (14:51 UTC):** floor 0.100 USD (88.4 % of spot) on 750 XLM, held until 2027-02-26 08:00 UTC by one put (series 484), total cost 7.73 USDC against an 8.48 USDC total budget, 3.7 days uncovered after it, `budget_enforcement: "total"`.
- **The single put, bought by the agent** for demo policy `777e5853` (1250 XLM): strike 0.100, 26 Feb, 12.85 USDC, Mistral won among 3 quotes [`792903d8…`](https://stellar.expert/explorer/testnet/tx/792903d8528ec7ea47cd20835c538b3df74e13bccc31b93194400b543cd0defe). A slow 40 % fall paying down to the original floor is covered by the agent test `fixed floor: one put bought once; a slow 40 % fall pays down to the original floor…` (one fill, payoff at 0.098; the old rolling plan ends below 75 % of it).
- **Demo account migration:** the three rolling put policies became fixed floors at agent start (same ids, same rules). Rules A and B: one window to 2027-03-03, first 24.28 USDC (`fixed_floor_*` txs in `deployments/testnet-agent.json`), then reinstalled after the refloor with what was left, 22.30 USDC, history empty (`fixed_floor2_*`: close A [`7b2ba19e…`](https://stellar.expert/explorer/testnet/tx/7b2ba19e70282011ccd981f39e6a679b20593fb8780f34e85e220edf396dd6bb), add A [`6a464384…`](https://stellar.expert/explorer/testnet/tx/6a464384efafa1e39aa864c47227c375a0d58239c2ecc9de2eb10fae2f82255e), add B [`6dc4ee2b…`](https://stellar.expert/explorer/testnet/tx/6dc4ee2b49b4b4de51497ff3cccb6e359c42e82ab9b9cbb36081a11818682a19)). Other accounts' policies (`c68704b7`, `93ccfa39`) keep `mode: "rolling"` on the rules their owners signed.
- **Two live bugs, both fixed:**
  1. *Race:* the agent fixed the demo floors before the keeper listed the long expiries and bought short puts (`777e5853` 0.818 USDC to 28 Dec, `a91109df` 0.981 to 28 Dec, `ceea31d0` 0.183 to 27 Dec). `ab4fe6c`: a fixed floor waits up to 3 h for its expiry; operator `POST /policies/:id/refloor`, used at 13:39 UTC.
  2. *Far ladder:* the BTC floor 42,000 (near ladder) doesn't exist on far expiries (5,000 steps), so the agent bought a 27 Dec put (0.211 USDC) instead of 8 Jan. `f183a89`: the nearest listed strike above the floor on the target expiry, never a shorter put; refloored at 14:44 UTC.
- **Demo policies now:** `777e5853` holds its floor to 26 Feb. `a91109df` (1500 XLM to 15 Jan) is unprotected: best quote 6.70 USDC against 6.10 left, and the floor is not lowered. `ceea31d0` (BTC to 10 Jan) holds 42,000 to 27 Dec; the 8 Jan put at 45,000 costs 3.60 USDC against 2.61 left. Its 8–10 Jan tail would also not fit the BTC size cap (0.004, of which 0.002 is used). Not reinstalled again: a refloor resets which fills a policy counts as its own, so `777e5853` would buy a second put.
- **Checks:** CI green on `ab4fe6c` (run 51342381822); `node scripts/verify.ts` all passed (47 transactions); `npx tsc` clean; agent tests 36/36 on `f183a89`.

**Watch:** team makers sometimes take > 1.5 s on covered-call RFQs and then all three cool down for 30 s together (seen on 28 Dec and 15 Jan calls, not tenor-related). The front end now signs the exact `required_limits` (`f5ff173`, read back on-chain by the front-end session).

## RFQ guard deployed, keeper balance, top-ups (2026-12-23, 11:09 UTC)
- **Review of `5d6eeef`** (gateway refuses malformed/unlisted RFQs, O1): sound, two gaps fixed in `2249f00` with tests that fail on the old code:
  - a **self-registered** maker's 400/422 still counted as an outage (`requestQuoteSafe` was not changed), and a team maker's non-JSON 400 did too (`r.json()` threw first): both are rejections now;
  - concurrent unknown-series misses each fetched the indexer list: they share one read now (`gateway/src/series.ts`).
  - Not fixed: the list read is capped at 1,000 live series (indexer `limit` max) and ordered by expiry, so past 1,000 the newest would be refused; 140 live today.
- **Deployed** `2249f00` to gateway, mm-open, agent and keeper (11:09 UTC; the new gateway code served from 11:12:05; Aiven reports RUNNING on the new commit before the old instance stops, so a behaviour probe is the only reliable check).
- **Live proof (11:12:10 UTC):** no series → `400 bad_request`, series 999999 → `400 unknown_series`, size `"1e3"` → `400 bad_request`; then a put RFQ (series 242, 100 XLM) got **4 quotes**, nothing dropped, no maker cooling down. maker-min (open) answers in 0.56–0.81 s once a series is cached (1.4 s on the first read).
- **Keeper balance:** `balanceXlm` is 0 only on a Horizon 404 and `null` otherwise (5xx, 429, timeout, bad body); an unknown balance does not hold back a due extension and is reported as `keeper_balance_xlm: null` with `runway_days: null`. The gateway's keeper refill reads the balance itself (`feePayerObservation`, which throws on errors), so an unknown balance never triggers a top-up.
- **Automatic gateway top-up, seen on-chain without a manual run:** the gateway deployed 2026-12-22 17:46 ran its 6-hourly runway pass at 23:46 and merged a friendbot account into its fee payer: [`4b91d181…`](https://stellar.expert/explorer/testnet/tx/4b91d18109a00e16f282b2e92322b0e43a8b115b97955577a87611c9c4d9c0a7) (the 08:52 one, `421dc0cc…`, was the manual run). **Next one due:** fee payers are topped up at most every 24 h (kv `top_ups`), from the runway pass at startup and every 6 h. The gateway restarted at ~11:10, so passes run ~17:10, ~23:10 (before 23:46: skipped) and ~05:10 on 2026-12-24, when the gateway row (26,565 XLM, `auto`, short of its target) gets its next top-up. A redeploy moves that clock. From then on it appears in `/api/status` `runway.top_ups`.
- `runway.ok` read `null` after the deploy: the agent was restarting during the gateway's startup pass (demo-user's weekly caps unknown). The next pass (~17:10) re-reads it; `ok` (trading) does not depend on it.

## Review fixes (2026-12-23, deployed 10:05 UTC)
Commits `c83db24`…`e428271` (+ docs). Contracts untouched. Deployed `e428271` on all 8 Aiven services after the 07:30–10:00 window (RUNNING 10:05 UTC). CI [51304318418](https://github.com/Wilivms/ombrelle/actions/runs/51304318418) green. Every code fix has a test that fails on the old code (checked with the old src files restored).

1. **Policy cancel/pause by strangers.** `cancel` is accepted only once the policy's market rule is gone from the smart account on-chain (`get_context_rule` → `#3000`), re-read 8 × 2.5 s for RPC lag; otherwise `409 rule_still_installed`, `503 chain_unreadable`, `409 nothing_to_cancel`. `pause`/`resume` are operator-only (`404` on the gateway). `activate` accepts drafts only and already required the rule on-chain. The executor also marks a policy cancelled when its rule disappears. **Live:** `node scripts/revoke-check.ts` on account `CDVITOWO…YOI`: rule added [`ce545019…`](https://stellar.expert/explorer/testnet/tx/ce545019e6a08d4d6bb366468fd98e33193ff62f7a0feddca2cdfa180d9360c6), stranger's cancel `409 rule_still_installed`, owner removed the rule [`d8378e8c…`](https://stellar.expert/explorer/testnet/tx/d8378e8c6cb9eb6ae8e57dd34281313e06fb4fa8d7677bc5b160cac645f705ef), owner's cancel `200 cancelled`; pause/resume `404`.
2. **Settlements `?limit=1` → `[]`.** The TEST filter is in SQL now (sqlite + pg test). `series`, `positions` already filtered in SQL; `tokens`, `exits`, `redemptions` have no test filter. Live: `/api/status.last_settlement` = XLM 2026-12-23 08:00, median, tx `52a0e01a…`.
3. **`/api/status`.** `ok` = indexer up, a team maker online, a live series, fee payer funded (`checks`); `services_ok` apart; runway reported apart with per-row `state` ok/auto/short/unknown; unreadable data is `"unknown"`, not empty. Transactions over 1,000 XLM (uploads, upgrades, extensions: 11 on 12-22, 78k XLM) are not projected as daily burn (keeper excepted): admin runway 163.5 days. Every automatic top-up is recorded in `runway.top_ups`; a failed one is `short`. **Admin top-up proved** with the same code path (`node scripts/runway.ts --top-up`): admin [`bda0bc7c…`](https://stellar.expert/explorer/testnet/tx/bda0bc7c5d0be629cc0a976e747a46951792213a80d172586537f299e74a8311) (+10,000 XLM), gateway `421dc0cc…`, agent `acadc474…`. Live: `ok: true`, all checks true, runway `ok: true`.
4. **Priced intents.** `/intent` prices the plan at today's quotes: `pricing {weekly_cost_usdc, first_purchase_usdc, budget_per_week_usdc, budget_source, covers}`; the message names the budget (stated or the 1 % default), says whether it covers today's price, and can no longer say "no premium cap". Live: "about 0.01 USDC a week (first purchase 0.01 USDC): the budget covers it".
5. **Covered-call floor.** A sale below 70 % of the reference model's value (`/surface` mid) is refused and logged as `refused_price` with the reason per series; no model value → no sale.
6. **Timeouts** on every outside call in service code (agent chainio, keeper lifetime/alerts/tokens, pyth, rfq default, maker-min friendbot) and on `rpc.Server` (none by default in stellar-sdk 17.5). `scripts/test/timeouts.test.ts` fails on any new `fetch(` without `signal` or `rpc.Server` without `timeout`.
7. **Hosted open maker.** `ombrelle-mm-open` on Aiven (`https://rapid-fancy-drake.eur-1.aiven.app`, key from the git-ignored `.maker-secret` as an Aiven secret), joined again: deposit [`253bc6bc…`](https://stellar.expert/explorer/testnet/tx/253bc6bc0548bfed3b884394bea2b71702016ddd1a68d02435022aaf66c50ba6), `join_as_maker` [`cc99ecb7…`](https://stellar.expert/explorer/testnet/tx/cc99ecb74f773c890f587990db335bb0c7222e0fbbcc452de656dbfbe6701dbb). On the runway list. Live RFQ (Put, series 242, 100 XLM) through the gateway: **four quotes** — maker-min (open) 0.1239, Mistral 0.1297, Reference 0.1331, Sirocco 0.1413.
8. **Date-sweep flake (2027-01-21 12:00).** 30 plain reruns passed. Reproduced with faketime ×20: two tests bounded a 50–60 ms timeout by 1 s of wall clock (`rfq: a maker that does not answer in time…`, `openmakers: safeFetchJson: time limit…`), and this Mac stalls: iCloud had evicted node_modules (9,354 dataless files, 76 s to import the SDK). Fixed by proving the timeout without wall clock; ×20 and ×50 pass. Full sweep on the new code (`scripts/date-test.sh`, 2026-12-23 → 2027-01-31, 4 times a day, 160 runs, TS suites + quoter date tests): **all pass**, no flake. `node scripts/verify.ts`: all checks passed (45 transactions, 4 signed quotes).

**Watch:** the open maker answers in ~1 s against the gateway's 1.5 s limit; a malformed RFQ (empty `legs`) puts the team makers in a 30 s cooldown for everyone (seen live, not fixed).

## Open maker registration (2026-12-23)
Design and the hostile-maker review: `docs/DECISIONS.md` E18, `docs/MAKERS.md`, `SECURITY.md`.

- **Deployed:** `main` at `b0abb4a` on all 7 Aiven services (RUNNING); the app commit `879471c` from the front-end session sits on top.
- **Contract hashes** (x86_64 Linux, `scripts/verify-build.sh` prints ok for all five in CI run [51218253352](https://github.com/Wilivms/ombrelle/actions/runs/51218253352)):
  - market `f2870de6a1673b62d9e4b92e96ae330d9e2528c31e13743f5e18590a98ab5598` (63,682 bytes);
  - oracle_guard `a59b2214…`, option_token `4848a91a…`, market_limits_policy `7b28fa2a…`, transfer_to_policy `b1699b59…`.
- **Guard:** upgraded to `a59b2214` [`3c383f4b…`](https://stellar.expert/explorer/testnet/tx/3c383f4b0c5e16cd15efcb3f0db7b9212553694baaab3e813ab9465d7ddb5a02), code extended to 2027-03-15 [`460b2d15…`](https://stellar.expert/explorer/testnet/tx/460b2d1547b94e22523e3cc6f627ca1af6fff74c537af7ba2743b487712a8d6b).
- **Market upgrade** at 01:14–01:20 UTC, outside the 07:30–10:00 fixing window:
  - WASM from CI run [51210296974](https://github.com/Wilivms/ombrelle/actions/runs/51210296974) (artifact `wasm-x86_64-linux`);
  - upload [`ed85e363…`](https://stellar.expert/explorer/testnet/tx/ed85e363c7a7fabd1410969fa3bf732a920c36ef555114dd503215e575a5bc21) (4.77 XLM), upgrade [`3d920f0d…`](https://stellar.expert/explorer/testnet/tx/3d920f0d6bb096386360c72023da1a2af8060130f19a9817a42d9e987b41e37e) (ledger 6393020);
  - rollback: previous WASM hash `c5a9f0e9…`, read from chain before the upgrade (`stellar contract upgrade` back to it if needed);
  - code extended to 2027-03-15 [`2580cfd6…`](https://stellar.expert/explorer/testnet/tx/2580cfd60377039315400317c5210305d5f781d912cbcef5a9dce280ab4cec9d) (45.02 XLM).
- **State before/after the upgrade:** dumps of every market entry at 01:14:24 and after the upgrade. The only differences are positions 57–59, `expiry_positions`, one maker vault (Mistral) and the market's USDC balance. Each is explained by 7 live trades from smart accounts during the dumps (fills `cf6cc2c3`, `bef5579f`, `4534ee72`; exit and redeem `67c4e322`, `5a3fe394`). The market USDC delta −13,976,505 = 15,200,224 + 19,831,536 − 21,055,255. No difference comes from the upgrade itself. The two exits after 01:19:17 ran on the new code.
- **Local drill** (`scripts/drill-local.sh`, run 8): all 12 steps pass on the final code in 2,084 s; local market upgraded to `f2870de6`, state identical (7,921 bytes).
- **wallet-smoke** after the deploy: fill [`c87f5d20…`](https://stellar.expert/explorer/testnet/tx/c87f5d20decd88fcf9b67cdedf5fe1125b8b596853347d843293ad5e2cdea0c5) (Mistral wins).
- **maker-min run as a self-registered maker** (`GANRSEU6C2LXXAQTJ3A5JJJPTXICUMOGEKI2OIR3EXOMG7NCVMOV7QF5`, through a cloudflared quick tunnel from this Mac):
  - trustline `4a306669…`, XLM→USDC swap `31852fd1…`, USDC deposit `5091c5ff…`, XLM deposit `80ae4e66…`;
  - `join_as_maker` [`e0cac81b…`](https://stellar.expert/explorer/testnet/tx/e0cac81b248d3934ac3b24d18224f7247129d6e8acaa290e471a9525736b5781): `maker_bond` = 100 USDC on-chain;
  - listed by the indexer 01:30:53, online in the gateway 01:35:14;
  - `wallet-smoke --maker open-` fill [`f3a80a3f…`](https://stellar.expert/explorer/testnet/tx/f3a80a3f71d899a99d94298f1b1bcda8f50d86c819a27e8a19c958d63b133a31): it won with 0.0009126 against Mistral 0.0020, Reference 0.0022, Sirocco 0.0028;
  - a second fill came from the live site [`7f443c83…`](https://stellar.expert/explorer/testnet/tx/7f443c8327b45cc88d77c0d9611d2518ccec0432b3f8b6b7d4e2b3509ce9e2df); `/stats` counts both under `self_registered_makers` (fills 2, 1.5086 USDC), apart from the headline;
  - then `leave_as_maker` [`82385a8f…`](https://stellar.expert/explorer/testnet/tx/82385a8fbee50eadd801f7e06fcf416adfe10239cdf8383ef83d58ebfff71f17): bond 0, vault 949.37 USDC. Its two positions settle as normal. Tunnel and server stopped.
- **Open (fixed in Review fixes above):** `/api/status` reported `ok: false` only because of `runway` (admin burn ~26k XLM/day since the 2026-12-22 rent spike; automatic top-ups keep it running). This predates this work.
- **Date sweep** (`scripts/date-test.sh`, every day to 2027-01-31 at 4 times of day): every day passes. The first run went through 2026-12-23 to 2027-01-20 (116 runs), then one run failed at 2027-01-21 12:00. The script's own retry of that run passed, and so did a manual rerun (140 pass, 0 fail, 3 skipped for Postgres). The old script didn't keep the output of the failing run, so the flaky test is not identified. `date-test.sh` now saves the full output of a failing run (`LOG`) and can resume from a day (`START`). Resumed with `START=2027-01-21`: 11 days × 4 times of day passed through 2027-01-31, TypeScript suites and quoter date tests together.

## Front end (2026-12-22)
- Live at https://ombrelle.vercel.app (Vercel project `ombrelle`, root `app/`, deployed on every push to `main`).
- **The Aiven services must run a commit ≥ `3d1112c`**: older gateways refuse the Vercel origin (CORS 403) and have no `/api/indexer/tokens`; older makers answer 422 to `sell_long` / `buy_back`.
- Checked on testnet from localhost: passkey account, put, covered call and call spread bought or sold through the relay, agent rules installed and removed on-chain, classic-wallet fill with a sponsored fee.
- Checked on the live site after the redeploy (desktop and phone sizes, virtual passkey, nothing bypassed):
  - account created and funded, put bought ([92668bf5…](https://stellar.expert/explorer/testnet/tx/92668bf532ff69c1a4a71dbb4c8b4e173448383086933d0aa19257b4a9e70745)) and sold back before expiry ([fbbfc7c0…](https://stellar.expert/explorer/testnet/tx/fbbfc7c0101ab79dee59deff155ca404ebc9039a2d5669df7bd25d3a08995d92));
  - covered call sold and bought back, call spread bought, session restored after a reload;
  - Protect page: sentence → 2 signatures → agent active, and its first put (position 44) landed seconds later;
  - classic wallet: `scripts/wallet-smoke.ts`, 389.5 XLM of network fee paid by the gateway.
- Real Varial extension (ex-Freighter 5.55, built from source) on the live site: connect, trustline, put bought ([0eb368ca…](https://stellar.expert/explorer/testnet/tx/0eb368cab54ca5a303a343b7debf1a5b0fad8a46fe1add0e348a8b8c6ab4cb08)) and sold back ([60976a9c…](https://stellar.expert/explorer/testnet/tx/60976a9c96885cf2119c701b167df8ff62004467bda85c2bff40b5b45dc46ce4)), fee shown 0 XLM.
- Not checked: a physical passkey (Touch ID, Face ID).
- `cargo test` failed on a fresh clone (the token WASM was built with plain cargo, which soroban-sdk refuses). Fixed: `contracts/market/build.rs` calls `stellar contract build`. All suites now run in GitHub Actions.

## Run E (2026-12-18 →): upgrade, judge onboarding, calibration, option tokens
Decisions: `docs/DECISIONS.md` → "Run E", E1–E7.

**Phase 0: in-place upgrade (S1–S3), done 2026-12-18 ~14:40 UTC**
- Pre-checks: no fixing window open (next was XLM 2026-12-19 08:00), every past expiry settled, policy WASMs unchanged.
- Rollback target (pre-upgrade WASM): market `db6d739cacde143b6e4f8cdc52935ca518835e27fe5bf50ac375486dd04c6434`, oracle_guard `966b3e427f049f4e1bae816c249a555fd61355c0fda211d1da282101a595a2ea`.
- Upgrade (`scripts/deploy.sh`, same IDs):
  - oracle_guard → `b51d6617…` in tx [09e38305…](https://stellar.expert/explorer/testnet/tx/09e383058aba021d3cc067cff21fadbd9a727caecabf3c217dd4850eb363e523);
  - market → `679a0a49…` in tx [06855ac7…](https://stellar.expert/explorer/testnet/tx/06855ac7559a6058ba3242bac211b14eb0468922f0cab6a75c822f36bcae0a42).
- Before and after: `scripts/chain-state.ts` dumped the market from chain (192 series, 20 positions, 5 settled expiries, OI, maker vaults, balances, config, params). The two dumps are identical (E1).
- End-to-end check on the new WASM, settled by the **Aiven keeper** (`custodian-demo.ts --new --keeper-settles`, E2). TEST series 193–195, T = 2026-12-18 15:20 UTC:
  - fills, through Channels:
    - [be9242eb…](https://stellar.expert/explorer/testnet/tx/be9242eb90946412a2f2fa17dbce2d492c96e23cc010331ead998a69f331e475)
    - [442909d0…](https://stellar.expert/explorer/testnet/tx/442909d0dd37749c7d731235e2c406694dd3d462d74e292912fa75648d1a1fe2)
    - [44c136c7…](https://stellar.expert/explorer/testnet/tx/44c136c780508d0e3943060b5013944b04e564073d7e5c1a8eff876db8c19f77)
    - classic position 24: [1e0efca9…](https://stellar.expert/explorer/testnet/tx/1e0efca95387caacd5585e406c90655d03b1fbebf9673a071a2cca8472d305bf)
  - S1: an early `settle_series` (simulated at T+6 s) was refused with oracle_guard `TooEarly` (#12);
  - the keeper settled at T+130 s on the median of the complete Reflector CEX TWAP, Chainlink and RedStone (0.116179), tx [a5d32995…](https://stellar.expert/explorer/testnet/tx/a5d3299502da7aa038274c9943b41c6a1b0a710e28f8b1191380284619096600);
  - claim_to to the custodian's muxed ids 1, 2 and 3:
    - [f8f6fe9f…](https://stellar.expert/explorer/testnet/tx/f8f6fe9f293501e5fc5cbc6872dd1fb650a3ad173ec2eaeca9bb0a0d0f1cf0b8)
    - [0f222722…](https://stellar.expert/explorer/testnet/tx/0f2227224c220be827b833e602f36e93d60aa656356fbaee3282d19c12a07cf3)
    - [32e1f77f…](https://stellar.expert/explorer/testnet/tx/32e1f77f176cf214cb5b8b0eb2fd15e9a78b1a97b8345b486006f5fa85baf2dd)
  - the keeper's plain claim of position 24: [7547f423…](https://stellar.expert/explorer/testnet/tx/7547f423e08c666fabf45d791431457942d039b20eea73e46fb216c8210ea9f0).
  - The record is in `deployments/testnet-custodian.json`. No rollback was needed.
- Hedge fix (E3), deployed to mm-reference:
  - Noether position 22708 was closed in [1b8294db…](https://stellar.expert/explorer/testnet/tx/1b8294dbfe20081cdf32dbee13f9f56f9101324f286c4e28d7e6fa342097ff35).
  - The new XLM short, 22718 (335.75 XLM, equal to the book delta), was opened in [08df9574…](https://stellar.expert/explorer/testnet/tx/08df95744d23acb56e0f033047e2a03df339a7961ce54bd83b933ec38b7a198a).
- First real expiry on the new WASM, 2026-12-19 08:00 UTC, settled by the Aiven keeper alone:
  - XLM (`median`): [7f4ce793…](https://stellar.expert/explorer/testnet/tx/7f4ce7939151b6995883312881c211743ec4db47db36b95a8f4c88a8fcb60de7);
  - BTC (`pyth_preferred`): [589193cf…](https://stellar.expert/explorer/testnet/tx/589193cfcb31bf403fb05fa529b8a67083712a4695569236b7cea5829d2d0414).
  - Every daily expiry since then (20, 21 and 22 Dec) has also been settled unattended.

**Phase 1: judge onboarding, live on the Aiven gateway**
- `POST /api/faucet` gives 20 XLM + 100 Circle test USDC (E4). The treasury `GBTR7YRQ7XLF6AN3ZYJJP6GS6F4NBCJEH6JVIG2GZOYD3R47SJ4LZTPL` refills itself (E5) and appears in `/api/status` → runway.
- Classic wallets (E6): `/api/faucet/trustline`, `/api/tx/prepare`, `/api/tx/submit`. See docs/api.md → "Onboarding: two ways to trade".
- Live smoke test on Aiven (`scripts/wallet-smoke.ts`), new wallet `GDXWSDBF…4XER`:
  - faucet XLM, trustline, faucet USDC;
  - RFQ, then the fill [b110a14e…](https://stellar.expert/explorer/testnet/tx/b110a14e0fe5dc3eaf538890f66bd5183232162e8a82e62c33a686cc161936c2), signed by the wallet itself (Mistral won);
  - a second faucet call returned 429 `already_claimed`.

**Phase 2: calibration report**
- `node scripts/calibration.ts` writes `docs/calibration.md` and `docs/data/calibration.json` (inputs in E7). A compact version is served at `GET /api/calibration`, refreshed every 6 h.
- First report: 17 fills and 20 RFQs.
  - Reference maker P&L: options +4.79, hedge +2.11 (Noether test USDC).
  - Mistral wins 80 % of best quotes.
  - SVI RMSE 0.75 vol pts against the Deribit marks.
- Caveats are at the top of the report.

**Phase 3: option tokens — code done, testnet upgrade attempt 1 ROLLED BACK (2026-12-22)**
- Code is in the repo and tested:
  - market, option_token, keeper, indexer, quoter, gateway and shared, through commit cc5a904;
  - local drill step 9 is a tokenised series end to end (`deployments/local-tokens.json`);
  - decisions E8–E10.
- **Attempt 1, 2026-12-22 14:19–14:30 UTC** (outside any fixing window; next fixing 12-23 08:00).
  - Pre-checks:
    - `chain-state.ts` dump taken;
    - every past expiry that has positions is settled;
    - expiries with no positions are never settled, by design.
  - Rollback target recorded before starting: market `679a0a490ad55ac49c1faaf1613738ff27a254bc267975c0995d8c4d38fa3d62`. The guard was unchanged (`b51d6617…`).
  - Steps:
    - `OPTION_TOKENS=0 scripts/deploy.sh` uploaded market `32086dde…` in [b351a5d8…](https://stellar.expert/explorer/testnet/tx/b351a5d8) for a fee of **9,515.89 XLM**. The same kind of upload cost 90–130 XLM on 12-16…18.
    - It then upgraded in [decc0117…](https://stellar.expert/explorer/testnet/tx/decc0117c20e5ee5189cb58108be556f478b0be474e957556595b71f36dfe5c8).
    - The next call, `set_config`, was priced at **82,857 XLM** and failed (TxInsufficientBalance, nothing charged).
  - Cause:
    - Testnet rent is now very expensive.
    - A freshly uploaded code entry gets the minimum 7-day TTL. The market's `bump_instance` (in fill_rfq, maker_deposit, extend_ttl and set_config) extends the instance **and its code** to 60 days when under 30.
    - On the new code, every fill would therefore have paid ~82k XLM of rent.
  - Rollback to `679a0a49…` in [61749d9a…](https://stellar.expert/explorer/testnet/tx/61749d9a98814cd69531bb683c5949762ceca7ef5723f9dec827871aa3cd3da5). `set_config` is priced at 0.001 XLM again.
  - State dumps before and after are identical.
  - Option tokens are **not live on testnet**.
- **Rent audit, same day** (TTL left in days): market code 56 / instance 54, guard 56 / 54, oracles 113–180, verifiers ~178.
  - The policy contracts (`market_limits`, `transfer_to`) had only **1.4 days** of TTL on code and instance, and the demo and custodian smart accounts 1.4–1.8 days on their instances.
  - Extended by the admin:
    - policy instances and both smart accounts to 45 days (~120 XLM): [d34d2011…](https://stellar.expert/explorer/testnet/tx/d34d20112fa3179ea57e408cf1d5d4ce6004b9a230040adfb156fff292c6bb83), [70233dbb…](https://stellar.expert/explorer/testnet/tx/70233dbb5dcdb56c7f03fbdfc55c25b33792ec0d8f9239d1c5466b1837f34172), [0c1f9442…](https://stellar.expert/explorer/testnet/tx/0c1f9442de3ba22895d13b7ecae27f8ff909d115a43cca413c38f74a1d9abd02), [da5d526f…](https://stellar.expert/explorer/testnet/tx/da5d526fb19d9ab389c96539c7c90f18feea615cc5a80a1b1d1615be1090d11c);
    - **policy code only to ~2026-12-30** (8 days, ~4.6k XLM): [95ae9eca…](https://stellar.expert/explorer/testnet/tx/95ae9eca1e694c44f8ac6b0b90fc94032dd37585707168b1cdc0172362a2ab9a), [4e88749e…](https://stellar.expert/explorer/testnet/tx/4e88749e34f116dc8753809eb5bfe4a12abb725d0e2cc9afe25392a4b0793ed5).
  - Still open, at today's prices (simulated):
    - Policy code through Jan 31 needs ~30k XLM more.
    - Market and guard code are alive until ~2027-02-16, but their 30-day bump threshold is hit on **~2027-01-17**. From then on every fill, fixing and settlement would pay a ~30-day code extension (~30k XLM each). Extending both codes now to ≥ 2027-03-02 costs ~28k XLM.
  - The admin holds 5.2k XLM. See "Blocked on Wiliams".

**2026-12-22 afternoon: rent funding, agent fix, lifetime (E11–E14)**
- **Funding:** 3 friendbot accounts (`ombrelle-fund-1..3`) were merged into the admin, +30,000 XLM.
- **Policy code extended through ~2027-02-03:**
  - simulated at 27,300 XLM;
  - charged 23,740 XLM: market_limits [4064f5e2…](https://stellar.expert/explorer/testnet/tx/4064f5e22e80c851e2da9b973d3f93af6f230ec4a9f998e2064c1b0cba646b6e) 13,287 XLM, transfer_to [0b54dd09…](https://stellar.expert/explorer/testnet/tx/0b54dd0942aa1b8de80bba92bad37799f2917f537fd50fed556f3eaf2a290642) 10,453 XLM;
  - the current market and guard code were not extended (they are rollback targets until replaced).
- **Agent #12 bug (E11):**
  - Agent deployed at b355562, then e1a09aa.
  - Demo rule A resized:
    - close rule A [2332c7cf…](https://stellar.expert/explorer/testnet/tx/2332c7cf45f8fada955b668795882ea7c4f3a4e5ea04e154cef9c6e9b8b7993a);
    - remove_policy [44626bea…](https://stellar.expert/explorer/testnet/tx/44626beaba9578c1c37acd4844bfb48fda692f5566547caad460fcb41d1f44de);
    - add_policy [37b0631d…](https://stellar.expert/explorer/testnet/tx/37b0631d3cf6fa87e9a8d4ba350b944ed16658d16da821386f00999534c1486e);
    - valid_until A/B/C [2a1cb901…](https://stellar.expert/explorer/testnet/tx/2a1cb901adc22e71dd18b567d8da98634dfd1b7c2475ca540cacbb30c889d0e1) [1972736e…](https://stellar.expert/explorer/testnet/tx/1972736e6216da50978e8bdf35922da6c8b19ab64ffd79ae4433d2ec00941882) [e747e530…](https://stellar.expert/explorer/testnet/tx/e747e530d47e24bf2f6c54918890347f2d1e4242296b787a6266559a70607078).
  - First real fills since 12-18/19:
    - a91109df 1,500 XLM puts to 12-26 [10cff0a8…](https://stellar.expert/explorer/testnet/tx/10cff0a80d07f0de6b18541b51f84a004ddb1129087c375b73f67a80bc14ac20);
    - 777e5853 1,250 XLM puts to 12-26 [552b97b5…](https://stellar.expert/explorer/testnet/tx/552b97b5a85ea71274cde924fc3b8b67af042387f0e0eb5b27f626d3b59bc280).
- **Lifetime (E12):** contract fix + keeper lifetime pass are in f988113, not yet on testnet (the upgrade is step 3). `node scripts/lifetime.ts` prints the current plan.

**2026-12-22 evening: Phase 3 attempt 2, option tokens LIVE on testnet (in-place upgrade)**
- **Pricing before paying** (`scripts/upgrade-cost.ts`, 15:10 UTC):
  - uploads: market 12.2k, guard 6.8k, option_token 2.4k XLM;
  - rent per day: market 1,785, guard 975, token 460 XLM;
  - total to 2027-02-05: 141.7k XLM.
  Instead of one long extension, the keeper extends in short steps, so we pay as rent falls or rises.
- **Local drill** (scripts/drill-local.sh):
  - steps 1–9 passed: deploy, list, TEST cycle, option tokens end to end.
  - Step 10 (lifetime) caught two keeper bugs, both fixed (5aa6e7e):
    - fee read (`feeCharged` is an Int64 in stellar-sdk 17.5);
    - local RPC needed `allowHttp`.
  - Step 10 was then re-run on the same chain: real extensions on all 9 entries.
- **Rollback targets:** market `679a0a490ad55ac49c1faaf1613738ff27a254bc267975c0995d8c4d38fa3d62`, guard `b51d661769edf0b707586f93b4bb0b49ec54f01305b224e792b6129640d404bc`. Both stay on chain until ~2027-02-16.
- **Before/after state:**
  - `scripts/chain-state.ts` was dumped before the upgrade and diffed after it;
  - 0 entries removed;
  - the only changes are the TEST series and new fills (vaults, OI of series 241).
- **Upgrade** (16:10–16:12 UTC, outside the fixing window, `OPTION_TOKENS=0 scripts/deploy.sh`):

  | Step | Tx | Fee |
  |---|---|---|
  | guard upload d5f06724 | [50aec96b…](https://stellar.expert/explorer/testnet/tx/50aec96b9a095a7af16f6e98aa97c2f5630c6c518b99ae22f7d4b3db5011be42) | 6,830.68 XLM |
  | guard upgrade | [b91c4d2b…](https://stellar.expert/explorer/testnet/tx/b91c4d2bd54c39151984538ac88f45ab1462444817ee3ec6ae969833f996e56d) | 0.0004 XLM |
  | market upload c5a9f0e9 | [0b678265…](https://stellar.expert/explorer/testnet/tx/0b6782656228629c58abaf6d2a353d490cde6063ee3e3295db16b90c0f83abc6) | 12,231.17 XLM |
  | market upgrade | [3a812c05…](https://stellar.expert/explorer/testnet/tx/3a812c054552ae027b3fc6dccbd6f88ec7ab18706a3467269dcdc49fe93d92f0) | 0.0004 XLM |
  | `set_config` | [061308a9…](https://stellar.expert/explorer/testnet/tx/061308a98009f29cc695a80f21eb42b5e64a5c41e50c5dc877e7f6a37261b609) | 0.0005 XLM (attempt 1: 82,857) |
  | option_token upload 4848a91a | [1ed3bf1c…](https://stellar.expert/explorer/testnet/tx/1ed3bf1cda7fd20f706d071d2611a354506b55367219204f6813f36bb1a515a2) | 2,381.05 XLM |
  | `set_token_wasm` (tokens on, 16:28) | [866ed03f…](https://stellar.expert/explorer/testnet/tx/866ed03fba9d7e3799c7461c513feeeee85088ff179d256fa1dfaf710229b718) | 17.89 XLM |

- **New code extended from the 7 days of an upload to 13 days:**
  - market [956c3662…](https://stellar.expert/explorer/testnet/tx/956c366276aa4792e749548b7e2d88996a6f210db5b067a59eb95b4166f2f936) 10,488.59 XLM;
  - guard [3e900938…](https://stellar.expert/explorer/testnet/tx/3e9009382fc27ccc97d81a2cf00e9b24a3177a6ed03a021a5d2884c29c7fa796) 5,857.85 XLM;
  - token [fd0bf074…](https://stellar.expert/explorer/testnet/tx/fd0bf074dd7b3d121b884150900da61f7533545b7f61d8349bc9cd22d689786d) 2,109.57 XLM.

  A transaction fee is a uint32 (max 429.5 XLM), so steps above that go in a fee-bump (3d6c18e).
- **Total paid today for Phase 3:** 21,443 XLM upload + 18,456 XLM extensions.
- **TEST series 320 (no tokens, new code):**

  | Step | Tx | Fee |
  |---|---|---|
  | list | [e6a4cd69…](https://stellar.expert/explorer/testnet/tx/e6a4cd6963947a4a2103c7e7db786f5ed5cfbf3ab72b1d027b893ffafe78cd54) | 142 XLM |
  | fill | [8324c7b4…](https://stellar.expert/explorer/testnet/tx/8324c7b48d2ad561d1d73b84b1e1e0fc26ed4e335863e098fd5b6255b55466e5) | 266 XLM |
  | fixings | [a2ef3a4b…](https://stellar.expert/explorer/testnet/tx/a2ef3a4beb0a41f72473fb40a135983647b49684daaa7b892ff7f11ee6be6abe) [430034ae…](https://stellar.expert/explorer/testnet/tx/430034ae5d511ca894cc76d7cd1561e05a31799100c8f99f9d529f824f48c130) | 0.3–0.5 XLM |
  | settle | [2b04bd62…](https://stellar.expert/explorer/testnet/tx/2b04bd622b8b8e45f498b6cf77465a6f3efde8e4d70641adda062d59c524c160) | 396 XLM |
  | claim | [424d5fb8…](https://stellar.expert/explorer/testnet/tx/424d5fb8aeacf494be2bec7b5de9a44863411ae6cdd0d1f0d55daf534c699c38) | 0.001 XLM |

  - No call paid a code or instance bump; the code TTL was 13 days, under the old 30-day threshold.
  - Fills cost the same on the old code this morning: [10cff0a8…](https://stellar.expert/explorer/testnet/tx/10cff0a80d07f0de6b18541b51f84a004ddb1129087c375b73f67a80bc14ac20) 326 XLM, [552b97b5…](https://stellar.expert/explorer/testnet/tx/552b97b5a85ea71274cde924fc3b8b67af042387f0e0eb5b27f626d3b59bc280) 269 XLM.
  - What remains is rent on the data entries a call writes (positions and series: expiry + 60 days; balances and fixings: 120 days) at today's rent. See "Blocked on Wiliams".
- **Tokenised TEST series 321 on testnet** (`scripts/token-series.mjs`, steps in `deployments/testnet-tokens.json`):

  | Step | Tx | Fee |
  |---|---|---|
  | buy (deploys LONG/SHORT `oXLM-P-0.1127-22DEC26-L/S`) | [276ba516…](https://stellar.expert/explorer/testnet/tx/276ba5160dfe4615fd85e4983f84214894afb5f3ffc566bd8b365ac18a2dcb91) | 483 XLM |
  | SEP-41 transfer | [2dd81fda…](https://stellar.expert/explorer/testnet/tx/2dd81fda5308024e264bff17bf8dedae2e34fddb2384cd56bd48295486f592ca) | |
  | early exit to the maker | [72582043…](https://stellar.expert/explorer/testnet/tx/725820436a919e167c40fc6029995df92e98970ed76286df9516faf7b7d03d80) | |
  | write | [da198531…](https://stellar.expert/explorer/testnet/tx/da1985315870bedadb21e522621a0f8b9e9dd6d9f42da6f73ebe5c5e3a9ed392) | |
  | buy-back | [706b83a9…](https://stellar.expert/explorer/testnet/tx/706b83a914eb725b864e082cd5e4ed45a1d5520ba9f547d79e529340fc28f607) | |
  | redeem_pair | [5081fc40…](https://stellar.expert/explorer/testnet/tx/5081fc401f7778c5d9e1fb86b2b081945b58e6e8e62859daa5a8845f5e67ad47) | |
  | settle | [35e810f1…](https://stellar.expert/explorer/testnet/tx/35e810f16c08abad0f5859b9b9fe2d8b759768ee8e206bea4569b3e929e32326) | |
  | redeem to a muxed address | [787c2695…](https://stellar.expert/explorer/testnet/tx/787c2695370dacd52db5084ae385ef8502623d2f157ea159a44dd66086b4a9a1) | |
  | redeem | [1db134a6…](https://stellar.expert/explorer/testnet/tx/1db134a633c916f3f05776a4f1f4134f044ed60b70a51e75c5b0c3e81321dfd2) | |
  | keeper `redeem_for` the maker's SHORT | [4a7b538b…](https://stellar.expert/explorer/testnet/tx/4a7b538b30d7d0181953fd1782b177be6dc749478dc8cf390427e45ff9e180ae) | |

  The pool ended empty.
- **Incident avoided (E15):**
  - After `set_token_wasm`, the agent still read only `status=open` positions. Tokenised fills and migrated positions are `tokenized`, so it would have re-bought cover every cycle.
  - The agent was powered off (~16:44–16:49 UTC) before any migration.
  - Another session's fix (ef6de35) plus a spread-key fix (f8ffc74) were deployed.
  - Decisions after restart: all 4 policies "already protected", no duplicate fill.
- **Migration (done 17:19 UTC):**
  - The keeper converted the 4 open positions of the demo account to tokens with `tokenize_position`: XLM puts 31/32 to 12-26, the BTC put 30 to 12-23, the covered call 29 to 12-25.
  - Txs: [07ef0dcb…](https://stellar.expert/explorer/testnet/tx/07ef0dcb5b19ca4b86d2940eb18c85b942fc01f8fc80a38bf79c24f71e4d99c1) [82aba114…](https://stellar.expert/explorer/testnet/tx/82aba114046ef7b293d64d7319eb55bf638fb50094ff5ed88c143d7695a048c7) [04815b24…](https://stellar.expert/explorer/testnet/tx/04815b24ec1e4616007ff9d3e150f18bcab06ee7aa68f1afba90dce9144b976e) [485ba1df…](https://stellar.expert/explorer/testnet/tx/485ba1df9ce9e186c94ac570e7b5d0d4c50da3c944d94ee8ab6c179d3067dfff), 43–249 XLM each. A new instrument deploys its LONG/SHORT pair.
  - The next agent cycle (17:19:3x) reports all 4 policies "already protected".
  - Since 16:28 every new fill is tokenised at fill time (positions 36–41).
- **Rent outlook (keeper `/health` → `/api/status.lifetime`, 16:30 UTC):**
  - 4,669 XLM/day;
  - ~116k XLM to keep everything alive to 2027-02-05.
  - Funding: the gateway tops the keeper up from friendbot every 6 h when its runway is short (6b71472).
  - Done by hand today: +30k XLM to the keeper ([8b7181bb…](https://stellar.expert/explorer/testnet/tx/8b7181bbb1c0a4c0a07655efb8f5154abe9eeacf65804f55aaf00cd10f9c6828) [2be821e0…](https://stellar.expert/explorer/testnet/tx/2be821e0ca0577379e509d634e20a924fc04f52120231fe0796662e131bd9039) [f161736d…](https://stellar.expert/explorer/testnet/tx/f161736d863c90d152c49c96d98800028690b550ce5c936420df4cb5720a46b1)), +40k XLM to the admin (4 merges, 15:16 UTC).

**2026-12-22 17:37–17:47 UTC: services redeployed for the live front (https://ombrelle.vercel.app)**
- **Before deploying:**
  - HEAD contains 3d1112c (the gateway pays every fee) and dc1452e (front live);
  - `npm test` on every workspace: 0 failures;
  - `tsc -p tsconfig.json`: clean;
  - quoter: 43 passed;
  - date sweep, keeper + agent, 41 days × 4 times of day through 2027-01-31: passed.
- **Deployed shas** (`node scripts/aiven.ts deploy HEAD all` at 17:37, outside the fixing window):

  | Service | Sha |
  |---|---|
  | indexer, keeper, agent, mm-reference, mm-mistral, mm-sirocco | 8788bce |
  | gateway | 88691cd (8788bce + live-sized keeper funding, below) |

  Previous shas, for rollback (none needed): gateway 6b71472, indexer cc65d29, keeper eb5c85c, agent f8ffc74, makers 3f903f6.
- **Checks on https://merry-measured-bulldog.eur-1.aiven.app:**
  - **`/api/status`:**
    - gateway, indexer, keeper and agent all ok; makers 3/3 online (reference, mistral, sirocco).
    - maker-min (the 50-line example) isn't hosted, so it shows offline.
    - Top-level `ok` is false only because the runway table flags the admin. Its 72 h fee burn includes today's one-off upgrade (~40k XLM). This clears as that leaves the window (~12-25).
  - **`/api/indexer/tokens`:** HTTP 200.
  - **`OPTIONS /api/rfq`** from `https://ombrelle.vercel.app`: 204, `access-control-allow-origin: https://ombrelle.vercel.app`.
  - **`sell_long` RFQ** on the live tokenised `Put:269` (12-26): 3 signed quotes (Mistral 0.06697, Reference 0.06411, Sirocco 0.05702 USDC); quote `side: 2`.
  - **`scripts/wallet-smoke.ts`:** passed.
    - faucet [8e991f35…](https://stellar.expert/explorer/testnet/tx/8e991f35cbce25e3dac00504e888410a85b80e9d5cf60443121fb1253e45d6ae);
    - trustline [ecdf87b7…](https://stellar.expert/explorer/testnet/tx/ecdf87b70f8c001f0c054c95b22c652308bd8fd3c51b5125fcd0951efe4d1738);
    - USDC [06e70cbe…](https://stellar.expert/explorer/testnet/tx/06e70cbe4697abb2a87395864657e867fde7405f396a570671127cad8c36e51f);
    - fill [019bfc7e…](https://stellar.expert/explorer/testnet/tx/019bfc7e6581f1a5637ec23078a836dbf9529dcc510c74bd4bc4160239179392): a fee-bump whose fee account is the gateway `GDESNY7O…`, 588.2 XLM.
  - **Agent:** the first cycles after the redeploy (17:39–17:40) skip all 4 policies as already protected; no fill.
- **Keeper funding, sized from the live rent (88691cd, `shared/src/runway.ts keeperFunding`):**
  - Every hour the gateway reads the keeper's lifetime rent/day and its 72 h fees, and targets 7 days of burn plus the next rent step, with at most 4 friendbot runs a pass. It raises an alert (log + `/api/status runway.keeper_funding.alert`) under 5 days of runway.
  - First live pass, 17:46: burn 6,235 XLM/day, balance 37,547 XLM, target 50,851 XLM, so 2 runs: [365f7657…](https://stellar.expert/explorer/testnet/tx/365f7657db1fb5af99ca33c21e31b95d5556afafa9e4a9c6d6e91e9d1df3ed01) [1bc76f47…](https://stellar.expert/explorer/testnet/tx/1bc76f4782fe3e47b758fb1092c94bf52671b02d7dabe970118e86bdd92950c4). Both are account merges into the keeper, which then held 57,547 XLM.
  - The under-5-days alert has not fired live (runway was 6 days). It is covered by `shared/test/funding.test.ts`.
- **E16:** data-entry retention stays as deployed (Wiliams).

## Aiven Runtime (2026-12-18): the back end runs there, not on this Mac
- **Public gateway: https://merry-measured-bulldog.eur-1.aiven.app** (`/api/status`, `/api/indexer/*`, `/api/makers/*`, `/api/agent/*`, relayed writes). Routes are in `docs/api.md`; operations are in `docs/DEPLOY.md`.
- 7 Aiven applications (project `ombrelle`, europe-west1): gateway, indexer, mm-reference, mm-mistral, mm-sirocco, keeper, agent. Postgres `ombrelle-pg` holds the indexer, keeper state, agent policies and decisions, and Noether positions. Keeper and agent take a Postgres advisory-lock lease, so a second copy cannot run.
- **Cutover was 2026-12-18 ~10:27 UTC.** On the Mac, pm2 `keeper agent quoter quoter-mistral quoter-sirocco` are **stopped, not deleted**. The Mac indexer still runs read-only. To roll back, follow DEPLOY.md → Rollback (`migrate-to-postgres.ts --reverse`, then `pm2 start`). Never run keeper or agent in both places.
- Verified through Aiven: a real fill relayed via Channels (`48277eae46e1b2e80fce2d50a981e1c5c85aa29ef6e1dd8c1bd3e3e14d64b8f7`), 3/3 makers, `/api/status` ok, keeper and agent leases held, agent cycle ran.
- **First settlement by the Aiven keeper alone:** XLM 2026-12-19 08:00 UTC, tx `7f4ce7939151b6995883312881c211743ec4db47db36b95a8f4c88a8fcb60de7` (BTC: `589193cf…`).
- Runway (`scripts/runway.ts`, also in `/api/status`): every account lasts past 2027-01-31 with no manual refill. The tightest is admin, 68 days at 140 XLM/day. The keeper tops up with friendbot daily.
- Redeploy drill on a local quickstart network passed (982 s): deploy, register makers, fund, list, fill, settle, claim. See `scripts/drill-local.sh` and DEPLOY.md.
- Security review: `SECURITY.md`. Fixes S1 (oracle_guard settles without the Reflector TWAP only after T+extend), S2 (first post-T push value kept) and S3 (paged expiry position lists) are in commit 538e9c4, with tests. They have been live on testnet since the 2026-12-18 in-place upgrade (run E, above).
- Snapshot: `scripts/export-snapshot.ts` → `docs/data/snapshot.json` (committed once, after the Aiven-alone settlement).
- Decisions: `docs/DECISIONS.md` → "Aiven Runtime migration and hardening", Aiven D1–D13.


## Morning report (2026-12-17)
**All five phases are done, tested, committed and pushed.** Four services run under pm2 (`pm2 ls`), and `caffeinate -s` keeps the Mac awake.

| Phase | Result |
|---|---|
| 1 Keeper | Lists the 08:00 UTC grid 5 days ahead (hourly), records fixings every 5 min in each window, submits the BTC Pyth update at T, settles, claims, extends TTLs daily, and detects a testnet reset. 8 tests + date tests. |
| 2 Indexer | Cursor ingestion into SQLite, plus a JSON read API (`docs/api.md`): series, positions, settlements with sources and rule, stats (test mode excluded), quoter inventory. |
| 3 Smart-account policy | MarketLimitsPolicy + TransferToPolicy on OZ stellar-accounts 0.8.0. On testnet: the demo smart account with rules A/B/C, a gasless agent fill through Channels, every limit breach rejected (in simulation, plus **one FAILED on-chain tx**). |
| 4 Quoter | Pricing: GARCH + parametric SVI for XLM, Deribit SVI for BTC, Black-76 + Greeks. Signed 30 s RFQ quotes, inventory skew, caps, degraded mode. **Live Noether delta hedges.** 3 model-priced fills (XLM put, BTC put, covered-call sale). 35 tests (property tests incl.). |
| 5 Agent | Claude Opus 5.5 turns a sentence into a policy, a clarification or a refusal. Code validates it and checks the on-chain limits. The executor runs RFQ → best quote → smart-account fill via Channels. Live: "protect half my XLM until March" bought a put; a covered-call policy sold a call. 10 tests on recorded fixtures. |

- **Settlement of 2026-12-17 08:00 UTC: done by the keeper, unattended.** XLM and BTC were settled and positions 1, 2 and 6 claimed. See "Settlement 2026-12-17" below.
- **Decisions taken alone:** `docs/DECISIONS.md`:
  - A1–A13: keeper, indexer, smart account;
  - B1–B7: quoter;
  - C1–C5: agent.
  - The most important are A9 (the account is deployed directly, because Smart Account Kit needs a browser for WebAuthn), A10 (the quote now carries underlying + expiry; the market was upgraded in place), B5 (Noether collateral comes from their public faucet) and C2 (the LLM proposes, code validates, the chain enforces).
- **Docs:** README draft (pitch, mermaid diagram, How to run, trust assumptions, IDs, tx hashes), AGENTS.md, and "Trust assumptions" in `docs/architecture.md`.
- **Housekeeping:**
  - `uv init` had added the quoter to a workspace in `~/pyproject.toml`. That change was reverted, and `~/uv.lock` was re-locked to its empty dependency set.
  - A stray `package-lock 2.json` (empty, a sync-conflict copy) had been committed in an earlier session. It was removed.

**What I need from Wiliams:**
1. Review `docs/DECISIONS.md` (especially A9, B2, B5, C1–C5) and the README draft.
2. Aiven Runtime access, for 24/7 hosting through January (risk 15). Until then everything runs on this Mac, which must stay on and online.
3. The front-end, from the shapes in `docs/api.md`. The passkey flow must install rules A/B/C (C5).
4. Optional: a Channels fee-cap figure from OpenZeppelin (risk 13). The agent already falls back to paying its own fees.


## Settlement 2026-12-17 08:00 UTC (first daily expiry, unattended)
The keeper did everything on its own: fixings every 5 min in the window, the BTC Pyth signed update at T, settlement once the window closed, then claims.

| What | Tx |
|---|---|
| record_fixing XLM / BTC at T−20 min | [5917b170…](https://stellar.expert/explorer/testnet/tx/5917b1704a1649153cc46a107d84538796f6dd938c75357470abda2d1723a0e3) / [23f8e88c…](https://stellar.expert/explorer/testnet/tx/23f8e88cce4a48537f18f75216e01e4d6fbcfb04e0f9ec906a5ddff4802bdc4e) |
| submit_pyth BTC (signed update for T exactly) | [7ae870ce…](https://stellar.expert/explorer/testnet/tx/7ae870ce2db8e47f9bcf44852540df8f160ceecd58889f92c12d14d6fdfebf6c) |
| record_fixing XLM after T (3 sources added) | [c3e8c4b1…](https://stellar.expert/explorer/testnet/tx/c3e8c4b19fa9b40288d77330a1a7497b7a43ecc8180bef3f2a874a69129f87a8) |
| **settle XLM = 0.1180478**, rule `median` of Reflector CEX 0.118427 · Chainlink 0.118048 · RedStone 0.118009, nothing rejected | [139bf49a…](https://stellar.expert/explorer/testnet/tx/139bf49a8e3c85072a46c88e36db36ebbcca4a79e6c7e953d76c4dbab513c931) |
| record_fixing BTC after T | [ef9632f2…](https://stellar.expert/explorer/testnet/tx/ef9632f2e7d8505594bb32be47dfc6409302ab3801b0ba4ea500c0b8bdec890c) |
| **settle BTC = 45 169.97**, rule `pyth_preferred` (Pyth 45 169.97; Reflector 45 201.14, Chainlink 45 268.12 and RedStone 45 210.81 within 1.5 %) | [a9b64790…](https://stellar.expert/explorer/testnet/tx/a9b64790f3b32883682d9ee90db1e7fb0140df5f9947e83d80cf86400538ef60) |
| claim position 1 (XLM put 0.110, OTM): holder 0, 110 USDC back to the maker vault | [bc0f4e64…](https://stellar.expert/explorer/testnet/tx/bc0f4e64b43a22193bb0fc1d0bad31f961f1eebe9ddde03f5841a292fb201424) |
| claim position 2 (call spread 0.115/0.125): holder 3.0478 USDC = (0.1180478 − 0.115) × 1000, writer 6.9522 | [0a55a9d9…](https://stellar.expert/explorer/testnet/tx/0a55a9d9384c4b52aa5b6c84daab17656f98c6481c7d80f5f3fad41f72b8bc90) |
| claim position 6 (BTC put, OTM): holder 0, 88 USDC back to the maker vault | [b9a0696d…](https://stellar.expert/explorer/testnet/tx/b9a0696d2c423f0424bd64fa146119ea5bce41eda2dbca88992a5130ea07af95) |

## Bell (Protocol 30): payouts to muxed contract addresses, CAP-84 (2026-12-17)
**Done end to end on testnet.** Decisions are B8–B14 in `docs/DECISIONS.md`.

**Gate (step 0): passed.**
- soroban-sdk 30 testutils: SAC `transfer` to `MuxedAddress(contract, id)` works for ids 0, 7 and u64::MAX. The balance lands on the contract, and the event data is `{amount, to_muxed_id}`.
- Testnet: a scratch payer contract (`CAXVGS3E…TEI4`, outside the repo) paid 0.1234567 USDC to `WCACJR3B…FLJFM` (demo account + id 42), [62da7d25…](https://stellar.expert/explorer/testnet/tx/62da7d255174b31a21744c8a5757054277496b9bad37a4831a8526d53c374242). The event is `{amount: 1234567, to_muxed_id: 42}` and the balance rose by exactly that.

**Market upgrade (same ID, wasm `db6d739c…`):**
- `claim_to(position, MuxedAddress)`, error `InvalidPayoutAddress = 25`, event `muxed_payout`.
- Upload [98d1eae8…](https://stellar.expert/explorer/testnet/tx/98d1eae8820672dc6909b74415271982de53e10d31a7f51e758394f222db53c7), upgrade [cf88ca78…](https://stellar.expert/explorer/testnet/tx/cf88ca7838dbf286eef3d64b06321355ab7ca2de7e8f02517c4c010266c95f7d).

**Custodian demo** (`node scripts/custodian-demo.ts`; state in `deployments/testnet-custodian.json`; `--new` starts a new round):

| What | Tx |
|---|---|
| Deploy "Ombrelle Custodian demo" smart account `CCV2UGVIFVAYLK6HC2LELLREZGLMMOVCVSXWB267HY5BBACW6ORDJVH3` (OZ account, ed25519 signer `GCBVYHEX…NIMO`) | [3bb4fc24…](https://stellar.expert/explorer/testnet/tx/3bb4fc242e81f3d4ba4cdd067ff1e58b94839a9cb8c7dd77171c0a49fde45f56) |
| Fund 20 USDC for premiums | [2aec2c0d…](https://stellar.expert/explorer/testnet/tx/2aec2c0d4a2096c150eeac021ce627e0729203384219c75c81e1c6405792304d) |
| List TEST MODE puts expiring 09:15 UTC: 0.1196 (#154) / 0.1172 (#155) / 0.1149 (#156): floors at 102 / 100 / 98 % of spot 0.11729 | [487f2749…](https://stellar.expert/explorer/testnet/tx/487f27495ed9346482e26fabc0835e535a4b313b2a7f5786577fa336e79fb0cb) / [5aa6b183…](https://stellar.expert/explorer/testnet/tx/5aa6b183a520cf3c6e59d1fb741699c8db7f3e79e7934bb83994a8ba3d77d463) / [34bf7251…](https://stellar.expert/explorer/testnet/tx/34bf7251637f67a762967d812afce4c2b3c1a87369afa184e4e62c5920a804d2) |
| RFQ fills, 100 XLM each, gasless via Channels. maker-min won all three; the 3 model makers refused `test_series` (B12). Client 1: 0.2657, client 2: 0.0247, client 3: 0.0000 USDC | [e3b4a27a…](https://stellar.expert/explorer/testnet/tx/e3b4a27a3c32ab7124ef806c611d67b71f3ea7263c1f0b2119f8105ec53756db) / [c0383178…](https://stellar.expert/explorer/testnet/tx/c03831789809b56c4a72beb958ce36597aea436d70fa1f68a9762f4881806644) / [9276af87…](https://stellar.expert/explorer/testnet/tx/9276af8765405dda42ab351922db162ca1aa03b062921ce61a0774591f71eb45) |
| record_fixing at T | [e796f31b…](https://stellar.expert/explorer/testnet/tx/e796f31bd04dbfe5b9be6626c691db61e7d5812986b506b35c0d7b97c3f7ef9c) |
| **Settle XLM 09:15 = 0.11707609** (keeper), rule `median` of Reflector CEX 0.117157 · Chainlink 0.116832 · RedStone 0.117076 | [d7e2e273…](https://stellar.expert/explorer/testnet/tx/d7e2e273c90686835f1ac91bf8af11de8dd94d0c2180671baa692c28b05a3688) |
| **claim_to(15, `W…ECJ4` = account:1)**: 0.2524 USDC = (0.1196 − 0.117076) × 100. SAC event `to_muxed_id: 1` | [67ad8795…](https://stellar.expert/explorer/testnet/tx/67ad879534de0d580721564fe131c245ce489eb18b7784b9756a06b958853193) |
| **claim_to(16, `W…JT24` = account:2)**: 0.0124 USDC | [edfd8740…](https://stellar.expert/explorer/testnet/tx/edfd8740183174d5b3da60ccc035131c4bf105a6b1f73590c0df45ce6d669563) |
| **claim_to(17, `W…NDL4` = account:3)**: 0 (OTM). `muxed_payout` still recorded with id 3 | [9f5e092f…](https://stellar.expert/explorer/testnet/tx/9f5e092fed537848f2d18a277103bdbbc1dbee39d68674ad4bd3a5a8d99dfb35) |

- Indexer statement: `curl -s 'localhost:8782/custodians/CCV2UGVIFVAYLK6HC2LELLREZGLMMOVCVSXWB267HY5BBACW6ORDJVH3/payouts?include_test=1'` returns clients 1 / 2 / 3 with totals 0.2524 / 0.0124 / 0 USDC.
- The keeper reads `deployments/testnet-custodian.json` and leaves this account's positions alone for 24 h after expiry (B11). Restart it (`pm2 restart keeper`) if the file changes.

**Market figure (step 4): `docs/market-data.md`, from `node scripts/exchange-xlm.ts`.**
- Mainnet accounts tagged `exchange` on stellar.expert hold **4 029 005 950.92 XLM = 11.31 % of circulating supply** (35.63 B XLM, SDF dashboard API, 2026-12-17T08:46Z).
- Read from Horizon at ledgers 66041243–66041246 (08:52:18–08:52:33 UTC).
- It is a lower bound (directory coverage). Upbit cold storage alone is 70.9 % of it.

## Multi-maker RFQ (2026-12-17)
**Done end to end on testnet.**

- **Registry.**
  - `deployments/makers.json` lists each maker's id, name, operator, address, RFQ URL and strategy.
  - It is verified against the on-chain `maker_key`: an entry the contract doesn't know is ignored.
  - The indexer serves it at `GET /makers`, with each maker's on-chain key, vault balances, locked collateral, fills and premium volume (test mode excluded).
- **Aggregator** (`shared/src/rfq.ts` `RfqAggregator`, `shared/src/makers.ts` `liveAggregator`):
  - parallel fan-out with a 1.5 s timeout;
  - local verification of each quote: request match, expiry, maker, market, and the ed25519 signature against the on-chain key;
  - ranked best first, with a deterministic tie-break;
  - a 30 s cooldown for makers that time out, fail or forge;
  - a one-line `why`.
  - It is used by the agent executor (which logs the winning maker, the losing quotes and the dropped makers) and by `scripts/rfq-fill.ts`.
- **Makers** (all operated by us, each with its own pm2 process, keys and vault):

| id | process / port | address | quote key identity | strategy |
|---|---|---|---|---|
| reference | `quoter` :8783 | GBXDBMMA…7XGA | ombrelle-mm-signer | model, hedged on Noether |
| mistral | `quoter-mistral` :8785 | GCXNGYEW…AHPC | ombrelle-mistral-signer | 0.6× spread, 0.25× caps, unhedged |
| sirocco | `quoter-sirocco` :8786 | GASWUNBC…H226 | ombrelle-sirocco-signer | BTC 0.5× / XLM 2× spread, smaller caps, unhedged |
| maker-min | `node examples/maker-min/maker.ts` :8787 (not under pm2) | GBPKSCWD…DKOF | ombrelle-mmin (same key) | fixed 80 % vol, mid ± 15 %; `enabled: false` |

| What | Tx |
|---|---|
| register_maker Mistral / Sirocco / maker-min (admin) | [25a69787…](https://stellar.expert/explorer/testnet/tx/25a6978725715b217fa464bb8953305b83d6bfa888e926fe41324818e97acd5a) / [35a11206…](https://stellar.expert/explorer/testnet/tx/35a1120645ff4a97448021f5c44b625ed512651a7bbaab4a089bf5a9a8d979e7) / [162d1ca3…](https://stellar.expert/explorer/testnet/tx/162d1ca34b47760c60d2ea91f9ebfcfd7deaa31a506159b929e408c4a4419467) |
| Mistral vault: 15 000 USDC / 500 XLM | [7c75b1a4…](https://stellar.expert/explorer/testnet/tx/7c75b1a43f349accfbde3b5819f0648333508d2a0adce74e22063b496703dcc8) / [0175394b…](https://stellar.expert/explorer/testnet/tx/0175394bdcb615a48eaad7f14070a32c511ab4635230d2b547d973d8c5a65912) |
| Sirocco vault: 15 000 USDC / 500 XLM | [1d2e1ac9…](https://stellar.expert/explorer/testnet/tx/1d2e1ac9d7e79aefffafe6dbb8977e8c3bae3b548262ec56f8182aeeadbab7a7) / [fce25eb3…](https://stellar.expert/explorer/testnet/tx/fce25eb36a0fea1330bb4efc339b6786bb1fe34afe435b5fe5eaa78d630edd1f) |
| maker-min vault: 2 000 USDC / 500 XLM | [2a84f103…](https://stellar.expert/explorer/testnet/tx/2a84f10308e80bf956f2a306e5c7b0eb1691c0e973047b270bb0181ba1d5f10e) / [b190caba…](https://stellar.expert/explorer/testnet/tx/b190caba3836b96a8a9ac802b96c80bc5073a310d9077b1059b099e4078f482c) |
| USDC for the vaults (8000 XLM → ~18 200 USDC each, DEX) | [9f3af91f…](https://stellar.expert/explorer/testnet/tx/9f3af91ff0add14ca455fe6f725383c5a35762cfba6d9ae684b61eac0e740134) · [08bb5a75…](https://stellar.expert/explorer/testnet/tx/08bb5a75b280c4489244707c64103b5a1a849fd328aca87f20b9bde002d5eab0) · [0a7b9be4…](https://stellar.expert/explorer/testnet/tx/0a7b9be4bdf7b4a998f9d8f379beee9b124f1ef7c55aca2d71fd8f8106127d28) |
| **Direct fill won by Mistral**: 500 XLM put 0.110 (series 39), 0.2671 vs Reference 0.2790, Sirocco 0.3085 | [ceb13d7a…](https://stellar.expert/explorer/testnet/tx/ceb13d7aa4cb253aaa2aabb189c911aaa933229d0a71b92a00b0e9ac02e0b923) |
| **Direct fill won by Sirocco**: 0.002 BTC put 44 000 (series 99), 0.8229 vs Mistral 0.8274, Reference 0.8456 | [a7078234…](https://stellar.expert/explorer/testnet/tx/a7078234e90ae26de986f74dfa343609153f37b7ae2ed3b98d500aed4f089b35) |
| **Agent fill won by Mistral**: policy "protect 1500 of my XLM until January 15" bought 250 XLM put, 0.0154 vs Reference 0.0213, Sirocco 0.0361 (gasless, Channels) | [9e5bb65a…](https://stellar.expert/explorer/testnet/tx/9e5bb65a904df5585bea405004e66e6a90dd9597c2a7c03ec5f4dfc01697bf3e) |
| **Agent fill won by Sirocco**: policy "I hold 0.002 BTC on an exchange… hedge it with BTC puts until January 10" bought 0.002 BTC put, 0.1857 vs Mistral 0.1902, Reference 0.2083 | [42f48a47…](https://stellar.expert/explorer/testnet/tx/42f48a4791de8d5814743dfabf9841096ab8f89bbf3bd3447f92065de73ec2a4) |
| examples/maker-min quote filled (`ONLY=maker-min node scripts/rfq-fill.ts Put 39 buy 100`) | [6d8203bb…](https://stellar.expert/explorer/testnet/tx/6d8203bba9f205cfb65d5d2df19a778cad792295199802bf22664c8ac0a525cf) |

- **Docs:**
  - `docs/MAKERS.md` "Become a maker" covers the quote format, the domain-separated digest with a test vector, the RFQ HTTP contract, aggregator behaviour, vault deposit/withdraw, risks, and our makers.
  - The README, `docs/api.md` (`GET /makers`, agent decision shape) and the trust assumptions are updated: registration is admin-gated, and the roadmap is permissionless registration with a bond.
- **Tests:**
  - `shared/test/rfq.test.ts` (11): timeouts, cooldown, bad signature, relayed quote from another maker, expired / mismatched quote, priced rejections, best price for buy and sell, ties, disabled makers, registry verification.
  - Indexer `/makers` test, quoter strategy tests, and the agent test now asserts the winning maker.
  - The full date test (44 days × 4) includes the new suite.
- **Decisions:** M1–M5 in `docs/DECISIONS.md`.

## Overnight run 2026-12-16/17 — progress
- **Phase 1 Keeper**: DONE and running under pm2. Next: confirm the 08:00 UTC settlement of positions 1–2 (tx hashes go here).
- **Phase 2 Indexer**: DONE, running under pm2. API on :8782, shapes in `docs/api.md`, SQLite file `indexer/data/indexer-<market>.sqlite` (one DB per deployment).
- **Phase 3 Policy spike**: DONE. The agent bought a put gaslessly through Channels from a smart account, under on-chain limits, and every limit breach is rejected (see "Smart-account policy (Phase 3)" below). Run `node scripts/policy-e2e.ts` (idempotent; state in `deployments/testnet-agent.json`).
- **Phase 4 Quoter**: DONE, running under pm2 (`quoter`, :8783).
  - Models: GARCH + parametric SVI for XLM, SVI per Deribit expiry for BTC, Black-76 + Greeks.
  - Quotes: signed, valid 30 s. Inventory skew, caps and a degraded mode.
  - Hedging is **live on Noether** (real positions). See "Reference quoter (Phase 4)" below.
- **Phase 5 Agent**: DONE, running under pm2 (`agent`, :8784).
  - Claude Opus 5.5 turns a sentence into a policy (or a clarification / refusal); code validates it and checks it against the on-chain limits.
  - The executor buys or sells through the smart account, gasless.
  - Live end-to-end on testnet: see "Protection agent (Phase 5)" below.
- Decisions taken alone: `docs/DECISIONS.md`.

## Operating the services (pm2, this Mac — superseded by Aiven since 2026-12-18; see docs/DEPLOY.md)
```bash
pm2 ls                                  # status of keeper / indexer / agent / quoter (reference) / quoter-mistral / quoter-sirocco
pm2 logs keeper --lines 50              # live logs (JSON lines); files in keeper/logs/
curl -s localhost:8781/health           # keeper health (503 if stale or contracts missing)
curl -s localhost:8782/health           # indexer health;  curl -s localhost:8782/stats
curl -s localhost:8783/health           # reference maker; :8785 Mistral, :8786 Sirocco;  curl -s localhost:8783/book (inventory + hedge)
curl -s localhost:8782/makers           # every maker: on-chain key, vault, fills
curl -s localhost:8784/health           # agent health;    curl -s localhost:8784/policies
pm2 restart keeper                      # restart (state in keeper/data/state.json)
pm2 stop keeper                         # stop;  pm2 start ecosystem.config.cjs --only keeper  to start
node keeper/src/main.ts --once          # one manual tick
pgrep -fl caffeinate                    # the Mac must not sleep (caffeinate -s)
```

## Done
- **Session 1**: repo, toolchain (stellar CLI 30.0.1, soroban-sdk 30.0.0, rustc 1.100.0, node 25.2.1, libfaketime), identities, recon (`docs/research.md`), architecture (`docs/architecture.md`), oracle poll logs (`docs/data/`).
- **Decisions D1–D6** from Wiliams recorded in architecture.md. `.env` holds ANTHROPIC_API_KEY, PYTH_API_KEY and CHANNELS_API_KEY (generated this session); `.env.example` lists the names.
- **Contracts** (Cargo workspace, soroban-sdk 30.0.0): `contracts/common`, `contracts/oracle_guard`, `contracts/market`. See architecture.md "as built" and "Divergences".
- **Tests**: 63 Rust tests (`cargo test`, market 36 + oracle_guard 27), all passing; `cargo clippy --all-targets -D warnings` and `cargo fmt` clean.
  - oracle_guard (27): normalisation per source, median/outlier/deviation, stale source, Pyth preferred/uncorroborated/out-of-window, extended window, delayed, degraded after 24 h (Reflector CEX only), fallback order, record_fixing window + dedupe, auth, events, TTL, upgrade.
  - market (35): every RFQ failure path (bad signature, tampered quote, replayed nonce, expired quote, TTL too long, wrong taker, self trade, unknown/removed maker, size bounds, OI cap, insufficient maker/taker collateral, fill cutoff, paused, invalid spreads), digest bound to the contract, auth (taker only; maker vault; admin test mode), events, settle + claim for put / spreads / covered call / OTM, permissionless claim, TTL.
  - Property tests: payoff ≤ collateral, spreads lock exactly max loss, monotone payoff (proptest, 4096 cases), and conservation of funds over random multi-instrument fills + settlement.
  - Time travel: a test runs every day from 2026-12-16 to 2027-01-29 (45 days). Each day it lists the next 08:00 UTC series, fills, records fixings, settles and claims, with ledger sequence advancing so TTLs are exercised.
  - Script date tests: `scripts/date-test.sh` runs the expiry-grid tests under faketime for every day to 2027-01-29 at 4 times of day (180 runs).
  - Line coverage (cargo llvm-cov): market lib 92 %, payoff 100 %, oracle_guard lib 90 %, aggregate 97 %, pyth parser 78 %; 95 % overall.
- **Scripts** (`scripts/`): `deploy.sh` (idempotent deploy / upgrade / redeploy after reset), `get-usdc.sh` (trustline + DEX path payment), `rfq-fill.ts` (model-priced quote from the quoter + fill; replaced the fixed-price `quote.mjs`), `test-series.mjs` (TEST MODE end-to-end), `date-test.sh`.

## Smart-account policy (Phase 3)
Policies live in their own workspace, `contracts/ombrelle_policy` (soroban-sdk 28 + OZ stellar-accounts 0.8.0, 13 tests).
| Contract | ID |
|---|---|
| MarketLimitsPolicy (rule A) | `CC2VQZMGPF5RTI7QET4TQZNB2PG4KIGLDFTIZAQBXVJVN63YGODQXOHY` |
| TransferToPolicy (rules B, C) | `CDKLWKK7PMSGQQLGODXVIW6WOPBTI7A5QZWACVTBSUYJ4KVJMXBC7RQK` |
| user1 smart account (OZ v0.8.0 WASM, ed25519 owner as the passkey stand-in) | `CCACJR3B67DZZAPRMCI6ZHH375QXUREQV2AHFR25PALXJ4RWF5XJHKYD` |

The agent signer (`ombrelle-agent`) holds three rules:
- **rule 1 (A)**: `market.fill_rfq`. Buy put + sell covered call only. XLM 2000 per fill / 5000 per week; BTC 0.01 per fill. Premium 20 USDC per fill / 50 per week. Expiry ≤ 2027-01-15.
- **rule 2 (B)**: USDC `transfer` to the market only, 25 per transfer / 60 per week.
- **rule 3 (C)**: XLM `transfer` to the market only, 2000 / 5000.

| What | Tx |
|---|---|
| deploy smart account | `40398a3b6d6eba05345bf3e2cb8cf2ab5dfef25238cc43a4774ab520f8b7bfa5` |
| add rule A / B / C (owner-signed) | `cb260709…ff555` / `bde860b8…b6166f` / `49bd89a0…21d1d` |
| fund the account with USDC / XLM | `96026b89…e024fb` / `80e815bf…a8def7` |
| **agent fill via Channels (gasless)**: 500 XLM put 0.11, 2026-12-18, premium 2 USDC → position 4 | `2258375c93c8073deca148d1b5785969632813bb38275b94afbe2ddd53ba3436` |
| **over-cap fill submitted on-chain → FAILED** (policy panics in `__check_auth`) | `ccde8c279f5712399bbecd12b4acbeddd129f0eb55adb337cd8a7fc8403f0bff` |

Rejections, all decoded from simulation diagnostics:
- size over cap → `MarketLimitsPolicy.SizePerFillExceeded`
- premium over cap → `PremiumPerFillExceeded`
- sell put (side not allowed) → `TradeNotAllowed`
- USDC transfer to another address → `TransferToPolicy.RecipientNotAllowed`
- agent tries the owner's rule 0 → `SmartAccount#3002 UnvalidatedContext`

## Reference quoter (Phase 4)
`quoter/` is Python 3.12 (uv). To run it: `cd quoter && uv sync && PYTHONPATH=src uv run python -m ombrelle_quoter.server`, or `pm2 start ecosystem.config.cjs --only quoter`.

**Tests:** 35 pytest/hypothesis tests:
- put-call parity, bounds, strike monotonicity and convexity, Greeks signs + finite differences, implied-vol round trip;
- SVI no-butterfly (Durrleman g ≥ 0), SVI fit recovery, GARCH parameter recovery and term structure;
- engine spreads, skew, caps and degraded mode; hedger; the cross-language digest vs TypeScript; the HTTP API.

The date tests (`scripts/date-test.sh`) also run the quoter suites under faketime for every day to 2027-01-29.

**Model-priced fills on testnet** (`node scripts/rfq-fill.ts …`, taker user1):
| What | Premium | Tx |
|---|---|---|
| buy 500 XLM put 0.11 (2026-12-18), GARCH vol 81 % | 0.5025 USDC | `5918f88ce4bd4a4343acc4c21691205c5bd3ab605d24a724a2c96fafb7991587` |
| buy 0.002 BTC put 44,000 (2026-12-17), SVI vol 72.6 % | 0.5162 USDC | `c881dccda07cde3c27002d7ac7afa23c2efd0a634cc5a9cd64a1d4635604d5dd` |
| **sell** 1000 XLM covered call 0.12 (2026-12-18): the quoter's bid | 0.2567 USDC | `39bbc6a358f7d16b534793b1f071e2d1b5a84d36d3907b6194837a6c18401a66` |

**Delta hedge on Noether** (account `ombrelle-hedge` GBG7WREX…FYV7B, collateral from the Noether faucet, tx `f8395df1b248dbfe03b5ef0baf54c17744f4480e7de2187a76721e0b0cd86779`):
| What | Tx |
|---|---|
| BTC short 0.00073 BTC (offsets the short BTC put) | `18f56204120c93103eadd801323749d08cb20ac5a2309b95e4c9bc8b158c691e` |
| XLM short 269 XLM (offsets the short XLM puts) | `b13349b572015dac6ff1b492845147983af972ddb1502ba1c4cdfc6513c78f20` |

Check it with `curl -s localhost:8783/book` and `curl -s localhost:8783/health`. Every quote and hedge decision is a JSON line in `quoter/logs/quoter.out.log`.

## Protection agent (Phase 5)
`agent/` (TypeScript). The HTTP API is in `docs/api.md`. Tests: 10, replaying recorded Claude fixtures plus a fake chain; they also run in `scripts/date-test.sh`.

**Live run on testnet** (account `CCACJR3B…KYD`, agent signer `ombrelle-agent`, rules A/B/C, submitted through OpenZeppelin Channels):
| Sentence | Claude's policy | Agent's action | Tx |
|---|---|---|---|
| "protect half my XLM until March" | protective_put, 1,250 XLM, puts at 90 %, until 2027-03-01, budget 1.42 USDC/week | 500 XLM were already covered → bought **750 XLM put 0.10** (2026-12-18) for 0.0725 USDC, best of 4 quotes by premium per day. The next cycle skipped: fully covered. | `6b518c797601790da083f4e1c52deec398f9b73c909ebad25bade3d745de355e` |
| "sell a covered call every week on 1000 XLM, 5% above the price" | covered_call_weekly, 1,000 XLM, calls at 105 %, until 2027-01-14 | **sold 1,000 XLM covered call 0.12** (2026-12-21) for 1.55 USDC, the highest premium per day. XLM collateral moved under rule C. | `e9f349af0f7c663024bb6569c4616586e0a13c59a45dcc920cd9a08b6c9468a9` |

The decision log is in `agent/data/decisions.jsonl` and at `GET /policies/:id/decisions`.

## Contract IDs (testnet)
| Contract | ID | WASM hash |
|---|---|---|
| oracle_guard | [`CBESKFPLBVPYJKEBOMU5WY6HWUY4ZKCEF4Z4T3JG237KCNIHS4K7XSJJ`](https://stellar.expert/explorer/testnet/contract/CBESKFPLBVPYJKEBOMU5WY6HWUY4ZKCEF4Z4T3JG237KCNIHS4K7XSJJ) | `d5f06724…d972f3ef` (since 2026-12-22; rollback `b51d6617…`) |
| market | [`CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P`](https://stellar.expert/explorer/testnet/contract/CCQV33D35Z4OPKDW355AW2PHVJNWEXQJZ3EWNPXJBI2TK6QBOJRLRT2P) | `c5a9f0e9…feaf1daa` (since 2026-12-22; rollback `679a0a49…`) |
| option_token (code, deployed by the market per instrument) | — | `4848a91a…28ad6fb1` |

These IDs are also in `deployments/testnet.json`. The maker is `ombrelle-mm` (GBXDBMMA…7XGA); its quote-signing key is `ombrelle-mm-signer`.

## Tx hashes (testnet)
| What | Tx |
|---|---|
| mm USDC trustline / swap 7000 XLM → 16 054 USDC | [9c5ab300…](https://stellar.expert/explorer/testnet/tx/9c5ab300c19e2ff2292d6ed4e5cb3680edec5add8e69f48f25fcfbe5cbf30989) / [af8410e2…](https://stellar.expert/explorer/testnet/tx/af8410e217e939bb94c249363bd747bd424b0329db8750ea035565957d7e314a) |
| user1 USDC trustline / swap 3000 XLM → 6 879 USDC | [46734509…](https://stellar.expert/explorer/testnet/tx/46734509d8034fe19541a9e0444c3937774dcbd9522ddc3df7df33b91288b77a) / [5138479d…](https://stellar.expert/explorer/testnet/tx/5138479dc0b1428b15b96a119ec1315f28bca2f0b4ca38d9830aaecd185a5196) |
| maker vault deposit 10 000 USDC / 1 000 XLM | [2b639268…](https://stellar.expert/explorer/testnet/tx/2b6392681dd90fa91f091c8eadca89578787b2c9cd35acf3546ad09ed57ea557) / [3ac34f44…](https://stellar.expert/explorer/testnet/tx/3ac34f441233efe86f2ef44e0f95dd6396ef723296cd0c472ee4263b10031c34) |
| list XLM put 0.110, 2026-12-17 08:00 (series 1) | [fa666e52…](https://stellar.expert/explorer/testnet/tx/fa666e52c0518a24c8db1131bafec97cb523b096915255f6a9e7d2a30c1f447e) |
| list XLM calls 0.115 / 0.125 (series 2, 3) | [d1a849da…](https://stellar.expert/explorer/testnet/tx/d1a849da4f59487ce94343f01981e4ec5289cbeb661c2e6383014ba3c3cddafa) / [5ed603a4…](https://stellar.expert/explorer/testnet/tx/5ed603a42865a024c95d068e7fd5cc39d1a0b08a3b28010aa698de64e6f3cfdb) |
| **RFQ fill: user1 buys 1000 XLM put 0.110 for 2 USDC** (position 1) | [4196295c…](https://stellar.expert/explorer/testnet/tx/4196295cf3437c07194b4e70c371b75b066dd410636b5a3f8802d10e27954125) |
| **RFQ fill: user1 buys 1000 XLM call spread 0.115/0.125 for 3 USDC** (position 2, locks 10 USDC) | [077b14cf…](https://stellar.expert/explorer/testnet/tx/077b14cf5c81b15cd3837903bad3e05a0572d751b2f1e6b3fb092f0767cb4671) |
| **TEST MODE** list_test_series XLM put 0.1152, expiry 2026-12-16 22:20 UTC (series 4, `test: true`) | [08eaf30e…](https://stellar.expert/explorer/testnet/tx/08eaf30e1cd7d6921533209b17fa103abf2a5002f93ec3236d855e8749d52aa9) |
| TEST MODE fill: user1 buys 100 XLM put for 0.5 USDC (position 3) | [f1a71b2d…](https://stellar.expert/explorer/testnet/tx/f1a71b2d34152c46f44e5f3ac8935c151535769fd0be9f528e6c69997c80f14e) |
| record_fixing T−2 min / T+159 s (keeper) | [ccdc9554…](https://stellar.expert/explorer/testnet/tx/ccdc95541b98ad152edf13fb56379d96dfca99789fdcdd00da32ad12afa8b11a) / [05a53b1a…](https://stellar.expert/explorer/testnet/tx/05a53b1af58d620104a383c2849e0c9b66596ebf851417cc2a6746de80773176) |
| **settle_series**: 0.1129957 = median(Reflector TWAP 0.113033, Chainlink 0.112996, RedStone 0.112941), rule Median, nothing rejected | [01ffb57c…](https://stellar.expert/explorer/testnet/tx/01ffb57cc9a0e51fc974ca2d91d00081354fc1f27cfe5ad27515923c364168e2) |
| **claim** position 3: holder 0.22044 USDC = (0.1152 − 0.1129957) × 100, writer (maker vault) 11.29956 USDC | [622d8b51…](https://stellar.expert/explorer/testnet/tx/622d8b51c3ff43f56a579ac0b9a18f4f96b47365a2d2103057cbf4d00f3fe940) |

Positions 1 and 2 expired 2026-12-17 08:00 UTC and were settled and claimed by the keeper (see "Settlement 2026-12-17").

## External IDs we depend on (testnet)
- USDC (Circle) SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` (issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`)
- XLM native SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`
- Reflector CEX `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`
- RedStone multi-feed `CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3`
- Chainlink proxy `CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4` (XLM `017be2f55a000332…`, BTC `01a0b4d920000332…`)
- Pyth Pro verifier `CAYFT5JE3UQTKT4Q6ZOZK4FXVYVT6RE3MFC7STA4UB6WAEGBT65MRU52` (our token: BTC/ETH only, not XLM)
- Noether market `CBHHWFAYLB3SXJCE232DC6WNSK74IBEOROAGCI2AFBA2H5NQOH2KYKNN`, Noether test USDC `CA63EPM4EEXUVUANF6FQUJEJ37RWRYIXCARWFXYUMPP7RLZWFNLTVNR4`
- OZ spending-limit policy `CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5`; account WASM `c514d35e…b9e1`

## Divergences from the design
See `docs/architecture.md` → "Divergences from the design".

## Open points
- **Testnet rent: resolved for code/instances (2026-12-22).**
  - Funding comes from friendbot (approved).
  - The keeper extends code and instances in short steps.
  - Option tokens are live.
- Pyth XLM is not pursued (review note): XLM settles on the median of Reflector, Chainlink and RedStone.

## Next
1. ~~Front end~~: live on Vercel since 2026-12-22 (top of this file).
2. ~~Hosting on Aiven~~: done 2026-12-18 (see the top of this file).
3. ~~BTC settlement with `submit_pyth`~~: done live on 2026-12-17 (rule `pyth_preferred`).
4. Third-party makers: share `docs/MAKERS.md`; anyone can register with `join_as_maker`. No outside maker has joined yet.
5. Watch the daily settlements: `curl -s https://merry-measured-bulldog.eur-1.aiven.app/api/indexer/settlements`.
6. Optional: a passkey (WebAuthn verifier) owner for the demo account, created from the front with Smart Account Kit.
