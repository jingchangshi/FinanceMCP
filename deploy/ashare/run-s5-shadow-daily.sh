#!/bin/sh
# Standalone S5 domestic 8-ETF Ward HRP daily shadow observation & report cache.
set -eu
umask 077

CONTAINER="${ASHARE_CONTAINER:-finance-mcp-ashare}"
PRIVATE_DIR="${ASHARE_PRIVATE_HOST_DIR:-$HOME/.local/share/ashare-private}"
LOG_DIR="$PRIVATE_DIR/logs"
mkdir -p "$LOG_DIR"
chmod 700 "$LOG_DIR"

if ! docker info >/dev/null 2>&1 && [ -z "${ASHARE_SG_REEXEC:-}" ] && getent group docker | cut -d: -f4 | tr ',' '\n' | grep -qx "$(id -un)"; then
  ASHARE_SG_REEXEC=1 exec sg docker -c "ASHARE_SG_REEXEC=1 ASHARE_OPS_LOCK_HELD=${ASHARE_OPS_LOCK_HELD:-0} $0 $*"
fi

HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$HERE/ops-lock.sh"
# Serialize against unified/daily/hotspot/account/upgrade; a busy lock exits 73 fast.
acquire_ashare_ops_lock || exit $?

obs_date="${ASHARE_EXPECTED_TRADE_DATE:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --date)
      obs_date="${2:?--date requires YYYYMMDD}"
      shift 2
      ;;
    --date=*)
      obs_date="${1#--date=}"
      shift
      ;;
    *)
      printf 'unknown argument: %s\n' "$1" >&2
      exit 2
      ;;
  esac
done

STAMP="$(TZ=Asia/Shanghai date +%Y%m%d-%H%M%S)"
ACCOUNT_ID="${ASHARE_ACCOUNT_ID:-real-main}"
OBS_OUT="$LOG_DIR/s5-shadow-observe-$STAMP.json"
OBS_ERR="$LOG_DIR/s5-shadow-observe-$STAMP.log"
REPORT_OUT="$LOG_DIR/s5-report-$STAMP.out"
REPORT_ERR="$LOG_DIR/s5-report-$STAMP.log"

obs_code=0
if [ -n "$obs_date" ]; then
  docker exec "$CONTAINER" timeout -s KILL 300 node build/cli/ashareCli.js portfolio-s5-shadow-observe \
    --account "$ACCOUNT_ID" --date "$obs_date" --allow-supersede >"$OBS_OUT" 2>"$OBS_ERR" || obs_code=$?
else
  docker exec "$CONTAINER" timeout -s KILL 300 node build/cli/ashareCli.js portfolio-s5-shadow-observe \
    --account "$ACCOUNT_ID" --allow-supersede >"$OBS_OUT" 2>"$OBS_ERR" || obs_code=$?
fi
if [ "$obs_code" -ne 0 ]; then
  printf 'finance-ashare s5-shadow-observe FAILED (exit %s); see %s\n' "$obs_code" "$OBS_ERR" >&2
  exit "$obs_code"
fi
printf 'finance-ashare s5-shadow-observe ok (private log: %s)\n' "$OBS_OUT"

report_date="$obs_date"
if [ -z "$report_date" ] && [ -s "$OBS_OUT" ]; then
  report_date="$(jq -r '.report_summary.as_of // .observation.as_of // .as_of // empty' "$OBS_OUT" 2>/dev/null || true)"
fi

if [ -z "$report_date" ]; then
  printf 'finance-ashare s5-report SKIPPED: could not resolve report_date from %s\n' "$OBS_OUT" >&2
  exit 0
fi

report_code=0
docker exec "$CONTAINER" timeout -s KILL 300 node build/cli/ashareCli.js portfolio-s5-report \
  --account "$ACCOUNT_ID" --date "$report_date" --format json \
  --output "/private/daily-briefs/s5-$report_date.json" \
  >"$REPORT_OUT" 2>"$REPORT_ERR" || report_code=$?
if [ "$report_code" -ne 0 ]; then
  printf 'finance-ashare s5-report FAILED (exit %s); see %s\n' "$report_code" "$REPORT_ERR" >&2
  exit "$report_code"
fi
printf 'finance-ashare s5-report ok (date %s, private /private/daily-briefs/s5-%s.json)\n' "$report_date" "$report_date"
