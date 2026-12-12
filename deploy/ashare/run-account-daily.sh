#!/bin/sh
# Use the existing production container's Node runtime and private volume.
set -eu
umask 077
CONTAINER="${ASHARE_CONTAINER:-finance-mcp-ashare}"
PRIVATE_DIR="${ASHARE_PRIVATE_HOST_DIR:-$HOME/.local/share/ashare-private}"
LOG_DIR="$PRIVATE_DIR/logs"
mkdir -p "$LOG_DIR"
chmod 700 "$LOG_DIR"
if ! docker info >/dev/null 2>&1 && [ -z "${ASHARE_SG_REEXEC:-}" ] && getent group docker | cut -d: -f4 | tr ',' '\n' | grep -qx "$(id -un)"; then
  ASHARE_SG_REEXEC=1 exec sg docker -c "ASHARE_SG_REEXEC=1 ASHARE_OPS_LOCK_HELD=${ASHARE_OPS_LOCK_HELD:-0} $0"
fi
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$HERE/ops-lock.sh"
# Serialize against unified/daily/hotspot/upgrade; a busy lock exits 73 fast.
acquire_ashare_ops_lock || exit $?
STAMP="$(TZ=Asia/Shanghai date +%Y%m%d-%H%M%S)"
OUT="$LOG_DIR/account-daily-$STAMP.json"
ERR="$LOG_DIR/account-daily-$STAMP.log"
if ! docker info >/dev/null 2>&1 && [ -z "${ASHARE_SG_REEXEC:-}" ] && getent group docker | cut -d: -f4 | tr ',' '\n' | grep -qx "$(id -un)"; then
  ASHARE_SG_REEXEC=1 exec sg docker -c "ASHARE_SG_REEXEC=1 $0"
fi
if [ "${ASHARE_PRIMARY_STRATEGY:-v3}" = "s5" ]; then
  OBS_OUT="$LOG_DIR/s5-shadow-observe-$STAMP.json"
  OBS_ERR="$LOG_DIR/s5-shadow-observe-$STAMP.log"
  REP_OUT="$LOG_DIR/s5-report-$STAMP.out"
  REP_ERR="$LOG_DIR/s5-report-$STAMP.log"
  obs_rc=0
  set +e
  if [ -n "${ASHARE_EXPECTED_TRADE_DATE:-}" ]; then
    docker exec "$CONTAINER" timeout -s KILL 300 node build/cli/ashareCli.js portfolio-s5-shadow-observe \
      --account "${ASHARE_ACCOUNT_ID:-real-main}" --date "$ASHARE_EXPECTED_TRADE_DATE" --allow-supersede \
      >"$OBS_OUT" 2>"$OBS_ERR"
    obs_rc=$?
  else
    docker exec "$CONTAINER" timeout -s KILL 300 node build/cli/ashareCli.js portfolio-s5-shadow-observe \
      --account "${ASHARE_ACCOUNT_ID:-real-main}" --allow-supersede \
      >"$OBS_OUT" 2>"$OBS_ERR"
    obs_rc=$?
  fi
  set -e
  if [ "$obs_rc" -eq 0 ]; then
    printf 'finance-ashare s5 observe ok (private log: %s)\n' "$OBS_OUT"
  else
    printf 'finance-ashare s5 observe FAILED (exit %s); see %s\n' "$obs_rc" "$OBS_ERR" >&2
  fi

  obs_date="${ASHARE_EXPECTED_TRADE_DATE:-}"
  if [ -z "$obs_date" ] && [ -s "$OBS_OUT" ]; then
    obs_date="$(jq -r '.report_summary.as_of // .observation.as_of // .as_of // empty' "$OBS_OUT" 2>/dev/null || true)"
  fi

  rep_rc=0
  if [ -n "$obs_date" ]; then
    set +e
    docker exec "$CONTAINER" timeout -s KILL 300 node build/cli/ashareCli.js portfolio-s5-report \
      --account "${ASHARE_ACCOUNT_ID:-real-main}" --date "$obs_date" --format json \
      --output "/private/daily-briefs/s5-$obs_date.json" \
      >"$REP_OUT" 2>"$REP_ERR"
    rep_rc=$?
    set -e
    if [ "$rep_rc" -eq 0 ]; then
      printf 'finance-ashare s5 report ok (date %s, private /private/daily-briefs/s5-%s.json)\n' "$obs_date" "$obs_date"
    else
      printf 'finance-ashare s5 report FAILED (exit %s); see %s\n' "$rep_rc" "$REP_ERR" >&2
    fi
  else
    rep_rc=1
    printf 'finance-ashare s5 report FAILED: missing obs_date\n' >&2
  fi

  s5_rc=0
  if [ "$rep_rc" -ne 0 ]; then
    s5_rc="$rep_rc"
  elif [ "$obs_rc" -ne 0 ]; then
    s5_rc="$obs_rc"
  fi

  jq -n --arg as_of "$obs_date" --arg priv "/private/daily-briefs/s5-$obs_date.json" \
    '{"as_of_trade_date":$as_of,"private_output":$priv,"strategy_mode":"s5"}' >"$OUT"

  printf 'ACCOUNT_OUT=%s\n' "$OUT"
  printf 'RC=%s\n' "$s5_rc"
  exit "$s5_rc"
