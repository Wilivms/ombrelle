# Ombrelle HTTP APIs

These shapes are a contract with the front end: the front is built from them. A change here must be made in the code (`indexer/src/api.ts`, `agent/src/api.ts`) and in this file together.

## Conventions
- **JSON**. In production everything goes through the gateway (`/api/...`); the services' own ports are internal.
- **Amounts and prices are decimal strings**, never floats.
  - Amounts and strikes have 7 decimals, the on-chain precision (`"110.0000000"`).
  - Oracle prices have 14 decimals (`"0.11299568962037"`). The raw integer is also in `*_14` fields.
- **Assets** are `"XLM"` or `"BTC"`. **Tokens** are `"USDC"` or `"XLM"`. **Accounts** are `G...` / `C...` strkeys.
- **Times**: expiries are unix seconds plus `expiry_iso`. Ledger times are ISO strings (`listed_at`, `opened_at`, ...).
- **TEST MODE**: test-mode series, their positions and their settlements are excluded everywhere unless `?include_test=1`. Every series, position and settlement carries `test: boolean`. `/stats` never includes them.
- **Tx hashes** are hex. Explorer link: `https://stellar.expert/explorer/testnet/tx/<hash>`.

## Public gateway — `https://merry-measured-bulldog.eur-1.aiven.app`

The front end and Claude artifacts call **only the gateway** (`gateway/`, hosted on Aiven Runtime, docs/DEPLOY.md). It proxies the read APIs below and owns every write: the Channels API key, the fallback fee payer and the agent's internal token stay server-side, so no key ever reaches a browser.

