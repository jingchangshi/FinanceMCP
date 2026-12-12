#!/usr/bin/env bash
# One-command controlled cutover to single-track S5 (S5_DOM_HRP_CAP35_CASH) on host.
#
# Usage:
#   cutover-s5.sh [--dry-run] [--account ID] [--valid-days N] [--skip-backfill] [--grant-live] [--skip-grant] [--operator WHO] [--branch NAME] [--help]
set -euo pipefail
umask 077

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"

UPGRADE_SCRIPT="${ASHARE_UPGRADE_SCRIPT:-$HERE/upgrade.sh}"
SHADOW_SCRIPT="${ASHARE_S5_SHADOW_SCRIPT:-$HERE/run-s5-shadow-daily.sh}"
ENV_FILE="${ASHARE_ENV_FILE:-$HERE/.env}"
SYSTEMD_USER_DIR="${ASHARE_SYSTEMD_USER_DIR:-$HOME/.config/systemd/user}"
CONTAINER="${ASHARE_CONTAINER:-finance-mcp-ashare}"

DRY_RUN=0
ACCOUNT_ID="${ASHARE_ACCOUNT_ID:-real-main}"
VALID_DAYS="365"
SKIP_BACKFILL=0
SKIP_GRANT=1
OPERATOR="${USER:-owner}"
BRANCH_OVERRIDE=""

usage() {
  cat <<'EOF'
Usage: cutover-s5.sh [OPTIONS]

One-command single-track production cutover to S5 (S5_DOM_HRP_CAP35_CASH).

Options:
  --dry-run             Print exact planned actions and run upgrade.sh --dry-run without mutating host files, systemd, containers, or DBs
  --account <ID>        Target portfolio account ID (default: ${ASHARE_ACCOUNT_ID:-real-main})
  --valid-days <N>      Admission grant validity in days, positive integer (default: 365)
  --skip-backfill       Skip cal-sync and etf-backfill-s5 inside container
  --grant-live          Grant live execution admission (checks status first; skips if already APPROVED_LIVE)
  --skip-grant          No-op alias: keep SHADOW_ONLY (default)
  --operator <WHO>      Operator recorded on admission grant (default: ${USER:-owner})
  --branch <NAME>       Override target git branch passed to upgrade.sh
  -h, --help            Print this usage message and exit 0
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --account)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "--account requires an ID" >&2; exit 2; }
      ACCOUNT_ID="$2"
      shift 2
      ;;
    --account=*)
      ACCOUNT_ID="${1#--account=}"
      [ -n "$ACCOUNT_ID" ] || { echo "--account requires an ID" >&2; exit 2; }
      shift
      ;;
    --valid-days)
      [ $# -ge 2 ] || { echo "--valid-days requires a positive integer" >&2; exit 2; }
      VALID_DAYS="$2"
      shift 2
      ;;
    --valid-days=*)
      VALID_DAYS="${1#--valid-days=}"
      shift
      ;;
    --skip-backfill)
      SKIP_BACKFILL=1
      shift
      ;;
    --grant-live)
      SKIP_GRANT=0
      shift
      ;;
    --skip-grant)
      SKIP_GRANT=1
      shift
      ;;
    --operator)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "--operator requires a value" >&2; exit 2; }
      OPERATOR="$2"
      shift 2
      ;;
    --operator=*)
      OPERATOR="${1#--operator=}"
      [ -n "$OPERATOR" ] || { echo "--operator requires a value" >&2; exit 2; }
      shift
      ;;
    --branch)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "--branch requires a branch name" >&2; exit 2; }
      BRANCH_OVERRIDE="$2"
      shift 2
      ;;
    --branch=*)
      BRANCH_OVERRIDE="${1#--branch=}"
      [ -n "$BRANCH_OVERRIDE" ] || { echo "--branch requires a branch name" >&2; exit 2; }
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if ! [[ "$VALID_DAYS" =~ ^[1-9][0-9]*$ ]]; then
  echo "invalid --valid-days '$VALID_DAYS': must be a positive integer" >&2
  exit 2
fi

