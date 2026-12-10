import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CUTOVER_SCRIPT = join(REPO_ROOT, 'deploy/ashare/cutover-s5.sh');
const tempRoot = mkdtempSync(join(tmpdir(), 'ashare-cutover-s5-'));

after(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

const DEFAULT_MOCK_REPORT_JSON = `{
  "as_of": "20261209",
  "status": "OK",
  "admission_status": "SHADOW_ONLY",
  "can_present_as_executable": false,
  "cadence": { "rebalance_decision": "HOLD_OFF_CADENCE" },
  "legs": []
}`;

const DEFAULT_MOCK_ADMIT_STATUS_JSON = `{
  "account_id": "acct-s5",
  "admission_status": "SHADOW_ONLY",
  "can_execute_live": false
}`;

function createHarness(
  name,
  {
    envContent = 'ASHARE_PRIMARY_STRATEGY=s5\n',
    reportJson = DEFAULT_MOCK_REPORT_JSON,
    admitStatusJson = DEFAULT_MOCK_ADMIT_STATUS_JSON,
  } = {},
) {
  const root = join(tempRoot, name);
  const binDir = join(root, 'bin');
  const systemdDir = join(root, 'systemd-user');
  const logFile = join(root, 'invocations.log');
  const envFile = join(root, '.env');
  const reportFixture = join(root, 'mock-report.json');
  const admitFixture = join(root, 'mock-admit-status.json');
  const mockUpgrade = join(root, 'mock-upgrade.sh');
  const mockShadow = join(root, 'mock-shadow.sh');

  mkdirSync(binDir, { recursive: true });
  mkdirSync(systemdDir, { recursive: true });
  writeFileSync(logFile, '', 'utf8');
  writeFileSync(envFile, envContent, 'utf8');
  writeFileSync(reportFixture, reportJson, 'utf8');
  writeFileSync(admitFixture, admitStatusJson, 'utf8');

  const dockerBin = join(binDir, 'docker');
  writeFileSync(dockerBin, `#!/usr/bin/env bash
set -euo pipefail
printf 'docker %s\\n' "$*" >> "$MOCK_LOG"
if printf '%s ' "$*" | grep -q 'portfolio-s5-report'; then
  cat "$MOCK_REPORT_JSON"
elif printf '%s ' "$*" | grep -q 'portfolio-s5-admit status'; then
  cat "$MOCK_ADMIT_STATUS_JSON"
fi
`, 'utf8');
  chmodSync(dockerBin, 0o755);

  const systemctlBin = join(binDir, 'systemctl');
  writeFileSync(systemctlBin, `#!/usr/bin/env bash
set -euo pipefail
printf 'systemctl %s\\n' "$*" >> "$MOCK_LOG"
`, 'utf8');
  chmodSync(systemctlBin, 0o755);

  writeFileSync(mockUpgrade, `#!/usr/bin/env bash
set -euo pipefail
printf 'upgrade %s\\n' "$*" >> "$MOCK_LOG"
`, 'utf8');
  chmodSync(mockUpgrade, 0o755);

  writeFileSync(mockShadow, `#!/usr/bin/env bash
set -euo pipefail
printf 'shadow account=%s container=%s %s\\n' "\${ASHARE_ACCOUNT_ID:-}" "\${ASHARE_CONTAINER:-}" "$*" >> "$MOCK_LOG"
`, 'utf8');
  chmodSync(mockShadow, 0o755);

  const run = (args = []) => {
    const res = spawnSync('bash', [CUTOVER_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        MOCK_LOG: logFile,
        MOCK_REPORT_JSON: reportFixture,
        MOCK_ADMIT_STATUS_JSON: admitFixture,
        ASHARE_UPGRADE_SCRIPT: mockUpgrade,
        ASHARE_S5_SHADOW_SCRIPT: mockShadow,
        ASHARE_ENV_FILE: envFile,
        ASHARE_SYSTEMD_USER_DIR: systemdDir,
        ASHARE_CONTAINER: 'mock-ashare-container',
      },
    });
    const calls = readFileSync(logFile, 'utf8')
      .split('\n')
      .map(s => s.trim())
      .filter(Boolean);
    return { res, calls, systemdDir };
  };

  return { run, systemdDir };
}

