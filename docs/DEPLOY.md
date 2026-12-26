# Deploying Ombrelle

The back end runs on **Aiven Runtime** (project `ombrelle`, `google-europe-west1`) since **2026-12-18 10:28 UTC**. Each service is its own Runtime application, built from this repo's `containers/*.Containerfile`, with state in **Aiven for PostgreSQL** (`ombrelle-pg`, hobbyist).

## URLs

| App | Public URL | Plan | What |
|---|---|---|---|
| **gateway** | **https://merry-measured-bulldog.eur-1.aiven.app** | startup-10-256 | the only URL the front end needs (`/api/*`, docs/api.md) |
| indexer | https://epic-great-mackerel.eur-1.aiven.app | startup-10-256 | chain events → Postgres, read API |
| mm-reference | https://guided-unified-pigeon.eur-1.aiven.app | startup-20-512 | reference maker (GARCH/SVI), hedges on Noether |
| mm-mistral | https://briefly-hot-seahorse.eur-1.aiven.app | startup-20-512 | maker, tight spreads |
| mm-sirocco | https://ultimately-capital-pig.eur-1.aiven.app | startup-20-512 | maker, wide spreads |
| mm-hosted | https://huge-meet-dinosaur.eur-1.aiven.app | startup-20-512 | visitors' makers: their rules and funds, our program (E24). After `create`, run `env mm-hosted` (its own URL), then `env indexer gateway` |
| keeper | https://daily-touched-akita.eur-1.aiven.app | startup-10-256 | fixings, settlement, auto-listing, TTLs (`/health` only) |
| agent | https://saving-novel-grubworm.eur-1.aiven.app | startup-10-256 | protection agent (writes only accept the gateway's internal token) |

Every app listens on 8080 behind Aiven's TLS on 443. Health: `GET /health` on each, or `GET /api/status` on the gateway for everything at once.

## What runs where

| | Aiven | This Mac |
|---|---|---|
| keeper, agent | ✅ (single instance, Postgres lease) | pm2 `stopped`: kept for rollback, **never start while Aiven's run** |
| makers (reference, mistral, sirocco) | ✅ (reference hedges: `REFERENCE_HEDGE=1`) | pm2 `stopped` |
| indexer | ✅ | pm2 `online` (read-only, local comparison; harmless) |
| gateway | ✅ | — |
| Postgres | `ombrelle-pg` | `ombrelle-pg` docker container on :55432 (tests only) |

## Operating: `scripts/aiven.ts`

It reads `AIVEN_TOKEN`, `AIVEN_PROJECT`, `AIVEN_ORG_ID` from `.env` and never prints them. Secret env values come from the stellar CLI keystore or `.env`, are sent as Aiven variables of kind **secret** in request bodies, and are never printed or baked into an image. `INTERNAL_TOKEN` and the switches live in `.env.aiven` (git-ignored).

```bash
node scripts/aiven.ts status                       # state, plan, pinned commit, URL, env keys (secrets as •••)
node scripts/aiven.ts deploy HEAD all              # pin every app to the pushed HEAD commit
node scripts/aiven.ts deploy <40-char sha> gateway # one app, one commit
node scripts/aiven.ts env gateway                  # rewrite one app's env (e.g. after a URL change)
node scripts/aiven.ts power off keeper agent       # stop (rollback)
avn service logs ombrelle-keeper -n 100            # logs (avn reads AIVEN_AUTH_TOKEN)
```

### Deploy a commit (no deploy-on-push)
1. Push to `origin main` with all tests green (`npm test`, `cd quoter && uv run pytest`, `cargo test`).
2. `node scripts/aiven.ts deploy HEAD <apps|all>`. The apps are pinned to that sha. A later push changes nothing until you deploy it.
   If Aiven answers `403 Operation would exceed service node quota`, use `node scripts/aiven.ts roll HEAD <apps>`: a deploy needs one spare node, and `roll` borrows the example maker's. `roll` goes to the next app once the new program answers (`started_at` in `/health`), healthy and with no error.
3. Wait for `status` RUNNING, then `node scripts/gateway-smoke.ts --base https://merry-measured-bulldog.eur-1.aiven.app`.

Keeper and agent restart with the new code. While the new container starts, the old one keeps its lease, and the new one waits for it (`lease_acquired` in the logs). So there are never two.

