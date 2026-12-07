import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI_ENTRY = join(REPO_ROOT, 'build', 'cli', 'ashareCli.js');

const scratch = mkdtempSync(join(tmpdir(), 'v341-workflow-tech-'));
const envOverrides = {
  ASHARE_DATA_DIR: scratch,
  ASHARE_DB_PATH: join(scratch, 'market.sqlite'),
  ASHARE_RESEARCH_DB_PATH: join(scratch, 'research.sqlite'),
  ASHARE_PORTFOLIO_DB_PATH: join(scratch, 'portfolio.sqlite'),
};
const clearedEnv = ['ASHARE_V3_POLICY_RELEASE_PATH', 'ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES', 'ASHARE_V3_ADMISSION_DB'];
const savedEnv = new Map([...Object.keys(envOverrides), ...clearedEnv].map(k => [k, process.env[k]]));
Object.assign(process.env, envOverrides);
for (const k of clearedEnv) delete process.env[k];
test.after(() => {
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const { openAshareDb, upsertRows } = await import('../build/ashare/db.js');
const { CORE_INDICES } = await import('../build/ashare/ingest.js');
const { weekdays } = await import('./ashare-fixture.mjs');
const { openPortfolioDb } = await import('../build/portfolio/db.js');
const { importSnapshot, markSnapshotCurrent } = await import('../build/portfolio/account.js');
const { describeBriefReadiness } = await import('../build/portfolio/briefReadiness.js');
const { buildDailyBrief, DAILY_BRIEF_SCHEMA, dailyBriefPath, readDailyBrief, writeDailyBrief } = await import('../build/portfolio/dailyBrief.js');
const { buildDailyReport } = await import('../build/portfolio/dailyReport.js');
const { confirmRealAccount, initBaseline, readAccountCompleteness, recordEvent, setAccountCompleteness } = await import('../build/portfolio/ledger.js');
const { buildIntradayMiddayCheck } = await import('../build/portfolio/middayCheck.js');
const { buildInvestmentResearchBundle } = await import('../build/portfolio/researchBundle.js');
const { evaluateStrategyRouter, persistRiskAnchor } = await import('../build/portfolio/strategyRouter.js');
const { buildInstrumentTechnicalContext, TECHNICAL_ADVISORY_SCHEMA, TECHNICAL_ADVISORY_SUFFIX_ZH } = await import('../build/portfolio/technicalContext.js');
const { loadApprovedV3Policy } = await import('../build/portfolio/v3Policy.js');

const ACCOUNT = 'acc-v341-workflow';

function runCli(args, extraEnv = {}) {
  const cleanEnv = { ...process.env, ...extraEnv };
  for (const k of clearedEnv) delete cleanEnv[k];
  const stdout = execFileSync(process.execPath, [CLI_ENTRY, ...args], {
    cwd: REPO_ROOT,
    env: cleanEnv,
    encoding: 'utf8',
  });
  return JSON.parse(stdout);
}

function quoteRow(tsCode, over = {}) {
  return {
    ts_code: tsCode,
    symbol: tsCode.split('.')[0],
    name: over.name ?? tsCode,
    trade_date: over.trade_date ?? '20261201',
    quote_time: over.quote_time ?? '11:30:00',
    open: over.open ?? over.close,
    high: over.high ?? over.close,
    low: over.low ?? over.close,
    close: over.close,
    pre_close: over.pre_close ?? over.close,
    change: over.change ?? 0,
    pct_chg: over.pct_chg ?? 0,
    vol: over.vol ?? 10_000,
    amount: over.amount ?? 50_000,
    turnover_rate: 1.2,
    pe_ttm: null,
    pb: null,
    volume_ratio: 1.0,
    circ_mv: null,
    total_mv: null,
    up_limit: null,
    down_limit: null,
  };
}

function seedFullMarketFixture(dir, { asOf = '20261130', next = '20261201', barCount = 140 } = {}) {
  const marketPath = join(dir, 'market.sqlite');
  const market = openAshareDb(marketPath);
  const days = weekdays('20260401', 220).filter(d => d <= asOf).slice(-barCount);
  const actualAsOf = days.at(-1);
  const prevDay = days.at(-2);
  upsertRows(market, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], [
    ...days.map((cal_date, i) => ({ cal_date, is_open: 1, pretrade_date: days[i - 1] ?? null })),
    { cal_date: next, is_open: 1, pretrade_date: actualAsOf },
  ]);
  upsertRows(market, 'market_fundamental_daily', ['trade_date', 'erp_pct_756', 'bp_pct_756'],
    days.map(trade_date => ({ trade_date, erp_pct_756: 0.5, bp_pct_756: 0.5 })));
  upsertRows(market, 'sync_log', ['dataset', 'key', 'rows', 'status', 'message', 'synced_at'], [
    { dataset: 'suspend_d', key: prevDay, rows: 0, status: 'ok', message: null, synced_at: `${prevDay}T15:00:00+08:00` },
    { dataset: 'suspend_d', key: actualAsOf, rows: 0, status: 'ok', message: null, synced_at: `${actualAsOf}T15:00:00+08:00` },
  ]);
  upsertRows(market, 'index_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'],
    Object.keys(CORE_INDICES).flatMap(code =>
      days.map((trade_date, idx) => {
        const base = code === '000300.SH' ? 3900 : code === '000905.SH' ? 5900 : 2200;
        const c = base + idx * 0.5;
        return {
          ts_code: code,
          trade_date,
          open: c,
          high: c * 1.01,
          low: c * 0.99,
          close: c,
          pre_close: c,
          pct_chg: 0,
          vol: 1e8,
          amount: code === '000300.SH' ? 50_000_000 : code === '000905.SH' ? 40_000_000 : 30_000_000,
        };
      }),
    ));
  upsertRows(market, 'stock_basic', ['ts_code', 'symbol', 'name', 'industry', 'list_date', 'list_status'], [
    { ts_code: '600001.SH', symbol: '600001', name: '样本主板股', industry: '工业', list_date: '20180101', list_status: 'L' },
  ]);
  upsertRows(market, 'daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'],
    days.map((trade_date, idx) => {
      const close = Number((10 + idx * 0.01).toFixed(2));
      return {
        ts_code: '600001.SH', trade_date, open: close, high: Number((close * 1.01).toFixed(2)),
        low: Number((close * 0.99).toFixed(2)), close, pre_close: close, pct_chg: 0, vol: 1e5, amount: 2e5,
      };
    }));
  upsertRows(market, 'adj_factor', ['ts_code', 'trade_date', 'adj_factor'],
    days.map(trade_date => ({ ts_code: '600001.SH', trade_date, adj_factor: 1 })));
  upsertRows(market, 'stk_limit', ['ts_code', 'trade_date', 'up_limit', 'down_limit'],
    days.map((trade_date, idx) => {
      const close = Number((10 + idx * 0.01).toFixed(2));
      return { ts_code: '600001.SH', trade_date, up_limit: Number((close * 1.1).toFixed(2)), down_limit: Number((close * 0.9).toFixed(2)) };
    }));
  upsertRows(market, 'daily_basic', ['ts_code', 'trade_date', 'turnover_rate', 'pe_ttm', 'pb', 'circ_mv', 'total_mv'],
    days.map(trade_date => ({ ts_code: '600001.SH', trade_date, turnover_rate: 1.5, pe_ttm: 20, pb: 2, circ_mv: 1e6, total_mv: 1.2e6 })));

  upsertRows(market, 'fund_basic', ['ts_code', 'name', 'fund_type', 'invest_type', 'benchmark', 'status', 'market'], [
    { ts_code: '159558.SZ', name: '半导体设备ETF', fund_type: '股票型', invest_type: '被动指数型', benchmark: '半导体', status: 'L', market: 'E' },
    { ts_code: '510300.SH', name: '沪深300ETF', fund_type: '股票型', invest_type: '被动指数型', benchmark: '沪深300', status: 'L', market: 'E' },
    { ts_code: '518880.SH', name: '黄金ETF', fund_type: '商品型', invest_type: '商品', benchmark: '黄金', status: 'L', market: 'E' },
  ]);
  for (const [code, basePrice] of [['159558.SZ', 0.78], ['510300.SH', 4.0], ['518880.SH', 5.5]]) {
    const etfDays = code === '518880.SH' ? days.slice(-45) : days;
    upsertRows(market, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'],
      etfDays.map((trade_date, idx) => {
        const close = Number((basePrice + idx * 0.001).toFixed(3));
        return {
          ts_code: code, trade_date, open: close, high: Number((close * 1.01).toFixed(3)),
          low: Number((close * 0.99).toFixed(3)), close, pre_close: close, pct_chg: 0, vol: 1e6, amount: 1e6,
        };
      }));
    upsertRows(market, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'],
      etfDays.map(trade_date => ({ ts_code: code, trade_date, adj_factor: 1 })));
    upsertRows(market, 'fund_share', ['ts_code', 'trade_date', 'fd_share', 'fund_type', 'market'],
      etfDays.map(trade_date => ({ ts_code: code, trade_date, fd_share: 1e8, fund_type: '股票型', market: 'E' })));
    upsertRows(market, 'fund_nav', ['ts_code', 'ann_date', 'nav_date', 'unit_nav', 'accum_nav', 'adj_nav'],
      etfDays.map((trade_date, idx) => {
        const nav = Number((basePrice + idx * 0.001).toFixed(3));
        return { ts_code: code, ann_date: trade_date, nav_date: trade_date, unit_nav: nav, accum_nav: nav, adj_nav: nav };
      }));
  }

  const reportFile = join(dir, 'market-report.json');
  writeFileSync(reportFile, JSON.stringify({
    report_id: `mkt-rep-${actualAsOf}`,
    schema: 'ashare-report-1.0.0',
    as_of_trade_date: actualAsOf,
    generated_at: `${actualAsOf.slice(0, 4)}-${actualAsOf.slice(4, 6)}-${actualAsOf.slice(6, 8)}T21:40:00+08:00`,
    status: 'READY',
    run_mode: 'live',
    market: { regime: 'defensive', regime_label: '防守', judgement: ['测试'], indices: [{ ts_code: '000300.SH', name: '沪深300', close: 3950, pct_chg: 0 }], breadth: { stocks: 5000, up: 1000, down: 3500, flat: 500, up_ratio: 0.2 } },
    sectors: { top: [{ industry: '工业', rank: 1 }], bottom: [], all: [] },
    watchlist: { count: 0, members: [], added: [], removed: [] },
    signals: { market_summary: [] },
  }));
  market.prepare('INSERT OR REPLACE INTO report(report_id, trade_date, status, generated_at, path, run_mode) VALUES (?,?,?,?,?,?)')
    .run(`mkt-rep-${actualAsOf}`, actualAsOf, 'READY', `${actualAsOf.slice(0, 4)}-${actualAsOf.slice(4, 6)}-${actualAsOf.slice(6, 8)}T21:40:00+08:00`, reportFile, 'live');

  return { marketPath, market, asOf: actualAsOf, prevDay, next };
}