test('cutover-s5.sh passes bash syntax check and --help', () => {
  const syntax = spawnSync('bash', ['-n', CUTOVER_SCRIPT], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);

  const help = spawnSync('bash', [CUTOVER_SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--dry-run/);
  assert.match(help.stdout, /--skip-backfill/);
  assert.match(help.stdout, /--grant-live/);
  assert.match(help.stdout, /--skip-grant/);
});

test('Case 1: --dry-run invokes upgrade.sh --dry-run and performs zero host/systemd/docker mutations', () => {
  const { run, systemdDir } = createHarness('case1-dry-run');
  const { res, calls } = run(['--dry-run', '--account', 'real-main', '--valid-days', '180', '--operator', 'ci-ops']);

  assert.equal(res.status, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
  assert.match(res.stdout, /\[DRY-RUN\] Complete\./);
  assert.equal(readdirSync(systemdDir).length, 0, 'dry-run must not create any files under SYSTEMD_USER_DIR');
  assert.equal(calls.length, 1, `expected only mock upgrade.sh --dry-run call, got: ${JSON.stringify(calls)}`);
  assert.match(calls[0], /^upgrade --revision [0-9a-f]{40} --branch .+ --dry-run$/);
  assert.equal(calls.some(c => c.startsWith('docker ') || c.startsWith('systemctl ') || c.startsWith('shadow ')), false);
});

test('Case 2: default run (no --grant-live) stays SHADOW_ONLY safely and --skip-grant is accepted as no-op alias', () => {
  const { run, systemdDir } = createHarness('case2-default-shadow');
  const { res, calls } = run(['--account', 'acct-s5']);

  assert.equal(res.status, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
  const dropinPath = join(systemdDir, 'finance-ashare-daily.service.d', 's5-primary.conf');
  assert.equal(existsSync(dropinPath), true, 'systemd drop-in must be created');
  assert.equal(calls.some(c => c.includes('portfolio-s5-admit grant')), false, 'default cutover must NOT grant live admission');
  assert.match(res.stdout, /keeping SHADOW_ONLY/);
  assert.match(res.stdout, /admission_status=SHADOW_ONLY/);

  const alias = createHarness('case2b-skip-grant-alias');
  const aliasOut = alias.run(['--account', 'acct-s5', '--skip-grant']);
  assert.equal(aliasOut.res.status, 0);
  assert.equal(aliasOut.calls.some(c => c.includes('portfolio-s5-admit grant')), false);
});

test('Case 3: --grant-live checks status first, grants when SHADOW_ONLY, and skips cleanly when already APPROVED_LIVE', () => {
  const liveReportJson = JSON.stringify({
    as_of: '20261209',
    status: 'OK',
    admission_status: 'APPROVED_LIVE',
    can_present_as_executable: true,
    cadence: { rebalance_decision: 'HOLD_OFF_CADENCE' },
    legs: [],
  });

  // 3a) Not yet admitted -> checks status then grants
  const { run, systemdDir } = createHarness('case3a-grant-live', { reportJson: liveReportJson });
  const { res, calls } = run(['--account', 'acct-s5', '--valid-days', '365', '--operator', 'release-ops', '--grant-live']);

  assert.equal(res.status, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);

  const dropinPath = join(systemdDir, 'finance-ashare-daily.service.d', 's5-primary.conf');
  assert.equal(existsSync(dropinPath), true, 'systemd drop-in must be created');
  assert.equal(
    readFileSync(dropinPath, 'utf8'),
    '[Service]\nEnvironment="ASHARE_PRIMARY_STRATEGY=s5"\n',
  );
  assert.equal(statSync(dropinPath).mode & 0o777, 0o644);

  assert.equal(calls.length, 8, `expected 8 mock tool invocations, got: ${JSON.stringify(calls)}`);
  assert.match(calls[0], /^upgrade --revision [0-9a-f]{40} --branch .+$/);
  assert.doesNotMatch(calls[0], /--dry-run/);
  assert.equal(calls[1], 'systemctl --user daemon-reload');
  assert.equal(calls[2], 'docker exec mock-ashare-container node build/cli/ashareCli.js cal-sync');
  assert.equal(calls[3], 'docker exec mock-ashare-container node build/cli/ashareCli.js etf-backfill-s5');
  assert.equal(calls[4], 'docker exec mock-ashare-container node build/cli/ashareCli.js portfolio-s5-admit status --account acct-s5');

  const grantMatch = calls[5].match(
    /^docker exec mock-ashare-container node build\/cli\/ashareCli\.js portfolio-s5-admit grant --account acct-s5 --valid-from (\S+) --valid-until (\S+) --operator release-ops --note single-track cutover to s5$/,
  );
  assert.ok(grantMatch, `unexpected grant invocation: ${calls[5]}`);
  const iso000Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/;
  assert.match(grantMatch[1], iso000Z);
  assert.match(grantMatch[2], iso000Z);
  assert.match(grantMatch[1], /T00:00:00\.000Z$/);
  const todayYmdFormatted = new Date().toISOString().slice(0, 10);
  assert.ok(
    grantMatch[1] <= `${todayYmdFormatted}T07:00:00.000Z`,
    `--valid-from (${grantMatch[1]}) must be <= ${todayYmdFormatted}T07:00:00.000Z for post-15:00 CST cutovers`,
  );
  const spanMs = Date.parse(grantMatch[2]) - Date.parse(grantMatch[1]);
  assert.ok(
    spanMs >= (365 + 4) * 86400000 && spanMs < (365 + 5) * 86400000,
    `valid_until - valid_from must cover 4d lookback + valid_days (got ${spanMs}ms)`,
  );

  assert.match(calls[6], /^shadow account=acct-s5 container=mock-ashare-container/);
  assert.equal(
    calls[7],
    'docker exec mock-ashare-container node build/cli/ashareCli.js portfolio-s5-report --account acct-s5 --format json',
  );

  assert.match(res.stdout, /as_of=20261209/);
  assert.match(res.stdout, /status=OK/);
  assert.match(res.stdout, /admission_status=APPROVED_LIVE/);
  assert.match(res.stdout, /can_present_as_executable=true/);
  assert.match(res.stdout, /rebalance_decision=HOLD_OFF_CADENCE/);
  assert.match(res.stdout, /legs\.length=0/);
  assert.match(res.stdout, /docs\/chatgpt-private-s5-prompt\.md/);

  // 3b) Already APPROVED_LIVE -> checks status and skips grant cleanly (no conflicting_admission)
  const alreadyLive = createHarness('case3b-already-live', {
    reportJson: liveReportJson,
    admitStatusJson: JSON.stringify({
      account_id: 'acct-s5',
      admission_status: 'APPROVED_LIVE',
      can_execute_live: true,
    }),
  });
  const live2 = alreadyLive.run(['--account', 'acct-s5', '--skip-backfill', '--grant-live']);
  assert.equal(live2.res.status, 0, live2.res.stderr);
  assert.match(live2.res.stdout, /already APPROVED_LIVE for acct-s5; skipping grant/);
  assert.equal(live2.calls.some(c => c.includes('portfolio-s5-admit status')), true);
  assert.equal(live2.calls.some(c => c.includes('portfolio-s5-admit grant')), false);
});

test('Case 4: refuses with non-zero exit when .env sets ASHARE_PRIMARY_STRATEGY=v3 (even in --dry-run)', () => {
  const { run, systemdDir } = createHarness('case4-v3-env-guard', {
    envContent: 'MCP_AUTH_TOKEN=\nASHARE_PRIMARY_STRATEGY=v3\n',
  });
  const { res, calls } = run(['--dry-run']);

  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /ASHARE_PRIMARY_STRATEGY=v3/);
  assert.equal(calls.length, 0, 'must abort before invoking upgrade/systemd/docker');
  assert.equal(readdirSync(systemdDir).length, 0);
});

test('Case 5: Step 8/8 diagnostic output prints reasons=["missing_asof_bar"] when report status is DEGRADED', () => {
  const { run } = createHarness('case5-degraded-reasons', {
    reportJson: JSON.stringify({
      as_of: '20261209',
      status: 'DEGRADED',
      reasons: ['missing_asof_bar'],
      admission_status: 'APPROVED_LIVE',
      can_present_as_executable: false,
      cadence: { rebalance_decision: 'HOLD_OFF_CADENCE' },
      legs: [],
    }),
  });
  const { res } = run(['--account', 'acct-s5', '--skip-backfill', '--skip-grant']);

  assert.equal(res.status, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
  assert.match(res.stdout, /status=DEGRADED/);
  assert.ok(
    res.stdout.includes('reasons=["missing_asof_bar"]'),
    `expected reasons=["missing_asof_bar"] in stdout:\n${res.stdout}`,
  );
});
