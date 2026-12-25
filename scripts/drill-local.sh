#!/usr/bin/env bash
# Redeploy drill: the full "testnet was reset" procedure, end to end, on a
# private local network (stellar quickstart in Docker). Touches no public network.
#
#   scripts/drill-local.sh            # start quickstart, deploy, register makers, fund, list, fill, settle, redeem, option tokens,
#                                     # then upgrade both contracts in place to this source: an expiry stuck on the old guard
#                                     # settles late, open maker registration, a normal cycle again, guard rollback
#   KEEP=1 scripts/drill-local.sh     # leave the local network running afterwards
#   SETUP_ONLY=1 scripts/drill-local.sh  # steps 1-7 only, network left running (scripts/hosted-load.ts uses it)
#
# What differs from testnet, and why:
#  - Reflector, Chainlink, RedStone and Circle USDC don't exist on a fresh local
#    chain. The drill deploys contracts/local_oracles (a fixture that speaks the
#    three oracle interfaces, prices pushed by this script) and issues a local
#    USDC asset. Pyth is disabled (feed 0), like XLM on testnet.
#  - Everything else is the production path: scripts/deploy.sh, the same WASM,
#    the same identities, the market's TEST MODE series and scripts/test-series.mjs
#    (list → signed RFQ fill → record_fixing → settle_series → claim).
# Needs: docker (colima works), stellar CLI ≥ 30, jq, node.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export STELLAR_NETWORK=local
N=(--network local)
log() { printf '\033[1m[drill] %s\033[0m\n' "$*" >&2; }
now() { date +%s; }

if [ -z "${DOCKER_HOST:-}" ]; then
  DOCKER_HOST=$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null || true)
  export DOCKER_HOST
fi

