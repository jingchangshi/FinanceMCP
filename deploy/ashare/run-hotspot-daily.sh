#!/bin/sh
# Trading-day hotspot pipeline entry point.
#
# goal-1032: there is NO hotspot timer any more. This script is triggered by
# finance-ashare-daily.service (OnSuccess= and OnFailure=), i.e. after the
# market pipeline finished and the data is (or is not) ready — the readiness
# gate below then decides whether a snapshot may be published at all.
#
# The daily unit fires twice (18:40 and 21:10 CST), but only the first pass of a
# day is a *publishing* pass. The later pass exists as a repair: it covers a
# first run that died or that found the data not yet published. On a normal day
# there is nothing to repair, and the guard below exits before syncing, so a day
# has ONE published version instead of two versions of the same data.
#
# The guard keys on "today's bars already have a READY published snapshot", not
# on the clock: a weekend or after-hours run is keyed to an OLDER bar date, so it
# always proceeds and can re-publish with a changed engine (add FORCE=1 only to
# re-publish *the same* day).
#
# Evidence for that (2026-10-19..10-30, 40 dataset-day pairs across daily /
# daily_basic / adj_factor / stk_limit): the second sync never changed a single
# row, and no day ever needed repair. Re-running anyway was not harmless — it
# put a second, unexplained version number on the same day, which is exactly
# what a report then has to disambiguate.
#
# ASHARE_HOTSPOT_FORCE=1 overrides the guard (manual re-publish of the same day).
#
# Kept separate from run-daily.sh on purpose: run-daily.sh's contract is the
# market/report pipeline (see operations.md §1.2), and hotspot-sync is a
# network-bound full-catalog refresh that must not stretch that unit's runtime.
set -eu
# A systemd user manager started before the account joined the docker group
# lacks that group; re-exec under it so `docker exec` can reach the socket.
if ! docker info >/dev/null 2>&1 && [ -z "${ASHARE_SG_REEXEC:-}" ] && getent group docker | cut -d: -f4 | tr "," "\n" | grep -qx "$(id -un)"; then
  ASHARE_SG_REEXEC=1 exec sg docker -c "ASHARE_SG_REEXEC=1 $0 $*"
fi
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
. "$HERE/ops-lock.sh"
DATA_DIR="${ASHARE_HOST_DATA_DIR:-$HOME/.local/share/finance-mcp-ashare}"
LOG_DIR="$DATA_DIR/logs"
mkdir -p "$LOG_DIR"
# Serialize against unified/daily/account/upgrade; a busy lock exits 73 fast.
acquire_ashare_ops_lock || exit $?
STAMP="$(TZ=Asia/Shanghai date +%Y%m%d-%H%M%S)"
CONTAINER="${ASHARE_CONTAINER:-finance-mcp-ashare}"

# Late-pass repair guard (see the header). Deliberately BEFORE the container
# wait: when there is nothing to repair, this should cost milliseconds and must
# not depend on docker being up. Any failure to answer the question falls
# through to the normal pipeline — a guard that cannot run must not stop work.
if [ "${ASHARE_HOTSPOT_FORCE:-0}" != "1" ] \
  && command -v sqlite3 >/dev/null 2>&1 \
  && [ -f "$DATA_DIR/ashare.sqlite" ]; then
  latest_bar="$(sqlite3 -readonly "$DATA_DIR/ashare.sqlite" 'SELECT MAX(trade_date) FROM daily;' 2>/dev/null || true)"
  if [ -n "$latest_bar" ] && [ "$latest_bar" = "$(TZ=Asia/Shanghai date +%Y%m%d)" ]; then
    # goal-1106: new pointer rows carry no payload (full body lives in the
    # append-only ledger), so the ledger readiness column is the primary
    # answer; the pointer payload branch is the fallback for pre-ledger rows.
    already="$(sqlite3 -readonly "$DATA_DIR/ashare.sqlite" \
      "SELECT 1 FROM hotspot_snapshot_version WHERE as_of='$latest_bar' AND state IN ('PUBLISHED','CORRECTION') AND readiness='READY' LIMIT 1; SELECT 1 FROM hotspot_snapshot WHERE as_of='$latest_bar' AND state IN ('PUBLISHED','CORRECTION') AND payload IS NOT NULL AND json_extract(payload,'\$.data_state.readiness')='READY' LIMIT 1;" \
      2>/dev/null || true)"
    if [ -n "$already" ]; then
      echo "finance-ashare hotspot SKIPPED (already published): as_of=$latest_bar has a READY snapshot; nothing to repair. Set ASHARE_HOTSPOT_FORCE=1 to re-publish the same day."
      exit 0
    fi
  fi
