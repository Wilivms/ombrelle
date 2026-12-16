#!/usr/bin/env bash
# Buy Circle testnet USDC with XLM on the testnet DEX (trustline + strict-send
# path payment). Idempotent for the trustline; each run swaps again.
#
#   scripts/get-usdc.sh <identity> <xlm_amount>
set -euo pipefail
ID=$1
XLM=$2
NETWORK="${STELLAR_NETWORK:-testnet}"
HORIZON=https://horizon-testnet.stellar.org
USDC=USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
ADDR=$(stellar keys address "$ID")
STROOPS=$((XLM * 10000000))

has_trust=$(curl -s "$HORIZON/accounts/$ADDR" | jq '[.balances[] | select(.asset_code=="USDC")] | length')
if [ "$has_trust" = "0" ]; then
  echo "trustline $ID -> USDC" >&2
  stellar tx new change-trust --network "$NETWORK" --source "$ID" --line "$USDC"
fi

best=$(curl -s "$HORIZON/paths/strict-send?source_asset_type=native&source_amount=$XLM&destination_assets=$USDC" |
  jq -c '[._embedded.records[]] | max_by(.destination_amount | tonumber)')
dest=$(jq -r .destination_amount <<<"$best")
path=$(jq -r '[.path[] | if .asset_type=="native" then "native" else "\(.asset_code):\(.asset_issuer)" end] | join(",")' <<<"$best")
# accept 2% slippage
min=$(python3 -c "print(int(float('$dest') * 0.98 * 10**7))")
echo "swap $XLM XLM -> ~$dest USDC for $ID" >&2
args=(--network "$NETWORK" --source "$ID" --send-asset native --send-amount "$STROOPS"
  --destination "$ADDR" --dest-asset "$USDC" --dest-min "$min")
[ -n "$path" ] && args+=(--path "$path")
stellar tx new path-payment-strict-send "${args[@]}"