fi
# No host shell sourcing of credentials and no dependency on login-shell Node PATH.
# 1) record the VPS raw research snapshot into the immutable journal;
# 2) always run the forward review (append matured-window evaluations, write the review file),
#    even if step 1 reported DATA_INSUFFICIENT, so earlier windows keep maturing;
# 3) exit non-zero if either step failed so the unit is visibly failed in journald.
REVIEW_OUT="$LOG_DIR/forward-review-$STAMP.json"
REVIEW_ERR="$LOG_DIR/forward-review-$STAMP.log"
record_code=0
# The unified pipeline pins the target trade date; the standalone account timer
# keeps the CLI's default (latest closed day) when no date is supplied.
if [ -n "${ASHARE_EXPECTED_TRADE_DATE:-}" ]; then
  set +e
  docker exec "$CONTAINER" node build/cli/ashareCli.js investment-research-record --require-current-snapshots --date "$ASHARE_EXPECTED_TRADE_DATE" >"$OUT" 2>"$ERR"
  record_code=$?
  set -e
else
  set +e
  docker exec "$CONTAINER" node build/cli/ashareCli.js investment-research-record --require-current-snapshots >"$OUT" 2>"$ERR"
  record_code=$?
  set -e
fi
if [ "$record_code" -eq 0 ]; then
  printf 'finance-ashare account-daily ok (private log: %s)\n' "$OUT"
else
  printf 'finance-ashare account-daily FAILED (exit %s); see private log %s\n' "$record_code" "$ERR" >&2
fi
# Stage 3b: pre-generate the compact chat brief (read-only report build). The private
# MCP tool reads this cache; without it the tool returns not_ready quickly instead of
# recomputing a multi-minute report inside a chat request. A failure here never blocks
# the Feishu report or the forward review.
BRIEF_LOG="$LOG_DIR/daily-brief-$STAMP.log"
if [ "$record_code" -eq 0 ]; then
  brief_date="${ASHARE_EXPECTED_TRADE_DATE:-}"
  if [ -z "$brief_date" ] && [ -s "$OUT" ]; then
    brief_date="$(jq -r '.as_of_trade_date // empty' "$OUT" 2>/dev/null || true)"
  fi
  if [ -n "$brief_date" ]; then
    brief_code=0
    docker exec "$CONTAINER" timeout -s KILL 600 node build/cli/ashareCli.js portfolio-daily-report \
      --account "${ASHARE_ACCOUNT_ID:-real-main}" --date "$brief_date" --format brief \
      --output "/private/daily-briefs/$brief_date.json" \
      >"$LOG_DIR/daily-brief-$STAMP.out" 2>"$BRIEF_LOG" || brief_code=$?
    if [ "$brief_code" -eq 0 ]; then
      printf 'finance-ashare daily brief ok (date %s, private /private/daily-briefs/%s.json)\n' "$brief_date" "$brief_date"
    else
      printf 'finance-ashare daily brief FAILED (exit %s); see %s\n' "$brief_code" "$BRIEF_LOG" >&2
    fi
  fi
  if [ "${ASHARE_S5_SHADOW_ENABLED:-0}" = "1" ] && [ -n "$brief_date" ]; then
    s5_obs_code=0
    docker exec "$CONTAINER" timeout -s KILL 300 node build/cli/ashareCli.js portfolio-s5-shadow-observe \
      --account "${ASHARE_ACCOUNT_ID:-real-main}" --date "$brief_date" --allow-supersede \
      >"$LOG_DIR/s5-shadow-observe-$STAMP.json" 2>"$LOG_DIR/s5-shadow-observe-$STAMP.log" || s5_obs_code=$?
    if [ "$s5_obs_code" -eq 0 ]; then
      printf 'finance-ashare s5 shadow observe ok (date %s, private log: %s)\n' "$brief_date" "$LOG_DIR/s5-shadow-observe-$STAMP.json"
    else
      printf 'finance-ashare s5 shadow observe FAILED (exit %s); see %s\n' "$s5_obs_code" "$LOG_DIR/s5-shadow-observe-$STAMP.log" >&2
    fi
    s5_report_code=0
    docker exec "$CONTAINER" timeout -s KILL 300 node build/cli/ashareCli.js portfolio-s5-report \
      --account "${ASHARE_ACCOUNT_ID:-real-main}" --date "$brief_date" --format json \
      --output "/private/daily-briefs/s5-$brief_date.json" \
      >"$LOG_DIR/s5-report-$STAMP.out" 2>"$LOG_DIR/s5-report-$STAMP.log" || s5_report_code=$?
    if [ "$s5_report_code" -eq 0 ]; then
      printf 'finance-ashare s5 shadow report ok (date %s, private /private/daily-briefs/s5-%s.json)\n' "$brief_date" "$brief_date"
    else
      printf 'finance-ashare s5 shadow report FAILED (exit %s); see %s\n' "$s5_report_code" "$LOG_DIR/s5-report-$STAMP.log" >&2
    fi
  fi
fi
review_code=0
if docker exec "$CONTAINER" node build/cli/ashareCli.js portfolio-journal-review --record --confirm >"$REVIEW_OUT" 2>"$REVIEW_ERR"; then
  printf 'finance-ashare forward-review ok (private log: %s)\n' "$REVIEW_OUT"
else
  review_code=$?
  printf 'finance-ashare forward-review FAILED (exit %s); see private log %s\n' "$review_code" "$REVIEW_ERR" >&2
fi
# Structured handoff for run-daily-unified.sh: the path this run attempted and
# the research-record exit code. The old unified script guessed the newest file
# with `ls -t`, which could publish yesterday's bundle as if it were today's.
printf 'ACCOUNT_OUT=%s\n' "$OUT"
printf 'RC=%s\n' "$record_code"
[ "$record_code" -ne 0 ] && exit "$record_code"
[ "$review_code" -ne 0 ] && exit 77
exit 0
