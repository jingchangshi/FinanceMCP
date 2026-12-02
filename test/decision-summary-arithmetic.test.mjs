import assert from 'node:assert/strict';
import test from 'node:test';
import { calculatePlanProjection } from '../build/portfolio/planProjection.js';

const day = '20261202';
const row = (ts_code, quantity, price_milli) => ({ ts_code, quantity, price_milli, risk_bucket: 'STOCK_ETF' });
const trade = (side, ts_code, quantity, price_milli, fees_cents) => {
  const gross_cents = Math.round(quantity * price_milli / 10);
  return { side, ts_code, quantity, price_milli, fees_cents, gross_cents, net_cents: gross_cents + (side === 'BUY' ? fees_cents : -fees_cents), lot_size: 100, quote_trade_date: day };
};

test('historical 12/02 arithmetic: new gold is counted and depends on risk release, not cash', () => {
  // Reference figures from the task, represented with a synthetic retained basket and sale codes.
  const sells = [row('600001.SH', 6800, 922), row('600002.SH', 3200, 633), row('600003.SH', 5600, 712)];
  const projection = calculatePlanProjection({
    asOfTradeDate: day,
    holdings: [row('600004.SH', 83526, 100), ...sells],
    openingNavCents: 6_908_761, openingCashCents: 4_845_261, equityCapBps: 3500,
    plans: [
      ...sells.map((s, i) => ({ code: `SELL-${i}`, legs: [trade('SELL', s.ts_code, s.quantity, s.price_milli, [344, 601, 699][i])] })),
      { code: 'GOLD', legs: [trade('BUY', '518880.SH', 900, 7348, 831)] },
    ],
  });
  const { all_fills: all, no_sells: onlyGold } = projection;
  assert.deepEqual([all.risk_stock_etf_cents, all.risk_gold_cents, all.risk_total_cents], [835260, 661320, 1496580]);
  assert.deepEqual([all.opening_nav_cents, all.risk_total_bps], [6908761, 2166]);
  assert.deepEqual([all.after_fees.nav_cents, all.after_fees.risk_total_bps], [6906286, 2167]);
  assert.equal(onlyGold.risk_total_bps, 3944);
  assert.ok(onlyGold.equity_cap_excess_cents > 0);
  assert.equal(projection.buy_batch_dependencies.requires_sell_proceeds, false);
  assert.equal(projection.buy_batch_dependencies.requires_risk_reduction, true);
  assert.deepEqual(projection.buy_dependencies, [{ plan_index: 3, leg_index: 0, ts_code: '518880.SH',
    requires_sell_proceeds: false, requires_risk_reduction: true }]);
});