| Route | What |
|---|---|
| `GET /api/status` | aggregated health of every service, last settlement (sources + median), next expiry, makers online, fund runway (below) |
| `GET /api/indexer/<health\|series\|expiries\|positions\|settlements\|stats\|makers\|custodians\|quoter\|tokens\|exits\|redemptions>[/…]` | the indexer API of this file, same query parameters |
| `GET /api/makers`, `GET /api/makers/:id/<health\|book\|model\|surface>` | maker registry + live health (the team's makers, then self-registered ones with `self_registered: true`), and the read endpoints of **the team's** makers (a self-registered maker's paths are never proxied: `404`) |
| `POST /api/rfq` | `{instrument, side, size, taker?}` (§ RFQ; under 10 XLM or 0.0001 BTC: **400** `size_too_small`): asks every team maker, up to 4 self-registered ones that run their own program and up to 4 hosted ones, verifies each signed quote against the maker's on-chain key, drops a self-registered maker's quote its vault can't back, returns `winner`, `quotes`, `dropped`, `why`. `400 bad_request` (wrong shape, more than 7 decimals, bad address) and `400 unknown_series` (not listed or expired) are answered by the gateway: no maker sees the request |
| `POST /api/fill/prepare` | `{taker, quote, signature}` → `{func, auth[], latest_ledger}`: a `fill_rfq` host function and the auth entries the taker must sign |
| `POST /api/relay` | `{func, auth[]}` signed by the user → submitted gasless through OpenZeppelin Channels (fallback: the gateway's fee payer). Only `market.fill_rfq/claim/claim_to`, the option-token redemptions, `maker_deposit/maker_withdraw/leave_as_maker`, `join_as_maker` **for makers we host only** (key and URL of rules registered for that account, else `403`) and smart-account rule management (`add/remove_context_rule`, `add/remove_policy`, `add/remove_signer`, `update_context_rule_*`) are relayed, plus the deployment of a passkey smart account (`createContractV2` of the Smart Account Kit WASM only) |
| `POST /api/tx/prepare` | classic wallets: `{source: G..., func}` (the `func` from `/api/fill/prepare`, or any relayable market call) → `{xdr, fee_stroops, network_passphrase}`: the full transaction, simulated and assembled, with the wallet as source and a fee of 0 |
| `POST /api/tx/submit` | classic wallets: `{xdr}` signed → `{kind, hash, status}`. Accepts exactly one operation: a relayable market call (same allow-list as `/api/relay`) or a trustline to Circle testnet USDC for the transaction's own source. Fee bumps and anything else: `403` |
| `POST /api/faucet` | `{address: G... or C...}` → 20 XLM + 100 test USDC (below) |
| `POST /api/faucet/trustline` | `{address: G...}` → `{xdr}`: the unsigned USDC `changeTrust` for the wallet to sign |
| `POST /api/agent/intent` | `{sentence}` → structured policy (LLM), priced at today's quotes |
| `/api/hosted/*` | a maker of the visitor's own, from one sentence ([below](#a-maker-of-your-own-apihosted)) |
| `GET /api/agent/policies[/:id[/decisions]]`, `POST /api/agent/policies/:id/<activate\|cancel>` | protection-agent policies. `cancel` is accepted only once the owner removed the policy's rule on-chain; `pause`/`resume` are not public (below) |

- **CORS**: `https://claude.ai`, `https://*.claude.ai`, `https://*.claudeusercontent.com`, `http(s)://localhost:*`, `127.0.0.1`, the front on Vercel (`https://ombrelle.vercel.app` and this project's previews), plus `ALLOWED_ORIGINS`. A `POST` from another origin gets `403`.
- **Rate limits** (meant per IP, but the hosting proxy hides the visitor's address: in practice shared by everyone behind the same one of its 3 front addresses; token buckets; `429` + `Retry-After`): reads 3,000/min, RFQ 90/min, writes 60/min, relay and tx submit 20/min (burst 60), agent intent 20/min, faucet 60/hour, hosted-maker calls 60/min, working-capital grants burst 10 then 1/min. Agent and hosted-maker sentences also share one cap for everyone: a burst of 300, then 1,000 a day.
- **Shared reads** (`/status`, `/makers`, surfaces, indexer `stats`, `series`, `expiries`, `settlements`) may be up to 4 s old. Anything about one account, position or token is read fresh.
- **Bodies** are capped at 32 KB (`413`). Errors are `{error, detail}`: `400 bad_request|quote_invalid|bad_func`, `403 not_allowed|origin`, `404`, `405`, `429 rate_limited`, `502 upstream_error`.
- Try it: `node scripts/gateway-smoke.ts --base https://merry-measured-bulldog.eur-1.aiven.app [--fill <cli identity>]`.

### Onboarding: two ways to trade

**A. Passkey smart account (Smart Account Kit), gasless.** The account is a `C...` contract; the user signs with a passkey; every write goes through `/api/relay` (OpenZeppelin Channels pays the fee). This is the only path for the protection agent: its limits are rules installed on the smart account (`docs/architecture.md`).
1. Create the smart account in the front (Smart Account Kit).
2. `POST /api/faucet {address: C...}` → XLM and USDC both arrive at once (SAC transfers, no trustline).
3. `POST /api/rfq` → `POST /api/fill/prepare {taker: C..., quote, signature}` → sign the returned auth entries with the passkey → `POST /api/relay {func, auth}`.

**B. Classic wallet (Varial, the former Freighter, xBull, Albedo, Lobstr through Stellar Wallets Kit), from a `G...` account.** Every wallet can sign a transaction envelope, not every wallet can sign Soroban auth entries, so the gateway hands the wallet a full transaction with the wallet as source and a fee of 0. When it comes back signed, the gateway wraps it in a fee-bump and pays (up to 4000 XLM: a fill cost 0.4 XLM on 2026-12-18 and 270-620 XLM on 12-22, when testnet rent spiked).
1. `POST /api/faucet {address: G...}` → creates the account with 20 XLM. The response has `usdc.tx: null` and `usdc.trustline.xdr`.
2. `kit.signTransaction(trustline.xdr)` → `POST /api/tx/submit {xdr}` (kind `usdc_trustline`).
3. `POST /api/faucet {address}` again → 100 USDC (`complete: true`).
4. `POST /api/rfq {..., taker: G...}` → `POST /api/fill/prepare {taker, quote, signature}` → take its `func` → `POST /api/tx/prepare {source: G..., func}` → `kit.signTransaction(xdr)` → `POST /api/tx/submit {xdr}` (kind `market_call`). `claim` and `claim_to` work the same way.

Run both steps end to end with a throwaway key: `node scripts/wallet-smoke.ts --base <gateway>` (verified live on 2026-12-18: fill `a25443f0c2b3b3e2ffa653d9065d1076c0405bfffdae379e6110a3873ba00030`, Mistral won the RFQ against the reference and Sirocco).

### `POST /api/faucet`
`{address}`: a `G...` account (created if it doesn't exist) or a `C...` smart account. Muxed `M...` addresses are refused (`400 bad_address`).
```json
{ "address": "G...", "started_at": "2026-12-18T15:03:00.000Z", "complete": false,
  "xlm":  { "amount": 20,  "tx": "c262..." },
  "usdc": { "amount": 100, "tx": null, "trustline": { "needed": true, "xdr": "AAAA...", "next": "sign this changeTrust ..., then call POST /api/faucet again" } },
  "next_claim_at": "2026-12-19T15:03:00.000Z" }
```
- One grant per address per 24 h. A grant whose USDC part is pending can be completed within those 24 h (call again after the trustline). After that: `429 {error: "already_claimed", next_claim_at}`.
- Global cap: `FAUCET_DAILY_CAP` grants per UTC day (default 200): `429 {error: "daily_cap", retry_at}`. 60 calls per hour per front address.
- Paid from the faucet treasury (`deployments/testnet-accounts.json` → `faucet_treasury`). Its XLM and USDC are rows of the runway in `/api/status` (kind `faucet_treasury`); XLM is refilled by friendbot and USDC by a swap XLM → USDC on the testnet DEX, both by the gateway, so the faucet needs no manual refill.

### A maker of your own: `/api/hosted`
A visitor's account becomes a market maker: **their vault, their rules, our program** (DECISIONS E24). Always show the label `owner's rules and funds, hosted by Ombrelle`. `owner` is a `C…` (passkey) or `G…` account.

The page, step by step:

| Step | Call | Show |
|---|---|---|
| 1. Sentence | `POST /intent {sentence, owner?}` | `summary` (written by code), the rules, `preview`. One LLM call, 5–10 s |
| 1b. Edit by hand | `POST /preview {rules, working_capital_usdc}` | the same `preview`, no LLM |
| 2. Confirm | `POST /makers {owner, rules}` → `{version, quote_key, rfq_url, …}` | nothing is in force yet |
| 3. Funds | `POST /api/faucet`, then `POST /grant {owner}` → `{usdc: 200, tx}` | 300 USDC: 100 bond + 200 working capital |
| 4. Deposit | `POST /prepare {owner, action: "deposit", amount: "300"}` | bond + working capital, in one deposit |
| 5. Join | `POST /prepare {owner, action: "join", version}` | **before signing: the maximum loss and `hosted_key_note`** |
| 6. Follow | `GET /makers/:owner`, every 5–10 s | state, vault, samples, last answers |
| Change or pause | steps 1, 2, 5 again (`sentence: "pause it"`, or `rules.paused: true`) | no second bond |
| Leave | `POST /prepare {owner, action: "leave"}`, then `{action: "withdraw", amount: "all"}` | the bond returns to the vault, then everything to the account |

- **`prepare`** answers `{action, fn, func, auth[], latest_ledger}`: the same shape as `/api/fill/prepare`. A passkey account signs `auth` and sends `{func, auth}` to `/api/relay`; a classic wallet sends `func` to `/api/tx/prepare`. Errors: `409 bond_missing` (join with under 100 USDC in the vault), `409 vault_empty`, `404 unknown_version`, `400` on a bad amount (USDC, 7 decimals at most, no exponent).
- **`intent`** answers one of:
  - `decision: "rules"` with `message`, `summary`, `rules`, `working_capital_usdc`, `bond_usdc`, `preview`. With `owner`, its current rules are sent to the model, so "bigger margin" keeps the rest;
  - `"clarify"` or `"refuse"` with `message`;
  - `"invalid"` with `problems[]`: the sentence asked for something out of range.
- **`rules`** (whole numbers; anything else is `422 bad_rules` with reasons):

  | Field | Values | Meaning |
  |---|---|---|
  | `assets` | `XLM`, `BTC` | |
  | `instruments` | `Put`, `PutSpread`, `CallSpread`, `CoveredCall` | the vault holds USDC only: covered calls can be bought, not written |
  | `sides` | `sell`, `buy` | the maker's side |
  | `vol_markup_pct` | −30 to 200 | volatility over the reference model when selling, under it when buying |
  | `half_spread_pct` | 1 to 50 | margin on the price |
  | `max_quote_usdc` | 1 to 100,000 | locked or paid by one quote |
  | `max_in_use_usdc` | 1 to 1,000,000 | locked by all its open options |
  | `max_tenor_days` | 1 to 70 | longest option |
  | `paused` | boolean | |
- **`preview`**: `samples[]` (`asset`, `instrument`, `side`, `legs`, `strikes`, `expiry`, `your_price`, `reference_price`, `model_value`, `vs_reference_pct`, on options listed now), `warnings[]` (`{code, detail}`: `loses_on_average`, `below_reference`, `nothing_listed`, `quote_over_capital`), `max_loss_usdc`, `max_loss_note`, `hosted_key_note`. **Show the warnings next to the signature.**
- **`GET /makers/:owner`**: `state` is `none`, `not_joined`, `starting` (signed, in force within about 15 s), `live`, `paused` or `elsewhere` (the account joined with a program that isn't ours). Also `in_force` and `versions[]`, `vault_usdc`, `in_use_usdc`, `bond_usdc`, `balance_usdc`, `max_loss_usdc`, `samples[]` (today's prices), `recent_quotes[]` (its last 20 answers: price or `refused` with the reason; lost at a restart) and `last_24h {asked, quoted, won}`.
- **`POST /quote {owner, instrument, side, size}`** asks this maker alone and returns its signed quote, or `422` with the reason. An RFQ asks at most 4 hosted makers, picked at random among 20, so this is how an owner sees it price at any time. `409 not_live` before it is in force.
- **`POST /grant`**: 200 USDC, once per account ever, and never when it would leave the faucet under 10,000 USDC. A day's grants spend at most half of what the treasury holds above that, and are never more than 75 (DECISIONS E26). `409 no_rules` before step 2; `429 already_granted`, `daily_cap` or `treasury_low`.
- Try it: `node scripts/hosted-maker-check.ts`.

### `GET /api/status`
Cached 15 s.
```json
{ "ok": true, "checks": { "indexer": true, "maker_online": true, "live_series": true, "fee_payer": true }, "services_ok": true,
  "time": "2026-12-18T10:35:00.000Z", "market": "C...",
  "services": { "gateway": {"ok": true}, "indexer": {"ok": true, "latest_ledger": 6313052, "last_ingest": 1797588917, "latency_ms": 12},
                "keeper": {"ok": true, "last_tick_age_s": 14}, "agent": {"ok": true, "active_policies": 4, "last_cycle": "..."} },
  "makers_online": "3/3",
  "open_makers": { "listed": 1, "online": 1 },
  "hosted_makers": { "listed": 0, "online": 0 },
  "makers": [ {"id": "reference", "name": "Ombrelle Reference", "address": "G...", "enabled": true, "online": true, "degraded": true, "latency_ms": 90, "error": null, "self_registered": false},
              {"id": "open-gcqzxm4ab", "name": "abc.trycloudflare.com (self-registered)", "address": "G...", "enabled": true, "online": true, "degraded": null, "latency_ms": null,
               "error": null, "self_registered": true, "hosted": false, "ours": false, "label": null, "rfq_url": "https://abc.trycloudflare.com", "last_ok_at": "...", "failures": 0, "cooling_down_until": null} ],
  "last_settlement": { "asset": "XLM", "expiry": 1797580800, "price": "0.11730903000000", "rule": "median", "used": [ {"source": "reflector_cex", "price": "...", "ts": 1797580800} ], "rejected": [], "tx_hash": "..." },
  "next_expiry": { "asset": "XLM", "expiry": 1797667200, "expiry_iso": "2026-12-19T08:00:00.000Z", "series": 16 },
  "runway": { "computed_at": "...", "target": "2027-02-28T23:59:59Z", "days_to_target": 44.6, "ok": true, "manual_refills": [], "unknown": [],
              "rows": [ { "id": "admin", "kind": "fee_payer", "account": "G...", "asset": "XLM", "balance": 31100.97, "burn_per_day": 83.3,
                          "basis": "fees it paid over 72 h (250 XLM; 11 one-off transactions over 1000 XLM (78166 XLM) not counted)",
                          "days": 373, "lasts_until": "2028-01-...", "reaches_target": true, "action": null, "state": "ok" } ],
              "top_ups": [ { "at": "2026-12-23T10:05:00.000Z", "id": "gateway", "ok": true, "tx": "421dc0cc...", "xlm": 10000 } ] } }
```
- `lifetime` (keeper, DECISIONS E12): every code and instance entry the product calls, with:
  - `days_left`;
  - `next_step_days` and `next_step_cost_xlm` (simulated now);
  - `rent_per_day_xlm`, and `alert` when a step was refused.
  The top level adds `keeper_balance_xlm`, `rent_per_day_xlm`, `runway_days` and `to_keep_until_xlm` (XLM still needed to keep everything to `keep_until`). `keeper_balance_xlm` is `0` only when Horizon says the account doesn't exist (404) and `null` when Horizon can't tell (then `runway_days` is `null` too); an unknown balance never holds back a due step and never triggers a top-up. The keeper extends an entry under 4 days by 3 days with `ExtendFootprintTTL`, and fee-bumps steps over 429.5 XLM.
  ```json
  "lifetime": { "checked_at": "...", "keep_until": "2027-02-05T00:00:00.000Z", "keeper_balance_xlm": 38327.44, "rent_per_day_xlm": 5125.18,
                "runway_days": 7.5, "to_keep_until_xlm": 127409.34,
                "contracts": [ { "label": "market code", "id": "c5a9f0e9…", "days_left": 13, "next_step_days": 3, "next_step_cost_xlm": 6028.21,
                                 "rent_per_day_xlm": 2009.4, "done": false, "last_extension_tx": "956c3662…", "alert": null } ] }
  ```
- `ok` answers one question: **can someone trade right now?** It is true when every trading check passes:
  - `checks.indexer`: the indexer answers (the site reads series and positions from it);
  - `checks.maker_online`: at least one of the team's makers answered;
  - `checks.live_series`: at least one expiry is listed (`"unknown"` when the indexer can't be read);
  - `checks.fee_payer`: the gateway's fee payer holds ≥ 100 XLM to sponsor fees (`"unknown"` if the runway can't be read yet; unknown does not block `ok`, `false` does).
- `services_ok` is true when indexer, keeper and agent all answer. The keeper and agent don't block trading, so they don't make `ok` false.
- `runway` is reported apart and never makes `ok` false.
- Data that couldn't be read is the string `"unknown"`, never an empty list or `null`: `last_settlement` and `next_expiry` are an object, `null` (there is none) or `"unknown"`.
- `makers_online` counts the team's makers only. Self-registered makers (`join_as_maker`, DECISIONS E18) are in `makers` with `self_registered: true` and counted in `open_makers`. Those whose program we host have `hosted: true` and `label: "owner's rules and funds, hosted by Ombrelle"`; they are counted in `hosted_makers`, never in `open_makers`. `ours: true` marks accounts we run or used for tests; our hosted test accounts are in no count. None of them makes `ok` false. Their `online` means: not cooling down, and either answered an RFQ within the last 15 min or answers `{"ok": true}` on `GET {rfq_url}/health` now. That call goes through the same guarded fetch as quotes (public addresses only, size and time limits), at most once a minute per maker. `last_ok_at` is the last RFQ answered, `null` if none yet.
- `runway.faucet_treasury`: `{usdc, alert_under_usdc: 10000, alert, checked_at}`, read every 10 minutes (`null` until the first read). `alert` is `null`, or one sentence saying what to do when the treasury holds less than 10,000 USDC; the same line is in the gateway's log as an `alert`. If a read fails, the last one stays, with its date.
- Runway rows cover the fee payers (keeper, gateway, agent, hedge, admin), each maker vault (USDC, XLM, self-registered makers of ours included), the agent's smart accounts (weekly premium caps of active policies), the Noether hedge collateral and the faucet treasury (XLM and USDC, refilled automatically). `days: null` = no burn.
  - Fee payers short of the target or under 1000 XLM are topped up by friendbot daily. Each attempt is recorded in `top_ups` (time, tx or error).
  - `state`: `ok` (reaches the target), `auto` (short, refilled automatically), `short` (needs a human: also listed in `manual_refills`; an automatic top-up that failed lands here), `unknown` (couldn't be read: `balance` and `reaches_target` are `null`, `basis` starts with `unknown:`, also listed in `unknown`).
  - `runway.ok`: `true` (nothing needs a human), `false` (something is `short`), `null` (something is `unknown`).
  - A fee payer's burn is the fees it paid over 72 h / 3, **without single transactions over 1,000 XLM** (contract uploads, upgrades, manual code extensions: one-offs, listed in `basis`). The keeper keeps them, because its large fees are its planned rent steps.
  - Same table from the CLI: `node scripts/runway.ts`.

The sections below describe each service's own API (local ports in development).

## Indexer — `http://localhost:8782` (env `INDEXER_PORT`)

The indexer ingests `market` + `oracle_guard` events into its own database, so history outlives the RPC's 7-day event retention.

### `GET /health`
```json
{ "ok": true, "market": "C...", "oracle_guard": "C...", "started_at": "2026-12-17T00:06:07.095Z",
  "last_ingest": 1797466029, "latest_ledger": 6288474, "events_applied": 16, "errors": 0, "last_error": "" }
```
`ok` is false if nothing was ingested in the last 120 s.

### `GET /series`
Query parameters (all optional):
- `asset=XLM|BTC`
- `expiry=<unix>`
- `kind=call|put`
- `status=live|expired`
- `include_test=1`
- `limit` (default 200, max 1000)

Results are ordered by expiry, asset, kind, then strike.
```json
{ "series": [ {
  "id": 1, "asset": "XLM", "kind": "put", "strike": "0.1100000",
  "expiry": 1797494400, "expiry_iso": "2026-12-17T08:00:00.000Z",
  "test": false, "listed_at": "2026-12-16T22:11:39.000Z", "tx_hash": "fa66..." } ] }
```
### `GET /series/:id`
Returns one series object, or 404.

### `GET /expiries`
Upcoming expiries that have listed series (test excluded unless `include_test=1`).
```json
{ "expiries": [ { "asset": "XLM", "expiry": 1797494400, "expiry_iso": "2026-12-17T08:00:00.000Z", "series": 14 } ] }
```

### `GET /positions`
Query parameters (all optional):
- `account=G...` matches holder or writer.
- `status=open|claimed|tokenized`. `tokenized` positions are held as LONG/SHORT option tokens (`/tokens`) and are redeemed instead of claimed.
- `asset`
- `include_test=1`
- `limit`

Results are newest first.
```json
{ "positions": [ {
  "id": "2",
  "instrument": "CallSpread",
  "legs": [ { "id": 2, "asset": "XLM", "kind": "call", "strike": "0.1150000", "expiry": 1797494400, "...": "series object" },
            { "id": 3, "...": "series object" } ],
  "asset": "XLM", "expiry": 1797494400, "expiry_iso": "2026-12-17T08:00:00.000Z",
  "size": "1000.0000000",
  "premium": "3.0000000", "premium_token": "USDC",
  "holder": "G...", "writer": "G...", "maker": "G...", "taker": "G...",
  "taker_side": "buy",
  "collateral": "10.0000000", "collateral_token": "USDC",
  "status": "open",
  "holder_payout": null, "writer_payout": null, "payout_token": "USDC",
  "opened_at": "2026-12-16T22:12:09.000Z", "open_tx": "077b...",
  "claimed_at": null, "claim_tx": null,
  "payout_to": null, "muxed_id": null, "muxed_payouts": [],
  "test": false } ] }
```
Field notes:
- `instrument`:
  - `Put`: one leg.
  - `CoveredCall`: one call leg. Collateral and payout are in XLM.
  - `CallSpread`: legs `[K1, K2]`, long K1 call and short K2 call.
  - `PutSpread`: legs `[K1, K2]`, long K2 put and short K1 put.
- `size` is in units of the underlying.
- `holder` has the option and `writer` posted the collateral. `taker_side` is from the user's (taker's) point of view.
- After `claim`: `holder_payout + writer_payout = collateral`, in `payout_token`.
- `payout_to` / `muxed_id` are set when the position was claimed with `claim_to` (CAP-84). `payout_to` is the address the owner's payout was sent to: `W…` (contract + id), `M…` (account + id), or the plain owner address. `muxed_id` is the client id as a decimal string (u64, so not a JSON number), or `null`. `muxed_payouts` lists each such payout (`position, owner, payout_to, muxed_id, amount, token, paid_at, tx_hash`). With a plain `claim`, they are `null` / `[]`.

### `GET /positions/:id`
Returns one position object, or 404.

### `GET /settlements`
Query parameters: `asset`, `limit`, `include_test=1`. Results are newest expiry first. Test-mode expiries are excluded before `limit` is applied, so `?limit=1` is the latest real settlement even when newer test ones exist.
```json
{ "settlements": [ {
  "asset": "XLM", "expiry": 1797459600, "expiry_iso": "2026-12-16T22:20:00.000Z",
  "price": "0.11299568962037", "price_14": "11299568962037",
  "rule": "median",
  "late": false, "price_from": null, "price_from_iso": null,
  "used": [ { "source": "reflector_cex", "price": "0.11303257062488", "price_14": "11303257062488", "ts": 1797459600 },
            { "source": "chainlink", "...": "..." }, { "source": "redstone", "...": "..." } ],
  "rejected": [],
  "settled_at": "2026-12-16T22:22:49.000Z", "tx_hash": "01ff...", "market_tx": "01ff...",
  "test": true } ] }
```
Field notes:
- `rule` is one of `pyth_preferred`, `median`, `outlier_dropped`, `extended_window` or `degraded`.
- `late` is `true` when the late rule settled the expiry, at least 48 hours after it (guard event `settled_late`, DECISIONS E23). `rule` is then `degraded` too, so **read `late` first** to tell it from the normal 24-hour fallback.
- `price_from` (unix seconds, with `price_from_iso`) is the expiry whose data gave the late price: the settlement's own `expiry`, or a later day's when there was no data for it. `null` when `late` is `false`.
- `source` is one of `reflector_cex`, `chainlink`, `redstone` or `pyth_pro`.
- The Reflector `ts` is the TWAP's end time. For the push feeds, `ts` is the feed's own timestamp.
- `rejected` lists values that were valid but discarded: an outlier, or a Pyth value that no other source corroborated.

### `GET /settlements/:asset/:expiry`
Returns the settlement (or `null` if not settled yet) plus every fixing recorded on chain for that expiry: the audit trail.
```json
{ "settlement": { "...": "as above" },
  "fixings": [ { "source": "chainlink", "price": "0.11299568962037", "price_14": "11299568962037", "ts": 1797457979,
                 "recorded_at": "2026-12-16T22:18:02.000Z", "tx_hash": "ccdc..." } ],
  "payouts": [ { "position": "21", "owner": "CCV2...", "payout_to": "WCV2...", "muxed_id": "1", "amount": "0.2290000",
                 "token": "USDC", "paid_at": "...", "tx_hash": "..." } ] }
```
`payouts` lists the `claim_to` payouts of positions on that expiry. Returns 404 if there is neither a settlement nor any fixing.

### `GET /custodians/:address/payouts[?include_test=1]`
Every `claim_to` payout received by `:address` (a custodial contract or account), grouped by client id. Test mode is excluded unless `include_test=1`.
```json
{ "custodian": "CCV2...",
  "clients": [ { "muxed_id": "1", "payout_to": "WCV2...AAAAE", "payouts": 1, "positions": ["21"], "totals": { "USDC": "0.2290000" } },
               { "muxed_id": null, "payout_to": "CCV2...", "payouts": 1, "positions": ["30"], "totals": { "USDC": "1.0000000" } } ],
  "totals": { "USDC": "1.2290000" },
  "payouts": [ { "position": "21", "owner": "CCV2...", "payout_to": "WCV2...", "muxed_id": "1", "amount": "0.2290000",
                 "token": "USDC", "paid_at": "...", "tx_hash": "...", "test": true } ],
  "excludes_test_mode": false }
```
Clients are sorted by id; `muxed_id: null` (claimed to the plain address) comes last. The source is the market's `muxed_payout` event. The USDC transfer event in the same transaction carries the same id as `to_muxed_id`.

### `GET /stats`
For the public dashboard. Test mode is always excluded.
```json
{ "open_interest": { "XLM": "2000.0000000", "BTC": "0.0000000" },
  "open_positions": 2,
  "locked_collateral": { "USDC": "120.0000000" },
  "fills": 2, "fills_by": { "agent_demo": 2, "others": 0 }, "premium_volume_usdc": "5.0000000", "traders": 1,
  "self_registered_makers": { "makers": 1, "fills": 1, "fills_by": { "agent_demo": 0, "others": 1 }, "premium_volume_usdc": "0.5000000", "traders": 1 },
  "hosted_makers": { "makers": 0, "fills": 0, "fills_by": { "agent_demo": 0, "others": 0 }, "premium_volume_usdc": "0.0000000", "traders": 0 },
  "settled_expiries": 0, "live_series": 76, "excludes_test_mode": true }
```
`open_interest` is the sum of open position sizes per underlying. A spread counts once at its size.
`fills`, `premium_volume_usdc` and `traders` count fills with **our** makers only. Fills with self-registered makers (anyone who joined with `join_as_maker` and isn't in `deployments/makers.json`) are counted apart in `self_registered_makers`, so self-trading can't inflate the headline. Makers whose program we host (DECISIONS E24) are in `hosted_makers`, in neither of the others; our own hosted test accounts are in no count of makers, fills, volume or traders. Neither are the fills of the buyers in `test_takers` ([`testnet-accounts.json`](../deployments/testnet-accounts.json)), our own checks of the live service: that is every buyer up to position 99 except the agent's demo account. From position 100 on, a buyer counts unless it is listed there.

`fills_by` splits the `fills` next to it, and always adds up to it: `agent_demo` is the agent's demo account (`agent_accounts` in the same file), which visitors can use from the site, and `others` is every other buyer. It is also inside `self_registered_makers` and `hosted_makers`, for their own fills.

`open_interest`, `open_positions` and `locked_collateral` include everyone, our checks too, because the contract really holds that money; self-registered makers can hold at most half of each series' cap.

### `GET /quoter/inventory`
Query parameters: `maker=G...` (default: the deployment's maker) and `include_test=1`.
```json
{ "maker": "G...",
  "vault": [ { "token": "USDC", "balance": "9885.2795600", "updated_at": "..." }, { "token": "XLM", "balance": "1000.0000000", "updated_at": "..." } ],
  "locked_as_writer": [ { "token": "USDC", "amount": "120.0000000" } ],
  "net": [ { "series": { "id": 1, "asset": "XLM", "kind": "put", "strike": "0.1100000", "...": "series object" }, "net_size": "-1000.0000000" } ] }
```
`net_size` is the maker's net option exposure per series: positive means long, negative means short. Each spread is split into its two legs.

### `GET /makers` and `GET /makers/:id`
Every maker, from the off-chain registry ([`deployments/makers.json`](../deployments/makers.json)) joined with the on-chain registry (`maker` events). `:id` is a maker id or address. Fills and volume exclude test mode.
```json
{ "makers": [ {
  "id": "mistral", "name": "Mistral", "operator": "Ombrelle team (demo maker)", "address": "GCXNG...",
  "rfq_url": "http://localhost:8785", "enabled": true,
  "strategy": { "summary": "...", "spread_mult": { "XLM": 0.6, "BTC": 0.6 }, "cap_mult": { "XLM": 0.25, "BTC": 0.25 }, "hedge": false },
  "on_chain": { "registered": true, "active": true, "pubkey": "34097d35...", "updated_at": "..." },
  "verified": true,
  "vault": [ { "token": "USDC", "balance": "14945.2670874", "updated_at": "..." }, { "token": "XLM", "balance": "500.0000000", "updated_at": "..." } ],
  "locked_as_writer": [ { "token": "USDC", "amount": "55.0000000" } ],
  "fills": 1, "open_positions": 1, "premium_volume_usdc": "0.2670874", "last_fill_at": "...", "test_fills_excluded": 0 } ],
  "excludes_test_mode": true }
```
`verified` means the contract holds an active quote key for the maker **and** either the maker is in the config or it registered itself and is still active. A maker registered on-chain by the admin but missing from the config is listed with `id: null`. The RFQ aggregator reads the key with a live `maker_key` call, not from this endpoint.

**Self-registered makers** (`join_as_maker`, DECISIONS E18) come from the `maker_joined` and `maker_left` events. Each one adds these fields to the entry above:
```json
{ "id": "open-gcqzxm4ab", "name": "abc.trycloudflare.com (self-registered)", "operator": "self-registered (join_as_maker)",
  "rfq_url": "https://abc.trycloudflare.com", "enabled": true, "strategy": null,
  "self_registered": true, "banned": false, "joined_at": "2026-12-22T...", "verified": true }
```
- `id` is `open-` + the first 5 and last 4 characters of the address, lower case. `name` is the URL's host. `hosted: true` means we run the program: `name` is then `Hosted maker CABCD…WXYZ` and `operator` is `owner's rules and funds, hosted by Ombrelle`. Nothing a maker writes besides its URL is shown.
- `rfq_url` is `null` once the maker has left or been removed. `banned: true` means the admin removed it.
- `GET /makers?open=1` is the gateway's discovery list: active self-registered makers only, as `{ "makers": [ { "id", "name", "address", "pubkey", "rfq_url", "joined_at", "updated_at", "vault_usdc", "vault_xlm" } ] }`, largest `vault_usdc` first. The vault amounts come from `maker_funds` events and only order the gateway's on-chain reads: it re-reads the vault, key and URL from the contract before using a maker.

## Makers (quoter): `http://localhost:8783`, `:8785`, `:8786`
Each maker is one process of the same server (`quoter/`, Python 3.12, FastAPI), selected by `MAKER_ID` from `deployments/makers.json`. The port comes from the entry's `rfq_url` (or `QUOTER_PORT`). The HTTP contract every maker implements, ours or not, is in [MAKERS.md](MAKERS.md#3-rfq-http-contract). Below, `8783` is the reference maker. Quotes are signed by the maker's quote key and are valid for **30 s**. CORS is `*`.

Unlike the indexer, prices from the quoter are **USD per 1 unit of underlying**, as decimal strings. `premium` is the total, in USDC. The quote object inside a response uses the on-chain shape: 7-dp integer strings, the same as `quoteToJson` in `shared/src/quote.ts`.

### `POST /rfq`
Request:
```json
{ "instrument": { "type": "Put", "legs": [25] }, "side": "buy", "size": "500", "taker": "G... | C... | null" }
```
- `type` is one of `Put`, `CoveredCall`, `CallSpread` or `PutSpread`.
- `legs` are series ids. Spreads take `[K1, K2]` with K1 < K2.
- `side` is the **taker's** side:
  - `buy` or `sell` opens or adds.
  - On instruments with option tokens, `sell_long` sells LONG back to the maker (early exit) and `buy_back` buys SHORT back (collateral returned).
  - The quote's numeric `side` is 0, 1, 2 or 3 in that order.
- `size` is in underlying units, within the market's `[min_size, max_size_per_fill]`.
- `taker` is optional. When set, only that address can fill the quote.

200:
```json
{ "quote": { "maker": "G...", "instrument": { "type": "Put", "legs": [25] }, "side": 0, "size": "5000000000",
             "premium": "5245525", "validUntil": 1797467714, "nonce": "1797467684633901", "taker": null,
             "underlying": 0, "expiry": 1797580800 },
  "signature": "<64-byte ed25519 hex>", "digest": "<32-byte hex>", "market": "C...", "valid_for_s": 30,
  "premium": "0.5245525", "unit_price": "0.0010491",
  "pricing": { "mid": "0.0009806", "bid": "0.0009122", "ask": "0.0010491", "half_spread": "0.0000685", "skew": "0.0000000",
               "spot": "0.1130108", "vols": [0.8111], "t_years": 0.003587,
               "greeks": { "delta": -0.280891, "gamma": 61.4, "vega": 0.0022819, "theta": -0.2579897 } },
  "degraded": false }
```
- To fill, pass `quote` + `signature` to `fill_rfq(taker, quote, signature)`. `shared/src/rfq.ts` has `requestQuote`, `verifyQuote` and `fillInvocation`.
- `greeks` are the holder's, per unit. `vols` has one value per vanilla leg.
- `degraded: true` means no hedge venue answered. Spreads are then ×2 and caps ×0.5.

422 (rejected, no quote):
```json
{ "detail": { "error": "series_cap", "detail": "series 19: maker net would be 100000 (cap 20000)" } }
```
`error` is one of:
- `bad_request`, `invalid_instrument`, `unknown_series`, `size_out_of_range`
- `test_series`: TEST MODE series are never quoted.
- `too_close_to_expiry`: less than 10 min left.
- `series_cap`, `expiry_cap`
- `maker_collateral`, `maker_premium`: the maker's vault can't fund the trade.
- `no_bid`, `premium_too_small`, `model_unavailable`

### `GET /surface?asset=XLM|BTC[&expiry=<unix>]`
Indicative (unsigned) prices for every live listed series: puts, and calls as covered calls (XLM only).
```json
{ "asset": "XLM", "spot": "0.1130108", "asof": 1797467700, "indicative": true,
  "series": [ { "series": 25, "kind": "put", "strike": "0.1100000", "expiry": 1797580800,
                "vol": 0.8111, "delta": -0.2809, "bid": "0.0009122", "mid": "0.0009807", "ask": "0.0010492",
                "bid_size": "21000.0000000", "ask_size": "19000.0000000" } ] }
```
`ask_size` and `bid_size` are what this maker can still sell and buy of the option, under its caps and its vault. `"0.0000000"` means an RFQ would get no quote from it.
`bid` is `null` when the model's bid is not positive.

### `GET /book`
The maker's inventory and risk: vault, net size per series, option delta, hedge delta and the last hedge decision per asset.
```json
{ "maker": "G...", "degraded": false, "degraded_reason": "",
  "vault": { "USDC": "9832.2795600", "XLM": "1000.0000000" },
  "positions": [ { "series": 25, "net_size": "-1000.0000000" } ],
  "assets": { "XLM": { "spot": "0.1130108", "option_delta": 269.08, "hedge_delta": -269.08, "net_delta": 0.0,
                       "hedge": { "book_delta": 269.08, "target": -269.08, "current": -269.08, "actions": [], "degraded": false,
                                  "reason": "within band", "venues": { "noether": { "available": true, "reason": "", "free_collateral": 845.2, "fee_bps": 10.0 } } } } } }
```

### `GET /model`
Current model parameters:
- XLM: GARCH ω/α/β, long-run vol, next-day vol, Reflector 24 h realised vol, vol risk premium, floor, smile η/ρ, data source.
- BTC: one SVI slice per Deribit expiry (a, b, ρ, m, s, ATM vol).

### `GET /health`
```json
{ "ok": true, "maker": "G...", "market": "C...", "signer": "G...", "models": { "xlm_asof": 1797467880.3, "btc_asof": 1797467880.3 },
  "book_age_s": 7.2, "degraded": false, "degraded_reason": "", "errors": {} }
```

## Agent: `http://localhost:8784` (env `AGENT_PORT`)
The protection agent (`agent/`) has two parts:
- **Intent:** Claude (`claude-opus-5-5`, structured outputs) turns one sentence into a **draft** policy. Code then validates the draft and compares it with the smart account's on-chain limits.
- **Executor:** every 5 min it runs the active policies: RFQ, best quote, fill through the smart account under rules A/B/C, gasless via Channels.

The LLM never enforces anything. Hard limits live in the account's policy contracts.

Numbers in policy objects are decimal strings (sizes, budgets) or fractions of spot (`*_pct`).

### `POST /intent`
```json
{ "sentence": "protect half my XLM until March", "account": "C... (optional, default: the demo smart account)" }
```
The demo account has standing rules: A (market), B (USDC transfer to the market), C (XLM transfer to the market). For any other account the draft comes back with `coverage_problems`, `agent_signer` and `rule_name`. The owner then signs the rules (one `add_context_rule` per contract, the market rule named `rule_name`) and passes their ids to `activate`.

The response depends on `decision`:
- **`policy`**: a draft was stored.
  ```json
  { "decision": "policy", "message": "I'll buy puts protecting half your XLM (1,250 XLM) ... until 2027-03-01.", "model": "claude-opus-5-5",
    "policy": { "id": "uuid", "account": "C...", "status": "draft", "sentence": "...", "message": "...", "model": "claude-opus-5-5",
                "strategy": "protective_put", "asset": "XLM", "size": "1250.0000000", "put_strike_pct": 0.9, "call_strike_pct": null,
                "start": 1797468400, "end": 1803945599, "end_iso": "2027-03-01T23:59:59.000Z", "max_premium_per_week": "1.4200000",
                "rules": { "market": 1, "usdc": 2, "xlm": 3 }, "created_at": "...", "activated_at": null, "last_run_at": null },
    "draft": { "strategy": "protective_put", "asset": "XLM", "size_mode": "fraction", "size_value": 0.5, "put_strike_pct": null,
               "call_strike_pct": null, "end_date": "2027-03-01", "max_premium_per_week_usdc": null },
    "required_limits": { "trades": ["buy_put"], "asset": "XLM", "maxExpiry": 1803945599, "premiumPerWeek": 1.42 },
    "installed_limits": { "allowedTrades": 9, "assets": [ { "asset": "XLM", "maxSizePerFill": 2000, "maxSizePerPeriod": 5000 } ],
                          "maxPremiumPerFill": 20, "maxPremiumPerPeriod": 50, "periodLedgers": 120960, "maxExpiry": 1800058762 },
    "coverage_problems": [],
    "pricing": { "quoted_at": "...", "budget_per_week_usdc": "1.4200000", "budget_source": "default", "covers": false,
                 "weekly_cost_usdc": "2.1984811", "weekly_income_usdc": null, "first_purchase_usdc": "1.9578864",
                 "legs": [ { "side": "buy", "type": "Put", "size": "1250.0000000", "series": 44, "expiry_iso": "...", "maker": "Mistral",
                             "premium_usdc": "1.9578864", "per_week_usdc": "2.1984811" } ] } }
  ```
  - `message` is the model's sentence, corrected if it claimed there was no budget, followed by facts from code: the weekly budget (and that it is the default, 1 % of the protected value, when the user gave none) and whether today's prices fit in it. For example: "… Budget: 1.42 USDC a week, the default (1 % of the protected value); give me a number to change it. At today's prices the protection costs about 2.20 USDC a week (first purchase 1.96 USDC): the budget does not cover it, so the agent would buy nothing until prices fall or you raise the budget."
  - `pricing` prices the legs the executor would trade now (same planner, every maker quoted). `covers`: `true` the budget covers the first purchase and the weekly cost, `false` it doesn't, `null` no price right now. `weekly_income_usdc` is what a covered call would earn (collar, covered calls).
  - `draft` is the model's raw output.
  - `policy` is what the code validated and resolved, e.g. a fraction of holdings turned into a size.
  - `coverage_problems` is non-empty when the on-chain rule does not allow the policy. The owner must first install or extend the rules (a passkey signature in the front).
- **Fixed floor (puts, since 2026-12-23, DECISIONS E19).** A `protective_put` or the put leg of a `collar` is one put bought once: strike fixed when drafted, never rolled to a lower strike. Since 2026-12-24 (DECISIONS E21) it expires at **08:00 UTC on the end date**, for any date up to the last listable one; after that, on the last listed expiry. The premium is paid once, so the budget is a **total**. A `policy` answer for such a draft adds:
  ```json
  { "protection": { "floor_usd": "0.1000000", "floor_pct_of_spot": "87.6", "size": "1250.0000000", "protected_value_usd": "125.00",
                    "holds_until": 1803571200, "holds_until_iso": "2027-02-26T08:00:00.000Z", "series": 512,
                    "total_cost_usdc": "7.1234567", "budget_total_usdc": "14.2000000",
                    "uncovered": { "from_iso": "2027-02-26T08:00:00.000Z", "to_iso": "2027-03-01T23:59:59.000Z", "days": "3.7",
                                   "rule": "not_covered", "tail_until_iso": null, "last_listable_iso": "2027-02-26T23:59:59.000Z" } },
    "budget_enforcement": "total",
    "required_limits": { "trades": ["buy_put"], "asset": "XLM", "maxExpiry": 1803945599, "premiumPerWeek": 14.2,
      "budget": { "kind": "total", "total_usdc": 14.2, "per_week_usdc": null },
      "market_limits": { "allowed_trades": 1, "assets": [ { "asset": "XLM", "max_size_per_fill": 1250, "max_size_per_period": 2500 } ],
                         "max_premium_per_fill": 14.2, "max_premium_per_period": 14.2, "period_ledgers": 1218470, "max_expiry": 1804031999 },
      "usdc_transfer": { "to": "market", "max_per_transfer": 14.2, "max_per_period": 14.2, "period_ledgers": 1218470 },
      "xlm_transfer": null } }
  ```
  - `protection` (null for covered calls; null too when nothing is listed at or below the level before `end`): the floor in USD per unit (`floor_usd`, the put strike), the date it holds until (`holds_until`, an 08:00 UTC expiry), and the total cost at today's prices (`total_cost_usdc`, `null` if no maker quoted). `pricing.total_cost_usdc`, `pricing.budget_total_usdc` and `pricing.floor` carry the same.
  - **`listing`** (top level, since 2026-12-24): what was done to have the option for the end date. For an end after the last listable day, it is the option of that last day, at the exact strike (`uncovered` gives the days after it). `null` for covered calls.
    ```json
    { "listing": { "status": "listed", "expiry": 1800432000, "expiry_iso": "2027-01-20T08:00:00.000Z", "strike_usd": "0.1000000",
                   "series": 546, "tx": "0bae323c...", "reason": null } }
    ```
    - `status`: `listed` (the agent just listed it, `tx`), `reused` (it was already there), or `fallback` (a cap was reached or the listing failed: `reason` says which, `series` is `null`, and the floor uses the closest listed expiry as before 2026-12-24). The message says it too.
    - The strike is the highest one on the on-chain tick (XLM 0.005, BTC 500) at or below the level.
    - Caps: at most one new option per answer; 10 a day per connected account (visitors who have not connected are not held to it), 150 a day in all, 300 live, none when 900 series are live.
  - `uncovered` is **`null` when the floor lasts to 08:00 UTC on the end date**: the hours from 08:00 to midnight are not a gap. Otherwise, the days between `holds_until` and `end`: the end is after the last listable expiry, or `listing.status` is `fallback`. `rule: "tail_put"`: once the put expires, the agent buys further puts **at the same strike** to the last expiry listed by then (up to `tail_until_iso`) while the remaining total budget covers them. `rule: "not_covered"`: no later expiry can be listed (nothing is listed that would settle after the services' end, `last_listable_iso`), so those days have no floor. The message says which.
  - `required_limits.market_limits` / `usdc_transfer` / `xlm_transfer` are the exact rules to install (numbers in units, USDC; `period_ledgers` at 5 s). For a fixed floor the window covers the whole policy, so `max_premium_per_period` is the total budget, enforced on-chain; for covered calls it stays a 7-day window. `budget_enforcement` (when the account already has rules): `total` if the installed window covers the policy, `weekly` if it is a 7-day window (the agent still never spends more than the total).
  - **Kept for clients that have not switched:** `policy.max_premium_per_week` and `pricing.budget_per_week_usdc` equal the total for a fixed floor (so a 7-day rule built from them has a per-fill cap the single put fits in); `pricing.weekly_cost_usdc` and `first_purchase_usdc` are still filled. `required_limits.trades/asset/maxExpiry/premiumPerWeek` are unchanged.
  - `pricing.budget_source` can also be `stated_weekly`: the user gave a weekly figure for puts, counted for every week of the policy. The draft has a new field `max_total_premium_usdc` (a total the user stated, else null).
  - **Default budget (no budget in the sentence, fixed floor; 2026-12-23).** The total is set from today's price: the best quote for the floor put, plus an estimate of the tail put when `uncovered.rule` is `tail_put` (the quote × √(tail days ÷ floor days)), plus 25 % for price moves before the fill, rounded up to the cent and capped at the account's USDC. So `covers` is `true` whenever a maker quotes and the account can pay. `pricing.default_budget` says how: `{ "rule": "live_quote" | "one_percent_week", "quote_usdc", "tail_estimate_usdc", "margin_pct": 25, "wanted_usdc", "balance_usdc", "capped_by_balance" }`. `one_percent_week` (the old rule, 1 % of the protected value a week) only when no maker quoted. `capped_by_balance: true` means the account holds less than `wanted_usdc`; the message says so, and `covers` is `false` when even the quote is more than the balance. `budget_source` stays `"default"`; `default_budget` is `null` for a stated budget, which is never changed. `required_limits` carries the same total.
  - Policy objects add `mode` (`fixed`, `rolling` for policies that were already running, `covered_call`), `budget_kind` (`total` | `weekly`), `max_premium_total`, `floor_usd`, `floor_value_usd`, `floor_until`, `floor_until_iso`. `floor_until` is the planned expiry in a draft, then the latest floor put the policy holds (strike at or above the floor), updated each cycle; null only between a refloor and the next cycle, or before anything is bought on a migrated policy.
- **`clarify`**: the model needs more information. `message` is the question to show.
  ```json
  { "decision": "clarify", "message": "How much of your 2000 XLM would you like to protect, and until when?", "model": "claude-opus-5-5" }
  ```
- **`refuse`**: out of scope (leverage, other assets, transfers...). `message` explains why.
- **`invalid`**: the model produced a policy, but validation failed.
  ```json
  { "decision": "invalid", "message": "...", "problems": ["covered calls need the XLM in the account (2500 XLM held)"], "draft": { "...": "..." } }
  ```

Policy rules:
- `strategy` is one of `protective_put`, `covered_call_weekly` or `collar`.
- Covered calls and collars are XLM only.
- The executor never picks an expiry past min(`end`, on-chain `max_expiry`, the last listable expiry: nothing that settles after the services' end, 2 days before `/api/status` `runway.target`).
- Policies that were running as rolling puts before 2026-12-23 keep rolling (`mode: "rolling"`), on the rules their owners signed; the demo account's were moved to fixed floors (decision `migrated`).

### `POST /policies/:id/activate`
- Through the gateway, a body without `rules` gets **403** `rules_required`: only the operator starts the demo account's policies.
- Moves a `draft` policy to `active`, runs it at once and returns the policy object. Any other status: **409**.
- Body for a draft on a passkey account: `{ "rules": { "market": 4, "usdc": 5 } }`, the ids of the rules the owner just signed. **409** `rule_not_for_this_policy` if the market rule's name is not this policy's `rule_name`, so nobody can activate a policy on someone else's account.
- **409** `{ "error": "onchain_limits_missing", "problems": [...], "required_limits": {...} }` if the account's rule A does not cover the policy.

### `POST /policies/:id/cancel`
Policy ids are public, so a cancel proves nothing by itself: it is accepted only once the policy's market rule is gone from the account on-chain. The owner removes it first (`remove_context_rule`, a passkey signature through `/api/relay`), then calls cancel. Open positions are not closed: they settle at their expiry.
- `200`: the policy, `status: "cancelled"` (again: same answer).
- **409** `rule_still_installed`: the rule is still on the account. The agent re-reads it for up to 20 s first, to allow for RPC lag.
- **409** `nothing_to_cancel`: a draft (no rule on the account, it never trades).
- **503** `chain_unreadable`: the account's rules couldn't be read; never taken as "removed".
- The executor also cancels a policy by itself when its rule has disappeared (decision `cancelled`).

### `POST /policies/:id/pause`, `POST /policies/:id/resume` (operator only)
Not relayed by the gateway: the agent accepts them with the internal token only. `pause` stops an `active` policy; `resume` restarts a `paused` one if the on-chain rule still covers it.

### `POST /policies/:id/refloor`, `/budget`, `/message` (operator only, fixed floors and repairs)
Not relayed by the gateway either (404 there); each returns the policy object and logs a `migrated` decision.
- `refloor {reason}`: an active fixed floor chooses its expiry again, strike kept; fills before now no longer count as the floor. Never on a policy that holds its floor put (it would buy a second one).
- `budget {total_usdc, reason}`: sets a fixed floor's off-chain total, never below what it has paid (`400 bad_total`). The on-chain rule still caps what the account can pay.
- `message {reason}` (2026-12-24): rebuilds `message` from what the policy is now: the floor, the put held (its strike when the floor's strike isn't listed on that expiry), the date it holds until, the budget paid and left, and the days with no floor, with the reason (the last listed expiry, the next 08:00 expiry being after the end date, or the account's on-chain limits). Rolling policies and covered calls get a plain description with their weekly budget. `sentence` is never changed. Nothing is logged when the message is already current. Used once for policies whose message predates the fixed floor ("rolled daily", "no premium cap").

### `POST /policies/:id/run`
Runs one executor cycle now, for an `active` policy. Returns `{ "decisions": [Decision...] }`.

### `GET /policies[?account=C...]`
Returns `{ "policies": [policy object...] }`, newest first.

### `GET /policies/:id`
Returns the policy object plus `decisions` (the last 20).

### `GET /policies/:id/decisions[?limit=200]`
Returns the decision log, newest first. Every executor step is logged with its reason:
```json
{ "decisions": [ {
  "ts": 1797468416, "policy": "uuid", "kind": "fill",
  "reason": "protect 250 of 250 unprotected XLM (target 1500) below 90 % of spot 0.1182; best of 5 series: lowest premium per day (0.0154 USDC/day, 0.0153885 USDC to 2026-12-18T08:00:00.000Z); maker: Mistral won: lowest premium 0.0154 USDC of 3 valid quote(s) vs Ombrelle Reference 0.0213, Sirocco 0.0361",
  "leg": { "side": "buy", "type": "Put", "size": 250 },
  "chosen": { "series": 23, "expiry": 1797580800, "strike": 0.1, "premium": 0.0153885, "nonce": "...",
              "maker": "Mistral", "maker_address": "GCXNG...", "why_maker": "Mistral won: lowest premium 0.0154 USDC of 3 valid quote(s) vs ..." },
  "alternatives": [ { "series": 37, "expiry": 1797667200, "strike": 0.1, "premium": 0.03, "maker": "Mistral",
                      "quotes": [ { "maker": "Mistral", "premium": 0.03 }, { "maker": "Ombrelle Reference", "premium": 0.04 } ],
                      "dropped": [ { "maker": "Sirocco", "kind": "timeout", "reason": "no answer within 1500 ms" } ] },
                    { "series": 16, "expiry": 1797580800, "strike": 0.1, "premium": null, "error": "series_cap",
                      "quotes": [], "dropped": [ { "maker": "Mistral", "kind": "rejected", "reason": "series_cap: ..." } ] } ],
  "tx": "9e5bb65a...", "via": "channels", "status": "confirmed" } ] }
```
Every candidate series is quoted by every maker through the shared aggregator ([MAKERS.md](MAKERS.md#3-rfq-http-contract)). The agent picks the series (premium per day, within budget), and the aggregator picks the maker for that series (best price).
`kind` is one of:
- `fill`
- `skip`: nothing to do, with the reason.
- `no_quote`: every quote was refused or over budget.
- `rejected`: the smart-account policy refused the fill on-chain.
- `refused_price`: a covered call was not sold because every bid was under 70 % of the reference model's value (mid × size, from the reference maker's `/surface`), or the model value couldn't be read. The reason lists each series, bid, maker and model value.
- `error`
- `floor`: a fixed floor's strike was chosen (a policy migrated from rolling picks it at its first cycle); it never changes after.
- `migrated`: a rolling put policy was moved to a fixed floor (the demo account), with its total budget.
- `activated`, `paused`, `cancelled`, `ended`

### `POST /guards` { account, rule }
Start watching a loan ([loan-guard.md](loan-guard.md)). `account` is the borrower's smart account, `rule` the id of the `loan_guard` rule its owner signed. Everything else is read from the chain, so anyone may call it: 409 `not_a_guard` (with `detail`) unless the rule is on the account, names this agent, and describes a put, a pool and a market that are ours. Called again for a known guard, the agent looks at the loan at once. Returns the guard. Through the gateway: `POST /api/agent/guards`.

### `GET /guards[?account=C...]`
`{ guards: [{ id, account, rule, status: "active" | "ended" | "cancelled", series, strike, expiry, health, price, owed, liquidation_price, held, sold, earned, repaid, saying, checked_at, events: [{ at, kind, text, tx?, usdc?, size?, health?, price? }] }] }`, newest first, 50 at most. `kind`: `started`, `sold`, `repaid`, `refused` (no maker, or a bid too low), `error` (tried again a minute later), `ended`, `cancelled`. Through the gateway: `GET /api/agent/guards`.

### `GET /health`
```json
{ "ok": true, "started_at": "...", "last_cycle": "...", "active_policies": 2, "default_account": "C...",
  "on_demand": { "today": 4, "live": 4, "clients": 2, "busiest_client": 3, "limits": { "perDay": 60, "perClientDay": 10, "live": 300, "liveTotal": 900, "queue": 1 } } }
```
`on_demand` (DECISIONS E21): options listed for a user's end date in the last 24 h and still live, how many accounts asked and the most by one of them, and the caps.