echo "== 1/8. resolve git revision/branch & verify .env primary strategy =="
REV="$(git -C "$REPO_ROOT" rev-parse HEAD)"
if [ -n "$BRANCH_OVERRIDE" ]; then
  BRANCH="$BRANCH_OVERRIDE"
else
  BRANCH="$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD)"
  if [ -z "$BRANCH" ] || [ "$BRANCH" = "HEAD" ]; then
    BRANCH="main"
  fi
fi
echo "repo:      $REPO_ROOT"
echo "revision:  $REV"
echo "branch:    $BRANCH"
echo "account:   $ACCOUNT_ID"
echo "container: $CONTAINER"

if [ -f "$ENV_FILE" ] && grep -Eq '^[[:space:]]*ASHARE_PRIMARY_STRATEGY=["'\'']?v3["'\'']?([[:space:]]|#|$)' "$ENV_FILE"; then
  echo "ERROR: $ENV_FILE sets ASHARE_PRIMARY_STRATEGY=v3; remove or change it to s5 before running single-track S5 cutover." >&2
  exit 2
fi

echo "== 2/8. verify TactiCore S5 contract sync =="
node "$REPO_ROOT/scripts/sync_tacticore_contracts.mjs" --check

echo "== 3/8. upgrade container =="
if [ "$DRY_RUN" -eq 1 ]; then
  echo "[DRY-RUN] \"$UPGRADE_SCRIPT\" --revision \"$REV\" --branch \"$BRANCH\" --dry-run"
  "$UPGRADE_SCRIPT" --revision "$REV" --branch "$BRANCH" --dry-run
else
  "$UPGRADE_SCRIPT" --revision "$REV" --branch "$BRANCH"
fi

echo "== 4/8. install systemd user drop-in =="
DROPIN_DIRS=("$SYSTEMD_USER_DIR/finance-ashare-daily.service.d")
if [ -f "$SYSTEMD_USER_DIR/finance-ashare-account-daily.service" ]; then
  DROPIN_DIRS+=("$SYSTEMD_USER_DIR/finance-ashare-account-daily.service.d")
fi
if [ "$DRY_RUN" -eq 1 ]; then
  for DROPIN_DIR in "${DROPIN_DIRS[@]}"; do
    DROPIN_FILE="$DROPIN_DIR/s5-primary.conf"
    echo "[DRY-RUN] would write $DROPIN_FILE with:"
    echo "  [Service]"
    echo "  Environment=\"ASHARE_PRIMARY_STRATEGY=s5\""
  done
  echo "[DRY-RUN] would run: systemctl --user daemon-reload"
else
  for DROPIN_DIR in "${DROPIN_DIRS[@]}"; do
    DROPIN_FILE="$DROPIN_DIR/s5-primary.conf"
    mkdir -p "$DROPIN_DIR"
    TMP_DROPIN="$DROPIN_FILE.tmp.$$"
    trap 'rm -f "$TMP_DROPIN"' EXIT
    cat <<'EOF' > "$TMP_DROPIN"
[Service]
Environment="ASHARE_PRIMARY_STRATEGY=s5"
EOF
    chmod 644 "$TMP_DROPIN"
    mv -f "$TMP_DROPIN" "$DROPIN_FILE"
    trap - EXIT
    echo "installed $DROPIN_FILE"
  done
  systemctl --user daemon-reload
  echo "reloaded systemd user daemon"
fi

echo "== 5/8. calendar sync & S5 ETF backfill =="
if [ "$SKIP_BACKFILL" -eq 1 ]; then
  echo "skipped (--skip-backfill)"
elif [ "$DRY_RUN" -eq 1 ]; then
  echo "[DRY-RUN] would run: docker exec $CONTAINER node build/cli/ashareCli.js cal-sync"
  echo "[DRY-RUN] would run: docker exec $CONTAINER node build/cli/ashareCli.js etf-backfill-s5"
else
  docker exec "$CONTAINER" node build/cli/ashareCli.js cal-sync
  docker exec "$CONTAINER" node build/cli/ashareCli.js etf-backfill-s5
fi

echo "== 6/8. grant S5 live admission =="
if [ "$SKIP_GRANT" -eq 1 ]; then
  echo "skipped (keeping SHADOW_ONLY; pass --grant-live to admit live execution)"
else
  read -r VALID_FROM VALID_UNTIL <<<"$(node -e '
    const days = Number(process.argv[1]);
    const now = new Date();
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 4)).toISOString();
    const until = new Date(now.getTime() + days * 86400000).toISOString().replace(/\.\d{3}Z$/, ".000Z");
    process.stdout.write(`${from} ${until}\n`);
  ' "$VALID_DAYS")"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[DRY-RUN] would check: docker exec $CONTAINER node build/cli/ashareCli.js portfolio-s5-admit status --account $ACCOUNT_ID"
    echo "[DRY-RUN] would run (if not APPROVED_LIVE): docker exec $CONTAINER node build/cli/ashareCli.js portfolio-s5-admit grant --account $ACCOUNT_ID --valid-from $VALID_FROM --valid-until $VALID_UNTIL --operator $OPERATOR --note \"single-track cutover to s5\""
  else
    ADMIT_STATUS_JSON="$(docker exec "$CONTAINER" node build/cli/ashareCli.js portfolio-s5-admit status --account "$ACCOUNT_ID" || true)"
    IS_ALREADY_LIVE="$(printf '%s' "$ADMIT_STATUS_JSON" | node -e '
      const fs = require("node:fs");
      try {
        const d = JSON.parse(fs.readFileSync(0, "utf8"));
        process.stdout.write(d && d.admission_status === "APPROVED_LIVE" ? "1" : "0");
      } catch {
        process.stdout.write("0");
      }
    ')"
    if [ "$IS_ALREADY_LIVE" = "1" ]; then
      echo "already APPROVED_LIVE for $ACCOUNT_ID; skipping grant"
    else
      docker exec "$CONTAINER" node build/cli/ashareCli.js portfolio-s5-admit grant \
        --account "$ACCOUNT_ID" \
        --valid-from "$VALID_FROM" \
        --valid-until "$VALID_UNTIL" \
        --operator "$OPERATOR" \
        --note "single-track cutover to s5"
    fi
  fi
