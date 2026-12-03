import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  buildEtfTechnicalSnapshot, buildQfqOhlcv, calculateEtfHoldingCost, eastmoneyEtfResearchCommission,
} from '../build/ashare/etfTechnicals.js';
import { ETF_CANDIDATE_DECLARATIONS, V3_GOLD_CORE_ETFS } from '../build/ashare/etfDeclarations.js';
import { evaluateV35ShadowGate } from '../build/portfolio/v35ShadowGate.js';

// Synthetic primitive conformance only, not a signed-policy or portfolio replay. The
// dates stand for known closed sessions in the fixture; no DB, broker or live provider.
const DATES = [];
for (let day = Date.UTC(2024, 0, 2); DATES.length < 136; day += 86_400_000) {
  const d = new Date(day);
  if (d.getUTCDay() > 0 && d.getUTCDay() < 6) DATES.push(d.toISOString().slice(0, 10).replaceAll('-', ''));
}
const AS_OF = DATES[134];
const SCHEMA = 'v35-etf-primitive-synthetic-parity/1';

function adjustedBar(close, i, vol = 1000 + i) {
  const open = close + i % 3 - 1;
  return { trade_date: DATES[i], open, high: Math.max(open, close) + 1.5, low: Math.min(open, close) - 1.25, close, vol };
}

const closes = Array.from({ length: 135 }, (_, i) => 100 + (i * 7) % 13 - Math.floor(i / 3));
closes.splice(-11, 11, 73, 70, 68, 65, 63, 61, 59, 58, 59, 61, 65);
const splitQfq = closes.map((close, i) => adjustedBar(close, i));
const splitRaw = splitQfq.map((bar, i) => {
  const adj_factor = i < 70 ? 1 : 2;
  return {
    ...bar, open: bar.open * 2 / adj_factor, high: bar.high * 2 / adj_factor,
    low: bar.low * 2 / adj_factor, close: bar.close * 2 / adj_factor, adj_factor,
  };
});
// Excluded bars cannot break readiness, seed the EMA, or set the QFQ denominator.
const future = { ...splitRaw.at(-1), trade_date: DATES[135], adj_factor: 9, close: null };
const split = [future, ...splitRaw.toReversed().map((bar, i) => i >= 130 ? { ...bar, adj_factor: null } : bar), future];

function history(prices, { width = 2.75, vol = 1000 } = {}) {
  return prices.map((close, i) => ({
    trade_date: DATES[i + 5], open: close, high: close + width / 2, low: close - width / 2,
    close, vol, adj_factor: 1,
  }));
}

function divergenceHistory(daysAfterLow, tie = false) {
  const tail = Array.from({ length: 30 }, (_, i) => Math.max(tie ? 70 : 0, 90 - i * 0.725));
  return history([
    ...Array(74 - daysAfterLow).fill(100), ...Array(12).fill(70), ...Array(14).fill(90),
    ...tail, ...Array(daysAfterLow).fill(tail.at(-1)),
  ]);
}

function decimalFlatHistory(close, withSplit = false) {
  const span = close / 100;
  return history(Array(130).fill(close)).map((bar, i) => {
    const rawScale = withSplit && i < 65 ? 2 : 1;
    // Change the high/low asymmetry while keeping TR exactly 2% in real arithmetic.
    const tilt = i % 2 === 0 ? span / 2 : -span / 2;
    return {
      ...bar,
      open: close * rawScale,
      high: (close + span + tilt) * rawScale,
      low: (close - span + tilt) * rawScale,
      close: close * rawScale,
      vol: i >= 125 ? 200 : 100,
      adj_factor: withSplit && i >= 65 ? 2 : 1,
    };
  });
}

