#!/usr/bin/env bash
# Deploy (or redeploy after a testnet reset) the Ombrelle contracts.
#
# Idempotent: contract IDs are kept in deployments/<network>.json. A contract
# that still exists on chain is reused; if its WASM changed it is upgraded in
# place; if it is gone (testnet reset) it is deployed again. Configuration
# calls (set_asset, set_params, register_maker) are re-applied every run.
#
#   scripts/deploy.sh            # testnet
#   OPTION_TOKENS=0 scripts/deploy.sh   # deploy/upgrade without enabling option tokens
#   STELLAR_NETWORK=local USDC_SAC=… XLM_SAC=… REFLECTOR_CEX=… CHAINLINK=… REDSTONE=… PYTH=… BTC_PYTH_FEED=0 \
#     scripts/deploy.sh          # a local quickstart network (scripts/drill-local.sh sets all of these)
#
# Needs: stellar CLI >= 30, jq, funded identities ombrelle-admin and
# ombrelle-mm (after a reset: `stellar keys fund <identity> --network testnet`).
set -euo pipefail

NETWORK="${STELLAR_NETWORK:-testnet}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/deployments/$NETWORK.json"
WASM_DIR="$ROOT/target/wasm32v1-none/release"
ADMIN=ombrelle-admin
MM=ombrelle-mm
SIGNER=ombrelle-mm-signer

# --- external testnet contracts (see docs/research.md) ----------------------
# (testnet values; every one can be overridden from the environment for a local network)
USDC_SAC=${USDC_SAC:-CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA}   # Circle USDC
XLM_SAC=${XLM_SAC:-CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC}    # native
REFLECTOR_CEX=${REFLECTOR_CEX:-CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63}
CHAINLINK=${CHAINLINK:-CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4}
REDSTONE=${REDSTONE:-CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3}
PYTH=${PYTH:-CAYFT5JE3UQTKT4Q6ZOZK4FXVYVT6RE3MFC7STA4UB6WAEGBT65MRU52}
BTC_PYTH_FEED=${BTC_PYTH_FEED:-1}
if [ "$NETWORK" != testnet ] && [ "$USDC_SAC" = CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA ]; then
  echo "network $NETWORK: set USDC_SAC, XLM_SAC and the oracle addresses (see scripts/drill-local.sh)"; exit 1
fi
CL_XLM=017be2f55a000332000000000000000000000000000000000000000000000000
CL_BTC=01a0b4d920000332000000000000000000000000000000000000000000000000

log() { printf '\033[1m==> %s\033[0m\n' "$*" >&2; }
inv() { stellar contract invoke --network "$NETWORK" --source "$1" --id "$2" -- "${@:3}"; }
state() { [ -f "$OUT" ] && jq -r ".$1 // empty" "$OUT" || true; }
save() {
  mkdir -p "$(dirname "$OUT")"
  [ -f "$OUT" ] || echo '{}' >"$OUT"
  local tmp; tmp="$(mktemp)"
  jq --arg k "$1" --arg v "$2" '.[$k] = $v' "$OUT" >"$tmp" && mv "$tmp" "$OUT"
}
alive() { [ -n "$1" ] && inv "$ADMIN" "$1" admin >/dev/null 2>&1; }

for id in "$ADMIN" "$MM"; do
  stellar keys address "$id" >/dev/null || { echo "missing identity $id (stellar keys generate <id> --network testnet --fund)"; exit 1; }
done
stellar keys address "$SIGNER" >/dev/null 2>&1 || { log "creating quote-signing key $SIGNER"; stellar keys generate "$SIGNER" --network "$NETWORK" >/dev/null; }
ADMIN_ADDR=$(stellar keys address "$ADMIN")
MM_ADDR=$(stellar keys address "$MM")
SIGNER_HEX=$(node "$ROOT/scripts/lib/pubkey-hex.mjs" "$(stellar keys address "$SIGNER")")

log "building"
(cd "$ROOT" && stellar contract build >/dev/null 2>&1)

# deploy_or_upgrade <name> <wasm> <constructor args...>
deploy_or_upgrade() {
  local name=$1 wasm=$2; shift 2
  local hash id
  hash=$(stellar contract upload --network "$NETWORK" --source "$ADMIN" --wasm "$wasm" 2>/dev/null | tail -1)
  id=$(state "$name")
  if alive "$id"; then
    if [ "$(state "${name}_wasm")" != "$hash" ]; then
      log "$name: upgrading $id to $hash"
      inv "$ADMIN" "$id" upgrade --wasm_hash "$hash" >/dev/null
    else
      log "$name: up to date ($id)"
    fi
  else
    log "$name: deploying"
    id=$(stellar contract deploy --network "$NETWORK" --source "$ADMIN" --wasm-hash "$hash" -- "$@" | tail -1)
    log "$name: $id"
  fi
  save "$name" "$id"
  save "${name}_wasm" "$hash"
  echo "$id"
}

