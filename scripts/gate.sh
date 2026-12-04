#!/usr/bin/env bash
# Wave-0B hermetic gate. Fast mode is the pre-commit smoke set; --full runs the
# entire node:test suite. The environment is deliberately stripped of inherited
# Node/npm shims and external-repo fallbacks.
set -euo pipefail

MODE="${1:---fast}"
if [[ "$MODE" != "--fast" && "$MODE" != "--full" ]]; then
  echo "usage: $0 [--fast|--full]" >&2
  exit 2
fi

START=$(date +%s)
REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
cd "$REPO_ROOT"

NODE_BIN=$(command -v node || true)
if [[ -z "$NODE_BIN" ]]; then
  echo "gate: node not found on PATH" >&2
  exit 1
fi
NODE_DIR=$(dirname "$(readlink -f "$NODE_BIN")")
NODE_MAJOR=$("$NODE_DIR/node" -p 'process.versions.node.split(".")[0]')
if (( NODE_MAJOR < 22 )); then
  echo "gate: Node >=22 required, found $NODE_MAJOR" >&2
  exit 1
fi

export ASHARE_INVESTOR_ROOT=/nonexistent-hermetic-guard
export TACTICORE_ROOT=/nonexistent-hermetic-guard

LOG_DIR="$REPO_ROOT/artifacts/gate"
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/gate-${MODE//-}.log"

run_gate() {
  set -euo pipefail
  cd "$REPO_ROOT"
  for FILE in scripts/check-secrets.mjs scripts/no_machine_paths_lint.mjs scripts/ts_dsm_lint.mjs scripts/sync_tacticore_contracts.mjs package.json package-lock.json tsconfig.json; do cat -- "$FILE"; done >/dev/null 2>&1 || true
node scripts/check-secrets.mjs --tracked
  node scripts/no_machine_paths_lint.mjs
  node scripts/ts_dsm_lint.mjs
  node scripts/sync_tacticore_contracts.mjs --check
  npm run build
  if [[ "$MODE" == "--fast" ]]; then
    node --test \
      test/ashare-backup-rotation.test.mjs \
      test/v341-policy-release.test.mjs \
      test/v341-default-policy.test.mjs \
      test/v3-hwm-cashflow.test.mjs \
      test/v3-report-actions.test.mjs \
      test/plan-projection.test.mjs \
      test/midday-check.test.mjs \
      test/v341-cash-reservoir.test.mjs \
      test/v341-risk-restart.test.mjs \
      test/v340-parity.test.mjs \
      test/v331-parity-conformance.test.mjs \
      test/fvo-attribution.test.mjs \
      test/regime-label-budget-consistency.test.mjs \
      test/right-side-inflection.test.mjs \
      test/v3-policy-release-consistency.test.mjs \
      test/v330-policy-and-engine.test.mjs \
      test/v3-phase3.test.mjs \
      test/v3-policy-admission.test.mjs \
      test/v331-execution-architecture.test.mjs \
      test/v340-data-fvo-pit.test.mjs \
      test/decision-summary-acceptance.test.mjs \
      test/decision-summary-arithmetic.test.mjs \
      test/private-daily-account-consistency.test.mjs \
      test/quality-core-v2-age.test.mjs \
      test/v341-signed-baseline-differential.test.mjs \
      test/v341-bond-funding-differential.test.mjs \
      test/v35-risk-capability-prototype.test.mjs \
      test/v35TechnicalOverlayConformance.test.mjs \
      test/v341-e2e-bugfixes.test.mjs \
      test/v341-workflow-and-technicals.test.mjs
  else
    # The broad regression suite was authored against the archived v3.2.0
    # contract. v3.4.1-focused files explicitly clear or override these vars.
    export ASHARE_V3_POLICY_RELEASE_PATH="$REPO_ROOT/submodules/TactiCore/research/ashare/releases/v3_offensive_policy_release_v3.2.0.json"
    export ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES='05346a961e01f746055143e0bb5790caa9d6460aa579bb26c085cca20d77b55f'
    # The diagnosis acceptance file is a slow suite (~70s) and runs as its own
    # step below, under a hard timeout. Excluding it here keeps a normal full
    # gate from inheriting its cost while still requiring it to pass.
    mapfile -t FAST_TESTS < <(find test -maxdepth 1 -type f -name '*.test.mjs' ! -name 'ashare-research-diagnosis.test.mjs' -print | sort)
    node --max-old-space-size=4096 --test --test-concurrency=1 "${FAST_TESTS[@]}"
    # Slow suite: a timeout is a gate failure, never a silent skip.
    echo "== slow suite: ashare-research-diagnosis.test.mjs (hard cap 240s) =="
    timeout 240s node --test --test-timeout=180000 test/ashare-research-diagnosis.test.mjs
  fi
}

set +e
env -i HOME="$HOME" PATH="$NODE_DIR:/usr/local/bin:/usr/bin:/bin" \
  ASHARE_INVESTOR_ROOT=/nonexistent-hermetic-guard \
  TACTICORE_ROOT=/nonexistent-hermetic-guard \
  bash -c "$(declare -f run_gate); MODE=$MODE REPO_ROOT='${REPO_ROOT}' NODE_DIR='${NODE_DIR}' run_gate" \
  >"$LOG_FILE" 2>&1
GATE_STATUS=$?
set -e

if (( GATE_STATUS != 0 )); then
  echo "gate: FAILED ($MODE). log: $LOG_FILE" >&2
  tail -80 "$LOG_FILE" >&2 || true
  exit "$GATE_STATUS"
fi

ELAPSED=$(( $(date +%s) - START ))
HEAD=$(git rev-parse HEAD)
TACTICORE_SUB=$(git -C submodules/TactiCore rev-parse HEAD)
LOG_SHA=$(sha256sum "$LOG_FILE" | cut -d" " -f1)
echo "GATE_RECEIPT repo=FinanceMCP mode=$MODE status=PASS head=$HEAD tacticore_sub=$TACTICORE_SUB elapsed=${ELAPSED}s log_sha256=$LOG_SHA"
