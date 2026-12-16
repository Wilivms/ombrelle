#!/usr/bin/env bash
# Run every JS/TS test suite with the clock faked to each day from today until
# 2027-01-29 (one month after the deadline), at 4 times of day. faketime cannot
# hook SIP-protected /bin binaries on macOS, so it wraps Homebrew node directly.
#
#   scripts/date-test.sh                 # all suites
#   SUITES="keeper/test/*.test.ts" scripts/date-test.sh
set -euo pipefail
cd "$(dirname "$0")/.."
END=${END:-2027-01-29}
NODE=$(command -v node)
SUITES=${SUITES:-"scripts/test/*.test.mjs keeper/test/*.test.ts indexer/test/*.test.ts agent/test/*.test.ts"}
globs=()
for g in $SUITES; do compgen -G "$g" >/dev/null && globs+=("$g"); done
day=$(date -u +%F)
n=0
while [[ "$day" < "$END" || "$day" == "$END" ]]; do
  for hour in 00:10:00 07:30:00 12:00:00 23:55:00; do
    if ! TZ=UTC FAKE_DAY=$day faketime -f "@$day $hour" "$NODE" --test "${globs[@]}" >/dev/null 2>&1; then
      echo "FAIL at $day $hour"
      TZ=UTC FAKE_DAY=$day faketime -f "@$day $hour" "$NODE" --test "${globs[@]}" 2>&1 | grep -E "✖|Error|expected|actual" | head -30
      exit 1
    fi
  done
  n=$((n + 1))
  day=$(python3 -c "import datetime as d;print(d.date.fromisoformat('$day')+d.timedelta(days=1))")
done
echo "date tests passed for $n days x 4 times of day through $END: ${globs[*]}"