function seedPortfolioFixture(dir, marketPath, market, asOf) {
  const portfolioPath = join(dir, 'portfolio.sqlite');
  const db = openPortfolioDb(portfolioPath, { marketPath });
  const stockBar = market.prepare('SELECT close FROM daily WHERE ts_code = ? AND trade_date = ?').get('600001.SH', asOf);
  const etfBar = market.prepare('SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date = ?').get('159558.SZ', asOf);
  const stockPriceMilli = Math.round(stockBar.close * 1000);
  const etfPriceMilli = Math.round(etfBar.close * 1000);
  const holdings = [
    {
      ts_code: '600001.SH', name: '样本主板股', quantity: 2000, sellable_quantity: 2000,
      price_milli: stockPriceMilli, ref_price_milli: stockPriceMilli, ref_cost_milli: 10_000,
      market_value_cents: Math.round(2000 * stockBar.close * 100), latest_bar_date: asOf, bar_quality: 'READY',
    },
    {
      ts_code: '159558.SZ', name: '半导体设备ETF', quantity: 20_000, sellable_quantity: 20_000,
      price_milli: etfPriceMilli, ref_price_milli: etfPriceMilli, ref_cost_milli: 800,
      market_value_cents: Math.round(20_000 * etfBar.close * 100), latest_bar_date: asOf, bar_quality: 'READY',
    },
  ];
  const secMv = holdings.reduce((s, h) => s + h.market_value_cents, 0);
  const cashCents = 6_000_000;
  const totalAssets = secMv + cashCents;
  importSnapshot(db, {
    snapshot_id: `snap-${asOf}`,
    as_of: asOf,
    source: 'fixture',
    note: '',
    warnings: [],
    is_current: false,
    positions: holdings,
    totals: {
      total_assets_cents: totalAssets,
      securities_mv_cents: secMv,
      cash_cents: cashCents,
      wealth_cents: 0,
      unrealized_pnl_cents: 0,
    },
  });
  initBaseline(db, ACCOUNT, { asOf, snapshotId: `snap-${asOf}` });
  markSnapshotCurrent(db, `snap-${asOf}`, { confirmedBy: 'fixture' });
  confirmRealAccount(db, ACCOUNT, { confirm: true, note: 'fixture' });
  db.prepare('INSERT OR REPLACE INTO account_meta(key, value) VALUES (?, ?)')
    .run(`initial_principal_cents:${ACCOUNT}`, String(totalAssets));
  db.prepare(`
    INSERT INTO position_stop_tracker (account_id, ts_code, entry_date, entry_price_milli, initial_stop_milli, current_stop_milli, trailing_ma20_armed, status, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(ACCOUNT, '600001.SH', '20261110', 10_000, 9_200, 9_200, 0, 'OPEN', asOf);
  const policy = loadApprovedV3Policy({ accountId: ACCOUNT, asOf });
  const router = evaluateStrategyRouter({
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    asOf,
    currentNavCents: totalAssets,
    displayNavCents: totalAssets,
    marketRegime: {
      schema: 'ashare-market-regime/1.0',
      as_of_trade_date: asOf,
      available: true,
      regime: 'DEFENSIVE',
      raw_regime: 'DEFENSIVE',
      target_equity_bps: 2500,
      target_equity_pct: 25,
      hysteresis_held: false,
      crash_override: false,
      style: 'BALANCED',
      style_spread_20d_pct: 0,
      value_anchor: {},
      growth_anchor: {},
      breadth: { pct_above_ma60: 0.5 },
      history: [],
      regime_label_zh: '防守',
      style_label_zh: '均衡',
      summary_zh: '',
      notes: [],
      ice10_active: false,
      ice10_remaining_days: 0,
    },
    policy,
  });
  assert.equal(persistRiskAnchor(db, router), true);
  return { portfolioPath, db, holdings, cashCents, totalAssets };
}

function writeActionableBrief(briefDir, { asOf, next, holdings, cashCents, totalAssets, generatedAt = '2026-11-30T10:05:00Z' }) {
  const actions = [
    {
      priority: 'P3',
      code: 'P3-REGIME-ALIGN-CLEAR-159558',
      kind: 'REDUCE',
      title: '卖出 159558.SZ',
      legs: [{
        executable: true, side: 'SELL', ts_code: '159558.SZ', name: '半导体设备ETF',
        quantity: 10_000, price_milli: holdings[1].price_milli,
        gross_cents: 10_000 * Math.round(holdings[1].price_milli / 10),
        fees_cents: 500, net_cents: 10_000 * Math.round(holdings[1].price_milli / 10) - 500,
        reason: 'P3_REGIME_ALIGN_CLEAR_NON_TARGET',
      }],
    },
    {
      priority: 'P3',
      code: 'P3-BUY-510300',
      kind: 'ADD',
      title: '买入 510300.SH',
      legs: [{
        executable: true, side: 'BUY', ts_code: '510300.SH', name: '沪深300ETF',
        quantity: 1000, price_milli: 4139,
        gross_cents: 413_900, fees_cents: 500, net_cents: 414_400,
      }],
    },
  ];
  const sellNet = actions[0].legs[0].net_cents;
  const buyNet = actions[1].legs[0].net_cents;
  writeDailyBrief(join(briefDir, `${asOf}.json`), {
    schema: DAILY_BRIEF_SCHEMA,
    report_id: `brief-${asOf}`,
    as_of_trade_date: asOf,
    expected_next_trade_date: next,
    account_id: ACCOUNT,
    account_status: 'REAL_ACCOUNT_VERIFIED',
    status: 'ACTIONABLE',
    actionable: true,
    generated_at: generatedAt,
    holdings,
    execution_plan: { count: actions.length, actions },
    v3_cockpit: {
      align_summary: {
        target_equity_cap_bps: 3500,
        post_action_risk_equity_bps: 1500,
        cash_reservoir: {
          starting_cash_cents: cashCents,
          sell_proceeds_net_cents: sellNet,
          buy_outflow_net_cents: buyNet,
          ending_cash_cents: cashCents + sellNet - buyNet,
          total_leg_fees_cents: 1000,
          reconciliation_error_cents: 0,
        },
      },
      router: { risk_evidence_version: 1, risk_anchor_status: 'VERIFIED' },
      policy_release: { version: 'v3.4.1', treat_wealth_as_cash_equivalent: true },
      right_side_inflection_watch: {
        icepoint_armed: true,
        current_regime: 'ICE_10',
        ice10_remaining_days: 5,
        recovery_threshold_pct_above_ma60: 40,
        current_pct_above_ma60: 8,
        summary_zh: '关注午盘放量突刺',
      },
    },
  });
}

test('completeness-only advisory defaults to assumed-no-new-trades BROKER_UNVERIFIED while surfacing monitoring alerts, deferrals, and light checklist reminder', async t => {
  const dir = mkdtempSync(join(scratch, 'comp-only-'));
  const { marketPath, market, asOf, prevDay, next } = seedFullMarketFixture(dir);
  const { db, holdings, cashCents, totalAssets } = seedPortfolioFixture(dir, marketPath, market, asOf);
  t.after(() => { db.close(); market.close(); });

  const briefDir = join(dir, 'briefs');
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-30T10:00:00Z') });
  // Completeness declared only through prevDay -> NOT_CONFIRMED_THROUGH_REPLAY_DATE (completeness-only advisory -> BROKER_UNVERIFIED)
  setAccountCompleteness(db, ACCOUNT, { as_of: prevDay, reported_events_through: prevDay, unreported_trade_risk: false }, { confirm: true, recordedBy: 'fixture' });
  writeActionableBrief(briefDir, { asOf, next, holdings, cashCents, totalAssets });

  // Also test DECLARATION_RECORDED_LATE (updated_at after brief.generated_at)
  const runChecks = async () => buildIntradayMiddayCheck({
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    briefDir,
    nowMs: Date.parse('2026-12-01T03:45:00Z'),
    policy: loadApprovedV3Policy({ accountId: ACCOUNT, asOf }),
    fetchQuotes: async () => new Map([
      // 000300.SH coherent thrust: +2.6% and vol pace ~1.45x (50M * 0.55 * 1.45 = 39.875M)
      ['000300.SH', quoteRow('000300.SH', { close: 4050, pre_close: 3948, pct_chg: 2.6, amount: 39_875_000 })],
      ['000905.SH', quoteRow('000905.SH', { close: 5950, pre_close: 5950, pct_chg: 0, amount: 12_000_000 })],
      ['399006.SZ', quoteRow('399006.SZ', { close: 2250, pre_close: 2250, pct_chg: 0, amount: 8_000_000 })],
      // 159558.SZ strong true yang bar (+3.5%) so P3 sell suspends on thrust reversal!
      ['159558.SZ', quoteRow('159558.SZ', { close: 0.95, open: 0.91, pre_close: 0.918, pct_chg: 3.5, amount: 1_000_000 })],
      // 600001.SH breaches stop 9.20 & MA20
      ['600001.SH', quoteRow('600001.SH', { close: 9.10, open: 9.10, pre_close: 11.39, pct_chg: -20.1, amount: 100_000 })],
      ['510300.SH', quoteRow('510300.SH', { close: 4.14, open: 4.14, pre_close: 4.139, pct_chg: 0.02, amount: 1_000_000 })],
    ]),
  });

  const res1 = await runChecks();
  assert.equal(res1.execution_readiness.state, 'BROKER_UNVERIFIED');
  assert.equal(res1.execution_readiness.can_present_as_executable, false);
  assert.ok(res1.execution_readiness.reasons.includes('NOT_CONFIRMED_THROUGH_REPLAY_DATE'));
  assert.ok(res1.execution_readiness.reasons.includes('ASSUMED_NO_NEW_TRADES_UNCONFIRMED'));
  assert.equal(res1.execution_readiness.account_evidence.assumed_no_new_trades, true);

  const [sellAct1, buyAct1] = res1.planned_actions_check;
  assert.equal(sellAct1.legs[0].execution_check, 'BROKER_UNVERIFIED');
  assert.equal(sellAct1.legs[0].execution_blocked_by, 'BROKER_UNVERIFIED');
  assert.equal(sellAct1.legs[0].monitoring_check, 'SUSPEND_SELL_ON_THRUST_REVERSAL');
  assert.equal(buyAct1.legs[0].execution_check, 'BROKER_UNVERIFIED');
  assert.equal(buyAct1.legs[0].execution_blocked_by, 'BROKER_UNVERIFIED');
  assert.equal(buyAct1.legs[0].monitoring_check, 'DEFER_BUY_PENDING_SELL_EXECUTION');
  assert.deepEqual(buyAct1.legs[0].deferred_by_sell_legs, ['159558.SZ']);

  assert.ok(res1.right_side_inflection_watch?.midday_hint_zh, 'rightSideHintZh must run for completeness-only advisory');
  const h600001 = res1.holdings_check.find(h => h.ts_code === '600001.SH');
  assert.equal(h600001.execution_blocked_by, 'BROKER_UNVERIFIED');
  assert.ok(h600001.intraday_flags.includes('STOP_BREACHED_INTRADAY_WATCH_CLOSE'));
  assert.ok(h600001.intraday_flags.includes('BELOW_MA20_WATCH_CLOSE'));

  const expectedTag = '（仅盘中监控提示，执行门控：BROKER_UNVERIFIED）';
  assert.ok(res1.afternoon_checklist_zh.some(line => line.includes(`已申报至：${prevDay}`) && line.includes('默认按期间无新交易生成监控') && line.includes('portfolio-confirm-no-trades')));
  assert.ok(res1.afternoon_checklist_zh.some(line => line.includes('SUSPEND') === false && line.includes('触发盘中推力反转暂停') && line.includes(expectedTag)));
  assert.ok(res1.afternoon_checklist_zh.some(line => line.includes('同步顺延') && line.includes(expectedTag)));
  assert.ok(res1.afternoon_checklist_zh.some(line => line.includes('跌破 -8% 硬止损') && line.includes(expectedTag)));
  assert.ok(res1.afternoon_checklist_zh.some(line => line.includes('低于 MA20') && line.includes(expectedTag)));

  // Now simulate DECLARATION_RECORDED_LATE (updated_at > brief.generated_at)
  t.mock.timers.setTime(Date.parse('2026-11-30T11:00:00Z'));
  setAccountCompleteness(db, ACCOUNT, { as_of: asOf, reported_events_through: asOf, unreported_trade_risk: false }, { confirm: true, recordedBy: 'late-user' });
  const resLate = await runChecks();
  assert.equal(resLate.execution_readiness.state, 'BROKER_UNVERIFIED');
  assert.ok(resLate.execution_readiness.reasons.includes('DECLARATION_RECORDED_LATE'));
  assert.ok(resLate.execution_readiness.reasons.includes('ASSUMED_NO_NEW_TRADES_UNCONFIRMED'));
  assert.equal(resLate.execution_readiness.account_evidence.assumed_no_new_trades, true);
  assert.equal(resLate.planned_actions_check[0].legs[0].execution_check, 'BROKER_UNVERIFIED');
  assert.equal(resLate.planned_actions_check[0].legs[0].execution_blocked_by, 'BROKER_UNVERIFIED');
  assert.equal(resLate.planned_actions_check[0].legs[0].monitoring_check, 'SUSPEND_SELL_ON_THRUST_REVERSAL');
  assert.equal(resLate.planned_actions_check[1].legs[0].monitoring_check, 'DEFER_BUY_PENDING_SELL_EXECUTION');
  assert.ok(resLate.afternoon_checklist_zh.some(line => line.includes(`已申报至：${asOf}`) && line.includes('默认按期间无新交易生成监控') && line.includes('portfolio-confirm-no-trades')));
});

test('hard structural and explicit-risk blocks (UNREPORTED_TRADE_RISK, HOLDINGS_MISMATCH, ACCOUNT_EVENTS_AFTER_BRIEF) still suppress monitoring', async t => {
  const dir = mkdtempSync(join(scratch, 'hard-block-'));
  const { marketPath, market, asOf, next } = seedFullMarketFixture(dir);
  const { db, holdings, cashCents, totalAssets } = seedPortfolioFixture(dir, marketPath, market, asOf);
  t.after(() => { db.close(); market.close(); });
  const briefDir = join(dir, 'briefs');

  const runMidday = () => buildIntradayMiddayCheck({
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    briefDir,
    nowMs: Date.parse('2026-12-01T03:45:00Z'),
    policy: loadApprovedV3Policy({ accountId: ACCOUNT, asOf }),
    fetchQuotes: async () => new Map([
      ['000300.SH', quoteRow('000300.SH', { close: 4050, pre_close: 3948, pct_chg: 2.6, amount: 39_875_000 })],
      ['000905.SH', quoteRow('000905.SH', { close: 5950, pre_close: 5950, pct_chg: 0, amount: 12_000_000 })],
      ['399006.SZ', quoteRow('399006.SZ', { close: 2250, pre_close: 2250, pct_chg: 0, amount: 8_000_000 })],
      ['159558.SZ', quoteRow('159558.SZ', { close: 0.95, open: 0.91, pre_close: 0.918, pct_chg: 3.5, amount: 1_000_000 })],
      ['600001.SH', quoteRow('600001.SH', { close: 9.10, open: 9.10, pre_close: 11.39, pct_chg: -20.1, amount: 100_000 })],
      ['510300.SH', quoteRow('510300.SH', { close: 4.14, open: 4.14, pre_close: 4.139, pct_chg: 0.02, amount: 1_000_000 })],
    ]),
  });

  // Case 1: UNREPORTED_TRADE_RISK
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-30T10:00:00Z') });
  setAccountCompleteness(db, ACCOUNT, { as_of: asOf, reported_events_through: asOf, unreported_trade_risk: true }, { confirm: true, recordedBy: 'fixture' });
  writeActionableBrief(briefDir, { asOf, next, holdings, cashCents, totalAssets });
  const rUnreported = await runMidday();
  assert.ok(rUnreported.execution_readiness.reasons.includes('UNREPORTED_TRADE_RISK'));
  assert.equal(rUnreported.planned_actions_check[0].legs[0].monitoring_check, 'ACCOUNT_EVIDENCE_BLOCKED');
  assert.equal(rUnreported.right_side_inflection_watch.midday_hint_zh, null);
  assert.ok(rUnreported.afternoon_checklist_zh.every(l => !l.includes('跌破 -8% 硬止损')));

  // Case 2: HOLDINGS_MISMATCH
  setAccountCompleteness(db, ACCOUNT, { as_of: asOf, reported_events_through: asOf, unreported_trade_risk: false }, { confirm: true, recordedBy: 'fixture' });
  writeActionableBrief(briefDir, {
    asOf, next, cashCents, totalAssets,
    holdings: holdings.map(h => h.ts_code === '159558.SZ' ? { ...h, quantity: h.quantity + 100 } : h),
  });
  const rMismatch = await runMidday();
  assert.ok(rMismatch.execution_readiness.reasons.includes('HOLDINGS_MISMATCH'));
  assert.equal(rMismatch.planned_actions_check[0].legs[0].monitoring_check, 'ACCOUNT_EVIDENCE_BLOCKED');
  assert.equal(rMismatch.right_side_inflection_watch.midday_hint_zh, null);
  assert.ok(rMismatch.afternoon_checklist_zh.every(l => !l.includes('跌破 -8% 硬止损')));

  // Case 3: ACCOUNT_EVENTS_AFTER_BRIEF
  writeActionableBrief(briefDir, { asOf, next, holdings, cashCents, totalAssets });
  recordEvent(db, {
    event_id: 'evt-after-brief',
    account_id: ACCOUNT,
    event_type: 'TRADE_SELL',
    occurred_on: next,
    settled_on: next,
    ts_code: '159558.SZ',
    quantity: 1000,
    price_milli: 900,
    fee_cents: 500,
    source: 'synthetic',
  });
  const rAfter = await runMidday();
  assert.ok(rAfter.execution_readiness.reasons.includes('ACCOUNT_EVENTS_AFTER_BRIEF'));
  assert.equal(rAfter.planned_actions_check[0].legs[0].monitoring_check, 'ACCOUNT_EVIDENCE_BLOCKED');
  assert.equal(rAfter.right_side_inflection_watch.midday_hint_zh, null);
  assert.ok(rAfter.afternoon_checklist_zh.every(l => !l.includes('跌破 -8% 硬止损')));
});

test('CLI portfolio-confirm-no-trades & portfolio-completeness-set --refresh-brief refresh brief without mutating risk state', t => {
  const dir = mkdtempSync(join(scratch, 'cli-confirm-'));
  const { marketPath, market, asOf, prevDay } = seedFullMarketFixture(dir);
  const { portfolioPath, db } = seedPortfolioFixture(dir, marketPath, market, asOf);
  const readRiskState = () => ({
    anchors: db.prepare('SELECT * FROM account_risk_anchor ORDER BY account_id').all(),
    stops: db.prepare('SELECT * FROM position_stop_tracker ORDER BY account_id, ts_code').all(),
    meta: db.prepare('SELECT * FROM account_meta ORDER BY key').all(),
  });

  // First generate an initial brief via portfolio-daily-report --format brief
  const briefPath = dailyBriefPath(asOf, portfolioPath);
  const gen = runCli([
    'portfolio-daily-report', '--account', ACCOUNT, '--date', asOf,
    '--db', portfolioPath, '--market-db', marketPath,
    '--format', 'brief', '--output', briefPath,
  ]);
  assert.equal(gen.ok, true);

  // Set late/incomplete declaration first (without --refresh-brief)
  const setBefore = runCli([
    'portfolio-completeness-set', '--account', ACCOUNT, '--as-of', prevDay,
    '--events-through', prevDay, '--unreported-risk', 'no', '--recorded-by', 'operator',
    '--confirm', '--db', portfolioPath,
  ]);
  assert.equal(setBefore.completeness.reported_events_through, prevDay);
  assert.equal(setBefore.daily_brief_refresh, undefined, 'without --refresh-brief, output stays unchanged');

  const riskBefore = readRiskState();

  // One-step confirm no trades -> sets completeness + refreshes brief -> BROKER_UNVERIFIED
  const confirmed = runCli([
    'portfolio-confirm-no-trades', '--account', ACCOUNT, '--date', asOf,
    '--recorded-by', 'operator', '--confirm',
    '--db', portfolioPath, '--market-db', marketPath,
  ]);
  assert.equal(confirmed.account_id, ACCOUNT);
  assert.equal(confirmed.date, asOf);
  assert.equal(confirmed.completeness.reported_events_through, asOf);
  assert.equal(confirmed.completeness.unreported_trade_risk, false);
  assert.equal(confirmed.daily_brief_refresh.refreshed, true);
  assert.equal(confirmed.execution_readiness.state, 'BROKER_UNVERIFIED');
  assert.deepEqual(readRiskState(), riskBefore, 'brief refresh must NEVER mutate risk anchor/stop/meta');

  const refreshedBrief = readDailyBrief(briefPath);
  assert.ok(refreshedBrief?.technical_context);
  assert.equal(refreshedBrief.decision_summary?.comparison?.kind, 'SAME_SESSION_REVISION');

  // Test portfolio-completeness-set --refresh-brief opt-in
  const setWithRefresh = runCli([
    'portfolio-completeness-set', '--account', ACCOUNT, '--as-of', asOf,
    '--events-through', asOf, '--unreported-risk', 'no', '--recorded-by', 'operator-2',
    '--confirm', '--refresh-brief', '--db', portfolioPath, '--market-db', marketPath,
  ]);
  assert.equal(setWithRefresh.daily_brief_refresh.refreshed, true);
  assert.equal(setWithRefresh.daily_brief_refresh.date, asOf);
  assert.deepEqual(readRiskState(), riskBefore);

  db.close();
  market.close();
});

test('dailyReport, dailyBrief, and middayCheck technical_context + guard_distance: READY/NOT_READY, determinism, and zero impact on V3.4.1', async t => {
  const dir = mkdtempSync(join(scratch, 'tech-ctx-'));
  const { marketPath, market, asOf, next } = seedFullMarketFixture(dir);
  const { db } = seedPortfolioFixture(dir, marketPath, market, asOf);
  t.after(() => { db.close(); market.close(); });

  setAccountCompleteness(db, ACCOUNT, { as_of: asOf, reported_events_through: asOf, unreported_trade_risk: false }, { confirm: true, recordedBy: 'fixture' });

  const report1 = buildDailyReport({
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    asOfTradeDate: asOf,
    generatedAt: '2026-11-30T15:30:00Z',
  });
  const report2 = buildDailyReport({
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    asOfTradeDate: asOf,
    generatedAt: '2026-11-30T15:30:00Z',
  });
  assert.equal(Object.keys(report1)[0], 'schema');
  assert.equal(report1.report_id, report2.report_id);
  assert.deepEqual(report1.v3_cockpit, report2.v3_cockpit);
  assert.deepEqual(report1.execution_plan, report2.execution_plan);
  assert.deepEqual(report1.technical_context, report2.technical_context);

  const tc = report1.technical_context;
  assert.equal(tc.schema, TECHNICAL_ADVISORY_SCHEMA);
  assert.equal(tc.advisory_only, true);
  assert.equal(tc.affects_v341_orders, false);
  assert.equal(tc.benchmark_code, '000300.SH');
  assert.ok(typeof tc.benchmark_ret_20d_pct === 'number');
  // 159558.SZ has 140 bars -> READY
  assert.equal(tc.by_code['159558.SZ'].regime_status, 'READY');
  assert.equal(tc.by_code['159558.SZ'].bars_available, 130);
  assert.ok(tc.by_code['159558.SZ'].technical_regime !== null);
  assert.ok(tc.by_code['159558.SZ'].summary_zh.endsWith(TECHNICAL_ADVISORY_SUFFIX_ZH));
  // 518880.SH has 45 bars -> NOT_READY with MA5 & MA20 surfaced, MA60 & ret_60d null
  const shortCtx = buildInstrumentTechnicalContext(market, ['518880.SH'], asOf).by_code['518880.SH'];
  assert.equal(shortCtx.regime_status, 'NOT_READY');
  assert.equal(shortCtx.regime_reason, 'INSUFFICIENT_BARS');
  assert.equal(shortCtx.bars_available, 45);
  assert.ok(shortCtx.ma5_cny !== null && shortCtx.ma20_cny !== null && shortCtx.ret_20d_pct !== null);
  assert.equal(shortCtx.ma60_cny, null);
  assert.equal(shortCtx.ret_60d_pct, null);
  assert.equal(shortCtx.technical_regime, null);
  assert.ok(shortCtx.summary_zh.endsWith(TECHNICAL_ADVISORY_SUFFIX_ZH));

  // Verify holdings & v3_cockpit do NOT contain technical_context
  assert.equal('technical_context' in report1.holdings[0], false);
  assert.equal('technical_context' in report1.v3_cockpit, false);

  // Verify dailyBrief projection
  const brief = buildDailyBrief(report1);
  assert.deepEqual(brief.technical_context, report1.technical_context);

  // Verify middayCheck technical_context, guard_distance, and incoherent anchor preservation
  const briefDir = join(dir, 'briefs');
  writeDailyBrief(join(briefDir, `${asOf}.json`), brief);
  const legBuyPrice = (report1.execution_plan.actions.flatMap(a => a.legs).find(l => l.side === 'BUY')?.price_milli ?? 4139) / 1000;
  const middayArgs = {
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    briefDir,
    nowMs: Date.parse('2026-12-01T03:45:00Z'),
    policy: loadApprovedV3Policy({ accountId: ACCOUNT, asOf }),
    fetchQuotes: async () => new Map([
      // Incoherent anchors: 000300.SH +2.5% but low vol pace (0.8x), 399006.SZ -2.0% but high vol pace (1.6x)
      ['000300.SH', quoteRow('000300.SH', { close: 4070, pre_close: 3970, pct_chg: 2.5, amount: 22_000_000 })],
      ['000905.SH', quoteRow('000905.SH', { close: 5970, pre_close: 5970, pct_chg: 0, amount: 12_000_000 })],
      ['399006.SZ', quoteRow('399006.SZ', { close: 2225, pre_close: 2270, pct_chg: -2.0, amount: 26_400_000 })],
      ['600001.SH', quoteRow('600001.SH', { close: 11.4, open: 11.35, pre_close: 11.39, pct_chg: 0.09, amount: 200_000 })],
      ['159558.SZ', quoteRow('159558.SZ', { close: 0.93, open: 0.91, pre_close: 0.919, pct_chg: 1.2, amount: 1_000_000 })],
      ['510300.SH', quoteRow('510300.SH', { close: legBuyPrice * 1.005, open: legBuyPrice, pre_close: legBuyPrice, pct_chg: 0.5, amount: 1_000_000 })],
      ['518880.SH', quoteRow('518880.SH', { close: 5.55, open: 5.54, pre_close: 5.544, pct_chg: 0.11, amount: 1_000_000 })],
    ]),
  };

  const mid1 = await buildIntradayMiddayCheck(middayArgs);
  const mid2 = await buildIntradayMiddayCheck(middayArgs);
  assert.deepEqual(mid1.technical_context, mid2.technical_context);
  assert.deepEqual(mid1.planned_actions_check, mid2.planned_actions_check);
  assert.equal(mid1.technical_context.advisory_only, true);
  assert.equal(mid1.technical_context.affects_v341_orders, false);
  assert.ok(mid1.technical_context.by_code['159558.SZ'].summary_zh.endsWith(TECHNICAL_ADVISORY_SUFFIX_ZH));
  assert.ok(mid1.holdings_check.every(h => 'technical_regime' in h && typeof h.technical_summary_zh === 'string'));

  const allMiddayLegs = mid1.planned_actions_check.flatMap(a => a.legs);
  const sellLeg = allMiddayLegs.find(l => l.side === 'SELL');
  assert.ok(sellLeg, 'expected a SELL leg in midday planned_actions_check');
  assert.equal(sellLeg.anchor_max_gain_pct, null, 'incoherent anchors must keep leg.anchor_max_gain_pct === null');
  assert.equal(sellLeg.anchor_max_vol_pace, null, 'incoherent anchors must keep leg.anchor_max_vol_pace === null');
  assert.ok(sellLeg.guard_distance);
  assert.equal(sellLeg.guard_distance.anchor_max_pct_chg, 2.5);
  assert.equal(sellLeg.guard_distance.anchor_max_vol_pace, 1.6);
  assert.equal(sellLeg.guard_distance.strongest_coherent_anchor?.ts_code, '000300.SH');
  assert.equal(sellLeg.guard_distance.is_true_yang_bar, true);
  assert.ok(sellLeg.technical_context);

  const buyLeg = allMiddayLegs.find(l => l.side === 'BUY');
  if (buyLeg) {
    assert.ok(buyLeg.guard_distance);
    assert.ok('headroom_to_chase_limit_pct' in buyLeg.guard_distance);
    assert.ok('headroom_to_etf_premium_limit_pct' in buyLeg.guard_distance);
    assert.ok(buyLeg.technical_context);
  }
});

test('Regression 1: next-day recordEvent after reported_events_through preserves unreported_trade_risk=false while backdated event triggers BLOCKED', t => {
  const dir = mkdtempSync(join(scratch, 'reg1-ledger-autolock-'));
  const { marketPath, market, asOf: d1, prevDay: d0 } = seedFullMarketFixture(dir);
  const { db } = seedPortfolioFixture(dir, marketPath, market, d0);
  t.after(() => { db.close(); market.close(); });

  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-30T08:00:00Z') });
  setAccountCompleteness(
    db,
    ACCOUNT,
    { as_of: d0, reported_events_through: d0, unreported_trade_risk: false },
    { confirm: true, recordedBy: 'fixture' },
  );
  assert.equal(readAccountCompleteness(db, ACCOUNT)?.unreported_trade_risk, false);

  // Normal next-day event on D1 > D0 must NOT flip unreported_trade_risk = 1
  recordEvent(db, {
    event_id: 'evt-next-day-d1',
    account_id: ACCOUNT,
    event_type: 'CASH_DEPOSIT',
    occurred_on: d1,
    settled_on: d1,
    cash_delta_cents: 100_000,
    source: 'synthetic',
  });
  assert.equal(readAccountCompleteness(db, ACCOUNT)?.unreported_trade_risk, false);

  const reportD1 = buildDailyReport({
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    asOfTradeDate: d1,
    generatedAt: '2026-11-30T15:30:00Z',
  });
  assert.ok(['ACTIONABLE', 'NO_ACTION'].includes(reportD1.status), `expected ACTIONABLE or NO_ACTION, got ${reportD1.status}`);
  assert.notEqual(reportD1.status, 'ILLUSTRATIVE');
  assert.equal(reportD1.gate.declaration.blocks_execution, false);

  const briefD1 = buildDailyBrief(reportD1);
  const readinessAfterD1 = describeBriefReadiness({
    db,
    market,
    accountId: ACCOUNT,
    tradeDate: d1,
    brief: briefD1,
  });
  assert.ok(['BROKER_UNVERIFIED', 'NO_LEGS_MARKED_ACTIONABLE'].includes(readinessAfterD1.state), `expected BROKER_UNVERIFIED or NO_LEGS_MARKED_ACTIONABLE, got ${readinessAfterD1.state}`);
  assert.notEqual(readinessAfterD1.state, 'BLOCKED');
  assert.ok(readinessAfterD1.reasons.includes('ASSUMED_NO_NEW_TRADES_UNCONFIRMED'), JSON.stringify(readinessAfterD1.reasons));

  // Backdated event on D0 <= reported_events_through MUST invalidate completeness -> unreported_trade_risk = true
  recordEvent(db, {
    event_id: 'evt-backdated-d0',
    account_id: ACCOUNT,
    event_type: 'CASH_DEPOSIT',
    occurred_on: d0,
    settled_on: d0,
    cash_delta_cents: 50_000,
    source: 'synthetic',
  });
  assert.equal(readAccountCompleteness(db, ACCOUNT)?.unreported_trade_risk, true);

  const readinessAfterBackdated = describeBriefReadiness({
    db,
    market,
    accountId: ACCOUNT,
    tradeDate: d1,
    brief: briefD1,
  });
  assert.equal(readinessAfterBackdated.state, 'BLOCKED');
  assert.ok(readinessAfterBackdated.reasons.includes('UNREPORTED_TRADE_RISK'), JSON.stringify(readinessAfterBackdated.reasons));
});

test('Regression 2: buildInvestmentResearchBundle decouples non-blocking completeness gaps from execution_eligibility and narrative, while explicit risk blocks', t => {
  const dir = mkdtempSync(join(scratch, 'reg2-bundle-eligibility-'));
  const { marketPath, market, asOf, prevDay } = seedFullMarketFixture(dir);
  const { db } = seedPortfolioFixture(dir, marketPath, market, asOf);
  t.after(() => { db.close(); market.close(); });

  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-30T14:00:00Z') });
  // Stale completeness (through prevDay < asOf, unreported_trade_risk: false) with confirmed account & READY market
  setAccountCompleteness(
    db,
    ACCOUNT,
    { as_of: prevDay, reported_events_through: prevDay, unreported_trade_risk: false },
    { confirm: true, recordedBy: 'fixture' },
  );

  const staleBundle = buildInvestmentResearchBundle({
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    asOfTradeDate: asOf,
    now: new Date('2026-11-30T14:00:00Z'),
  });
  assert.equal(staleBundle.account_narrative?.includes('不提供可直接使用的买卖数量'), false);
  assert.equal(staleBundle.execution_eligibility.can_quote_quantity, true);
  assert.deepEqual(staleBundle.execution_eligibility.blocked_by, []);
  const compGap = staleBundle.evidence_gaps.find(g => g.module === 'account_completeness' && g.reason === 'unreported_trade_risk');
  assert.ok(compGap, 'expected account_completeness gap');
  assert.deepEqual(compGap.affected, ['account_completeness', 'nav_performance']);
  assert.equal(staleBundle.account_verification.dimensions.nav_performance_eligible.status, 'UNCONFIRMED_RISK');
  assert.equal(staleBundle.account_verification.declaration_blocks_execution, false);
  assert.equal(staleBundle.account_verification.declaration_risk_basis, 'expired');

  // Explicit unreported_trade_risk: true must block execution and emit blocking narrative
  setAccountCompleteness(
    db,
    ACCOUNT,
    { as_of: asOf, reported_events_through: asOf, unreported_trade_risk: true },
    { confirm: true, recordedBy: 'fixture' },
  );
  const explicitBundle = buildInvestmentResearchBundle({
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    asOfTradeDate: asOf,
    now: new Date('2026-11-30T14:00:00Z'),
  });
  assert.ok(explicitBundle.account_narrative?.includes('不提供可直接使用的买卖数量'));
  assert.equal(explicitBundle.execution_eligibility.can_quote_quantity, false);
  assert.ok(explicitBundle.execution_eligibility.blocked_by.includes('unreported_trade_risk'), JSON.stringify(explicitBundle.execution_eligibility.blocked_by));
  assert.equal(explicitBundle.account_verification.declaration_blocks_execution, true);
  assert.equal(explicitBundle.account_verification.declaration_risk_basis, 'explicit');
});
