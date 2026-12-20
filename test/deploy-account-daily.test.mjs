import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentSnapshotReadiness } from '../build/portfolio/bundleRecordCli.js';

const ACCOUNT_DAILY_SCRIPT = fileURLToPath(new URL('../deploy/ashare/run-account-daily.sh', import.meta.url));

const date = '20261113';
const ready = () => ({ as_of_trade_date: date,
  data_quality: { market: { status: 'READY', as_of_trade_date: date } },
  data_lineage: { market_report_freshness: 'same_day' }, market: {},
  hotspot_research: { status: 'OK', as_of_trade_date: date,
    snapshot: { as_of: date, market_data_as_of: date }, data_state: { readiness: 'READY' } } });

test('target-date readiness rejects stale, missing and unready upstream snapshots', () => {
  assert.deepEqual(currentSnapshotReadiness(ready()), { marketReady: true, hotspotReady: true });
  for (const mutate of [
    b => { b.data_quality.market.status = 'NOT_READY'; },
    b => { b.data_quality.market.as_of_trade_date = '20261112'; },
    b => { b.data_lineage.market_report_freshness = 'missing'; },
    b => { b.market.reason = 'target_market_data_unavailable'; },
  ]) { const b = ready(); mutate(b); assert.equal(currentSnapshotReadiness(b).marketReady, false); }
  for (const mutate of [
    b => { b.hotspot_research.status = 'NOT_READY'; },
    b => { b.hotspot_research.snapshot.as_of = '20261112'; },
    b => { b.hotspot_research.snapshot.market_data_as_of = '20261112'; },
    b => { b.hotspot_research.data_state.readiness = 'NOT_READY'; },
    b => { b.hotspot_research = null; },
  ]) { const b = ready(); mutate(b); assert.equal(currentSnapshotReadiness(b).hotspotReady, false); }
  const degraded = ready();
  degraded.data_quality.market.status = 'DEGRADED';
  degraded.hotspot_research.data_state.readiness = 'DEGRADED';
  assert.deepEqual(currentSnapshotReadiness(degraded), { marketReady: true, hotspotReady: true });
});

test('account-daily defaults to the S5 strategy', () => {
  const script = readFileSync(ACCOUNT_DAILY_SCRIPT, 'utf8');
  assert.match(script, /ASHARE_PRIMARY_STRATEGY:-s5/);
});

function run(recordCode, reviewCode, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'account-daily-test-'));
  const calls = join(dir, 'calls');
  writeFileSync(join(dir, 'docker'), `#!/bin/sh\nif [ "$1" = info ]; then exit 0; fi\nprintf '%s\\n' "$*" >> "$CALLS"\ncase "$*" in\n  *investment-research-record*) [ -n "\${RECORD_JSON:-}" ] && printf '%s\\n' "$RECORD_JSON"; exit ${recordCode} ;;\n  *portfolio-daily-report*) exit \${BRIEF_CODE:-0} ;;\n  *portfolio-s5-shadow-observe*|*portfolio-s5-report*) if [ "\${MOCK_S5_ENABLED:-0}" = "1" ]; then exit "\${MOCK_S5_FAIL:-0}"; fi ;;\n  *portfolio-journal-review*) exit ${reviewCode} ;;\nesac\nexit 99\n`);
  chmodSync(join(dir, 'docker'), 0o755);
  const result = spawnSync('/bin/sh', [ACCOUNT_DAILY_SCRIPT], {
    encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CALLS: calls, ASHARE_PRIVATE_HOST_DIR: dir, ASHARE_SG_REEXEC: '1', ASHARE_PRIMARY_STRATEGY: 'v3', ...extraEnv },
  });
  return { result, calls: readFileSync(calls, 'utf8').trim().split('\n') };
}

test('scheduled record failure still runs forward review and reports record failure', () => {
  const { result, calls } = run(1, 0);
  assert.equal(result.status, 1);
  assert.equal(calls.length, 2);
  assert.match(calls[0], /investment-research-record --require-current-snapshots/);
  assert.match(calls[1], /portfolio-journal-review --record --confirm/);
  // Structured handoff: unified must use this exact path and exit code, never
  // a newest-file guess that could pick up a previous day.
  assert.match(result.stdout, /^ACCOUNT_OUT=.*account-daily-.*\.json$/m);
  assert.match(result.stdout, /^RC=1$/m);
});