fi

# After a reboot the timer (Persistent=true) can fire before the container is up;
# wait a bounded time, then fail loudly so the unit is marked failed in journald.
WAIT="${ASHARE_DOCKER_WAIT_SECONDS:-300}"
waited=0
until state="$(docker inspect -f '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$CONTAINER" 2>/dev/null)" \
  && { [ "$state" = "running/healthy" ] || [ "$state" = "running/none" ]; }; do
  if [ "$waited" -ge "$WAIT" ]; then
    if ! docker info >/dev/null 2>&1; then
      echo "finance-ashare hotspot FAILED: docker daemon not reachable after ${WAIT}s" >&2
    else
      echo "finance-ashare hotspot FAILED: container $CONTAINER not ready after ${WAIT}s (state: ${state:-missing})" >&2
    fi
    exit 75
  fi
  sleep 10
  waited=$((waited + 10))
done
[ "$waited" -gt 0 ] && echo "waited ${waited}s for $CONTAINER ($state)"

SYNC_OUT="$LOG_DIR/hotspot-sync-$STAMP.json"
SYNC_ERR="$LOG_DIR/hotspot-sync-$STAMP.log"
SNAP_OUT="$LOG_DIR/hotspot-snapshot-$STAMP.json"
SNAP_ERR="$LOG_DIR/hotspot-snapshot-$STAMP.log"

if docker exec "$CONTAINER" node build/cli/ashareCli.js hotspot-sync >"$SYNC_OUT" 2>"$SYNC_ERR"; then
  echo "finance-ashare hotspot-sync ok: $SYNC_OUT"
else
  # `$?` inside the `then` branch of `if ! cmd` is the status of `!`, which is
  # always 0 when the command failed. Capture it in the `else` branch instead:
  # the caller must see the real failure code.
  code=$?
  echo "finance-ashare hotspot-sync FAILED (exit $code), snapshot NOT regenerated; see $SYNC_ERR" >&2
  tail -20 "$SYNC_ERR" >&2
  exit "$code"
fi

if docker exec "$CONTAINER" node build/cli/ashareCli.js hotspot-snapshot >"$SNAP_OUT" 2>"$SNAP_ERR"; then
  :
else
  code=$?
  echo "finance-ashare hotspot-snapshot FAILED (exit $code); see $SNAP_ERR" >&2
  tail -20 "$SNAP_ERR" >&2
  exit "$code"
fi
# Report the persisted identity, not just "ok": the hash is what the MCP tools
# and the research bundle must agree on.
jq -r '"finance-ashare hotspot ok: as_of=\(.snapshot.as_of) readiness=\(.readiness.status // "?") "
  + "hash=\(.saved.content_hash // .snapshot.content_hash) version=\(.saved.version_no // "-") "
  + "state=\(.saved.state // "DRY_RUN") states=\(.snapshot.technical_view.research_universe.counts // {} | tojson)"' "$SNAP_OUT" 2>/dev/null \
  || echo "finance-ashare hotspot ok: $SNAP_OUT"

# goal-1032 publish gate. NOT_READY means the pipeline ran, computed, and
# deliberately wrote nothing: there is no honest snapshot for a day whose bars
# or quality gate fails. Exit 78 so the unit is visibly failed instead of
# silently "ok with no new snapshot"; the next daily run retries.
if jq -e '.readiness.status == "NOT_READY"' "$SNAP_OUT" >/dev/null 2>&1; then
  echo "finance-ashare hotspot NOT PUBLISHED: data not ready — $(jq -r '.readiness.reason // "unknown"' "$SNAP_OUT")" >&2
  exit 78
fi