GUARD_CONFIG=$(jq -cn --arg r "$REFLECTOR_CEX" --arg c "$CHAINLINK" --arg s "$REDSTONE" --arg p "$PYTH" '{
  reflector:$r, chainlink:$c, redstone:$s, pyth:$p,
  window_secs:1800, extend_secs:7200, degraded_after_secs:86400, max_dev_bps:150,
  pyth_tolerance_secs:60, finalize_delay_secs:120, spot_max_age_secs:900, min_twap_buckets:4}')
GUARD=$(deploy_or_upgrade oracle_guard "${GUARD_WASM:-$WASM_DIR/oracle_guard.wasm}" --admin "$ADMIN_ADDR" --config "$GUARD_CONFIG")

log "oracle_guard: assets"
# Pyth Pro: BTC is feed 1. XLM (feed 23) is not entitled on our access token, so 0 = disabled.
inv "$ADMIN" "$GUARD" set_asset --underlying 0 --asset "$(jq -cn --arg c "$CL_XLM" \
  '{reflector_symbol:"XLM", chainlink_feed:$c, redstone_feed:"XLM", pyth_feed:0, max_age_secs:28800}')" >/dev/null
inv "$ADMIN" "$GUARD" set_asset --underlying 1 --asset "$(jq -cn --arg c "$CL_BTC" \
  '{reflector_symbol:"BTC", chainlink_feed:$c, redstone_feed:"BTC", pyth_feed:'"$BTC_PYTH_FEED"', max_age_secs:28800}')" >/dev/null

MARKET_CONFIG=$(jq -cn --arg u "$USDC_SAC" --arg x "$XLM_SAC" --arg g "$GUARD" '{
  usdc:$u, xlm:$x, oracle_guard:$g, max_quote_ttl_secs:600, min_time_to_expiry_secs:3600,
  max_horizon_secs:3024000, expiry_time_of_day_secs:28800, fill_cutoff_secs:60}')
# MARKET_WASM, GUARD_WASM: deploy another build (the drill starts from the WASM running on testnet, then upgrades in place)
MARKET=$(deploy_or_upgrade market "${MARKET_WASM:-$WASM_DIR/market.wasm}" --admin "$ADMIN_ADDR" --config "$MARKET_CONFIG")
# keep the oracle address current if oracle_guard was redeployed
inv "$ADMIN" "$MARKET" set_config --config "$MARKET_CONFIG" >/dev/null

log "market: params"
# amounts 7 dp. XLM: strike tick 0.005 USD, 10..100k XLM per fill, 250k XLM OI per series.
inv "$ADMIN" "$MARKET" set_params --underlying 0 --params \
  '{"strike_tick":"50000","min_size":"100000000","max_size_per_fill":"1000000000000","max_oi_per_series":"2500000000000"}' >/dev/null
# BTC: strike tick 500 USD, 0.0001..0.05 BTC per fill, 0.25 BTC OI per series.
inv "$ADMIN" "$MARKET" set_params --underlying 1 --params \
  '{"strike_tick":"5000000000","min_size":"1000","max_size_per_fill":"500000","max_oi_per_series":"2500000"}' >/dev/null

# --- option tokens (own workspace, soroban-sdk 28 + OZ stellar-tokens 0.8.0, DECISIONS E8)
# The market deploys two tokens per instrument from this WASM. Setting it turns
# tokens on: every later fill mints LONG/SHORT. OPTION_TOKENS=0 skips this step
# (an in-place upgrade first ships the WASM, tokens are enabled afterwards).
log "option tokens: building"
(cd "$ROOT/contracts/option_token" && stellar contract build >/dev/null 2>&1)
TOKEN_HASH=$(stellar contract upload --network "$NETWORK" --source "$ADMIN" \
  --wasm "$ROOT/contracts/option_token/target/wasm32v1-none/release/option_token.wasm" 2>/dev/null | tail -1)
