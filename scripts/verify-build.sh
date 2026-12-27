#!/usr/bin/env bash
# Is the code in this repo the code running on testnet? Builds every contract with
# the toolchain the deployed ones report in their metadata, then compares SHA-256
# hashes with deployments/testnet.json (scripts/verify.ts checks those against the chain).
#
#   scripts/verify-build.sh        # needs rustup, stellar CLI 30.0.1, jq
#
# Any other Rust or CLI version writes different metadata, hence a different hash.
# The hashes in deployments/testnet.json are for x86_64 Linux (GitHub's ubuntu
# runners, CI job verify-build): macOS and arm64 Linux order a few functions
# differently in the same source's WASM, so on those hosts a DIFF proves nothing.
#
# When a contract's source here is ahead of testnet, deployments/testnet.json names
# the commit the deployed one was built from ("built_from"). That commit is rebuilt
# and compared, and the script says the source here isn't deployed. Remove the entry
# when the upgrade is done.
set -euo pipefail
cd "$(dirname "$0")/.."
RUST=1.100.0 CLI=30.0.1
have=$(stellar --version 2>/dev/null | sed -n 's/^stellar \([0-9.]*\).*/\1/p')
[ "$have" = "$CLI" ] || { echo "stellar CLI $CLI needed (found ${have:-none}): https://github.com/stellar/stellar-cli/releases/tag/v$CLI"; exit 2; }
rustup toolchain install "$RUST" --profile minimal --target wasm32v1-none >/dev/null 2>&1
export RUSTUP_TOOLCHAIN=$RUST
build() { for w in . contracts/ombrelle_policy contracts/option_token; do (cd "$1/$w" && stellar contract build </dev/null >/dev/null 2>&1); done; }
build .
hash() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
host="$(uname -s)/$(uname -m)"
[ "$host" = "Linux/x86_64" ] || echo "note: host is $host; the deployed hashes are x86_64 Linux builds, a DIFF here is not conclusive"
OLD=$(mktemp -d)
trap 'for d in "$OLD"/*; do [ -d "$d" ] && git worktree remove --force "$d"; done; rmdir "$OLD"' EXIT
at_commit() { # the repo at commit $1, built once; prints its folder
  if [ ! -d "$OLD/$1" ]; then
    git cat-file -e "$1^{commit}" 2>/dev/null || git fetch -q --depth 1 origin "$1"
    git worktree add -q --detach "$OLD/$1" "$1" >&2
    build "$OLD/$1"
  fi
  echo "$OLD/$1"
}
bad=0
while read -r key file; do
  want=$(jq -r ".$key" deployments/testnet.json)
  got=$(hash "$file")
  from=$(jq -r ".built_from.$key // empty" deployments/testnet.json)
  if [ -n "$from" ]; then
    echo "note  ${file##*/}: the source here ($got) is not on testnet, which runs commit ${from:0:7}; rebuilding that commit"
    got=$(hash "$(at_commit "$from")/$file")
  fi
  if [ "$want" = "$got" ]; then echo "ok    ${file##*/} $got"; else echo "DIFF  ${file##*/} built $got, deployed $want"; bad=1; fi
done <<LIST
market_wasm target/wasm32v1-none/release/market.wasm
oracle_guard_wasm target/wasm32v1-none/release/oracle_guard.wasm
option_token_wasm contracts/option_token/target/wasm32v1-none/release/option_token.wasm
policy_market_limits_wasm contracts/ombrelle_policy/target/wasm32v1-none/release/market_limits_policy.wasm
policy_transfer_to_wasm contracts/ombrelle_policy/target/wasm32v1-none/release/transfer_to_policy.wasm
policy_loan_guard_wasm contracts/ombrelle_policy/target/wasm32v1-none/release/loan_guard_policy.wasm
loan_oracle_wasm target/wasm32v1-none/release/loan_oracle.wasm
mldsa_verifier_wasm target/wasm32v1-none/release/mldsa_verifier.wasm
LIST
exit $bad