### Roll back
- **A bad commit**: `node scripts/aiven.ts deploy <previous sha> <apps>`. The sha of each deploy is in `status` and `git log`.
- **Aiven itself failing**: move keeper and agent back to the Mac, in this order:
  1. `node scripts/aiven.ts power off keeper agent mm-reference`, and wait until `status` shows them POWEROFF.
  2. `DATABASE_URL=<aiven pg> node scripts/migrate-to-postgres.ts --reverse --only keeper,agent,quoter` copies the keeper state, the agent's policies and decisions, and the Noether hedge ids back to the Mac's files (each old file kept as `.bak`). Tested on 2026-12-18.
  3. `pm2 start keeper agent quoter quoter-mistral quoter-sirocco`.
  4. `caffeinate -s` only works on AC power: the Mac must stay plugged in and awake (overnight on 12-17, on battery, it slept and settled 38 min late).

### Create from scratch (new project, or after deleting the apps)
1. `avn service create ombrelle-pg -t pg --plan hobbyist --cloud google-europe-west1`
2. `node scripts/aiven.ts create indexer mm-reference mm-mistral mm-sirocco gateway`. The apps with `pg: true` get `DATABASE_URL` through an `application_service_credential` integration.
3. When they are RUNNING: `node scripts/aiven.ts env gateway` (it needs the makers' URLs).
4. Cutover of the transaction-sending singletons:
   1. `pm2 stop keeper agent quoter` on the Mac.
   2. `DATABASE_URL=… node scripts/migrate-to-postgres.ts --only keeper,agent,quoter`. For an Aiven PG you need the `avnadmin` password: reset it to a value you hold with `PUT /project/ombrelle/service/ombrelle-pg/user/avnadmin {"operation":"reset-credentials","new_password":…}`, because the API redacts it.
   3. Set `REFERENCE_HEDGE=1` in `.env.aiven`.
   4. `node scripts/aiven.ts create keeper agent && node scripts/aiven.ts env mm-reference gateway`.
5. Check `GET /api/status` → `ok: true`.

The indexer needs no migration: on an empty database it rebuilds from chain events (`scripts/indexer-rebuild.ts` proves it gives the same tables). That works only while the market's first events are inside the RPC's ~7-day retention. After that, copy the history with `migrate-to-postgres.ts --only indexer` from a synced SQLite or Postgres.

## Local: `compose.yaml`
```bash
docker-compose up -d                                   # postgres, indexer, 3 makers, gateway on :18782/:1878x/:18790
docker-compose --profile singletons up -d keeper agent # ⚠ only if no other keeper/agent runs anywhere
```
Secrets come from your shell environment (the names are in the header of `compose.yaml`). The reference maker only hedges with `HEDGE_ENABLED=1`.

## Testnet reset: redeploy, and the drill that proves it works
After a testnet reset, the procedure is:
1. Re-fund the identities: `stellar keys fund <id> --network testnet` for admin, mm, keeper, agent, gateway, hedge, makers and user1.
2. Run `scripts/deploy.sh`. It sees the contracts are gone, deploys them again, and re-applies the config and the maker registrations.
3. Do the vault deposits (docs/MAKERS.md §4).
4. Run `node scripts/aiven.ts deploy HEAD all`, so the services read the new `deployments/testnet.json`.

The indexer then starts a new schema for the new market on its own.

`scripts/drill-local.sh` runs that procedure end to end on a private quickstart network (`stellar container start local`), without touching testnet:
local network → identities → native SAC + a local USDC → oracle fixture (`contracts/local_oracles`: Reflector/Chainlink/RedStone interfaces, prices pushed by the script, deployed only on local) → `scripts/deploy.sh` → maker vault deposit → permissionless `list_series` → TEST MODE cycle `scripts/test-series.mjs` (list, signed RFQ fill, `record_fixing`, `settle_series`, `claim`).

Last run, **2026-12-18**: passed in 982 s. All 4 makers were registered. Settlement used the 3-source median at 0.12 (`rule` 1). The claim paid (holder, writer) = (0.24, 12) USDC. `KEEP=1` leaves the network up for inspection.

## Cost
7 apps (4 × startup-10-256 at $0.010/h, 3 × startup-20-512 at $0.016/h) + PG hobbyist $0.026/h = **$0.114/h ≈ $82/month**, billed to the "Aiven for Startups Program" billing group.