if [ "${OPTION_TOKENS:-1}" = 1 ]; then
  if [ "$(inv "$ADMIN" "$MARKET" token_wasm --send=no 2>/dev/null | tr -d '"')" != "$TOKEN_HASH" ]; then
    log "market: set_token_wasm $TOKEN_HASH (option tokens on)"
    inv "$ADMIN" "$MARKET" set_token_wasm --wasm_hash "$TOKEN_HASH" >/dev/null
  fi
  save option_token_wasm "$TOKEN_HASH"
else
  log "option tokens: WASM $TOKEN_HASH uploaded, not enabled (OPTION_TOKENS=0)"
fi

# --- smart-account policies (own workspace, soroban-sdk 28 + OZ stellar-accounts 0.8.0)
# Policies are immutable (no upgrade entry point): a changed WASM is a new
# policy contract, and rules installed with the old one keep using it.
log "policies: building"
(cd "$ROOT/contracts/ombrelle_policy" && stellar contract build >/dev/null 2>&1)
PWASM="$ROOT/contracts/ombrelle_policy/target/wasm32v1-none/release"
for p in market_limits transfer_to loan_guard; do
  hash=$(stellar contract upload --network "$NETWORK" --source "$ADMIN" --wasm "$PWASM/${p}_policy.wasm" 2>/dev/null | tail -1)
  id=$(state "policy_$p")
  if [ -n "$id" ] && [ "$(state "policy_${p}_wasm")" = "$hash" ] && stellar contract info interface --network "$NETWORK" --id "$id" >/dev/null 2>&1; then
    log "policy $p: up to date ($id)"
  else
    id=$(stellar contract deploy --network "$NETWORK" --source "$ADMIN" --wasm-hash "$hash" | tail -1)
    log "policy $p: deployed $id"
  fi
  save "policy_$p" "$id"
  save "policy_${p}_wasm" "$hash"
done

# the quantum-safe key's verifier (docs/quantum.md): stateless and immutable, like the policies
hash=$(stellar contract upload --network "$NETWORK" --source "$ADMIN" --wasm "$WASM_DIR/mldsa_verifier.wasm" 2>/dev/null | tail -1)
id=$(state mldsa_verifier)
if [ -n "$id" ] && [ "$(state mldsa_verifier_wasm)" = "$hash" ] && stellar contract info interface --network "$NETWORK" --id "$id" >/dev/null 2>&1; then
  log "mldsa_verifier: up to date ($id)"
else
  id=$(stellar contract deploy --network "$NETWORK" --source "$ADMIN" --wasm-hash "$hash" | tail -1)
  log "mldsa_verifier: deployed $id"
fi
save mldsa_verifier "$id"
save mldsa_verifier_wasm "$hash"

log "market: register maker $MM_ADDR (reference)"
inv "$ADMIN" "$MARKET" register_maker --maker "$MM_ADDR" --pubkey "$SIGNER_HEX" >/dev/null
# every other maker in deployments/makers.json whose keys are on this machine;
# the on-chain key is the maker's signer_identity (vault funding: docs/MAKERS.md)
jq -r '.makers[] | select(.id != "reference") | "\(.id) \(.identity) \(.signer_identity)"' "$ROOT/deployments/makers.json" |
  while read -r id ident sid; do
    if ! stellar keys address "$ident" >/dev/null 2>&1 || ! stellar keys address "$sid" >/dev/null 2>&1; then
      log "maker $id: identities $ident/$sid not on this machine, skipped"; continue
    fi
    addr=$(stellar keys address "$ident")
    [ "$addr" = "$(jq -r --arg id "$id" '.makers[] | select(.id == $id) | .address' "$ROOT/deployments/makers.json")" ] ||
      { log "maker $id: $ident is not the address in makers.json, skipped"; continue; }
    log "market: register maker $id $addr"
    inv "$ADMIN" "$MARKET" register_maker --maker "$addr" --pubkey "$(node "$ROOT/scripts/lib/pubkey-hex.mjs" "$(stellar keys address "$sid")")" >/dev/null
  done

save network "$NETWORK"
save admin "$ADMIN_ADDR"
save maker "$MM_ADDR"
save usdc "$USDC_SAC"
save xlm "$XLM_SAC"
if [ "$NETWORK" = testnet ]; then log "loans: scripts/loan-pool.ts 6000 --keep deploys the Blend pool (after a reset, delete deployments/testnet-loans.json first), then copy pool, oracle and oracle_wasm to loan_pool, loan_oracle and loan_oracle_wasm in $OUT"; fi
log "done -> $OUT"
cat "$OUT"
