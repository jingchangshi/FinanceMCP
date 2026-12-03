#!/bin/bash
# Back up all databases and rotate the backup directory.
#
#   backup-rotation.sh [--dry-run] [--backup-only]
#
# The backup directory is ~/.local/share/ashare-v1/backups by default. Every
# run takes an online (.backup) copy of ashare, portfolio, oauth, research
# and validation databases, verifies integrity_check, then delegates retention
# and stale test-fixture cleanup to cleanup-storage.py. Release rollback groups
# are retained separately from weekly groups; independent snapshots are excluded.
set -eu
DRY=0; BACKUP_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    --backup-only) BACKUP_ONLY=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
STATE_DIR="${ASHARE_STATE_DIR:-$HOME/.local/share/ashare-v1}"
BACKUP_DIR="$STATE_DIR/backups"
DATA_DIR="${ASHARE_HOST_DATA_DIR:-$HOME/.local/share/finance-mcp-ashare}"
PRIVATE_DIR="${ASHARE_PRIVATE_HOST_DIR:-$HOME/.local/share/ashare-private}"
KEEP="${ASHARE_BACKUP_KEEP:-2}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ "$DRY" -eq 0 ]; then
  . "$HERE/ops-lock.sh"
  acquire_ashare_ops_lock || exit $?
  mkdir -p "$BACKUP_DIR"
fi
umask 077

say() { echo "[backup-rotation] $1"; }
usage_dir="$HOME"; [ ! -d "$STATE_DIR" ] || usage_dir="$STATE_DIR"
free_before="$(df --output=avail "$usage_dir" | tail -1 | tr -d ' ')K"

# A backup counts only after it exists and passes integrity_check. The target is
# removed on any failure — including an interrupted sqlite3 — together with the
# rollback-journal / WAL siblings an online copy can leave behind, so a failed
# attempt cannot be rotated in later as if it were a restore point.
CURRENT_TARGET=""
cleanup_partial() {
  [ -n "$CURRENT_TARGET" ] || return 0
  [ ! -f "$CURRENT_TARGET.ok" ] || return 0
  rm -f -- "$CURRENT_TARGET" "$CURRENT_TARGET-journal" "$CURRENT_TARGET-wal" "$CURRENT_TARGET-shm"
}
trap cleanup_partial EXIT HUP INT TERM
verify_db() {
  [ -f "$1" ] && [ "$(sqlite3 "$1" 'PRAGMA integrity_check;' 2>/dev/null || true)" = ok ]
}

# --- 1. fresh online backups ---
if [ "$DRY" -eq 1 ]; then
  say "dry-run: would back up market/private/OAuth/research/validation databases"
else
  say "backing up databases ($STAMP)"
  ashare_target="$BACKUP_DIR/ashare.$STAMP.sqlite"
  CURRENT_TARGET="$ashare_target"
  sqlite3 "$DATA_DIR/ashare.sqlite" "VACUUM INTO '$ashare_target';"
  verify_db "$ashare_target" || { echo "ashare backup integrity_check failed" >&2; exit 4; }
  : > "$ashare_target.ok"
  CURRENT_TARGET=""
  ln -sfn "$ashare_target" "$BACKUP_DIR/ashare.latest.sqlite"
  say "ashare: $ashare_target"
  for spec in "$PRIVATE_DIR/portfolio.sqlite:portfolio" "$PRIVATE_DIR/oauth.sqlite:oauth" "$DATA_DIR/research.sqlite:research" "$DATA_DIR/research-validation/validation.sqlite:validation"; do
    src="${spec%:*}"; label="${spec##*:}"
    [ -f "$src" ] || continue
    target="$BACKUP_DIR/$label.$STAMP.sqlite"
    CURRENT_TARGET="$target"
    sqlite3 "$src" ".backup '$target'"
    verify_db "$target" || { echo "$label backup integrity_check failed" >&2; exit 4; }
    : > "$target.ok"
    CURRENT_TARGET=""
    say "$label: $target"
  done
fi

# --- 2. Rotate whole groups and remove stale project test fixtures. ---
if [ "$BACKUP_ONLY" -eq 1 ]; then
  say "backup-only: rotation skipped"
else
  cleanup_args=(--keep-weekly "$KEEP" --tmp-root "${ASHARE_CLEANUP_TMP_ROOT:-/tmp}")
  if [ "$DRY" -eq 0 ]; then cleanup_args+=(--apply); fi
  python3 "$HERE/cleanup-storage.py" "${cleanup_args[@]}"
fi
say "free space: $free_before -> $(df --output=avail "$usage_dir" | tail -1 | tr -d ' ')K"