const exactFlatCases = [
  ['flatNearCent', 0.061, false],
  ['flatDecimalWithSplit', 3.91, true],
  ['flatLargeDecimalWithSplit', 123.456, true],
];
const replace = (bars, index, changes) => bars.map((bar, i) => i === index ? { ...bar, ...changes } : bar);
const snapshots = {
  split: { bars: split, as_of: AS_OF },
  flat: { bars: history(Array(130).fill(16), { width: 0, vol: 0 }), as_of: AS_OF },
  ...Object.fromEntries(exactFlatCases.map(([name, close, withSplit]) => [
    name, { bars: decimalFlatHistory(close, withSplit), as_of: AS_OF },
  ])),
  lowAtr: { bars: history([...Array(129).fill(10), 10.000001], { width: 0 }), as_of: AS_OF },
  uptrend: { bars: history(Array.from({ length: 130 }, (_, i) => 80 + i / 4)), as_of: AS_OF },
  knife: { bars: history(Array.from({ length: 130 }, (_, i) => 110 - i / 4)), as_of: AS_OF },
  breakdown: { bars: history([...Array(125).fill(100), 70, 71, 72, 73, 74]), as_of: AS_OF },
  jaggedBear: { bars: history([...Array(120).fill(100), 95, 90, 85, 80, 75, 70, 65, 60, 55, 80]), as_of: AS_OF },
  crossDay5: { bars: history([...Array(125).fill(16), ...Array(5).fill(17)]), as_of: AS_OF },
  crossDay6: { bars: history([...Array(124).fill(16), ...Array(6).fill(17)]), as_of: AS_OF },
  divergenceDay10: { bars: divergenceHistory(9), as_of: AS_OF },
  divergenceDay11: { bars: divergenceHistory(10), as_of: AS_OF },
  divergenceTiedLow: { bars: divergenceHistory(9, true), as_of: AS_OF },
  missingFactor: { bars: replace(splitRaw, 50, { adj_factor: null }), as_of: AS_OF },
  stale: { bars: splitRaw.slice(0, -1), as_of: AS_OF },
  duplicate: { bars: [...splitRaw, splitRaw[60]], as_of: AS_OF },
};

const standard = { commission_rate: 0.00025, commission_min_cents: 500 };
const superEtf = { commission_rate: 0.00005, commission_min_cents: 0 };
const costBase = { trade_cents: 500_000, annual_ter_bps: 60, slippage_bps: 5 };
const costs = {
  super5000: { ...costBase, ...superEtf }, standard5000: { ...costBase, ...standard },
  standard20000: { ...costBase, ...standard, trade_cents: 2_000_000 },
  standard40000: { ...costBase, ...standard, trade_cents: 4_000_000 },
  missingSlippage: { ...costBase, ...superEtf, slippage_bps: null },
  missingTer: { ...costBase, ...superEtf, annual_ter_bps: null },
  zeroTrade: { ...costBase, ...superEtf, trade_cents: 0 },
  zeroCost: { ...costBase, commission_rate: 0, commission_min_cents: 0, annual_ter_bps: 0, slippage_bps: 0 },
};

function snapshot({ bars, as_of }) { return buildEtfTechnicalSnapshot(bars, as_of); }
function near(actual, expected, label, tol = 1e-9) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= tol, `${label}: ${actual} vs ${expected}`);
}
function assertNotReady(snapshotResult, reason) {
  assert.equal(snapshotResult.status, 'NOT_READY');
  assert.equal(snapshotResult.reason, reason);
  for (const key of ['technical_regime', 'macd_phase', 'macd_golden_cross_5d', 'macd_bull_divergence_10d',
    'dif', 'dea', 'hist', 'norm_hist', 'hist_slope_3d', 'ma5', 'ma20', 'ma60',
    'ma20_slope_5d_bps', 'rsi14', 'atr14', 'vol_ratio_5_20']) assert.equal(snapshotResult[key], null, key);
}
function assertExactFlat(s, close, label) {
  assert.equal(s.status, 'READY', label);
  assert.equal(s.bars_used, 130, label);
  assert.equal(s.adj_complete, true, label);
  for (const key of ['close', 'ma5', 'ma10', 'ma20', 'ma60']) assert.equal(s[key], close, `${label}.${key}`);
  assert.equal(s.ma20_slope_5d_bps, 0, label);
  for (const key of ['dif', 'dea', 'hist', 'norm_hist', 'hist_slope_3d', 'rsi14_delta_3d']) {
    assert.equal(s[key], 0, `${label}.${key}`);
  }
  assert.equal(s.macd_phase, 'BULL_EXPAND', label);
  assert.equal(s.macd_golden_cross_5d, false, label);
  assert.equal(s.macd_bull_divergence_10d, false, label);
  assert.equal(s.technical_regime, 'NEUTRAL_RANGE', label);
  assert.equal(s.rsi14, 50, label);
  // All previous closes equal the current close and each bar straddles it.
  // Thus all TRs equal the H-L width and retain it after Wilder smoothing.
  near(s.atr14, close * 0.02, `${label}.atr14`, 1e-12);
  assert.ok(s.atr14 > close * 1e-4, label);
  assert.equal(s.safe_atr, s.atr14, label);
  near(s.atr_pct, 0.02, `${label}.atr_pct`, 1e-12);
  assert.equal(s.vol_ratio_5_20, 200 / 125, label);
}