test('review failure is reported after successful record', () => {
  const { result, calls } = run(0, 9);
  assert.equal(result.status, 77);
  assert.equal(calls.length, 2);
  assert.match(result.stdout, /^RC=0$/m);
});

test('an explicit expected trade date is passed to investment-research-record and daily brief', () => {
  const { result, calls } = run(0, 0, { ASHARE_EXPECTED_TRADE_DATE: '20261113' });
  assert.equal(result.status, 0);
  assert.match(calls[0], /investment-research-record --require-current-snapshots --date 20261113/);
  assert.equal(calls.length, 3);
  assert.match(calls[1], /portfolio-daily-report --account real-main --date 20261113 --format brief --output \/private\/daily-briefs\/20261113\.json/);
  assert.match(calls[2], /portfolio-journal-review --record --confirm/);
  assert.match(result.stdout, /daily brief ok \(date 20261113/);
});

test('a failed daily brief is disclosed but does not fail account-daily or the review', () => {
  const { result, calls } = run(0, 0, { ASHARE_EXPECTED_TRADE_DATE: '20261113', BRIEF_CODE: '1' });
  assert.equal(result.status, 0);
  assert.equal(calls.length, 3);
  assert.match(result.stderr, /daily brief FAILED \(exit 1\)/);
  assert.match(result.stdout, /^RC=0$/m);
});

test('S5 shadow hook stays off by default and when ASHARE_S5_SHADOW_ENABLED=0', () => {
  const { result, calls } = run(0, 0, {
    ASHARE_EXPECTED_TRADE_DATE: '20261113',
    ASHARE_S5_SHADOW_ENABLED: '0',
  });
  assert.equal(result.status, 0);
  assert.equal(calls.length, 3);
  assert.equal(calls.some(c => c.includes('portfolio-s5-')), false);
});

test('S5 shadow hook runs observe and report when ASHARE_S5_SHADOW_ENABLED=1', () => {
  const { result, calls } = run(0, 0, {
    ASHARE_EXPECTED_TRADE_DATE: '20261113',
    ASHARE_S5_SHADOW_ENABLED: '1',
    MOCK_S5_ENABLED: '1',
  });
  assert.equal(result.status, 0);
  assert.equal(calls.length, 5);
  assert.match(calls[2], /portfolio-s5-shadow-observe --account real-main --date 20261113/);
  assert.match(calls[3], /portfolio-s5-report --account real-main --date 20261113 --format json --output \/private\/daily-briefs\/s5-20261113\.json/);
  assert.match(calls[4], /portfolio-journal-review --record --confirm/);
  assert.match(result.stdout, /s5 shadow observe ok \(date 20261113/);
  assert.match(result.stdout, /s5 shadow report ok \(date 20261113/);
  assert.match(result.stdout, /^RC=0$/m);
});

test('S5 shadow failures under ASHARE_S5_SHADOW_ENABLED=1 are logged and remain non-fatal', () => {
  const { result, calls } = run(0, 0, {
    ASHARE_EXPECTED_TRADE_DATE: '20261113',
    ASHARE_S5_SHADOW_ENABLED: '1',
    MOCK_S5_ENABLED: '1',
    MOCK_S5_FAIL: '1',
  });
  assert.equal(result.status, 0);
  assert.equal(calls.length, 5);
  assert.match(result.stderr, /s5 shadow observe FAILED \(exit 1\)/);
  assert.match(result.stderr, /s5 shadow report FAILED \(exit 1\)/);
  assert.match(result.stdout, /^RC=0$/m);
});

test('single-track S5 mode skips V3 record/brief/review and writes S5 handoff JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'account-daily-s5-'));
  const calls = join(dir, 'calls');
  writeFileSync(
    join(dir, 'docker'),
    `#!/bin/sh
if [ "$1" = info ]; then exit 0; fi
printf '%s\\n' "$*" >> "$CALLS"
case "$*" in
  *portfolio-s5-shadow-observe*) printf '%s\\n' "\${MOCK_OBS_JSON:-{\\"observation\\":{\\"as_of\\":\\"20261113\\"},\\"report_summary\\":{\\"as_of\\":\\"20261113\\"},\\"inserted\\":true}}"; exit \${MOCK_OBS_RC:-0} ;;
  *portfolio-s5-report*) printf '%s\\n' '{"ok":true,"as_of":"20261113"}'; exit \${MOCK_REP_RC:-0} ;;
esac
exit 99
`,
  );
  chmodSync(join(dir, 'docker'), 0o755);

  const baseEnv = { ...process.env };
  delete baseEnv.ASHARE_EXPECTED_TRADE_DATE;

  // Without explicit date: extracts obs_date from nested report_summary.as_of / observation.as_of (no top-level .as_of)
  const res1 = spawnSync('/bin/sh', [ACCOUNT_DAILY_SCRIPT], {
    encoding: 'utf8',
    env: {
      ...baseEnv,
      PATH: `${dir}:${process.env.PATH}`,
      CALLS: calls,
      ASHARE_PRIVATE_HOST_DIR: dir,
      ASHARE_SG_REEXEC: '1',
      ASHARE_PRIMARY_STRATEGY: 's5',
    },
  });
  assert.equal(res1.status, 0, res1.stderr);
  const c1 = readFileSync(calls, 'utf8').trim().split('\n');
  assert.equal(c1.length, 2);
  assert.match(c1[0], /portfolio-s5-shadow-observe --account real-main --allow-supersede$/);
  assert.match(c1[1], /portfolio-s5-report --account real-main --date 20261113 --format json --output \/private\/daily-briefs\/s5-20261113\.json/);
  assert.equal(c1.some(c => /investment-research-record|portfolio-daily-report|portfolio-journal-review/.test(c)), false);
  assert.match(res1.stdout, /^RC=0$/m);
  const outMatch = res1.stdout.match(/^ACCOUNT_OUT=(.+)$/m);
  assert.ok(outMatch);
  const handoff = JSON.parse(readFileSync(outMatch[1], 'utf8'));
  assert.deepEqual(handoff, {
    as_of_trade_date: '20261113',
    private_output: '/private/daily-briefs/s5-20261113.json',
    strategy_mode: 's5',
  });

  // Without explicit date and without report_summary: falls back to nested observation.as_of
  writeFileSync(calls, '');
  const resObsOnly = spawnSync('/bin/sh', [ACCOUNT_DAILY_SCRIPT], {
    encoding: 'utf8',
    env: {
      ...baseEnv,
      PATH: `${dir}:${process.env.PATH}`,
      CALLS: calls,
      ASHARE_PRIVATE_HOST_DIR: dir,
      ASHARE_SG_REEXEC: '1',
      ASHARE_PRIMARY_STRATEGY: 's5',
      MOCK_OBS_JSON: '{"observation":{"as_of":"20261115"},"inserted":true}',
    },
  });
  assert.equal(resObsOnly.status, 0, resObsOnly.stderr);
  const cObsOnly = readFileSync(calls, 'utf8').trim().split('\n');
  assert.equal(cObsOnly.length, 2);
  assert.match(cObsOnly[1], /portfolio-s5-report --account real-main --date 20261115 --format json --output \/private\/daily-briefs\/s5-20261115\.json/);
  const obsOutMatch = resObsOnly.stdout.match(/^ACCOUNT_OUT=(.+)$/m);
  assert.ok(obsOutMatch);
  assert.deepEqual(JSON.parse(readFileSync(obsOutMatch[1], 'utf8')), {
    as_of_trade_date: '20261115',
    private_output: '/private/daily-briefs/s5-20261115.json',
    strategy_mode: 's5',
  });

  // With explicit date and observe failure: still runs report and exits with obs_rc
  writeFileSync(calls, '');
  const res2 = spawnSync('/bin/sh', [ACCOUNT_DAILY_SCRIPT], {
    encoding: 'utf8',
    env: {
      ...baseEnv,
      PATH: `${dir}:${process.env.PATH}`,
      CALLS: calls,
      ASHARE_PRIVATE_HOST_DIR: dir,
      ASHARE_SG_REEXEC: '1',
      ASHARE_PRIMARY_STRATEGY: 's5',
      ASHARE_EXPECTED_TRADE_DATE: '20261114',
      MOCK_OBS_RC: '2',
      MOCK_REP_RC: '0',
    },
  });
  assert.equal(res2.status, 2);
  assert.match(res2.stdout, /^RC=2$/m);
  const c2 = readFileSync(calls, 'utf8').trim().split('\n');
  assert.match(c2[0], /portfolio-s5-shadow-observe --account real-main --date 20261114/);
  assert.match(c2[1], /portfolio-s5-report --account real-main --date 20261114 --format json --output \/private\/daily-briefs\/s5-20261114\.json/);
});
