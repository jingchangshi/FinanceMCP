// P2-9: the policy FinanceMCP enforces must be the signed release vendored in
// submodules/TactiCore and generated into the checked-in v3ActiveBundle.ts.
// The signed bytes are the authority; a missing submodule is a hard failure.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SUBMODULE_ROOT = join(REPO_ROOT, 'submodules', 'TactiCore');
const RELEASE_NAME = 'v3_offensive_policy_release_v3.4.1.json';
const TACTICORE_RELEASE = join(SUBMODULE_ROOT, 'research/ashare/releases', RELEASE_NAME);

const { loadApprovedV3Policy } = await import('../build/portfolio/v3Policy.js');
const {
  V3_ACTIVE_RELEASE,
  V3_ACTIVE_RELEASE_SHA256,
  V3_ACTIVE_RELEASE_CONTENT_HASH,
} = await import('../build/contracts/generated/v3ActiveBundle.js');

/** Compare a policy field to an integer parameter.
 *
 * The release stores every parameter as a string to avoid cross-language numeric
 * formatting ambiguity; the runtime parses it. Both halves are checked: a
 * non-integer string in the release is a malformed release even if the numeric
 * value would have looked right, and a runtime fallback is caught as a mismatch. */
function integerParam(parameters, key) {
  const raw = parameters[key];
  assert.equal(typeof raw, 'string', `release parameter ${key} must be a string`);
  assert.match(raw, /^-?\d+$/, `release parameter ${key} must be an integer string, got ${JSON.stringify(raw)}`);
  const value = Number(raw);
  assert.ok(Number.isSafeInteger(value), `release parameter ${key} is out of safe integer range`);
  return value;
}

test('runtime V3 policy fields match the signed release JSON', () => {
  // A runtime override would make this test compare a different release with the
  // signed JSON — the one thing the test must not do.
  delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;

  const policy = loadApprovedV3Policy();
  const raw = readFileSync(TACTICORE_RELEASE);
  const release = JSON.parse(raw.toString('utf8'));
  const parameters = release.parameters;
  assert.deepEqual(V3_ACTIVE_RELEASE, release, 'generated bundle must carry the signed release verbatim');
  assert.equal(V3_ACTIVE_RELEASE_SHA256, createHash('sha256').update(raw).digest('hex'));
  assert.equal(V3_ACTIVE_RELEASE_CONTENT_HASH, release.content_hash);

  // Identity: the code must be enforcing the release it claims to enforce.
  assert.equal(policy.approved, true, 'the loaded policy must be approved for the account');
  assert.equal(policy.strategy_id, release.strategy.id);
  const expectedVersion = release.strategy.version.startsWith('v')
    ? release.strategy.version : `v${release.strategy.version}`;
  assert.equal(policy.version, expectedVersion);
  assert.equal(policy.content_hash, release.content_hash,
    'the runtime hash must be the signed release content hash, not a locally re-signed one');

  // Every exposed scalar/string field that has a release parameter. The mapping is
  // explicit (not derived from the interface) so a rename cannot silently make a
  // field unasserted.
  const fieldParams = {
    stock_max_positions: 'stock_max_positions',
    stock_max_single_weight_bps: 'stock_max_single_weight_bps',
    stock_risk_budget_bps: 'stock_risk_budget_per_trade_bps',
    l1_warn_drawdown_bps: 'l1_warn_drawdown_bps',
    l2_normal_trigger_drawdown_bps: 'l2_hard_lifeline_drawdown_bps',
    l2_preemptive_deconcentration_trigger_drawdown_bps: 'l2_preemptive_trigger_drawdown_bps',
    l2_deconcentration_post_breaker_equity_bps: 'l2_deconcentration_post_breaker_equity_bps',
    l2_lock_trade_days: 'l2_lock_trade_days',
    deconcentration_keep_weight_bps: 'deconcentration_keep_weight_bps',
    deconcentration_support_breakdown_confirm_days: 'deconcentration_support_breakdown_confirm_days',
    grind_tactical_slot_bps: 'grind_tactical_slot_bps',
    grind_reload_min_discount_bps: 'grind_reload_min_discount_bps',
    grind_reload_rsi14_max: 'grind_reload_rsi14_max',
    grind_reload_bias20_max_bps: 'grind_reload_bias20_max_bps',
    grind_take_profit_bps: 'grind_take_profit_bps',
    grind_drift_harvest_trigger_bps: 'grind_drift_harvest_trigger_bps',
  };
  for (const [field, key] of Object.entries(fieldParams)) {
    assert.equal(policy[field], integerParam(parameters, key),
      `${field} must equal release parameter ${key}`);
  }
  assert.equal(policy.defensive_bond_reservoir_etf, parameters.defensive_bond_reservoir_etf);
  assert.equal(policy.deconcentration_mode, parameters.deconcentration_mode);

  // Execution bounds that have no release parameter are code-defined, not signed
  // policy. They are asserted only as usable numbers, so this test does not invent
  // a release field that the signed JSON does not contain.
  for (const field of ['l2_normal_post_breaker_equity_bps', 'stock_min_order_cny', 'stock_price_cap_cny']) {
    assert.ok(Number.isSafeInteger(policy[field]) && policy[field] > 0,
      `${field} must remain a positive integer execution bound`);
  }

  // The two derived booleans must follow the release, not a stale hard-coded flag.
  assert.equal(policy.bp1_pullback_enabled, parameters.bp1_pullback_status === 'ENABLED');
  assert.equal(policy.bp2_breakout_enabled, parameters.bp2_breakout_status === 'ENABLED');
  assert.equal(policy.bp2_breakout_status, parameters.bp2_breakout_status);
});
