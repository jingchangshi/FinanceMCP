import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calculatePlanProjection, classifyPlanRiskBucket } from '../build/portfolio/planProjection.js';

const holding = (ts_code, quantity, price_milli, risk_bucket = classifyPlanRiskBucket(ts_code, 'EQUITY')) =>
  ({ ts_code, quantity, price_milli, risk_bucket });
const leg = (side, ts_code, quantity, price_milli, fees_cents) => {
  const gross_cents = Math.round(quantity * price_milli / 10);
  return { side, ts_code, quantity, lot_size: 100, price_milli, gross_cents, fees_cents,
    net_cents: gross_cents + (side === 'BUY' ? fees_cents : -fees_cents) };
};
const sell = leg('SELL', '600001.SH', 300, 1000, 500);
const buy = leg('BUY', '159052.SZ', 100, 2000, 100);
function caseInput() {
  return {
    holdings: [holding('600001.SH', 400, 1000), holding('518880.SH', 100, 1200), holding('511010.SH', 900, 200)],
    plans: [{ code: 'REDUCE', legs: [sell] }, { code: 'ADD', legs: [buy] }],
    openingNavCents: 100_000, openingCashCents: 5000, equityCapBps: 5000,
  };
}

test('projection replays the complete published legs at reference marks, with separate fee denominator', () => {
  const input = caseInput();
  const before = structuredClone(input);
  const projection = calculatePlanProjection(input);
  const { all_fills: all, no_sells: no } = projection;
  assert.deepEqual(input, before);
  assert.equal(projection.opening_cash_cents, 5000);
  assert.equal(projection.equity_cap_bps, 5000);
  assert.equal(projection.opening_nav_basis, 'INVESTABLE_NAV_BEFORE_REFERENCE_FILLS');
  assert.deepEqual(all.positions, [
    { ts_code: '159052.SZ', quantity: 100, risk_bucket: 'STOCK_ETF', price_milli: 2000, price_source: 'PUBLISHED_BUY_REFERENCE', market_value_cents: 20_000 },
    { ts_code: '511010.SH', quantity: 900, risk_bucket: 'DEFENSIVE', price_milli: 200, price_source: 'SAME_DAY_CLOSE', market_value_cents: 18_000 },
    { ts_code: '518880.SH', quantity: 100, risk_bucket: 'GOLD', price_milli: 1200, price_source: 'SAME_DAY_CLOSE', market_value_cents: 12_000 },
    { ts_code: '600001.SH', quantity: 100, risk_bucket: 'STOCK_ETF', price_milli: 1000, price_source: 'SAME_DAY_CLOSE', market_value_cents: 10_000 },
  ]);
  assert.equal(all.status, 'READY');
  assert.deepEqual([all.risk_stock_etf_cents, all.risk_gold_cents, all.risk_total_cents], [30_000, 12_000, 42_000]);
  assert.deepEqual([all.risk_stock_etf_bps, all.risk_gold_bps, all.risk_total_bps], [3000, 1200, 4200]);
  assert.equal(all.total_fees_cents, 600);
  assert.equal(all.after_fees.nav_cents, 99_400);
  assert.equal(all.after_fees.risk_total_bps, 4225);
  assert.equal(all.ending_cash_cents, 14_400);
  assert.equal(no.risk_total_bps, 7200);
  assert.equal(no.equity_cap_excess_cents, 22_000);
  assert.equal(no.ending_cash_cents, -15_100);
  assert.equal(no.after_fees.nav_cents, 99_900);
  assert.deepEqual(no.filled_legs.map(row => row.side), ['BUY']);
  assert.equal(projection.selected_partial_sells, null);
  assert.deepEqual(projection.buy_dependencies, [{ plan_index: 1, leg_index: 0, ts_code: buy.ts_code,
    requires_sell_proceeds: true, requires_risk_reduction: true }]);
  assert.deepEqual(projection.buy_batch_dependencies, { requires_sell_proceeds: true, requires_risk_reduction: true });
});

