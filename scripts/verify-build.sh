#!/usr/bin/env bash
# Is the code in this repo the code running on testnet? Builds every contract with
# the toolchain the deployed ones report in their metadata, then compares SHA-256
# hashes with deployments/testnet.json (scripts/verify.ts checks those against the chain).
#
#   scripts/verify-build.sh        # needs rustup, stellar CLI 30.0.1, jq
#
# Any other Rust or CLI version writes different metadata, hence a different hash.
# The OS matters too: macOS and Linux order a few functions differently in the
# same source's WASM. Each contract is checked on the OS it was built on
# (deployments/testnet.json → build_os; default linux). The one macOS build left
# is the market_limits policy, which is immutable (CI job verify-build-macos).
set -euo pipefail
cd "$(dirname "$0")/.."
RUST=1.100.0 CLI=30.0.1
have=$(stellar --version 2>/dev/null | sed -n 's/^stellar \([0-9.]*\).*/\1/p')
[ "$have" = "$CLI" ] || { echo "stellar CLI $CLI needed (found ${have:-none}): https://github.com/stellar/stellar-cli/releases/tag/v$CLI"; exit 2; }
rustup toolchain install "$RUST" --profile minimal --target wasm32v1-none >/dev/null 2>&1
export RUSTUP_TOOLCHAIN=$RUST
for w in . contracts/ombrelle_policy contracts/option_token; do (cd "$w" && stellar contract build >/dev/null 2>&1); done
hash() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
case "$(uname -s)" in Darwin) os=macos ;; *) os=linux ;; esac
bad=0
while read -r key file; do
  want=$(jq -r ".$key" deployments/testnet.json) built_on=$(jq -r ".build_os.$key // \"linux\"" deployments/testnet.json)
  if [ "$built_on" != "$os" ]; then echo "skip  ${file##*/} built on $built_on: checked there"; continue; fi
  got=$(hash "$file")
  if [ "$want" = "$got" ]; then echo "ok    ${file##*/} $got"; else echo "DIFF  ${file##*/} built $got, deployed $want"; bad=1; fi
done <<LIST
market_wasm target/wasm32v1-none/release/market.wasm
oracle_guard_wasm target/wasm32v1-none/release/oracle_guard.wasm
option_token_wasm contracts/option_token/target/wasm32v1-none/release/option_token.wasm
policy_market_limits_wasm contracts/ombrelle_policy/target/wasm32v1-none/release/market_limits_policy.wasm
policy_transfer_to_wasm contracts/ombrelle_policy/target/wasm32v1-none/release/transfer_to_policy.wasm
LIST
exit $bad
