import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURE_PATH = join(REPO_ROOT, 'test', 'fixtures', 's5_dom_hrp_golden_parity_v1.json');

const { computeHrpCap35Allocation } = await import('../build/portfolio/hrpAllocator.js');

test('S5 Ward-HRP + OLO + 35% cap + L1 deadband matches skfolio==1.0.6 across all 156 historical dates (< 1e-10)', () => {
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
  assert.equal(fixture.case_count, 156);
  assert.equal(fixture.cases.length, 156);

  let maxRawDiff = 0;
  let maxCappedDiff = 0;
  let maxOverflowDiff = 0;
  let maxL1Diff = 0;
  let rebalanceMatches = 0;

  for (const c of fixture.cases) {
    const result = computeHrpCap35Allocation({
      assets: c.eligible_assets,
      returnsMatrix: c.returns_60d,
      maxAssetWeight: fixture.cap,
      defensiveKey: 'DEFENSIVE',
      currentWeights: c.prev_weights_for_deadband,
      deadband: fixture.l1_deadband,
    });

    for (const asset of c.eligible_assets) {
      const rawDiff = Math.abs(result.rawWeights[asset] - c.raw_hrp_weights[asset]);
      if (rawDiff > maxRawDiff) maxRawDiff = rawDiff;
      assert.ok(
        rawDiff < 1e-10,
        `${c.signal_date} ${asset} raw weight diff ${rawDiff} >= 1e-10 (got ${result.rawWeights[asset]}, expected ${c.raw_hrp_weights[asset]})`,
      );

      const capDiff = Math.abs(result.targetWeights[asset] - c.capped_weights[asset]);
      if (capDiff > maxCappedDiff) maxCappedDiff = capDiff;
      assert.ok(
        capDiff < 1e-10,
        `${c.signal_date} ${asset} capped weight diff ${capDiff} >= 1e-10`,
      );
    }

    const overflowDiff = Math.abs(result.defensiveOverflowWeight - c.defensive_overflow_weight);
    if (overflowDiff > maxOverflowDiff) maxOverflowDiff = overflowDiff;
    assert.ok(
      overflowDiff < 1e-10,
      `${c.signal_date} defensive overflow diff ${overflowDiff} >= 1e-10`,
    );

    const l1Diff = Math.abs(result.l1Distance - c.l1_distance);
    if (l1Diff > maxL1Diff) maxL1Diff = l1Diff;
    assert.ok(
      l1Diff < 1e-10,
      `${c.signal_date} L1 distance diff ${l1Diff} >= 1e-10`,
    );

    assert.equal(
      result.rebalanceTriggered,
      c.rebalance_triggered,
      `${c.signal_date} rebalance_triggered mismatch`,
    );
    rebalanceMatches += 1;
  }

  console.error(
    `[s5-hrp-parity] 156/156 matched | maxRawDiff=${maxRawDiff.toExponential(3)} maxCappedDiff=${maxCappedDiff.toExponential(3)} maxOverflowDiff=${maxOverflowDiff.toExponential(3)} maxL1Diff=${maxL1Diff.toExponential(3)}`,
  );
  assert.equal(rebalanceMatches, 156);
});
