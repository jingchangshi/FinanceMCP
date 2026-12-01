import assert from 'node:assert/strict';
import test from 'node:test';

const { evaluateQualityCoreV2, QUALITY_CORE_V2_RULES } = await import('../build/ashare/qualityCore.js');

const HEALTHY_FINANCIALS = {
  roe_dt: 8.0, // annualized 8% > 6%
  eps: 1.2,
  ocf_to_profit: 80,
  bps: 5.5,
};

test('v2 age guard: report period older than 550 days is explicitly rejected', () => {
  const result = evaluateQualityCoreV2({
    ...HEALTHY_FINANCIALS,
    end_date: '20240101',
    ann_date: '20240115',
  }, '20260401');
  assert.equal(result.passed, false);
  assert.ok(result.failed_reasons.includes('STALE_OR_FUTURE_REPORT'));
  assert.ok(!result.failed_reasons.includes('LOOKAHEAD_ANN_DATE'));
});

test('v2 age guard: within-550-day PIT report with healthy factors passes', () => {
  const result = evaluateQualityCoreV2({
    ...HEALTHY_FINANCIALS,
    end_date: '20260331',
    ann_date: '20260425',
  }, '20260501');
  assert.deepEqual(result.failed_reasons, []);
  assert.equal(result.passed, true);
  assert.equal(result.roe_dt_annualized, 32);
});

test('v2 age guard: future report period is rejected without rewriting other reasons', () => {
  const result = evaluateQualityCoreV2({
    ...HEALTHY_FINANCIALS,
    end_date: '20260930',
    ann_date: '20261015',
  }, '20260501');
  assert.equal(result.passed, false);
  assert.ok(result.failed_reasons.includes('LOOKAHEAD_ANN_DATE'));
  assert.ok(result.failed_reasons.includes('STALE_OR_FUTURE_REPORT'));
});

test('v2 age guard: boundary at exactly 550 days is still accepted', () => {
  const inside = evaluateQualityCoreV2({
    ...HEALTHY_FINANCIALS,
    end_date: '20241001',
    ann_date: '20241015',
  }, '20260404');
  assert.ok(!inside.failed_reasons.includes('STALE_OR_FUTURE_REPORT'));
  assert.equal(inside.passed, true);
  assert.equal(QUALITY_CORE_V2_RULES.length, 5);
  assert.deepEqual(evaluateQualityCoreV2({
    ...HEALTHY_FINANCIALS, end_date: '20241001', ann_date: '20241015',
  }, '20260405').failed_reasons, ['STALE_OR_FUTURE_REPORT']);
});

test('v2 rejects non-existent dates and announcements earlier than the report period', () => {
  const dates = { ...HEALTHY_FINANCIALS, end_date: '20260228', ann_date: '20260305' };
  for (const [row, asOf] of [
    [{ ...dates, end_date: '20260230' }, '20260401'],
    [{ ...dates, ann_date: '20260229' }, '20260401'],
    [dates, '20260431'],
    [dates, '2026-04-01'],
  ]) {
    const result = evaluateQualityCoreV2(row, asOf);
    assert.equal(result.passed, false);
    assert.deepEqual(result.failed_reasons, ['INVALID_FINANCIAL_DATES']);
  }
  assert.deepEqual(evaluateQualityCoreV2({ ...dates, ann_date: '20260227' }, '20260401').failed_reasons, ['LOOKAHEAD_ANN_DATE']);
});
