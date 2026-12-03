import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { V3_ACTIVE_RELEASE } from '../build/contracts/generated/v3ActiveBundle.js';
import { V3_OFFENSIVE_POLICY_RELEASE_V3_2_0 } from '../build/portfolio/v3Policy.js';
import {
  describeV35RiskEvidencePrototype as describe,
  resolveV35RiskProtectionPrototype as resolve,
} from '../build/portfolio/v35RiskCapabilityPrototype.js';

const V341_HASH = '58f5b5acca881d95da364caf6c802efa936e005ce239415483283860b4db4bbe';
const AS_OF = '20261202';
const BASIS = 'v1-investable-with-wealth';
const V1 = { status: 'PROVENANCE_V1', evidence_version: 1, basis: BASIS };
const CURRENT_NAV_CENTS = 10_000_000;
const pinned = wrapper(V3_ACTIVE_RELEASE);

function wrapper(release) {
  return { release, strategy_id: release.strategy.id, version: `v${release.strategy.version.replace(/^v/, '')}`,
    content_hash: release.content_hash };
}

function canonical(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

// Self-consistent fixture bytes, explicitly NOT a signed or approved release.
function futureFixture(params = { risk_anchor_evidence: 'PROVENANCE_V1' }) {
  const { content_hash: _oldHash, ...release } = structuredClone(V3_ACTIVE_RELEASE);
  release.research_status = 'DRAFT';
  release.production_admission = 'NOT_APPROVED';
  release.strategy.version = '3.5.0';
  Object.assign(release.parameters, params);
  return wrapper({ ...release, content_hash: createHash('sha256').update(canonical(release)).digest('hex') });
}

function grant({ strategy_id, version, content_hash }, binding = 'DECLARED_PROVENANCE_V1') {
  return [{ strategy_id, version, content_hash, binding }];
}

const elapsed = Object.freeze({ circuit_breaker_status: 'L2_LOCKED', locked_until_trade_date: '20261201', updated_at: '20261130' });
const rawPeak = 20_000_000;
const unsupportedPeak = Object.freeze({ verdict: 'UNVERIFIED', basis: null, comparison: Object.freeze({
  true_hwm_nav_cents: rawPeak, work_hwm_nav_cents: rawPeak,
  work_hwm_drawdown_bps: Math.round((1 - CURRENT_NAV_CENTS / rawPeak) * 10_000), lifeline_nav_cents: 17_300_000,
}) });
const unavailableReport = {
  risk_anchor_status: 'UNVERIFIED', true_hwm_nav_cents: null, work_hwm_nav_cents: null,
  work_hwm_drawdown_bps: null, lifeline_nav_cents: null,
};

function assertWithheld(view, isV1) {
  assert.equal(view.baseline_risk_evaluation_allowed, false);
  assert.equal(view.withhold_anchor_and_strategy_state_writes, true);
  assert.equal(view.withhold_risk_based_legs, true);
  assert.deepEqual(view.report, isV1 ? { ...unavailableReport, risk_evidence_version: 1 } : unavailableReport);
}

test('pinned V3.4.1 maps to V1 without editing release bytes; masked wrapper cannot enter legacy routing', () => {
  assert.equal(pinned.version, 'v3.4.1');
  assert.equal(pinned.content_hash, V341_HASH);
  assert.equal(pinned.release.parameters.risk_anchor_evidence, undefined);
  assert.deepEqual(resolve(pinned), V1);
  const masked = { ...pinned, version: 'v3.5.0' };
  const protection = resolve(masked, grant(masked));
  assert.deepEqual(protection, { status: 'REJECTED', reason: 'IDENTITY_MISMATCH' });
  assertWithheld(describe({ protection, asOf: AS_OF, anchor: unsupportedPeak, recorded: null }), false);
  const forged = { ...masked, release: { ...masked.release, strategy: { ...masked.release.strategy, version: '3.5.0' } } };
  assert.deepEqual(resolve(forged, grant(forged)), { status: 'REJECTED', reason: 'INVALID_RELEASE' });
});

test('future capability is explicit even for a canonical, exactly trusted fixture identity', () => {
  const supported = futureFixture();
  assert.deepEqual(resolve(supported), { status: 'REJECTED', reason: 'UNKNOWN_IDENTITY' });
  assert.deepEqual(resolve(supported, grant(supported)), V1);
  for (const [params, reason] of [
    [{}, 'CAPABILITY_REQUIRED'],
    [{ risk_anchor_evidence: 'PROVENANCE_V2' }, 'UNKNOWN_RISK_CAPABILITY'],
    [{ risk_anchor_evidence: 'provenance_v1' }, 'UNKNOWN_RISK_CAPABILITY'],
    [{ risk_anchor_evidence: 'PROVENANCE_V1', risk_anchor_evidence_allow_legacy: 'true' }, 'UNKNOWN_RISK_CAPABILITY'],
    [{ risk_anchor_evidence: 'PROVENANCE_V1', treat_wealth_as_cash_equivalent: 'false' }, 'INCOMPATIBLE_PROTECTION_PROFILE'],
    [{ risk_anchor_evidence: 'PROVENANCE_V1', drawdown_control_mode: 'HARD_STEP_LOCK' }, 'INCOMPATIBLE_PROTECTION_PROFILE'],
    [{ risk_anchor_evidence: 'PROVENANCE_V1', l2_lock_trade_days: '5' }, 'INCOMPATIBLE_PROTECTION_PROFILE'],
  ]) {
    const candidate = futureFixture(params);
    assert.deepEqual(resolve(candidate, grant(candidate)), { status: 'REJECTED', reason });
  }
});

test('both compatible identities withhold an unverified peak and preserve recorded L2 even past expiry', () => {
  const future = futureFixture();
  for (const protection of [resolve(pinned), resolve(future, grant(future))]) {
    const open = describe({ protection, asOf: AS_OF, anchor: unsupportedPeak, recorded: null });
    assertWithheld(open, true);
    assert.equal(open.retained_l2, null, 'unknown drawdown must not make a new lock');
    const locked = describe({ protection, asOf: AS_OF, anchor: unsupportedPeak, recorded: elapsed });
    assertWithheld(locked, true);
    assert.deepEqual(locked.retained_l2, { locked_until_trade_date: '20261201' });
    const beforeRecord = describe({ protection, asOf: '20261127', anchor: unsupportedPeak, recorded: elapsed });
    assertWithheld(beforeRecord, true);
    assert.equal(beforeRecord.retained_l2, null, 'do not backdate the lock');
  }
});

test('a rejected or archive-only release cannot weaken an existing protected state', () => {
  const archive = wrapper(V3_OFFENSIVE_POLICY_RELEASE_V3_2_0);
  const undecided = futureFixture({ risk_anchor_evidence: 'PROVENANCE_V2' });
  const archival = resolve(archive, grant(archive, 'ARCHIVE_LEGACY'));
  assert.deepEqual(archival, { status: 'ARCHIVE_RESEARCH_ONLY' });
  for (const protection of [archival, resolve(undecided, grant(undecided))]) {
    const view = describe({ protection, asOf: AS_OF, anchor: { ...unsupportedPeak, verdict: 'VERIFIED', basis: BASIS }, recorded: elapsed });
    assertWithheld(view, false);
    assert.deepEqual(view.retained_l2, { locked_until_trade_date: '20261201' });
  }
});

test('compatible verified metrics pass through without resetting true/work peaks or inferring execution', () => {
  const future = futureFixture();
  const comparison = Object.freeze({ true_hwm_nav_cents: 13_000_000, work_hwm_nav_cents: 12_500_000,
    work_hwm_drawdown_bps: 2000, lifeline_nav_cents: 10_812_500 });
  const anchor = Object.freeze({ verdict: 'VERIFIED', basis: BASIS, comparison });
  for (const protection of [resolve(pinned), resolve(future, grant(future))]) {
    const input = { protection, asOf: AS_OF, anchor, recorded: elapsed };
    const view = describe(input);
    assert.equal(view.baseline_risk_evaluation_allowed, true);
    assert.equal(view.withhold_anchor_and_strategy_state_writes, false);
    assert.deepEqual(view.report, { ...comparison, risk_anchor_status: 'VERIFIED', risk_evidence_version: 1 });
    assert.equal(elapsed.locked_until_trade_date, '20261201', 'eligible evaluation is not an unlock or write');
    assertWithheld(describe({ ...input, anchor: { ...anchor, basis: 'v1-investable' } }), true);
    assertWithheld(describe({ ...input, anchor: { ...anchor, comparison: { ...comparison, work_hwm_drawdown_bps: NaN } } }), true);
  }
});