test('selected sells can fill partially; recompute the commission rather than prorating it', () => {
  const input = { ...caseInput(), selectedSellQuantities: [{ plan_index: 0, leg_index: 0, quantity: 200 }] };
  const unpriced = calculatePlanProjection(input).selected_partial_sells;
  assert.equal(unpriced.status, 'DEGRADED');
  assert.equal(unpriced.risk_total_bps, 5200);
  assert.equal(unpriced.total_fees_cents, null);
  assert.equal(unpriced.ending_cash_cents, null);
  assert.equal(unpriced.after_fees.nav_cents, null);
  assert.equal(unpriced.filled_legs[0].fee_basis, 'UNAVAILABLE');
  const reestimated = calculatePlanProjection({ ...input, estimatePartialSellFeesCents: (row, gross, qty) => {
    assert.equal(row.ts_code, '600001.SH');
    assert.equal(gross, 20_000);
    assert.equal(qty, 200);
    return 500; // The fixed minimum commission does not shrink with order size.
  } }).selected_partial_sells;
  assert.equal(reestimated.status, 'READY');
  assert.equal(reestimated.equity_cap_excess_cents, 2000);
  assert.equal(reestimated.total_fees_cents, 600);
  assert.equal(reestimated.after_fees.nav_cents, 99_400);
  assert.equal(reestimated.ending_cash_cents, 4400);
  assert.deepEqual(reestimated.filled_legs.map(row => [row.quantity, row.fee_basis]), [
    [200, 'PARTIAL_REESTIMATE'], [100, 'PUBLISHED_REFERENCE'],
  ]);
  assert.deepEqual(calculatePlanProjection({ ...input, selectedSellQuantities: [] }).selected_partial_sells,
    calculatePlanProjection(input).no_sells);
});

test('invalid selections and excess sells are not valid exposure projections', () => {
  for (const selected of [
    [{ plan_index: 0, leg_index: 0, quantity: 150 }],
    [{ plan_index: 0, leg_index: 0, quantity: 400 }],
    [{ plan_index: 1, leg_index: 0, quantity: 100 }],
    [{ plan_index: 0, leg_index: 0, quantity: 100 }, { plan_index: 0, leg_index: 0, quantity: 100 }],
  ]) {
    const { all_fills, selected_partial_sells } = calculatePlanProjection({ ...caseInput(), selectedSellQuantities: selected });
    assert.equal(all_fills.status, 'READY');
    assert.equal(selected_partial_sells.status, 'NOT_READY');
    assert.equal(selected_partial_sells.risk_total_bps, null);
  }
  const overSold = calculatePlanProjection({ ...caseInput(), plans: [{ code: 'REDUCE', legs: [sell, sell] }] });
  assert.equal(overSold.all_fills.status, 'NOT_READY');
  assert.equal(overSold.all_fills.risk_total_cents, null);
  assert.equal(overSold.no_sells.status, 'READY');
});

test('unpriced residual shares are unknown even when buying more of the same code', () => {
  const input = caseInput();
  input.holdings[0].price_milli = null;
  input.plans[1].legs = [leg('BUY', '600001.SH', 100, 1400, 100)];
  const open = calculatePlanProjection(input);
  assert.equal(open.all_fills.status, 'DEGRADED');
  assert.deepEqual(open.all_fills.unknown_risk_codes, ['600001.SH']);
  assert.equal(open.all_fills.risk_total_cents, null);
  assert.equal(open.all_fills.risk_gold_cents, 12_000);
  input.plans[0].legs = [leg('SELL', '600001.SH', 400, 1000, 500)];
  const liquidated = calculatePlanProjection(input);
  assert.equal(liquidated.all_fills.status, 'READY');
  assert.equal(liquidated.all_fills.risk_total_cents, 26_000);
  assert.deepEqual(liquidated.all_fills.unknown_risk_codes, []);
  assert.deepEqual(liquidated.no_sells.unknown_risk_codes, ['600001.SH']);
  assert.equal(liquidated.buy_batch_dependencies.requires_risk_reduction, false);
});

