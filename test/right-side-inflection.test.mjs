// RC-6 regressions: RightSideInflectionWatch pure fields, FVO governance,
// overlay scan coverage, midday hint, and v3_cockpit/dailyBrief injection.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'ashare-v341-right-side-'));
process.env.ASHARE_DATA_DIR = dir;
process.env.ASHARE_DB_PATH = join(dir, 'ashare.sqlite');
process.env.ASHARE_PORTFOLIO_DB_PATH = join(dir, 'portfolio.sqlite');
delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;
delete process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
delete process.env.ASHARE_V3_ADMISSION_DB;

const RELEASE_V341_PATH = '/home/jcshi/workspace/AShareInvestor/docs/v3-offensive-system/fee-profiles/v3_offensive_policy_release_v3.4.1.json';
const RELEASE_V341_HASH = '58f5b5acca881d95da364caf6c802efa936e005ce239415483283860b4db4bbe';
const RELEASE_AVAILABLE = existsSync(RELEASE_V341_PATH);

/** 依赖已签 v3.4.1 策略的用例在无跨仓签发件的环境下显式跳过，绝不伪造策略夹具。 */
function skipUnlessRelease(t) {
  if (!RELEASE_AVAILABLE) {
    t.skip(`v3.4.1 signed release missing at ${RELEASE_V341_PATH}`);
    return true;
  }
  return false;
}

const {
  buildRightSideInflectionWatch,
  rightSideInflectionWatchHintZh,
  rightSideScanLookbackDays,
} = await import('../build/ashare/marketRegime.js');
const { openAshareDb, upsertRows } = await import('../build/ashare/db.js');
const { openPortfolioDb } = await import('../build/portfolio/db.js');
const { buildDailyReport } = await import('../build/portfolio/dailyReport.js');
const { buildDailyBrief } = await import('../build/portfolio/dailyBrief.js');
const { importSnapshot, markSnapshotCurrent } = await import('../build/portfolio/account.js');
const { initBaseline, confirmRealAccount, setAccountCompleteness } = await import('../build/portfolio/ledger.js');
const { weekdays } = await import('./ashare-fixture.mjs');

function dayPoint(date, p60, p20) {
  return { trade_date: date, pct_above_ma60: p60, pct_above_ma20: p20 };
}

function tenDayHistory({ p60 = 0.12, p20 = 0.10, base20 } = {}) {
  const dates = weekdays('20261102', 10);
  return dates.map((date, idx) => dayPoint(
    date,
    p60,
    // 下一交易日是 idx=len；其 5 日跳升基准是 (len-1)-4 = len-5。
    base20 !== undefined && idx === dates.length - 5 ? base20 : p20,
  ));
}

