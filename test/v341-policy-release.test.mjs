import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// v3.4.1 防守蓄水池路由：已签 JSON 必须通过 strict schema，并在运行时映射为
// CASH_EQUIVALENT + treat_wealth_as_cash_equivalent=true。v3.4.0 缺省仍为 TREASURY_ETF。
const V341_PATH = '/home/jcshi/workspace/AShareInvestor/docs/v3-offensive-system/fee-profiles/v3_offensive_policy_release_v3.4.1.json';
const V340_PATH = '/home/jcshi/workspace/AShareInvestor/docs/v3-offensive-system/fee-profiles/v3_offensive_policy_release_v3.4.0.json';
const V341_HASH = '58f5b5acca881d95da364caf6c802efa936e005ce239415483283860b4db4bbe';
const V340_HASH = 'de6879a2ea178453a7772bd51dbf0e4418380ff7d4f8f4bfd4d4904c9f128ebb';

const dir = mkdtempSync(join(tmpdir(), 'ashare-v341-policy-'));
process.env.ASHARE_DATA_DIR = dir;
process.env.ASHARE_DB_PATH = join(dir, 'ashare.sqlite');
process.env.ASHARE_PORTFOLIO_DB_PATH = join(dir, 'portfolio.sqlite');
delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;
delete process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
delete process.env.ASHARE_V3_ADMISSION_DB;

const { loadApprovedV3Policy, validateV340Parameters, validateV341Parameters, findForbiddenB2Keys } = await import('../build/portfolio/v3Policy.js');

function loadRelease(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function withPolicyEnv(releasePath, hash, fn) {
  const savedPath = process.env.ASHARE_V3_POLICY_RELEASE_PATH;
  const savedAllowed = process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
  process.env.ASHARE_V3_POLICY_RELEASE_PATH = releasePath;
  process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES = hash;
  try {
    return fn();
  } finally {
    if (savedPath === undefined) delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;
    else process.env.ASHARE_V3_POLICY_RELEASE_PATH = savedPath;
    if (savedAllowed === undefined) delete process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
    else process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES = savedAllowed;
  }
}

test('v3.4.1 signed release passes strict schema and loads as CASH_EQUIVALENT', t => {
  if (!existsSync(V341_PATH)) {
    t.skip(`v3.4.1 release missing at ${V341_PATH}`);
    return;
  }
  const release = loadRelease(V341_PATH);
  assert.equal(release.strategy.version, '3.4.1');
  assert.equal(release.content_hash, V341_HASH);
  assert.deepEqual(validateV341Parameters(release.parameters), []);
  assert.deepEqual(findForbiddenB2Keys(release.parameters), []);
  assert.equal(release.parameters.defensive_reservoir_mode, 'CASH_EQUIVALENT');
  assert.equal(release.parameters.treat_wealth_as_cash_equivalent, 'true');

  const policy = withPolicyEnv(V341_PATH, V341_HASH, () => loadApprovedV3Policy({ asOf: '20261130' }));
  assert.equal(policy.version, 'v3.4.1');
  assert.equal(policy.content_hash, V341_HASH);
  assert.equal(policy.defensive_reservoir_mode, 'CASH_EQUIVALENT');
  assert.equal(policy.treat_wealth_as_cash_equivalent, true);
  assert.deepEqual(policy.override_diagnostics, []);
  assert.equal(policy.runtime_can_open, true);
  // The treasury ETF route remains present as the explicit switch/fallback.
  assert.equal(policy.defensive_bond_reservoir_etf, '159649.SZ');
  assert.equal(policy.defensive_bond_reservoir_fallback_etf, '511260.SH');
  assert.equal(policy.defensive_bond_reservoir_tertiary_etf, '511010.SH');
  // Risk controls are untouched by the reservoir amendment.
  assert.equal(policy.drawdown_control_mode, 'TWO_STAGE_GRADUAL');
  assert.equal(policy.drawdown_stage1_bps, 800);
  assert.equal(policy.drawdown_stage2_bps, 1100);
  assert.equal(policy.drawdown_lock_trigger_bps, 1350);
  assert.equal(policy.ice10_equity_bps, 3500);
});

test('v3.4.0 release remains byte-compatible and defaults to TREASURY_ETF', t => {
  if (!existsSync(V340_PATH)) {
    t.skip(`v3.4.0 release missing at ${V340_PATH}`);
    return;
  }
  const release = loadRelease(V340_PATH);
  assert.equal(release.content_hash, V340_HASH);
  assert.deepEqual(validateV340Parameters(release.parameters), []);
  assert.equal(release.parameters.defensive_reservoir_mode, undefined);

  const policy = withPolicyEnv(V340_PATH, V340_HASH, () => loadApprovedV3Policy({ asOf: '20261130' }));
  assert.equal(policy.version, 'v3.4.0');
  assert.equal(policy.defensive_reservoir_mode, 'TREASURY_ETF');
  assert.equal(policy.treat_wealth_as_cash_equivalent, false);
});

test('v3.4.1 schema rejects an invalid mode, missing wealth switch, and B2 keys', t => {
  if (!existsSync(V341_PATH)) {
    t.skip(`v3.4.1 release missing at ${V341_PATH}`);
    return;
  }
  const release = loadRelease(V341_PATH);

  const badMode = structuredClone(release);
  badMode.parameters.defensive_reservoir_mode = 'CASH';
  assert.ok(validateV341Parameters(badMode.parameters).some(e => e.includes('defensive_reservoir_mode')));

  const badWealth = structuredClone(release);
  badWealth.parameters.treat_wealth_as_cash_equivalent = 'false';
  assert.ok(validateV341Parameters(badWealth.parameters).some(e => e.includes('treat_wealth_as_cash_equivalent')));

  const badB2 = structuredClone(release);
  badB2.parameters.b2_macro_tilt = 'true';
  assert.deepEqual(findForbiddenB2Keys(badB2.parameters), ['b2_macro_tilt']);
  assert.equal(validateV341Parameters(badB2.parameters).some(e => e.startsWith('forbidden_b2_param:')), true);
});