test('one verified close marks both remaining and bought shares without hiding quote disagreement', () => {
  const input = caseInput();
  input.plans[1].legs = [leg('BUY', '600001.SH', 100, 1400, 100)];
  const { all_fills: all } = calculatePlanProjection(input);
  assert.equal(all.status, 'DEGRADED');
  assert.equal(all.risk_total_cents, 32_000);
  assert.deepEqual(all.reference_mark_mismatch_codes, ['600001.SH']);
  assert.deepEqual(all.positions.find(row => row.ts_code === '600001.SH'),
    { ts_code: '600001.SH', quantity: 200, risk_bucket: 'STOCK_ETF', price_milli: 1000, price_source: 'SAME_DAY_CLOSE', market_value_cents: 20_000 });
});

test('stale or conflicting buy marks cannot value a new position', () => {
  const input = { ...caseInput(), asOfTradeDate: '20261201' };
  input.plans[1].legs = [{ ...buy, quote_trade_date: '20261130' }];
  assert.deepEqual(calculatePlanProjection(input).all_fills.unknown_risk_codes, [buy.ts_code]);
  input.plans[1].legs = [{ ...leg('BUY', '600001.SH', 100, 1400, 100), quote_trade_date: '20261130' }];
  const held = calculatePlanProjection(input).no_sells;
  assert.equal(held.status, 'DEGRADED');
  assert.equal(held.ending_cash_cents, null);
  assert.equal(held.positions.find(row => row.ts_code === '600001.SH').price_milli, 1000);
  input.plans[1].legs = [
    { ...buy, quote_trade_date: '20261201' },
    { ...leg('BUY', buy.ts_code, 100, 1500, 100), quote_trade_date: '20261201' },
  ];
  assert.deepEqual(calculatePlanProjection(input).all_fills.unknown_risk_codes, [buy.ts_code]);
});

test('unclassified risk counts in the total without inventing the stock versus gold split', () => {
  const { all_fills: all } = calculatePlanProjection({
    holdings: [holding('159999.SZ', 100, 2000, 'UNCLASSIFIED_RISK')], plans: [], openingNavCents: 100_000,
  });
  assert.equal(all.status, 'DEGRADED');
  assert.equal(all.risk_total_cents, 20_000);
  assert.equal(all.risk_stock_etf_cents, null);
  assert.equal(all.risk_gold_cents, null);
  assert.deepEqual(all.unknown_risk_codes, []);
  assert.deepEqual(all.unclassified_risk_codes, ['159999.SZ']);
  assert.equal(classifyPlanRiskBucket('511990.SH', 'UNKNOWN'), 'DEFENSIVE');
  assert.equal(classifyPlanRiskBucket('159321.SZ', 'GOLD'), 'STOCK_ETF');
  assert.equal(classifyPlanRiskBucket('518800.SH'), 'GOLD');
  assert.equal(classifyPlanRiskBucket('159999.SZ', 'BOND'), 'UNCLASSIFIED_RISK');
});

test('a batch cash shortfall does not prove that any individual buy requires sale proceeds', () => {
  const input = caseInput();
  input.openingCashCents = 25_000;
  input.equityCapBps = null;
  input.plans[1].legs.push(leg('BUY', '159207.SZ', 100, 2000, 100));
  const result = calculatePlanProjection(input);
  assert.equal(result.buy_batch_dependencies.requires_sell_proceeds, true);
  assert.deepEqual(result.buy_dependencies, []);
  input.openingCashCents = null;
  assert.equal(calculatePlanProjection(input).buy_batch_dependencies.requires_sell_proceeds, false);
});

test('a defensive buy is not attributed an equity-cap dependency from existing exposure', () => {
  const input = caseInput();
  input.plans[1].legs = [leg('BUY', '511010.SH', 100, 200, 100)];
  const result = calculatePlanProjection(input);
  assert.equal(result.no_sells.equity_cap_excess_cents, 2000);
  assert.equal(result.buy_batch_dependencies.requires_risk_reduction, false);
  assert.equal(result.buy_dependencies.length, 0);
});