test('RC-6: watch exposes the exact right-side fields and arms only on a double ice point outside cooldown', () => {
  const armed = buildRightSideInflectionWatch({
    history: tenDayHistory({ base20: 0.10 }),
    regime: 'DEFENSIVE',
    recoveryState: { in_cooldown: false },
    amountMa20Yi: 8000,
    b1State: 'NEUTRAL',
    workHwmDrawdownBps: 200,
    circuitBreakerStatus: 'NORMAL',
    fvo: { effective_delta_bps: 500, max_abs_delta_bps: 1000, band_halved: false },
  });
  assert.deepEqual(Object.keys(armed).sort(), [
    'fvo_governance',
    'icepoint_armed',
    'icepoint_lookback_days',
    'min_pct_above_ma20_10d',
    'min_pct_above_ma60_10d',
    'next_day_required_pct_above_ma20',
    'recovery_target_equity_pct',
    'required_amount_yi',
  ]);
  assert.equal(armed.icepoint_lookback_days, 10);
  assert.equal(armed.min_pct_above_ma60_10d, 0.12);
  assert.equal(armed.min_pct_above_ma20_10d, 0.10);
  assert.equal(armed.icepoint_armed, true);
  // base = history[last-4].pct_above_ma20 = 0.10 -> max(0.40, min(0.45, 0.10+0.30)) = 0.40
  assert.equal(armed.next_day_required_pct_above_ma20, 0.4);
  assert.equal(armed.required_amount_yi, 9200, '1.15 x 8000 亿');
  assert.equal(armed.recovery_target_equity_pct, 40);
  assert.deepEqual(armed.fvo_governance, {
    effective_delta_bps: 500,
    allowed_band_bps: 1000,
    positive_fvo_unlocked: true,
    blocking_reason_zh: null,
  });

  const cooldown = buildRightSideInflectionWatch({
    history: tenDayHistory(),
    regime: 'DEFENSIVE',
    recoveryState: { in_cooldown: true },
  });
  assert.equal(cooldown.icepoint_armed, false, '冷却期内不得上膛');

  const noIce20 = buildRightSideInflectionWatch({
    history: tenDayHistory({ p60: 0.12, p20: 0.20 }),
    regime: 'DEFENSIVE',
    recoveryState: { in_cooldown: false },
  });
  assert.equal(noIce20.icepoint_armed, false, 'MA20 冰点缺失时不得上膛');
  assert.equal(noIce20.next_day_required_pct_above_ma20, null);

  const structural = buildRightSideInflectionWatch({
    history: tenDayHistory(),
    regime: 'STRUCTURAL',
    recoveryState: { in_cooldown: false },
  });
  assert.equal(structural.icepoint_armed, true);
  assert.equal(structural.next_day_required_pct_above_ma20, null, '仅防守档给出次日复苏门槛');
});

test('RC-6: next-day pct_above_ma20 threshold honours the 5-day jump base with 40%/45% bounds', () => {
  const capped = buildRightSideInflectionWatch({
    history: tenDayHistory({ base20: 0.20 }),
    regime: 'DEFENSIVE',
    recoveryState: { in_cooldown: false },
  });
  assert.equal(capped.next_day_required_pct_above_ma20, 0.45);

  const floor = buildRightSideInflectionWatch({
    history: tenDayHistory({ base20: 0.01 }),
    regime: 'DEFENSIVE',
    recoveryState: { in_cooldown: false },
  });
  assert.equal(floor.next_day_required_pct_above_ma20, 0.4);

  const custom = buildRightSideInflectionWatch({
    history: tenDayHistory({ base20: 0.10 }),
    regime: 'DEFENSIVE',
    recoveryState: { in_cooldown: false },
    thrustFloorPctMa20: 0.40,
    thrustPctMa20Min: 0.50,
    thrust5dJumpMin: 0.30,
  });
  assert.equal(custom.next_day_required_pct_above_ma20, 0.4);
});

test('RC-6: recovery target is 50% under B1 extreme undervalued and 40% otherwise', () => {
  const undervalued = buildRightSideInflectionWatch({
    history: tenDayHistory(),
    regime: 'DEFENSIVE',
    b1State: 'EXTREME_UNDERVAL',
  });
  assert.equal(undervalued.recovery_target_equity_pct, 50);
  const bubble = buildRightSideInflectionWatch({
    history: tenDayHistory(),
    regime: 'DEFENSIVE',
    b1State: 'EXTREME_BUBBLE',
  });
  assert.equal(bubble.recovery_target_equity_pct, 40);
});