cleanup() {
  [ -n "${PUSHER:-}" ] && kill "$PUSHER" 2>/dev/null || true
  if [ "${KEEP:-0}" != 1 ]; then log "stopping the local network"; stellar container stop local >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

T0=$(now)
log "1/14 local network (stellar/quickstart, standalone)"
stellar container stop local >/dev/null 2>&1 || true
stellar container start local >/dev/null
for i in $(seq 1 90); do
  curl -sf -X POST localhost:8000/rpc -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"healthy"' &&
    curl -sf "localhost:8000/friendbot?addr=GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7" >/dev/null 2>&1 && break
  sleep 5
done

log "2/14 identities (same keys as testnet, a different chain)"
for id in ombrelle-admin ombrelle-mm ombrelle-keeper ombrelle-user1; do stellar keys fund "$id" "${N[@]}" >/dev/null; done
ADMIN=$(stellar keys address ombrelle-admin)
MM=$(stellar keys address ombrelle-mm)
USER1=$(stellar keys address ombrelle-user1)

log "3/14 tokens: native SAC + a local USDC"
stellar contract asset deploy --asset native --source ombrelle-admin "${N[@]}" >/dev/null 2>&1 || true
XLM_SAC=$(stellar contract id asset --asset native "${N[@]}")
stellar contract asset deploy --asset "USDC:$ADMIN" --source ombrelle-admin "${N[@]}" >/dev/null 2>&1 || true
USDC_SAC=$(stellar contract id asset --asset "USDC:$ADMIN" "${N[@]}")
for id in ombrelle-mm ombrelle-user1; do
  stellar tx new change-trust --source "$id" --line "USDC:$ADMIN" "${N[@]}" >/dev/null
  stellar tx new payment --source ombrelle-admin --destination "$(stellar keys address $id)" --asset "USDC:$ADMIN" --amount 1000000000000 "${N[@]}" >/dev/null # 100 000 USDC
done

log "4/14 oracle fixture (contracts/local_oracles) + 35 min of price history"
(cd "$ROOT" && stellar contract build --package local-oracles >/dev/null 2>&1)
ORACLES=$(stellar contract deploy --wasm "$ROOT/target/wasm32v1-none/release/local_oracles.wasm" --source ombrelle-admin "${N[@]}" | tail -1)
CL_XLM=017be2f55a000332000000000000000000000000000000000000000000000000
CL_BTC=01a0b4d920000332000000000000000000000000000000000000000000000000
# the background pusher has its own account: sharing ombrelle-admin's sequence
# number with the drill's own admin calls made one of them time out (runs 4 and 6)
stellar keys address ombrelle-drill-pusher >/dev/null 2>&1 || stellar keys generate ombrelle-drill-pusher >/dev/null
stellar keys fund ombrelle-drill-pusher "${N[@]}" >/dev/null
push() { # push <ts>
  stellar contract invoke --id "$ORACLES" --source ombrelle-drill-pusher "${N[@]}" -- push --sym XLM --cl_feed $CL_XLM --rs_feed XLM --price_14 12000000000000 --ts "$1" >/dev/null
  stellar contract invoke --id "$ORACLES" --source ombrelle-drill-pusher "${N[@]}" -- push --sym BTC --cl_feed $CL_BTC --rs_feed BTC --price_14 9000000000000000000 --ts "$1" >/dev/null
}
for k in 7 6 5 4 3 2 1 0; do push $(($(now) - k * 300)); done
PUSH_LOG="${TMPDIR:-/tmp}/drill-pusher.log"; : > "$PUSH_LOG"
( while true; do sleep 60; push "$(now)" 2>"$PUSH_LOG.last" || { echo "push failed at $(date -u +%T)"; tail -4 "$PUSH_LOG.last"; } >> "$PUSH_LOG"; done ) &
PUSHER=$!

log "5/14 scripts/deploy.sh (the testnet procedure, local addresses), both contracts on the WASM running on testnet"
OLD_MARKET="${TMPDIR:-/tmp}/drill-market-testnet.wasm"
stellar contract fetch --wasm-hash "$(jq -r .market_wasm "$ROOT/deployments/testnet.json")" --network testnet -o "$OLD_MARKET"
OLD_GUARD="${TMPDIR:-/tmp}/drill-guard-testnet.wasm"
stellar contract fetch --wasm-hash "$(jq -r .oracle_guard_wasm "$ROOT/deployments/testnet.json")" --network testnet -o "$OLD_GUARD"
MARKET_WASM=$OLD_MARKET GUARD_WASM=$OLD_GUARD USDC_SAC=$USDC_SAC XLM_SAC=$XLM_SAC REFLECTOR_CEX=$ORACLES CHAINLINK=$ORACLES REDSTONE=$ORACLES PYTH=$ORACLES BTC_PYTH_FEED=0 \
  "$ROOT/scripts/deploy.sh" >/dev/null
D="$ROOT/deployments/local.json"
MARKET=$(jq -r .market "$D")
GUARD=$(jq -r .oracle_guard "$D")
inv() { stellar contract invoke --id "$2" --source "$1" "${N[@]}" -- "${@:3}"; }
log "   market $MARKET, oracle_guard $GUARD"
for m in $(jq -r '.makers[].address' "$ROOT/deployments/makers.json"); do
  log "   maker $m key: $(inv ombrelle-admin "$MARKET" maker_key --maker "$m" --send=no 2>/dev/null | tr -d '"' | cut -c1-16)…"
done
log "   guard spot XLM (14 dp): $(inv ombrelle-admin "$GUARD" spot --underlying 0 --send=no 2>/dev/null)"

log "6/14 fund the reference maker's vault (10 000 USDC)"
inv ombrelle-mm "$MARKET" maker_deposit --maker "$MM" --token "$USDC_SAC" --amount 100000000000 >/dev/null

log "7/14 list a grid series the way the keeper does (permissionless list_series)"
EXP=$(( ( $(now) / 86400 + 2 ) * 86400 + 28800 ))
GRID=$(inv ombrelle-keeper "$MARKET" list_series --underlying 0 --kind 1 --strike 1200000 --expiry "$EXP")
log "   grid series $GRID (XLM put 0.12, $(date -u -r "$EXP" +%FT%TZ))"

if [ "${SETUP_ONLY:-0}" = 1 ]; then KEEP=1; echo "$ORACLES" > "${TMPDIR:-/tmp}/drill-oracles"; log "network ready (SETUP_ONLY): stop it with 'stellar container stop local'"; exit 0; fi

log "8/14 TEST MODE cycle: list → RFQ fill → fixings → settle → redeem (scripts/test-series.mjs)"
node "$ROOT/scripts/test-series.mjs" XLM 6 2>&1 | sed 's/^/   /'

log "9/14 option tokens: buy → transfer → early exit both ways → redeem_pair → settle → redeem (scripts/token-series.mjs)"
stellar keys address ombrelle-user2 >/dev/null 2>&1 || stellar keys generate ombrelle-user2 >/dev/null
stellar keys fund ombrelle-user2 "${N[@]}" >/dev/null
stellar tx new change-trust --source ombrelle-user2 --line "USDC:$ADMIN" "${N[@]}" >/dev/null
node "$ROOT/scripts/token-series.mjs" 8 2>&1 | sed 's/^/   /'

log "10/14 contract lifetime: the keeper's ExtendFootprintTTL steps on every code + instance entry (scripts/lifetime.ts)"
KEEP_UNTIL=$(date -u -r $(( $(now) + 12 * 86400 )) +%FT%TZ)
LT=$(node "$ROOT/scripts/lifetime.ts" --apply --min-days 8 --keep-until "$KEEP_UNTIL" 2>"${TMPDIR:-/tmp}/drill-lifetime.err") || { echo "lifetime.ts failed:"; tail -20 "${TMPDIR:-/tmp}/drill-lifetime.err"; exit 1; }
echo "$LT" | jq -r '.targets[] | "   \(.label): \(.days_left) days left, last step \(.last_extension.tx // "-")"'
echo "$LT" | jq -e '[.targets[] | select(.last_extension.tx == null)] | length == 0' >/dev/null || { echo "an entry was not extended"; exit 1; }
echo "$LT" | jq -e '[.targets[] | select(.alert != null)] | length == 0' >/dev/null || { echo "lifetime alerts"; exit 1; }
echo "$LT" | jq -e '[.targets[] | select(.days_left < 8)] | length == 0' >/dev/null || { echo "an entry was left under 8 days"; exit 1; }

log "11/14 an expiry nobody recorded: stuck on the old guard (scripts/late-settlement-drill.mjs)"
late() { node "$ROOT/scripts/late-settlement-drill.mjs" "$1" 2>&1 | sed 's/^/   /'; }
EMPTY_ORACLE=$(stellar contract deploy --wasm "$ROOT/target/wasm32v1-none/release/local_oracles.wasm" --source ombrelle-admin "${N[@]}" | tail -1)
export EMPTY_ORACLE
late stuck

log "12/14 in-place upgrade of both contracts to this source: chain state before/after must match"
node "$ROOT/scripts/chain-state.ts" > "${TMPDIR:-/tmp}/drill-before.json"
USDC_SAC=$USDC_SAC XLM_SAC=$XLM_SAC REFLECTOR_CEX=$ORACLES CHAINLINK=$ORACLES REDSTONE=$ORACLES PYTH=$ORACLES BTC_PYTH_FEED=0 \
  "$ROOT/scripts/deploy.sh" >/dev/null
node "$ROOT/scripts/chain-state.ts" > "${TMPDIR:-/tmp}/drill-after.json"
diff "${TMPDIR:-/tmp}/drill-before.json" "${TMPDIR:-/tmp}/drill-after.json" >/dev/null || { echo "chain state changed across the upgrade"; diff "${TMPDIR:-/tmp}/drill-before.json" "${TMPDIR:-/tmp}/drill-after.json" | head -20; exit 1; }
log "   market WASM $(jq -r .market_wasm "$D"), state identical ($(wc -c < "${TMPDIR:-/tmp}/drill-after.json") bytes compared)"
log "   guard WASM $(jq -r .oracle_guard_wasm "$D"): the stuck expiry settles late and pays"
late settle

log "13/14 open maker registration: bond, join, its own quote filled, leave, withdraw (scripts/open-maker-drill.mjs)"
stellar keys address ombrelle-drill-maker >/dev/null 2>&1 || stellar keys generate ombrelle-drill-maker >/dev/null
stellar keys fund ombrelle-drill-maker "${N[@]}" >/dev/null
stellar tx new change-trust --source ombrelle-drill-maker --line "USDC:$ADMIN" "${N[@]}" >/dev/null
stellar tx new payment --source ombrelle-admin --destination "$(stellar keys address ombrelle-drill-maker)" --asset "USDC:$ADMIN" --amount 10000000000 "${N[@]}" >/dev/null
node "$ROOT/scripts/open-maker-drill.mjs" ombrelle-drill-maker 2>&1 | sed 's/^/   /'
[ "${PIPESTATUS[0]}" = 0 ] || exit 1

log "14/14 a normal cycle on the new guard, then roll the guard back to the testnet WASM"
node "$ROOT/scripts/test-series.mjs" XLM 6 2>&1 | sed 's/^/   /'
inv ombrelle-admin "$GUARD" upgrade --wasm_hash "$(jq -r .oracle_guard_wasm "$ROOT/deployments/testnet.json")" >/dev/null
late rolled-back

log "price pushes that failed: $(grep -c "^push failed" "$PUSH_LOG" || true) ($PUSH_LOG)"
log "drill passed in $(( $(now) - T0 )) s"
