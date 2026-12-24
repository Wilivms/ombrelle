#!/usr/bin/env bash
# Run every JS/TS test suite with the clock faked to each day from today until
# 2027-02-28 (end of the run: the last month-end expiry, 26 Feb, settles and pays), at 4 times of day. faketime cannot
# hook SIP-protected /bin binaries on macOS, so it wraps Homebrew node directly.
#
#   scripts/date-test.sh                 # all suites
#   SUITES="keeper/test/*.test.ts" scripts/date-test.sh
#   PY_SUITES="" scripts/date-test.sh     # skip the quoter (Python) date tests
#   START=2027-01-21 scripts/date-test.sh # resume from a day (default: today)
set -euo pipefail
cd "$(dirname "$0")/.."
END=${END:-2027-02-28}
NODE=$(command -v node)
SUITES=${SUITES:-"scripts/test/*.test.mjs scripts/test/*.test.ts shared/test/*.test.ts keeper/test/*.test.ts indexer/test/*.test.ts agent/test/*.test.ts gateway/test/*.test.ts"}
PY=quoter/.venv/bin/python
PY_SUITES=${PY_SUITES-"quoter/tests/test_dates.py quoter/tests/test_server.py quoter/tests/test_engine.py quoter/tests/test_hosted.py quoter/tests/test_empirical.py"}
globs=()
for g in $SUITES; do compgen -G "$g" >/dev/null && globs+=("$g"); done
day=${START:-$(date -u +%F)}
LOG=${LOG:-$(mktemp -t date-test)}
n=0
skipped=0
while [[ "$day" < "$END" || "$day" == "$END" ]]; do
  for hour in 00:10:00 07:30:00 12:00:00 23:55:00; do
    # a clock faked to the past makes Python crawl on macOS (imports 0.4 s -> 20 s+), and nothing will run then anyway
    if [[ "$day $hour" < "$(date -u '+%F %T')" ]]; then echo "skipped $day $hour: already past"; skipped=$((skipped + 1)); continue; fi
    if ! TZ=UTC FAKE_DAY=$day faketime -f "@$day $hour" "$NODE" --test "${globs[@]}" >"$LOG" 2>&1; then
      echo "FAIL at $day $hour (full output: $LOG)"
      grep -E "^not ok|^# Subtest|✖|AssertionError|expected|actual" "$LOG" | grep -v '"svc"' | head -30
      exit 1
    fi
    if [[ -n "$PY_SUITES" ]] && ! TZ=UTC faketime -f "@$day $hour" "$PY" -m pytest -q -p no:warnings -p no:cacheprovider $PY_SUITES >"$LOG" 2>&1; then
      echo "FAIL (quoter) at $day $hour (full output: $LOG)"
      grep -E "^E  |^FAILED|^[0-9]+ (passed|failed)" "$LOG" | head -30
      exit 1
    fi
  done
  n=$((n + 1))
  day=$(python3 -c "import datetime as d;print(d.date.fromisoformat('$day')+d.timedelta(days=1))")
done
echo "date tests passed for $n days x 4 times of day through $END ($skipped past times skipped): ${globs[*]} $PY_SUITES"