test('RC-6: FVO governance derives unlock state from work-HWM drawdown, breaker and B1 bubble', () => {
  const unlocked = buildRightSideInflectionWatch({
    history: tenDayHistory(),
    regime: 'STRUCTURAL',
    b1State: 'NEUTRAL',
    workHwmDrawdownBps: 799,
    circuitBreakerStatus: 'NORMAL',
    fvo: { effective_delta_bps: 1000, max_abs_delta_bps: 500, band_halved: true },
  });
  assert.equal(unlocked.fvo_governance.positive_fvo_unlocked, true);
  assert.equal(unlocked.fvo_governance.effective_delta_bps, 1000);
  assert.equal(unlocked.fvo_governance.allowed_band_bps, 500, '60 日归因熔断后的 ±5% 带宽');
  assert.equal(unlocked.fvo_governance.blocking_reason_zh, null);

  const drawdownBlocked = buildRightSideInflectionWatch({
    history: tenDayHistory(),
    regime: 'STRUCTURAL',
    b1State: 'NEUTRAL',
    workHwmDrawdownBps: 800,
    circuitBreakerStatus: 'NORMAL',
  });
  assert.equal(drawdownBlocked.fvo_governance.positive_fvo_unlocked, false);
  assert.match(drawdownBlocked.fvo_governance.blocking_reason_zh, /8% 警戒线/);

  const breakerBlocked = buildRightSideInflectionWatch({
    history: tenDayHistory(),
    regime: 'STRUCTURAL',
    b1State: 'NEUTRAL',
    workHwmDrawdownBps: 100,
    circuitBreakerStatus: 'L1_WARN',
  });
  assert.equal(breakerBlocked.fvo_governance.positive_fvo_unlocked, false);
  assert.match(breakerBlocked.fvo_governance.blocking_reason_zh, /回撤预警或熔断状态/);

  const bubbleBlocked = buildRightSideInflectionWatch({
    history: tenDayHistory(),
    regime: 'STRUCTURAL',
    b1State: 'EXTREME_BUBBLE',
    workHwmDrawdownBps: 100,
    circuitBreakerStatus: 'NORMAL',
  });
  assert.equal(bubbleBlocked.fvo_governance.positive_fvo_unlocked, false);
  assert.match(bubbleBlocked.fvo_governance.blocking_reason_zh, /历史极端泡沫区间/);
});

test('RC-6: midday hint appears only when the ice base is armed and a coherent thrust is observed', () => {
  const armed = buildRightSideInflectionWatch({
    history: tenDayHistory(),
    regime: 'DEFENSIVE',
    recoveryState: { in_cooldown: false },
  });
  assert.equal(rightSideInflectionWatchHintZh(armed, { middayCoherentThrust: true }),
    '冰点底座已就绪且盘中放量反攻，今晚盘后若广度达标将直接跨越滞后 MA60 切入右侧修复档（40%/50%），下午严禁低位清仓。');
  assert.equal(rightSideInflectionWatchHintZh(armed, { middayCoherentThrust: false }), null);
  const notArmed = buildRightSideInflectionWatch({
    history: tenDayHistory({ p60: 0.5, p20: 0.5 }),
    regime: 'DEFENSIVE',
  });
  assert.equal(rightSideInflectionWatchHintZh(notArmed, { middayCoherentThrust: true }), null);
});

test('RC-6: overlay market-scan coverage is max(stateLookback, icepointLookback + 15)', () => {
  assert.equal(rightSideScanLookbackDays(60, 10, true), 60);
  assert.equal(rightSideScanLookbackDays(60, 20, true), 60);
  assert.equal(rightSideScanLookbackDays(10, 20, true), 35);
  assert.equal(rightSideScanLookbackDays(10, undefined, true), 25);
  assert.equal(rightSideScanLookbackDays(10, 20, false), 10);
});