fi

echo "== 7/8. run S5 shadow observation & report cache =="
if [ "$DRY_RUN" -eq 1 ]; then
  echo "[DRY-RUN] would run: ASHARE_ACCOUNT_ID=$ACCOUNT_ID ASHARE_CONTAINER=$CONTAINER \"$SHADOW_SCRIPT\""
else
  ASHARE_ACCOUNT_ID="$ACCOUNT_ID" ASHARE_CONTAINER="$CONTAINER" "$SHADOW_SCRIPT"
fi

echo "== 8/8. verify live S5 readiness =="
if [ "$DRY_RUN" -eq 1 ]; then
  echo "[DRY-RUN] would run: docker exec $CONTAINER node build/cli/ashareCli.js portfolio-s5-report --account $ACCOUNT_ID --format json"
  echo "[DRY-RUN] Complete."
else
  REPORT_JSON="$(docker exec "$CONTAINER" node build/cli/ashareCli.js portfolio-s5-report --account "$ACCOUNT_ID" --format json)"
  printf '%s' "$REPORT_JSON" | node -e '
    const fs = require("node:fs");
    const raw = fs.readFileSync(0, "utf8");
    const r = JSON.parse(raw);
    const rebalanceDecision = r.cadence?.rebalance_decision ?? r.rebalance_decision ?? null;
    const legsLen = Array.isArray(r.legs) ? r.legs.length : 0;
    console.log(`as_of=${r.as_of ?? "null"}`);
    console.log(`status=${r.status ?? "null"}`);
    console.log(`admission_status=${r.admission_status ?? "null"}`);
    console.log(`can_present_as_executable=${r.can_present_as_executable ?? "null"}`);
    console.log(`rebalance_decision=${rebalanceDecision ?? "null"}`);
    console.log(`legs.length=${legsLen}`);
    if (r.status !== "OK") {
      console.log(`reasons=${JSON.stringify(r.reasons ?? [])}`);
    }
  '
  echo "Reminder: paste docs/chatgpt-private-s5-prompt.md into ChatGPT Web and refresh the FinanceMCP Private connector if needed."
fi