function assertParity(actual, counterpart, label) {
  if (typeof actual === 'number') {
    assert.equal(typeof counterpart, 'number', label);
    near(actual, counterpart, label, 1e-6);
  } else if (Array.isArray(actual)) {
    assert.ok(Array.isArray(counterpart), label);
    assert.equal(actual.length, counterpart.length, label);
    actual.forEach((x, i) => assertParity(x, counterpart[i], `${label}[${i}]`));
  } else if (actual !== null && typeof actual === 'object') {
    assert.ok(counterpart && typeof counterpart === 'object', label);
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(counterpart).sort(), label);
    for (const [key, value] of Object.entries(actual)) assertParity(value, counterpart[key], `${label}.${key}`);
  } else {
    assert.equal(actual, counterpart, label);
  }
}

const [option, path, ...extras] = process.argv.slice(2);
assert.ok(extras.length === 0 && (option === undefined || (option === '--emit-python-input' && path === undefined)
  || (option === '--python-parity' && path)), 'expected --emit-python-input or --python-parity <synthetic-output.json>');

if (option === '--emit-python-input') {
  process.stdout.write(JSON.stringify({ schema: SCHEMA, snapshots, qfq: snapshots.split, costs }) + '\n');
} else {
  test('QFQ uses the latest 130 PIT bars, adjusts every OHLC field and leaves volume unchanged', () => {
    const before = structuredClone(split);
    const result = buildQfqOhlcv(split, AS_OF);
    assert.deepEqual(result, {
      as_of_trade_date: AS_OF, bars_used: 130, adj_complete: true, status: 'READY', reason: null,
      bars: splitQfq.slice(-130),
    });
    assert.deepEqual(split, before, 'caller array and bars are unchanged');
    assert.deepEqual(snapshot(snapshots.split), buildEtfTechnicalSnapshot(splitRaw.slice(-130), AS_OF));
  });

  test('independent exact-rational oracle: seeded EMA/DEA, Wilder RSI/ATR, moving averages and MACD recovery', () => {
    const s = snapshot(snapshots.split);
    assert.equal(s.status, 'READY');
    const expected = {
      dif: -2.5940263075987593, dea: -2.5477312219975086, hist: -0.09259017120250135,
      ma5: 60.4, ma20: 64.8, ma60: 71.46666666666667, ma20_slope_5d_bps: -342.77198211624443,
      atr14: 6.276565896980148, safe_atr: 6.276565896980148, norm_hist: -0.014751724545272338,
      hist_slope_3d: 0.06277430598726591, rsi14: 49.2666157587566,
    };
    for (const [key, value] of Object.entries(expected)) near(s[key], value, key);
    assert.equal(s.macd_phase, 'BEAR_RECOVERING');
    assert.equal(s.technical_regime, 'STABILIZING_REBOUND');
    assert.equal(s.macd_golden_cross_5d, false);
    assert.equal(s.macd_bull_divergence_10d, true);
    near(s.vol_ratio_5_20, 1132 / 1124.5, 'unchanged volume ratio');
  });

  test('normalization uses the close-scaled floor; zero volume stays unknown and flat RSI is neutral', () => {
    const tiny = snapshot(snapshots.lowAtr);
    assert.equal(tiny.status, 'READY');
    near(tiny.atr14, 7.142857142857142e-8, 'ATR from final one-micro-unit move', 1e-13);
    near(tiny.safe_atr, 0.0010000001, 'close-scaled floor', 1e-13);
    near(tiny.norm_hist, 0.00012763531487179614, 'normalized histogram');
    const flat = snapshot(snapshots.flat);
    assert.equal(flat.status, 'READY');
    assert.equal(flat.atr14, 0);
    assert.equal(flat.rsi14, 50);
    assert.equal(flat.vol_ratio_5_20, null);
    assert.equal(flat.macd_golden_cross_5d, false, 'equality is not a positive cross');
    assert.equal(flat.technical_regime, 'NEUTRAL_RANGE');
  });

  test('exact decimal-flat adjusted closes are neutral with exact means and unchanged ATR, RSI and volume', () => {
    for (const [name, close] of exactFlatCases) assertExactFlat(snapshot(snapshots[name]), close, name);
  });

  test('regime precedence separates falling knife from breakdown and recognizes a confirmed uptrend', () => {
    for (const [name, phase, state] of [
      ['knife', 'BEAR_ACCELERATING', 'FALLING_KNIFE'],
      ['breakdown', 'BEAR_ACCELERATING', 'BREAKDOWN_EXIT'],
      ['uptrend', 'BULL_DECEL', 'UPTREND_CONFIRMED'],
    ]) {
      const s = snapshot(snapshots[name]);
      assert.equal(s.status, 'READY', name);
      assert.equal(s.macd_phase, phase, name);
      assert.equal(s.technical_regime, state, name);
    }
  });

  test('positive slope alone does not produce bearish recovery', () => {
    const { bars } = snapshots.jaggedBear;
    const before = snapshot({ bars: bars.slice(0, -1).concat({ ...bars[0], trade_date: DATES[4] }), as_of: DATES[133] });
    const now = snapshot(snapshots.jaggedBear);
    assert.equal(before.status, 'READY');
    assert.equal(now.status, 'READY');
    assert.ok(now.hist > before.hist && now.hist_slope_3d > 0.04);
    assert.equal(now.macd_phase, 'BEAR_ACCELERATING', 'strict three-bar ordering is required');
  });

  test('positive cross expires after 5 sessions; strict prototype divergence expires after 10', () => {
    for (const [name, field, expected] of [
      ['crossDay5', 'macd_golden_cross_5d', true], ['crossDay6', 'macd_golden_cross_5d', false],
      ['divergenceDay10', 'macd_bull_divergence_10d', true], ['divergenceDay11', 'macd_bull_divergence_10d', false],
      ['divergenceTiedLow', 'macd_bull_divergence_10d', false],
    ]) {
      const s = snapshot(snapshots[name]);
      assert.equal(s.status, 'READY', name);
      assert.equal(s[field], expected, name);
    }
  });

  test('bad selected bars never produce a signal or get replaced by older good bars', () => {
    for (const [name, reason] of [['stale', 'AS_OF_BAR_MISSING'], ['duplicate', 'DUPLICATE_TRADE_DATE'],
      ['missingFactor', 'INCOMPLETE_ADJUSTMENT']]) assertNotReady(snapshot(snapshots[name]), reason);
    for (const factor of [null, 0, -1, NaN, Infinity]) {
      assertNotReady(buildEtfTechnicalSnapshot(replace(splitRaw, 134, { adj_factor: factor }), AS_OF), 'INCOMPLETE_ADJUSTMENT');
    }
    for (const changes of [{ open: null }, { low: 999 }, { high: NaN }, { close: 0 }, { vol: -1 }]) {
      assertNotReady(buildEtfTechnicalSnapshot(replace(splitRaw, 60, changes), AS_OF), 'INVALID_OHLCV');
    }
    assertNotReady(buildEtfTechnicalSnapshot(replace(splitRaw, 60, { adj_factor: Number.MIN_VALUE }), AS_OF), 'INVALID_ADJUSTED_OHLC');
    assertNotReady(buildEtfTechnicalSnapshot(splitRaw.slice(-129), AS_OF), 'INSUFFICIENT_BARS');
    assertNotReady(buildEtfTechnicalSnapshot(splitRaw, '20240230'), 'INVALID_AS_OF');
  });

  test('THC uses round-trip commission and slippage, commission floor and explicit TER', () => {
    assert.deepEqual(eastmoneyEtfResearchCommission('159205.SZ'), superEtf);
    assert.deepEqual(eastmoneyEtfResearchCommission('159321.SZ'), superEtf, 'fee tier does not establish gold exposure');
    assert.deepEqual(eastmoneyEtfResearchCommission('518880.SH'), standard);
    for (const [name, commissionCents, roundTripPlusSlipBps] of [
      ['super5000', 25, 11], ['standard5000', 500, 30], ['standard20000', 500, 15], ['standard40000', 1000, 15],
    ]) {
      const result = calculateEtfHoldingCost(costs[name]);
      assert.equal(result.status, 'READY', name);
      assert.equal(result.commission_cents, commissionCents, name);
      near(result.holding_ter_bps, 60 * 180 / 365, `${name} prorated TER`);
      near(result.thc_bps, roundTripPlusSlipBps + 60 * 180 / 365, `${name} total`);
    }
    for (const [name, reason] of [['missingSlippage', 'SLIPPAGE_UNAVAILABLE'], ['missingTer', 'TER_UNAVAILABLE'], ['zeroTrade', 'INVALID_COST_INPUT']]) {
      const actual = calculateEtfHoldingCost(costs[name]);
      assert.equal(actual.status, 'NOT_READY', name);
      assert.equal(actual.reason, reason, name);
      assert.equal(actual.thc_bps, null, name);
    }
    assert.equal(calculateEtfHoldingCost(costs.zeroCost).thc_bps, 0, 'zero is not a missing input');
  });

  // A synthetic signed-off calendar fixture includes a weekend and a weekday closure.
  // The helper consumes a verified sequence and a separate dependency result; it does
  // not establish calendar completeness, validate cash coverage or size actual orders.
  const SESSIONS = ['20240425', '20240426', '20240429', '20240430', '20240502', '20240503', '20240506'];
  function gridSell(session, overrides = {}) {
    return {
      side: 'SELL', proposed_quantity: 800, technical_regime: snapshot(snapshots.split).technical_regime,
      reason_codes: ['P3_REGIME_ALIGN_CLEAR_NON_TARGET'], crash_override: false, l2_locked: false,
      p0_reduce_applied: false, nondeferrable_quantity: 300, histogram_condition_met: true,
      as_of_trade_date: SESSIONS[session],
      grace: { first_trade_date: SESSIONS[1], verified_open_trade_dates: SESSIONS },
      previous_stop: {
        frozen_trade_date: SESSIONS[session - 1], basis_trade_date: SESSIONS[session], close_milli: 3175, stop_milli: 3100,
      },
      ...overrides,
    };
  }

  test('shadow grid recovery defers only discretionary lots for up to five open sessions', () => {
    const report = gridSell(5);
    const original = structuredClone(report);
    const first = evaluateV35ShadowGate(gridSell(1));
    assert.equal(first.grace_session, 1);
    const fifth = evaluateV35ShadowGate(report);
    assert.deepEqual(fifth, {
      outcome: 'DEFER_DISCRETIONARY', reason: 'REBOUND_GRACE', model_quantity: 300,
      deferred_quantity: 500, grace_session: 5,
    });
    const equalStop = { ...report.previous_stop, close_milli: report.previous_stop.stop_milli };
    assert.equal(evaluateV35ShadowGate({ ...report, previous_stop: equalStop }).outcome, 'DEFER_DISCRETIONARY',
      'touching the prior stop is not a strict close breach');
    assert.deepEqual(evaluateV35ShadowGate(report), fifth, 'a rerun does not restart the episode');
    assert.deepEqual(report, original, 'the research gate does not persist or mutate state');
    assert.deepEqual(evaluateV35ShadowGate(gridSell(6)), {
      outcome: 'UNCHANGED', reason: 'GRACE_EXPIRED', model_quantity: 800,
      deferred_quantity: 0, grace_session: 6,
    });
  });

  test('shadow grid deferral is unavailable if stops, calendar, dependencies or technical data fail', () => {
    const open = gridSell(5);
    for (const [overrides, reason] of [
      [{ technical_regime: null }, 'TECHNICAL_EVIDENCE_MISSING'],
      [{ histogram_condition_met: false }, 'HISTOGRAM_CONDITION_UNMET'],
      [{ nondeferrable_quantity: null }, 'DEPENDENCY_UNVERIFIED'],
      [{ nondeferrable_quantity: 301 }, 'DEPENDENCY_UNVERIFIED'],
      [{ nondeferrable_quantity: 800 }, 'NO_DISCRETIONARY_QUANTITY'],
      [{ grace: null }, 'GRACE_UNVERIFIED'],
      [{ grace: { ...open.grace, verified_open_trade_dates: SESSIONS.toReversed() } }, 'GRACE_UNVERIFIED'],
      [{ previous_stop: null }, 'PRIOR_STOP_UNVERIFIED'],
      [{ previous_stop: { ...open.previous_stop, frozen_trade_date: open.as_of_trade_date } }, 'PRIOR_STOP_UNVERIFIED'],
      [{ previous_stop: { ...open.previous_stop, frozen_trade_date: SESSIONS[3] } }, 'PRIOR_STOP_UNVERIFIED'],
      [{ previous_stop: { ...open.previous_stop, frozen_trade_date: '20240501' } }, 'PRIOR_STOP_UNVERIFIED'],
      [{ previous_stop: { ...open.previous_stop, basis_trade_date: SESSIONS[4] } }, 'PRIOR_STOP_UNVERIFIED'],
      [{ previous_stop: { ...open.previous_stop, close_milli: 3099 } }, 'PRIOR_STOP_BREACHED'],
    ]) {
      const result = evaluateV35ShadowGate({ ...open, ...overrides });
      assert.equal(result.outcome, 'UNCHANGED', reason);
      assert.equal(result.reason, reason);
      assert.equal(result.model_quantity, 800, reason);
      assert.equal(result.deferred_quantity, 0, reason);
    }
  });

  test('shadow P0, L2 and crash bypass an otherwise eligible grid grace without changing the model quantity', () => {
    for (const posture of [
      { p0_reduce_applied: true }, { l2_locked: true }, { crash_override: true },
      { reason_codes: ['P3_REGIME_ALIGN_CLEAR_NON_TARGET+P0_DRAWDOWN_GRADUAL_CAP'] },
    ]) {
      const result = evaluateV35ShadowGate(gridSell(5, posture));
      assert.deepEqual(result, {
        outcome: 'BYPASS', reason: 'MANDATORY_PROTECTION', model_quantity: 800,
        deferred_quantity: 0, grace_session: null,
      });
    }
    assert.equal(evaluateV35ShadowGate(gridSell(5, { p0_reduce_applied: null })).reason, 'RISK_POSTURE_UNKNOWN');
  });

  test('shadow gold knife vetoes a hypothetical chassis BUY and does not create a SELL', () => {
    // This asserts only the static R1 declaration and the pure BUY veto. The
    // market-metadata identity gate, old-position band and min ¥5k sizing are not wired.
    assert.deepEqual(V3_GOLD_CORE_ETFS, ['518880.SH']);
    const equityEtf = ETF_CANDIDATE_DECLARATIONS.find(row => row.ts_code === '159321.SZ');
    assert.equal(equityEtf?.category, 'industry_theme');
    const buy = { side: 'BUY', sleeve: 'CHASSIS', proposed_quantity: 800 };
    const control = evaluateV35ShadowGate({ ...buy, technical_regime: snapshot(snapshots.flat).technical_regime });
    assert.equal(control.outcome, 'UNCHANGED');
    assert.equal(control.model_quantity, 800);
    const knife = evaluateV35ShadowGate({ ...buy, technical_regime: snapshot(snapshots.knife).technical_regime });
    assert.deepEqual(knife, {
      outcome: 'BUY_NOOP', reason: 'FALLING_KNIFE', model_quantity: 0, deferred_quantity: 0, grace_session: null,
    });
    assert.equal(evaluateV35ShadowGate({ ...buy, technical_regime: 'FALLING_KNIFE', proposed_quantity: 801 }).outcome, 'INVALID_INPUT');
  });

  if (option === '--python-parity') {
    test('isolated Python parity: explicit R0 synthetic outputs match TypeScript primitives', () => {
      const counterpart = JSON.parse(readFileSync(path, 'utf8'));
      assertParity({
        schema: SCHEMA,
        snapshots: Object.fromEntries(Object.entries(snapshots).map(([name, request]) => [name, snapshot(request)])),
        qfq: buildQfqOhlcv(split, AS_OF),
        costs: Object.fromEntries(Object.entries(costs).map(([name, value]) => [name, calculateEtfHoldingCost(value)])),
      }, counterpart, 'synthetic counterpart');
      // The general numeric parity tolerance would hide MA/MACD drift around ties.
      for (const [name, close] of exactFlatCases) assertExactFlat(counterpart.snapshots[name], close, `Python.${name}`);
    });
  }
}