test('RC-6: v3_cockpit carries right_side_inflection_watch into the daily brief', t => {
  if (skipUnlessRelease(t)) return;
  const marketPath = join(dir, 'right-side-market.sqlite');
  const portfolioPath = join(dir, 'right-side-portfolio.sqlite');
  const days = weekdays('20260901', 45);
  const asOf = days[days.length - 1];

  const mdb = openAshareDb(marketPath);
  upsertRows(mdb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], days.map((d, i) => ({
    cal_date: d, is_open: 1, pretrade_date: days[i - 1] ?? null,
  })));
  for (const idxCode of ['000300.SH', '000905.SH', '399006.SZ']) {
    upsertRows(mdb, 'index_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'],
      days.map(d => ({ ts_code: idxCode, trade_date: d, open: 100, high: 101, low: 99, close: 100, pre_close: 100, pct_chg: 0, vol: 1e6, amount: 1e7 })),
    );
  }
  upsertRows(mdb, 'fund_basic', ['ts_code', 'name', 'fund_type', 'invest_type', 'benchmark', 'type', 'market', 'status'], [
    { ts_code: '159549.SZ', name: '红利低波100ETF', fund_type: '股票型', invest_type: '被动指数型', benchmark: '红利低波', type: 'E', market: 'E', status: 'L' },
  ]);
  upsertRows(mdb, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'],
    days.map(d => ({ ts_code: '159549.SZ', trade_date: d, open: 10, high: 10, low: 10, close: 10, pre_close: 10, pct_chg: 0, vol: 1e5, amount: 1e6 })));
  upsertRows(mdb, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'],
    days.map(d => ({ ts_code: '159549.SZ', trade_date: d, adj_factor: 1 })));
  upsertRows(mdb, 'fund_share', ['ts_code', 'trade_date', 'fd_share', 'fund_type', 'market'],
    days.map(d => ({ ts_code: '159549.SZ', trade_date: d, fd_share: 1e7, fund_type: 'ETF', market: 'E' })));
  upsertRows(mdb, 'fund_nav', ['ts_code', 'ann_date', 'nav_date', 'unit_nav', 'accum_nav', 'adj_nav'],
    days.map(d => ({ ts_code: '159549.SZ', ann_date: d, nav_date: d, unit_nav: 10, accum_nav: 10, adj_nav: 10 })));

  const pdb = openPortfolioDb(portfolioPath, { marketPath });
  try {
    importSnapshot(pdb, {
      snapshot_id: 'snap-right-side',
      as_of: asOf,
      source: 'test',
      note: 'right side watch',
      warnings: [],
      is_current: false,
      positions: [{ ts_code: '159549.SZ', name: '红利低波100ETF', quantity: 1000, ref_price_milli: 10_000, ref_cost_milli: 10_000, market_value_cents: 1_000_000 }],
      totals: {
        total_assets_cents: 10_000_000,
        securities_mv_cents: 1_000_000,
        cash_cents: 9_000_000,
        wealth_cents: 0,
        unrealized_pnl_cents: 0,
      },
    });
    initBaseline(pdb, 'main', { asOf, snapshotId: 'snap-right-side' });
    markSnapshotCurrent(pdb, 'snap-right-side', { confirmedBy: 'test' });
    confirmRealAccount(pdb, 'main', { confirm: true, note: 'test' });
    setAccountCompleteness(pdb, 'main', {
      as_of: asOf, reported_events_through: asOf, unreported_trade_risk: false,
    }, { confirm: true, recordedBy: 'test' });

    process.env.ASHARE_V3_POLICY_RELEASE_PATH = RELEASE_V341_PATH;
    process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES = RELEASE_V341_HASH;
    let report;
    try {
      report = buildDailyReport({
        portfolioDb: pdb, marketDb: mdb, accountId: 'main', snapshotId: 'snap-right-side', asOfTradeDate: asOf,
      });
    } finally {
      delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;
      delete process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
    }

    const watch = report.v3_cockpit?.right_side_inflection_watch;
    assert.ok(watch, 'v3_cockpit 必须携带 right_side_inflection_watch');
    assert.equal(watch.icepoint_lookback_days, 10);
    assert.equal(typeof watch.icepoint_armed, 'boolean');
    assert.equal(watch.recovery_target_equity_pct, 40);
    assert.equal(watch.fvo_governance.effective_delta_bps, 0);
    assert.equal(watch.fvo_governance.allowed_band_bps, 1000);
    assert.equal(watch.fvo_governance.positive_fvo_unlocked, true);
    assert.equal(watch.next_day_required_pct_above_ma20, null, '结构档不给出次日复苏门槛');

    const brief = buildDailyBrief(report);
    assert.deepEqual(brief.v3_cockpit.right_side_inflection_watch, watch, 'dailyBrief 必须原样携带监控结构');
  } finally {
    pdb.close();
    mdb.close();
  }
});
