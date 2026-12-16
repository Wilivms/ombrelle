#!/usr/bin/env bash
# Run the script tests with the clock faked to every day from today until
# 2027-01-29 (one month after the deadline). faketime cannot hook SIP-protected
# /bin binaries on macOS, so it wraps Homebrew node directly.
set -euo pipefail
cd "$(dirname "$0")"
END=${END:-2027-01-29}
NODE=$(command -v node)
day=$(date -u +%F)
n=0
while [[ "$day" < "$END" || "$day" == "$END" ]]; do
  for hour in 00:10:00 07:30:00 12:00:00 23:55:00; do
    TZ=UTC FAKE_DAY=$day faketime -f "@$day $hour" "$NODE" --test "test/*.test.mjs" >/dev/null 2>&1 ||
      { echo "FAIL at $day $hour"; TZ=UTC FAKE_DAY=$day faketime -f "@$day $hour" "$NODE" --test "test/*.test.mjs"; exit 1; }
  done
  n=$((n + 1))
  day=$(python3 -c "import datetime as d;print(d.date.fromisoformat('$day')+d.timedelta(days=1))")
done
echo "script date tests passed for $n days (4 times of day each) through $END"
