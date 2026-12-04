import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openAshareDb } from '../build/ashare/db.js';
import { PORTFOLIO_TOOL_NAMES, WRITE_SCOPE_TOOL_NAMES } from '../build/ashare/definitions.js';
import { openPortfolioDb } from '../build/portfolio/db.js';
import { initBaseline, recordEvent } from '../build/portfolio/ledger.js';
import { buildIntradayMiddayCheck, MIDDAY_CHECK_SCHEMA, MIDDAY_CHECK_TOOL } from '../build/portfolio/middayCheck.js';
import { writeDailyBrief, DAILY_BRIEF_SCHEMA } from '../build/portfolio/dailyBrief.js';
import { loadApprovedV3Policy } from '../build/portfolio/v3Policy.js';
import { dispatchTool, getAvailableToolList, getPrivateToolList } from '../build/dispatch.js';

function quoteRow(over) {
  const symbol = over.ts_code.split('.')[0];
  return {
    ts_code: over.ts_code,
    symbol,
    name: over.name ?? over.ts_code,
    trade_date: over.trade_date ?? '20261126',
    quote_time: over.quote_time ?? '11:30:00',
    open: over.open ?? over.close,
    high: over.high ?? over.close,
    low: over.low ?? over.close,
    close: over.close,
    pre_close: over.pre_close ?? over.close,
    change: over.change ?? 0,
    pct_chg: over.pct_chg ?? 0,
    vol: over.vol ?? 10000,
    amount: over.amount ?? 50000,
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

function setupFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ashare-midday-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marketDbPath = join(dir, 'market.sqlite');
  const portfolioDbPath = join(dir, 'portfolio.sqlite');
  const briefDir = join(dir, 'daily-briefs');

  const marketDb = openAshareDb(marketDbPath);
  t.after(() => marketDb.close());
  const calendar = marketDb.prepare('INSERT INTO trade_cal (cal_date, is_open) VALUES (?, ?)');
  for (const date of ['20261124', '20261125', '20261126', '20261127', '20261130']) calendar.run(date, 1);
  for (const date of ['20261128', '20261129']) calendar.run(date, 0);

  const portfolioDb = openPortfolioDb(portfolioDbPath, { writable: true, marketPath: marketDbPath });
  t.after(() => portfolioDb.close());

  portfolioDb.prepare(`
    INSERT INTO account_snapshot (
      snapshot_id, as_of, source, note, warnings, is_current,
      total_assets_cents, securities_mv_cents, cash_cents, wealth_cents, unrealized_pnl_cents, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('snap-1', '20261125', 'test', 'test', '[]', 1, 6_000_000, 5_000_000, 900_000, 100_000, 0, '2026-11-25T12:00:00Z');
  const posStmt = portfolioDb.prepare(
    'INSERT INTO position (snapshot_id, ts_code, name, quantity, ref_price_milli, ref_cost_milli, market_value_cents) VALUES (?,?,?,?,?,?,?)',
  );
  // 159558.SZ: 36,900 shares; 600001.SH stock position: 2,000 shares @ ref cost 10.00 -> -8% stop = 9.20
  posStmt.run('snap-1', '159558.SZ', '半导体设备ETF', 36900, 740, 1200, 2_730_600);
  posStmt.run('snap-1', '600001.SH', '样本主板股', 2000, 11347, 10000, 2_269_400);
  initBaseline(portfolioDb, 'acc-midday', { snapshotId: 'snap-1', asOf: '20261125' });

  portfolioDb.prepare(`
    INSERT INTO account_risk_anchor (
      account_id, initial_principal_cents, hwm_nav_cents, hwm_date,
      hwm_flows_applied_through, hwm_applied_same_day_flow_cents, hwm_nav_scope,
      work_hwm_nav_cents, work_hwm_date, work_hwm_applied_same_day_flow_cents, hwm_basis_version, hwm_prior_event_fingerprint,
      circuit_breaker_status, locked_until_trade_date, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('acc-midday', 10_000_000, 6_000_000, '20261125', '20261125', 0, 'INVESTABLE',
    6_000_000, '20261125', 0, 'v1-investable-with-wealth', createHash('sha256').update('[[],[]]').digest('hex'), 'NORMAL', null, '20261125');

  portfolioDb.prepare(`
    INSERT INTO deconcentration_plan (
      plan_id, account_id, ts_code, initial_shares, target_keep_bps,
      anchor_price_milli, anchor_trade_date, support_floor_milli,
      last_exec_price_milli, last_exec_date, plan_mode, tactical_slot_bps,
      tactical_shares, tactical_entry_price_milli, tactical_entry_date,
      completed_swing_count, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('plan-1', 'acc-midday', '159558.SZ', 58900, 2500, 819, '20261113', 780, 828, '20261118', 'BOTTOM_GRIND_25', 1000, 0, null, null, 0, 'ACTIVE', '20261113');

  portfolioDb.prepare(`
    INSERT INTO deconcentration_tranche (plan_id, tranche_no, planned_shares, status, trigger_date, trigger_reason)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('plan-1', 3, 8200, 'TRIGGERED', '20261125', 'BREAKDOWN_SUPPORT_FLOOR');

  portfolioDb.prepare(`
    INSERT INTO position_stop_tracker (account_id, ts_code, entry_date, entry_price_milli, initial_stop_milli, current_stop_milli, trailing_ma20_armed, status, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('acc-midday', '600001.SH', '20261118', 10000, 9200, 9200, 0, 'OPEN', '20261125');

  // Seed 20d bars for MA20 on 600001.SH (close=10.0) & index anchors & fund_nav
  const barStmt = marketDb.prepare(
    'INSERT INTO daily (ts_code, trade_date, open, high, low, close, pre_close, pct_chg, vol, amount) VALUES (?,?,?,?,?,?,?,?,?,?)',
  );
  const idxStmt = marketDb.prepare(
    'INSERT INTO index_daily (ts_code, trade_date, open, high, low, close, pre_close, pct_chg, vol, amount) VALUES (?,?,?,?,?,?,?,?,?,?)',
  );
  for (let d = 1; d <= 20; d++) {
    const dt = `202611${String(d).padStart(2, '0')}`;
    barStmt.run('600001.SH', dt, 10, 10.2, 9.8, 10.0, 10.0, 0, 10000, 100000);
    idxStmt.run('000300.SH', dt, 3900, 3920, 3880, 3900, 3900, 0, 100000, 50000000);
    idxStmt.run('000905.SH', dt, 5900, 5920, 5880, 5900, 5900, 0, 100000, 40000000);
    idxStmt.run('399006.SZ', dt, 2200, 2220, 2180, 2200, 2200, 0, 100000, 30000000);
  }
  marketDb.prepare('INSERT INTO fund_nav (ts_code, ann_date, nav_date, unit_nav, accum_nav, adj_nav) VALUES (?,?,?,?,?,?)')
    .run('159920.SZ', '20261125', '20261125', 1.25, 1.25, 1.25);
  marketDb.prepare('INSERT INTO fund_nav (ts_code, ann_date, nav_date, unit_nav, accum_nav, adj_nav) VALUES (?,?,?,?,?,?)')
    .run('510300.SH', '20261125', '20261125', 4.08, 4.08, 4.08);

  writeDailyBrief(join(briefDir, '20261125.json'), {
    schema: DAILY_BRIEF_SCHEMA,
    report_id: 'BRIEF-20261125',
    as_of_trade_date: '20261125',
    expected_next_trade_date: '20261126',
    account_id: 'acc-midday',
    status: 'ACTIONABLE',
    actionable: true,
    first_section: {
      actions: [
        {
          priority: 'P2',
          code: 'P2-DECONCENTRATE-159558',
          kind: 'REDUCE',
          title: '卖出 159558.SZ 8200 份',
          legs: [{ executable: true, side: 'SELL', ts_code: '159558.SZ', name: '半导体设备ETF', quantity: 8200, price_milli: 738 }],
        },
        {
          priority: 'P3',
          code: 'P3-BUY-CHASE',
          kind: 'ROTATE',
          title: '买入 510300.SH',
          legs: [{ executable: true, side: 'BUY', ts_code: '510300.SH', name: '沪深300ETF', quantity: 1000, price_milli: 4000 }],
        },
        {
          priority: 'P3',
          code: 'P3-BUY-QDII',
          kind: 'ROTATE',
          title: '买入 159920.SZ',
          legs: [{ executable: true, side: 'BUY', ts_code: '159920.SZ', name: '恒生ETF', quantity: 1000, price_milli: 1260 }],
        },
      ],
    },
    v3_cockpit: {
      market_regime: { regime: 'DEFENSIVE', regime_label_zh: '空头防守档' },
      cross_border_monitor: [{ ts_code: '159920.SZ', name: '恒生ETF' }],
      stock_swing_candidates: [],
    },
    holdings: [
      { ts_code: '159558.SZ', diluted_cost_per_share: 1.2 },
      { ts_code: '600001.SH', diluted_cost_per_share: 10.0 },
    ],
  });

  return { marketDb, portfolioDb, briefDir };
}

test('NON_TRADING_DAY returns closed immediately without calling quote API', async t => {
  const { marketDb, portfolioDb, briefDir } = setupFixture(t);
  let called = 0;
  // 2026-11-28 11:45 Asia/Shanghai == 2026-11-28T03:45:00Z (Saturday).
  const nowMs = Date.parse('2026-11-28T03:45:00Z');
  const res = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'acc-midday',
    briefDir,
    nowMs,
    fetchQuotes: async () => {
      called++;
      return new Map();
    },
  });
  assert.equal(res.status, 'NON_TRADING_DAY');
  assert.equal(res.is_trade_day, false);
  assert.equal(res.session_phase, 'CLOSED_HOLIDAY');
  assert.equal(res.next_trade_day, '20261130');
  assert.equal(called, 0);
});

test('MIDDAY_BREAK evaluates INVESTABLE HWM drawdown, +2% chase, +2.5% QDII premium, stop/MA20, and 159558 floor', async t => {
  const { marketDb, portfolioDb, briefDir } = setupFixture(t);
  // 2026-11-26 11:45 Asia/Shanghai == 2026-11-26T03:45:00Z
  const nowMs = Date.parse('2026-11-26T03:45:00Z');
  const quotes = new Map([
    ['000300.SH', quoteRow({ ts_code: '000300.SH', name: '沪深300', close: 3750, pct_chg: -3.85, amount: 30000000 })],
    ['000905.SH', quoteRow({ ts_code: '000905.SH', name: '中证500', close: 5680, pct_chg: -3.73, amount: 24000000 })],
    ['399006.SZ', quoteRow({ ts_code: '399006.SZ', name: '创业板指', close: 2150, pct_chg: -2.27, amount: 18000000 })],
    // 159558.SZ deep break <= 0.749 (0.720 * 36900 = 26568.00 = 2,656,800 cents)
    ['159558.SZ', quoteRow({ ts_code: '159558.SZ', name: '半导体设备ETF', close: 0.720, pct_chg: -2.44 })],
    // 600001.SH breached -8% stop (9.20) & MA20 (10.0) => 9.10 * 2000 = 18200.00 = 1,820,000 cents
    ['600001.SH', quoteRow({ ts_code: '600001.SH', name: '样本主板股', close: 9.10, pct_chg: -9.0 })],
    // 510300.SH +3% vs ref 4.00 -> SKIP_CHASE_ABOVE_2PCT
    ['510300.SH', quoteRow({ ts_code: '510300.SH', name: '沪深300ETF', close: 4.12, pct_chg: 3.0 })],
    // 159920.SZ 1.30 vs nav 1.25 (+4.0% premium > 2.5%) -> BLOCKED_ETF_PREMIUM_OR_STALE_NAV
    ['159920.SZ', quoteRow({ ts_code: '159920.SZ', name: '恒生ETF', close: 1.30, pct_chg: 3.17 })],
    // extra watch
    ['511010.SH', quoteRow({ ts_code: '511010.SH', name: '国债ETF', close: 141.35, pct_chg: -0.05 })],
  ]);

  const res = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'acc-midday',
    policy: {
      ...tianTianBaoPolicy(),
      defensive_reservoir_mode: 'CASH_EQUIVALENT',
      treat_wealth_as_cash_equivalent: true,
      deconcentration_plan_enabled: true,
      l2_preemptive_deconcentration_trigger_drawdown_bps: 1200,
      l2_deconcentration_post_breaker_equity_bps: 0,
    },
    extraCodes: ['511010.SH', 'INVALID', '511010.SH'],
    briefDir,
    nowMs,
    fetchQuotes: async () => quotes,
  });

  assert.equal(res.schema, MIDDAY_CHECK_SCHEMA);
  assert.equal(res.status, 'OK');
  assert.equal(res.read_only, true);
  assert.equal(res.session_phase, 'MIDDAY_BREAK');
  assert.equal(res.extreme_crash_warning, true);

  // v3.4.1 treats the 100,000-cent Tiantianbao wealth balance as cash equivalent, so it joins
  // investable NAV: cash 1,000,000 + holdings (2,656,800 + 1,820,000) = 5,476,800 cents.
  assert.equal(res.live_account.hwm_nav_scope, 'INVESTABLE');
  assert.equal(res.live_account.live_investable_nav_cents, 5_476_800);
  assert.equal(res.live_account.live_total_assets_cents, 5_476_800); // wealth 100k included in total
  assert.equal(res.live_account.live_hwm_drawdown_pct, 8.72);
  assert.equal(res.live_account.deconcentration_preemptive_active, true);
  assert.equal(res.live_account.l2_trigger_pct, 12);
  assert.equal(res.live_account.live_breaker_alert, 'BREACHED_L1');

  const buy300 = res.planned_actions_check[1].legs[0];
  assert.equal(buy300.execution_check, 'SKIP_CHASE_ABOVE_2PCT');
  assert.equal(buy300.gap_from_ref_pct, 3);

  const buyQdii = res.planned_actions_check[2].legs[0];
  assert.equal(buyQdii.execution_check, 'BLOCKED_ETF_PREMIUM_OR_STALE_NAV');
  assert.equal(buyQdii.premium_blocked, true);

  const h159558 = res.holdings_check.find(h => h.ts_code === '159558.SZ');
  assert.ok(h159558.intraday_flags.includes('DEEP_BELOW_SUPPORT_FLOOR'));
  assert.ok(h159558.intraday_flags.includes('OVERWEIGHT_DRIFT_34PCT'));

  const hStock = res.holdings_check.find(h => h.ts_code === '600001.SH');
  assert.ok(hStock.intraday_flags.includes('STOP_BREACHED_INTRADAY_WATCH_CLOSE'));
  assert.ok(hStock.intraday_flags.includes('BELOW_MA20_WATCH_CLOSE'));

  assert.equal(res.extra_watch.length, 1);
  assert.equal(res.extra_watch[0].ts_code, '511010.SH');
});

test('QUOTE_UNAVAILABLE fails closed without fabricating intraday quotes', async t => {
  const { marketDb, portfolioDb, briefDir } = setupFixture(t);
  const res = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'acc-midday',
    briefDir,
    nowMs: Date.parse('2026-11-26T03:45:00Z'),
    fetchQuotes: async () => {
      throw new Error('Tencent HTTP 503');
    },
  });
  assert.equal(res.status, 'QUOTE_UNAVAILABLE');
  assert.match(res.error, /Tencent HTTP 503/);
});

test('endpoint isolation: private-only, readOnlyHint=true, no write scope', async () => {
  assert.ok(PORTFOLIO_TOOL_NAMES.has(MIDDAY_CHECK_TOOL));
  assert.equal(WRITE_SCOPE_TOOL_NAMES.has(MIDDAY_CHECK_TOOL), false);
  const pubNames = getAvailableToolList().map(t => t.name);
  assert.equal(pubNames.includes(MIDDAY_CHECK_TOOL), false);
  const privTool = getPrivateToolList().find(t => t.name === MIDDAY_CHECK_TOOL);
  assert.ok(privTool);
  assert.equal(privTool.annotations.readOnlyHint, true);
  assert.deepEqual(privTool.securitySchemes, [{ type: 'oauth2', scopes: ['portfolio:read'] }]);
  await assert.rejects(() => dispatchTool(MIDDAY_CHECK_TOOL, {}), /private_endpoint_required/);
});

// ---------------------------------------------------------------- v3.4.1 口径止血

/** v3.4.1 已签参数口径（天天宝现金等价物 + TWO_STAGE_GRADUAL 三档控撤）。 */
function tianTianBaoPolicy() {
  // The full gate exports an archived v3.2.0 override. Load the embedded signed
  // v3.4.1 release so the wrapper identity matches the version below.
  const savedPath = process.env.ASHARE_V3_POLICY_RELEASE_PATH;
  const savedAllowed = process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
  delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;
  delete process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
  let base;
  try {
    base = {
      ...loadApprovedV3Policy(),
      defensive_reservoir_mode: 'TREASURY_ETF',
      treat_wealth_as_cash_equivalent: false,
    };
  } finally {
    if (savedPath === undefined) delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;
    else process.env.ASHARE_V3_POLICY_RELEASE_PATH = savedPath;
    if (savedAllowed === undefined) delete process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
    else process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES = savedAllowed;
  }
  return {
    ...base,
    version: 'v3.4.1',
    defensive_reservoir_mode: 'CASH_EQUIVALENT',
    treat_wealth_as_cash_equivalent: true,
    drawdown_control_mode: 'TWO_STAGE_GRADUAL',
    drawdown_stage1_bps: 800,
    drawdown_stage1_cap_bps: 5000,
    drawdown_stage2_bps: 1100,
    drawdown_stage2_cap_bps: 2500,
    drawdown_lock_trigger_bps: 1350,
    l1_warn_drawdown_bps: 800,
    l2_normal_trigger_drawdown_bps: 1350,
    l2_normal_post_breaker_equity_bps: 1000,
    l2_preemptive_deconcentration_trigger_drawdown_bps: 1200,
    deconcentration_plan_enabled: false,
  };
}

/** 把 fixture 改造成“大额天天宝 + 小额证券”的真实 v3.4.1 账户形态。 */
function reshapeToTianTianBao(portfolioDb) {
  portfolioDb.prepare(
    'UPDATE account_snapshot SET cash_cents = ?, wealth_cents = ?, securities_mv_cents = ?, total_assets_cents = ? WHERE snapshot_id = ?',
  ).run(400_000, 6_600_000, 3_000_000, 10_000_000, 'snap-1');
  portfolioDb.prepare(
    'UPDATE position SET quantity = ?, ref_price_milli = ?, ref_cost_milli = ?, market_value_cents = ? WHERE snapshot_id = ? AND ts_code = ?',
  ).run(20_000, 1_000, 1_200, 2_000_000, 'snap-1', '159558.SZ');
  portfolioDb.prepare(
    'UPDATE position SET quantity = ?, ref_price_milli = ?, ref_cost_milli = ?, market_value_cents = ? WHERE snapshot_id = ? AND ts_code = ?',
  ).run(10_000, 1_000, 1_000, 1_000_000, 'snap-1', '600001.SH');
  portfolioDb.prepare('UPDATE account_baseline SET cash_cents = ? WHERE account_id = ?').run(400_000, 'acc-midday');
  portfolioDb.prepare(
    'UPDATE account_risk_anchor SET initial_principal_cents = ?, hwm_nav_cents = ?, work_hwm_nav_cents = ? WHERE account_id = ?',
  ).run(10_000_000, 10_000_000, 10_000_000, 'acc-midday');
  portfolioDb.prepare(
    'UPDATE position_stop_tracker SET entry_price_milli = ?, initial_stop_milli = ?, current_stop_milli = ? WHERE account_id = ? AND ts_code = ?',
  ).run(1_000, 920, 920, 'acc-midday', '600001.SH');
}

function anchorQuotes({ hs300Pct = 0.3, hs300Amount = 20_000_000 } = {}) {
  return new Map([
    ['000300.SH', quoteRow({ ts_code: '000300.SH', name: '沪深300', close: 3900 * (1 + hs300Pct / 100), pre_close: 3900, pct_chg: hs300Pct, amount: hs300Amount })],
    ['000905.SH', quoteRow({ ts_code: '000905.SH', name: '中证500', close: 5900, pre_close: 5900, pct_chg: 0, amount: 12_000_000 })],
    ['399006.SZ', quoteRow({ ts_code: '399006.SZ', name: '创业板指', close: 2200, pre_close: 2200, pct_chg: 0, amount: 8_000_000 })],
  ]);
}

function completeFixtureQuotes({ etfPrice = 0.85, stockPrice = 10.05, tradeDate = '20261126' } = {}) {
  const quotes = anchorQuotes();
  quotes.set('159558.SZ', quoteRow({ ts_code: '159558.SZ', close: etfPrice }));
  quotes.set('600001.SH', quoteRow({ ts_code: '600001.SH', close: stockPrice }));
  quotes.set('510300.SH', quoteRow({ ts_code: '510300.SH', close: 4.0 }));
  quotes.set('159920.SZ', quoteRow({ ts_code: '159920.SZ', close: 1.25 }));
  return new Map([...quotes].map(([code, row]) => [code, { ...row, trade_date: tradeDate }]));
}

test('CASH_EQUIVALENT 天天宝大额余额并入可投资净值，不产生假回撤/L2 熔断', async t => {
  const { marketDb, portfolioDb, briefDir } = setupFixture(t);
  reshapeToTianTianBao(portfolioDb);
  // 让持仓 MA20 与 1.0 元参考价一致，避免无关的均线跌破提示干扰本用例。
  marketDb.prepare(
    'UPDATE daily SET open = 1.0, high = 1.02, low = 0.98, close = 1.0, pre_close = 1.0 WHERE ts_code = ?',
  ).run('600001.SH');

  let polledCodes = [];
  const res = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'acc-midday',
    briefDir,
    nowMs: Date.parse('2026-11-26T03:45:00Z'),
    policy: tianTianBaoPolicy(),
    fetchQuotes: async codes => {
      polledCodes = [...codes];
      return completeFixtureQuotes({ etfPrice: 1, stockPrice: 1 });
    },
  });

  assert.equal(res.status, 'OK');
  // 天天宝 66,000.00 元按 T+1 现金等价物并入：4,000 + 66,000 + 30,000 = 100,000 元。
  assert.equal(res.live_account.treat_wealth_as_cash_equivalent, true);
  assert.equal(res.live_account.live_total_assets_cents, 10_000_000);
  assert.equal(res.live_account.live_investable_nav_cents, 10_000_000);
  assert.equal(res.live_account.nav_for_hwm_cents, 10_000_000);
  assert.equal(res.live_account.live_hwm_drawdown_pct, 0);
  assert.equal(res.live_account.live_work_hwm_drawdown_pct, 0);
  assert.equal(res.live_account.drawdown_reference, 'WORK_HWM');
  assert.equal(res.live_account.drawdown_control_stage, 'NORMAL');
  assert.equal(res.live_account.live_breaker_alert, 'NORMAL', '大额天天宝余额不得制造假回撤/L2 警报');
  assert.equal(res.live_account.l2_trigger_pct, 13.5);
  assert.deepEqual(
    res.live_account.gradual_drawdown_buffers.map(b => [b.trigger_drawdown_pct, b.equity_cap_pct]),
    [[8, 50], [11, 25], [13.5, 10]],
  );
  assert.ok(!res.afternoon_checklist_zh.some(line => line.includes('实时工作高水位回撤') || line.includes('实时动态高水位回撤')));
  // CASH_EQUIVALENT 不得轮询国债 ETF 代码。
  for (const treasury of ['159649.SZ', '511260.SH', '511010.SH']) {
    assert.equal(polledCodes.includes(treasury), false, `CASH_EQUIVALENT 不得轮询 ${treasury}`);
  }
});

function writeSuspendSellBrief(briefDir, reason, executionGuard) {
  writeDailyBrief(join(briefDir, '20261125.json'), {
    schema: DAILY_BRIEF_SCHEMA,
    report_id: 'BRIEF-20261125',
    as_of_trade_date: '20261125',
    expected_next_trade_date: '20261126',
    account_id: 'acc-midday',
    status: 'ACTIONABLE',
    actionable: true,
    first_section: {
      actions: [{
        priority: 'P0',
        code: 'P0-DRAWDOWN-CAP-SELL-600001.SH',
        kind: 'REDUCE',
        title: '触发渐进回撤降仓线：减仓 样本主板股',
        legs: [{ executable: true, side: 'SELL', ts_code: '600001.SH', name: '样本主板股', quantity: 2_000, price_milli: 10_000, reason, ...(executionGuard ? { execution_guard: executionGuard } : {}) }],
      }],
    },
    v3_cockpit: {
      market_regime: { regime: 'DEFENSIVE', regime_label_zh: '空头防守档' },
      cross_border_monitor: [],
      stock_swing_candidates: [],
    },
    holdings: [],
  });
}

function suspendSellQuotes({ hs300Pct }) {
  const quotes = anchorQuotes({ hs300Pct, hs300Amount: 40_000_000 });
  quotes.set('159558.SZ', quoteRow({ ts_code: '159558.SZ', close: 0.85 }));
  // 600001.SH 盘中 10.50 元收复 20 日线（10.00 元）。
  quotes.set('600001.SH', quoteRow({ ts_code: '600001.SH', name: '样本主板股', close: 10.50, pre_close: 10.0, pct_chg: 5.0 }));
  return quotes;
}

test('P0_DRAWDOWN_GRADUAL_CAP 盘中永不暂停，P3_REGIME_ALIGN_CLEAR_NON_TARGET 在双锚放量推力反转且收复 20 日线时暂停', async t => {
  const { marketDb, portfolioDb, briefDir } = setupFixture(t);
  const nowMs = Date.parse('2026-11-26T03:45:00Z');

  // P0 渐进回撤压降属于纪律红线：即使强推力且收复 MA20 也绝不暂停。
  writeSuspendSellBrief(briefDir, 'P0_DRAWDOWN_GRADUAL_CAP');
  const p0Strong = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'acc-midday',
    briefDir,
    nowMs,
    policy: tianTianBaoPolicy(),
    fetchQuotes: async () => suspendSellQuotes({ hs300Pct: 2.2 }),
  });
  const p0Leg = p0Strong.planned_actions_check[0].legs[0];
  assert.equal(p0Leg.execution_check, 'SELL_CHECK_ORDER');
  assert.equal(p0Leg.suspend_sell_on_thrust_reversal, false);
  assert.equal(p0Leg.execution_guard, null);

  // P3 非目标清退/组合收敛在双锚放量推力反转且收复 20 日线时触发暂停。
  writeSuspendSellBrief(briefDir, 'P3_REGIME_ALIGN_CLEAR_NON_TARGET');
  const thrust = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'acc-midday',
    briefDir,
    nowMs,
    policy: tianTianBaoPolicy(),
    fetchQuotes: async () => suspendSellQuotes({ hs300Pct: 2.2 }),
  });
  const thrustLeg = thrust.planned_actions_check[0].legs[0];
  assert.equal(thrustLeg.execution_check, 'SUSPEND_SELL_ON_THRUST_REVERSAL');
  assert.equal(thrustLeg.suspend_sell_on_thrust_reversal, true);
  assert.equal(thrustLeg.reclaim_ma20, true);
  assert.equal(thrustLeg.ma20_cny, 10);
  assert.ok(thrustLeg.anchor_max_gain_pct >= 2.0);
  assert.ok(thrustLeg.anchor_max_vol_pace >= 1.3);
  assert.match(thrustLeg.suspend_reason_zh, /14:45–15:00/);
  assert.equal(thrustLeg.execution_guard.sell.suspend_sell_on_reclaim.reclaim_ma20, true);
  assert.ok(thrust.afternoon_checklist_zh.some(line => line.includes('防御性卖出') && line.includes('推力反转暂停')));

  // 大盘推力不足（涨幅 < 2.0%）时必须回到正常卖出核对，不得无限期豁免。
  const weak = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'acc-midday',
    briefDir,
    nowMs,
    policy: tianTianBaoPolicy(),
    fetchQuotes: async () => suspendSellQuotes({ hs300Pct: 0.5 }),
  });
  assert.equal(weak.planned_actions_check[0].legs[0].execution_check, 'SELL_CHECK_ORDER');

  // 硬止损不享受“推力反转暂停”：纪律优先，照常执行。
  writeSuspendSellBrief(briefDir, 'P1_HARD_STOP_8PCT');
  const hardStop = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'acc-midday',
    briefDir,
    nowMs,
    policy: tianTianBaoPolicy(),
    fetchQuotes: async () => suspendSellQuotes({ hs300Pct: 2.2 }),
  });
  assert.equal(hardStop.planned_actions_check[0].legs[0].execution_check, 'SELL_CHECK_ORDER');
  // 硬止损腿不声明防御卖出护栏：纪律优先，永不因盘中反抽而暂停。
  assert.equal(hardStop.planned_actions_check[0].legs[0].execution_guard, null);

  // L2 熔断清零同样不享受暂停。
  writeSuspendSellBrief(briefDir, 'P0_CIRCUIT_BREAKER_15PCT');
  const breaker = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'acc-midday',
    briefDir,
    nowMs,
    policy: tianTianBaoPolicy(),
    fetchQuotes: async () => suspendSellQuotes({ hs300Pct: 2.2 }),
  });
  assert.equal(breaker.planned_actions_check[0].legs[0].execution_check, 'SELL_CHECK_ORDER');

  // 即使旧日报误把暂停护栏挂在硬止损腿上，纪律原因码仍必须压过护栏。
  writeSuspendSellBrief(briefDir, 'P1_HARD_STOP_8PCT', {
    sell: { suspend_sell_on_reclaim: { enabled: true, reclaim_ma20: true, anchor_min_gain_pct: 2.0, anchor_min_vol_pace: 1.3 } },
  });
  const hardened = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'acc-midday',
    briefDir,
    nowMs,
    policy: tianTianBaoPolicy(),
    fetchQuotes: async () => suspendSellQuotes({ hs300Pct: 2.2 }),
  });
  assert.equal(hardened.planned_actions_check[0].legs[0].execution_check, 'SELL_CHECK_ORDER');
  assert.equal(hardened.planned_actions_check[0].legs[0].execution_guard, null);
});

// ---------------------------------------------------------------- V3.4.1 RC-1 / RC-2 / RC-3 根因修复

function sellAction(code, tsCode, reason, { quantity = 1000, priceMilli = 1000, name = tsCode, executionGuard } = {}) {
  return {
    priority: 'P3',
    code,
    kind: 'REDUCE',
    title: `卖出 ${tsCode}`,
    legs: [{
      executable: true,
      side: 'SELL',
      ts_code: tsCode,
      name,
      quantity,
      price_milli: priceMilli,
      reason,
      ...(executionGuard ? { execution_guard: executionGuard } : {}),
    }],
  };
}

function buyAction(code, tsCode, quantity, priceMilli, name = tsCode) {
  return {
    priority: 'P3',
    code,
    kind: 'ROTATE',
    title: `买入 ${tsCode}`,
    legs: [{ executable: true, side: 'BUY', ts_code: tsCode, name, quantity, price_milli: priceMilli }],
  };
}

/** 同时携带完整 execution_plan 与被截断 first_section（<=3 条）的日报缓存。 */
function writePlanBrief(briefDir, actions, {
  executionPlan = true,
  firstSection = true,
  date = '20261125',
  asOfDate = date,
  nextTradeDate = '20261126',
  accountId = 'acc-midday',
  status = 'ACTIONABLE',
  actionable = true,
  router,
} = {}) {
  writeDailyBrief(join(briefDir, `${date}.json`), {
    schema: DAILY_BRIEF_SCHEMA,
    report_id: `BRIEF-${date}`,
    as_of_trade_date: asOfDate,
    expected_next_trade_date: nextTradeDate,
    account_id: accountId,
    status,
    actionable,
    ...(firstSection
      ? {
          first_section: {
            heading: '下一交易日最值得做的 0-3 个动作及理由',
            count: Math.min(3, actions.length),
            actions: actions.slice(0, 3),
            no_action_reason: null,
            observation_triggers: [],
          },
        }
      : {}),
    ...(executionPlan ? { execution_plan: { count: actions.length, actions } } : {}),
    v3_cockpit: {
      router,
      market_regime: { regime: 'DEFENSIVE', regime_label_zh: '空头防守档' },
      cross_border_monitor: [],
      stock_swing_candidates: [],
    },
    holdings: [],
  });
}

/** 三大指数锚点行情；MIDDAY_BREAK 的量能折算系数为 0.55，锚点 20 日均额见 setupFixture。 */
function anchorQuoteSet({
  hs300Pct, hs300Amount,
  csi500Pct = 0, csi500Amount = 12_000_000,
  chinextPct = 0, chinextAmount = 8_000_000,
}) {
  return new Map([
    ['000300.SH', quoteRow({ ts_code: '000300.SH', name: '沪深300', close: 3900 * (1 + hs300Pct / 100), pre_close: 3900, pct_chg: hs300Pct, amount: hs300Amount })],
    ['000905.SH', quoteRow({ ts_code: '000905.SH', name: '中证500', close: 5900 * (1 + csi500Pct / 100), pre_close: 5900, pct_chg: csi500Pct, amount: csi500Amount })],
    ['399006.SZ', quoteRow({ ts_code: '399006.SZ', name: '创业板指', close: 2200 * (1 + chinextPct / 100), pre_close: 2200, pct_chg: chinextPct, amount: chinextAmount })],
  ]);
}

/** 11·27 真实形态：同锚 +2.6% / 1.45x（20 日均额：300=50,000,000、500=40,000,000、创业板=30,000,000）。 */
function realShapeThrustAnchors() {
  return anchorQuoteSet({
    hs300Pct: 2.6,
    hs300Amount: 39_875_000,
    csi500Pct: 2.6,
    csi500Amount: 31_900_000,
    chinextPct: 2.6,
    chinextAmount: 23_925_000,
  });
}

/** 为 159558.SZ 播种 20 日 fund_daily，使 MA20 = 0.787 元（11·26 收盘后形态）。 */
function seed159558Ma20(marketDb, ma20 = 0.787) {
  const stmt = marketDb.prepare(
    'INSERT INTO fund_daily (ts_code, trade_date, open, high, low, close, pre_close, change, pct_chg, vol, amount) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  );
  for (let d = 1; d <= 20; d++) {
    const dt = `202611${String(d).padStart(2, '0')}`;
    stmt.run('159558.SZ', dt, ma20, ma20, ma20, ma20, ma20, 0, 0, 100000, 1_000_000);
  }
}

async function runMidday({ portfolioDb, marketDb, briefDir, quotes, nowMs = Date.parse('2026-11-26T03:45:00Z'), policy = tianTianBaoPolicy() }) {
  return buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'acc-midday',
    briefDir,
    nowMs,
    policy,
    fetchQuotes: async () => quotes,
  });
}

// A 10% loss then an equally sized external deposit doubles units, not performance.
function setupCashFlowFixture(t) {
  const fixture = setupFixture(t);
  const { portfolioDb, marketDb } = fixture;
  portfolioDb.exec(`
    UPDATE account_snapshot SET total_assets_cents = 2000000, securities_mv_cents = 2000000,
      cash_cents = 0, wealth_cents = 0 WHERE snapshot_id = 'snap-1';
    DELETE FROM position WHERE snapshot_id = 'snap-1' AND ts_code = '159558.SZ';
    UPDATE position SET ref_price_milli = 10000, ref_cost_milli = 10000, market_value_cents = 2000000
      WHERE snapshot_id = 'snap-1' AND ts_code = '600001.SH';
    UPDATE account_baseline SET cash_cents = 0 WHERE account_id = 'acc-midday';
  `);
  const insertBar = marketDb.prepare('INSERT INTO daily (ts_code, trade_date, close) VALUES (?, ?, ?)');
  insertBar.run('600001.SH', '20261125', 10);
  insertBar.run('600001.SH', '20261126', 9);
  assert.equal(recordEvent(portfolioDb, {
    event_id: 'midday-cash-flow', account_id: 'acc-midday', event_type: 'CASH_DEPOSIT',
    occurred_on: '20261126', cash_delta_cents: 1_800_000, source: 'broker_statement',
  }).status, 'RECORDED');
  return fixture;
}

test('C-02 midday scales stored peaks to current units without requiring current-day close or writing anchors', async t => {
  const fixture = setupCashFlowFixture(t);
  const { portfolioDb } = fixture;
  portfolioDb.exec(`
    UPDATE account_risk_anchor SET hwm_nav_cents = 2000000, hwm_date = '20261125',
      work_hwm_nav_cents = 2000000, work_hwm_date = '20261125',
      hwm_flows_applied_through = '20261125' WHERE account_id = 'acc-midday';
  `);
  const anchor = () => portfolioDb.prepare('SELECT * FROM account_risk_anchor WHERE account_id = ?').get('acc-midday');
  const before = anchor();
  const run = () => runMidday({ ...fixture,
    nowMs: Date.parse('2026-11-27T03:45:00Z'),
    quotes: completeFixtureQuotes({ stockPrice: 9, tradeDate: '20261127' }),
  });
  const res = await run();
  assert.equal(res.status, 'OK');
  assert.equal(res.live_account.live_investable_nav_cents, 3_600_000);
  assert.equal(res.live_account.hwm_nav_cents, 4_000_000);
  assert.equal(res.live_account.hwm_date, '20261125');
  assert.equal(res.live_account.work_hwm_nav_cents, 4_000_000);
  assert.equal(res.live_account.work_hwm_date, '20261125');
  assert.equal(res.live_account.live_hwm_drawdown_pct, 10);
  assert.equal(res.live_account.live_reference_drawdown_pct, 10);
  assert.equal(res.live_account.lifeline_nav_cents, 3_460_000);
  assert.equal(res.live_account.drawdown_control_stage, 'STAGE1_CAP_50');
  assert.equal(res.live_account.live_breaker_alert, 'BREACHED_L1');
  assert.deepEqual(await run(), res);
  assert.deepEqual(anchor(), before);
});

test('C-02 midday reports an unverified legacy work peak as unavailable without clearing a persisted lock', async t => {
  const fixture = setupCashFlowFixture(t);
  const { portfolioDb } = fixture;
  portfolioDb.exec(`
    UPDATE account_risk_anchor SET hwm_nav_cents = 2000000, hwm_date = '20261125',
      work_hwm_nav_cents = 4000000, work_hwm_date = '20261125',
      hwm_flows_applied_through = '20261125', hwm_basis_version = NULL,
      work_hwm_applied_same_day_flow_cents = NULL, circuit_breaker_status = 'L2_LOCKED',
      locked_until_trade_date = '20261130', updated_at = '20261126' WHERE account_id = 'acc-midday';
  `);
  const readAnchor = () => portfolioDb.prepare('SELECT * FROM account_risk_anchor WHERE account_id = ?').get('acc-midday');
  const before = readAnchor();
  const res = await runMidday({ ...fixture,
    nowMs: Date.parse('2026-11-27T03:45:00Z'),
    quotes: completeFixtureQuotes({ stockPrice: 9, tradeDate: '20261127' }),
  });
  assert.equal(res.status, 'DEGRADED');
  assert.equal(res.live_account.live_investable_nav_cents, 3_600_000);
  assert.equal(res.live_account.drawdown_control_stage, 'L2_LOCKED');
  assert.equal(res.live_account.circuit_breaker_status, 'L2_LOCKED');
  assert.equal(res.live_account.locked_until_trade_date, '20261130');
  for (const field of ['live_work_hwm_drawdown_pct', 'live_reference_drawdown_pct', 'lifeline_nav_cents', 'live_breaker_alert']) {
    assert.equal(res.live_account[field], null, field);
  }
  assert.deepEqual(readAnchor(), before);
});

test('midday drops stale signed caches and blocks current signed candidates without account evidence', async t => {
  const fixture = setupFixture(t);
  const action = buyAction('SIGNED', '510300.SH', 1000, 4000);
  const run = () => runMidday({ ...fixture, quotes: completeFixtureQuotes({ stockPrice: 9 }) });
  const router = { policy_version: 'v3.4.1', hwm_nav_cents: 6_000_000 };
  writePlanBrief(fixture.briefDir, [action], { router });
  const stale = await run();
  assert.equal(stale.latest_brief_date, null);
  assert.deepEqual(stale.planned_actions_check, []);

  writePlanBrief(fixture.briefDir, [action], { router: { ...router, risk_evidence_version: 1, risk_anchor_status: 'VERIFIED' } });
  const blocked = await run();
  assert.equal(blocked.execution_readiness.state, 'BLOCKED');
  assert.equal(blocked.execution_readiness.can_present_as_executable, false);
  assert.equal(blocked.planned_actions_check[0].legs[0].execution_check, 'ACCOUNT_EVIDENCE_BLOCKED');
  assert.ok(blocked.holdings_check.some(row => row.intraday_flags.includes('STOP_BREACHED_INTRADAY_WATCH_CLOSE')));
  assert.ok(blocked.afternoon_checklist_zh.every(line => !line.includes('按规则执行止损')));
});

test('uses only the previous open session brief for this account and execution date', async t => {
  const fixture = setupFixture(t);
  const valid = [buyAction('FRIDAY', '510300.SH', 1000, 4000)];
  const decoy = [buyAction('DECOY', '159999.SZ', 100, 1000)];
  const run = () => runMidday({
    ...fixture,
    quotes: completeFixtureQuotes({ tradeDate: '20261130' }),
    nowMs: Date.parse('2026-11-30T03:45:00Z'),
  });
  const opts = { date: '20261127', nextTradeDate: '20261130' };
  for (const date of ['20261126', '20261129', '20261130', '20261201']) {
    writePlanBrief(fixture.briefDir, decoy, { ...opts, date });
  }
  writePlanBrief(fixture.briefDir, valid, opts);
  const matched = await run();
  assert.equal(matched.latest_brief_date, '20261127');
  assert.equal(matched.latest_brief_actionable, true);
  assert.deepEqual(matched.planned_actions_check.map(a => a.code), ['FRIDAY']);
  assert.equal(matched.planned_actions_check[0].legs[0].execution_check, 'WITHIN_BUY_ZONE');

  const rejected = [
    { accountId: 'another-account' },
    { accountId: null },
    { nextTradeDate: '20261201' },
    { nextTradeDate: null },
    { asOfDate: '20261126' },
  ];
  for (const mismatch of rejected) {
    writePlanBrief(fixture.briefDir, valid, { ...opts, ...mismatch });
    const res = await run();
    assert.equal(res.latest_brief_date, null, JSON.stringify(mismatch));
    assert.equal(res.latest_brief_regime, null);
    assert.deepEqual(res.planned_actions_check, []);
    assert.equal(res.planned_actions_source, 'none');
    assert.ok(res.afternoon_checklist_zh.some(line => line.includes('没有与本账户和本交易日匹配')));
    assert.ok(!res.afternoon_checklist_zh.some(line => line.includes('继续按昨夜预案')));
  }
  rmSync(join(fixture.briefDir, '20261127.json'));
  const missing = await run();
  assert.equal(missing.latest_brief_date, null);
  assert.deepEqual(missing.planned_actions_check, [], '旧交易日、休市日、当日和未来缓存都不能兜底');

  writePlanBrief(fixture.briefDir, valid, opts);
  fixture.marketDb.prepare('DELETE FROM trade_cal WHERE cal_date = ?').run('20261130');
  const unknown = await run();
  assert.equal(unknown.is_trade_day, null);
  assert.equal(unknown.latest_brief_date, null);
  assert.deepEqual(unknown.planned_actions_check, []);
});

test('a matched reference brief and individually non-executable legs are never upgraded', async t => {
  const fixture = setupFixture(t);
  const buy = buyAction('BUY', '510300.SH', 1000, 3950);
  const sell = sellAction('SELL', '600001.SH', 'P0_DRAWDOWN_GRADUAL_CAP', { priceMilli: 10000 });
  const quotes = suspendSellQuotes({ hs300Pct: 2.2 });
  quotes.set('510300.SH', quoteRow({ ts_code: '510300.SH', close: 4 }));
  for (const briefFlags of [
    { status: 'ILLUSTRATIVE', actionable: true },
    { status: 'ACTIONABLE', actionable: false },
  ]) {
    writePlanBrief(fixture.briefDir, [buy, sell], briefFlags);
    const res = await runMidday({ ...fixture, quotes });
    assert.equal(res.latest_brief_date, '20261125');
    assert.equal(res.latest_brief_actionable, false);
    const [buyLeg, sellLeg] = res.planned_actions_check.map(a => a.legs[0]);
    assert.equal(buyLeg.quantity, 1000);
    assert.equal(buyLeg.ref_price_cny, 3.95);
    assert.equal(sellLeg.suspend_reason_zh, null);
    for (const leg of [buyLeg, sellLeg]) {
      assert.equal(leg.brief_executable, false);
      assert.equal(leg.execution_check, 'BRIEF_NOT_ACTIONABLE');
    }
    assert.ok(res.afternoon_checklist_zh.some(line => line.includes('仅供参考')));
    assert.ok(!res.afternoon_checklist_zh.some(line => /推力反转暂停|继续按昨夜预案/.test(line)));
  }

  sell.legs[0].executable = false;
  const unknownLeg = buyAction('UNVERIFIED', '159920.SZ', 1000, 1250);
  delete unknownLeg.legs[0].executable;
  quotes.set('159920.SZ', quoteRow({ ts_code: '159920.SZ', close: 1.25 }));
  writePlanBrief(fixture.briefDir, [buy, sell, unknownLeg]);
  const res = await runMidday({ ...fixture, quotes });
  assert.equal(res.latest_brief_actionable, true);
  const [buyLeg, sellLeg, unknown] = res.planned_actions_check.map(a => a.legs[0]);
  assert.equal(buyLeg.execution_check, 'CAUTION_NEAR_2PCT');
  assert.equal(sellLeg.brief_executable, false);
  assert.equal(sellLeg.execution_check, 'LEG_NOT_EXECUTABLE');
  assert.equal(sellLeg.suspend_sell_on_thrust_reversal, false);
  assert.equal(unknown.execution_check, 'LEG_NOT_EXECUTABLE');
  assert.ok(res.afternoon_checklist_zh.some(line => line.includes('未标记为可执行的计划腿及其所属动作仅供参考')));
  assert.ok(!res.afternoon_checklist_zh.some(line => /推力反转暂停|继续按昨夜预案/.test(line)));
});

test('missing, wrong-session or invalid held quotes cannot fabricate NAV or trigger a live breach', async t => {
  const fixture = setupFixture(t);
  const policy = { ...tianTianBaoPolicy(), deconcentration_plan_enabled: true };
  const stock = '600001.SH';
  for (const quote of [undefined, { trade_date: '20261125', close: 1 }, { trade_date: '20261127', close: 1 },
    { close: null }, { close: 0 }, { close: -1 }, { close: Infinity }, { close: NaN }, { ts_code: '600002.SH', close: 1 }]) {
    const quotes = completeFixtureQuotes();
    if (quote) quotes.set(stock, quoteRow({ ts_code: stock, ...quote }));
    else quotes.delete(stock);
    const res = await runMidday({ ...fixture, quotes, policy });
    assert.equal(res.status, 'DEGRADED');
    assert.equal(res.quote_fresh_for_today, true, 'fresh index quotes are not held-price coverage');
    assert.deepEqual(res.quote_coverage.holdings, { expected_count: 2, valid_count: 1, missing_codes: [stock] });
    assert.deepEqual(res.quote_coverage.market_anchors, { expected_count: 3, valid_count: 3, missing_codes: [] });
    for (const key of ['live_holdings_value_cents', 'live_total_assets_cents', 'live_investable_nav_cents',
      'nav_for_hwm_cents', 'live_hwm_drawdown_pct', 'live_work_hwm_drawdown_pct', 'live_reference_drawdown_pct',
      'drawdown_control_stage', 'deconcentration_preemptive_active', 'l2_trigger_pct', 'live_breaker_alert',
      'to_principal_gap_cents', 'to_principal_return_needed_pct']) {
      assert.equal(res.live_account[key], null, key);
    }
    const missing = res.holdings_check.find(h => h.ts_code === stock);
    assert.equal(missing.price_source, null);
    assert.equal(missing.live_price_cny, null);
    assert.equal(missing.live_market_value_cents, null);
    assert.equal(missing.live_weight_pct, null);
    assert.equal(missing.hard_stop_cny, 9.2);
    assert.deepEqual(missing.intraday_flags, []);
    const fresh = res.holdings_check.find(h => h.ts_code === '159558.SZ');
    assert.equal(fresh.live_price_cny, 0.85);
    assert.equal(fresh.live_market_value_cents, 3_136_500);
    assert.equal(fresh.live_weight_pct, null);
    assert.ok(res.planned_actions_check.every(a => a.legs.every(leg => leg.execution_check === 'ACCOUNT_QUOTES_INCOMPLETE')));
    assert.ok(!res.afternoon_checklist_zh.some(line => /跌破 -8%|实时.*高水位回撤|继续按昨夜预案/.test(line)));
  }

  const stale = completeFixtureQuotes({ tradeDate: '20261125' });
  const res = await runMidday({ ...fixture, quotes: stale, policy });
  assert.equal(res.status, 'QUOTE_UNAVAILABLE');
  assert.equal(res.quote_fresh_for_today, false);
  assert.equal(res.live_account.live_total_assets_cents, null);
  assert.ok(res.holdings_check.every(h => h.live_price_cny === null && h.intraday_flags.length === 0));
});

test('anchor freshness and quote completeness for multi-leg actions are independent of account NAV', async t => {
  const fixture = setupFixture(t);
  const sell = sellAction('ROTATE', '600001.SH', 'P0_DRAWDOWN_GRADUAL_CAP', { priceMilli: 10000 });
  sell.legs.push(buyAction('BUY', '510300.SH', 1000, 4000).legs[0]);
  writePlanBrief(fixture.briefDir, [sell]);
  const quotes = suspendSellQuotes({ hs300Pct: 2.2 });
  const anchor = quotes.get('000300.SH');
  quotes.set('000300.SH', { ...anchor, trade_date: '20261125' });
  quotes.set('510300.SH', quoteRow({ ts_code: '510300.SH', close: 4.0 }));
  const noAnchor = await runMidday({ ...fixture, quotes });
  assert.equal(noAnchor.status, 'DEGRADED');
  assert.equal(noAnchor.live_account.live_total_assets_cents, 6_236_500);
  assert.deepEqual(noAnchor.quote_coverage.market_anchors, { expected_count: 3, valid_count: 2, missing_codes: ['000300.SH'] });
  assert.equal(noAnchor.market_anchors[0].live_price, null);
  assert.equal(noAnchor.market_anchors[0].pct_chg, null);
  assert.equal(noAnchor.market_anchors[0].midday_volume_pace_ratio, null);
  assert.equal(noAnchor.anchor_thrust.triggered, false);
  assert.ok(noAnchor.planned_actions_check[0].legs.every(leg => leg.execution_check === 'ANCHOR_QUOTES_INCOMPLETE'));
  assert.ok(!noAnchor.afternoon_checklist_zh.some(line => line.includes('推力反转暂停')));

  quotes.set('000300.SH', anchor);
  quotes.set('510300.SH', quoteRow({ ts_code: '510300.SH', close: 4.0, trade_date: '20261125' }));
  const noBuy = await buildIntradayMiddayCheck({
    ...fixture, accountId: 'acc-midday', extraCodes: ['510300.SH'], nowMs: Date.parse('2026-11-26T03:45:00Z'),
    policy: tianTianBaoPolicy(), fetchQuotes: async () => quotes,
  });
  assert.equal(noBuy.status, 'DEGRADED');
  assert.deepEqual(noBuy.quote_coverage.planned_legs, { expected_count: 2, valid_count: 1, missing_codes: ['510300.SH'] });
  const [sellLeg, buyLeg] = noBuy.planned_actions_check[0].legs;
  assert.equal(sellLeg.execution_check, 'ACTION_QUOTES_INCOMPLETE');
  assert.equal(buyLeg.execution_check, 'QUOTE_MISSING');
  assert.equal(buyLeg.live_price_cny, null);
  assert.equal(buyLeg.gap_from_ref_pct, null);
  assert.equal(buyLeg.live_premium_pct, null);
  assert.equal(noBuy.extra_watch[0].live_price_cny, null);
});

test('a non-executable funding or buy leg blocks the whole rotation even with fresh quotes, and suspended P3 sell defers paired buy', async t => {
  const fixture = setupFixture(t);
  const rotation = sellAction('ROTATE', '600001.SH', 'P3_REGIME_ALIGN_CLEAR_NON_TARGET', { priceMilli: 10000 });
  rotation.legs.push(buyAction('BUY', '510300.SH', 1000, 4000).legs[0]);
  const quotes = suspendSellQuotes({ hs300Pct: 2.2 });
  quotes.set('510300.SH', quoteRow({ ts_code: '510300.SH', close: 4.0 }));
  const run = async (legFlags, baseAction = rotation) => {
    const legs = baseAction.legs.map((leg, i) => ({ ...leg, executable: legFlags[i] }));
    writePlanBrief(fixture.briefDir, [{ ...baseAction, legs }]);
    return runMidday({ ...fixture, quotes });
  };
  const eligible = await run([true, true]);
  assert.deepEqual(eligible.planned_actions_check[0].legs.map(leg => leg.execution_check),
    ['SUSPEND_SELL_ON_THRUST_REVERSAL', 'DEFER_BUY_PENDING_SELL_EXECUTION']);
  assert.deepEqual(eligible.planned_actions_check[0].legs[1].deferred_by_sell_legs, ['600001.SH']);
  assert.match(eligible.planned_actions_check[0].legs[1].defer_reason_zh, /600001\.SH/);

  // P0_DRAWDOWN_GRADUAL_CAP 永不暂停，因此配对买入腿照常进入 WITHIN_BUY_ZONE。
  const p0Rotation = sellAction('ROTATE-P0', '600001.SH', 'P0_DRAWDOWN_GRADUAL_CAP', { priceMilli: 10000 });
  p0Rotation.legs.push(buyAction('BUY', '510300.SH', 1000, 4000).legs[0]);
  const p0Eligible = await run([true, true], p0Rotation);
  assert.deepEqual(p0Eligible.planned_actions_check[0].legs.map(leg => leg.execution_check),
    ['SELL_CHECK_ORDER', 'WITHIN_BUY_ZONE']);

  for (const [flags, checks] of [
    [[false, true], ['LEG_NOT_EXECUTABLE', 'ACTION_NOT_EXECUTABLE']],
    [[true, false], ['ACTION_NOT_EXECUTABLE', 'LEG_NOT_EXECUTABLE']],
    [[undefined, true], ['LEG_NOT_EXECUTABLE', 'ACTION_NOT_EXECUTABLE']],
  ]) {
    const blocked = await run(flags);
    assert.equal(blocked.latest_brief_actionable, true);
    assert.deepEqual(blocked.quote_coverage.planned_legs, { expected_count: 2, valid_count: 2, missing_codes: [] });
    const [sell, buy] = blocked.planned_actions_check[0].legs;
    assert.deepEqual([sell.execution_check, buy.execution_check], checks);
    assert.equal(sell.suspend_reason_zh, null);
    assert.ok(!blocked.afternoon_checklist_zh.some(line => /推力反转暂停|继续按昨夜预案/.test(line)));
  }
});

test('RC-1: 完整 execution_plan 优先于截断的 first_section，第 4～6 条动作不再丢失', async t => {
  const { marketDb, portfolioDb, briefDir } = setupFixture(t);
  const actions = [
    sellAction('P0-DRAWDOWN-CAP-SELL-600001.SH', '600001.SH', 'P0_DRAWDOWN_GRADUAL_CAP', { priceMilli: 10_000 }),
    sellAction('P2-DECONCENTRATE-159558', '159558.SZ', 'P3_REGIME_ALIGN_TRIM_OVERWEIGHT', { quantity: 8200, priceMilli: 738 }),
    buyAction('P3-BUY-CHASE', '510300.SH', 1000, 4000),
    buyAction('P3-BUY-QDII', '159920.SZ', 1000, 1260),
    sellAction('P3-REGIME-ALIGN-SELL-600001.SH', '600001.SH', 'P3_REGIME_ALIGN_CLEAR_NON_TARGET', { quantity: 500, priceMilli: 10_000 }),
    sellAction('P1-MA20-EXIT-600001.SH', '600001.SH', 'P1_MA20_EXIT', { quantity: 500, priceMilli: 10_000 }),
  ];
  writePlanBrief(briefDir, actions);

  const quotes = anchorQuotes();
  quotes.set('600001.SH', quoteRow({ ts_code: '600001.SH', name: '样本主板股', close: 10.0, pre_close: 10.0, pct_chg: 0 }));
  quotes.set('159558.SZ', quoteRow({ ts_code: '159558.SZ', name: '半导体设备ETF', close: 0.738, pre_close: 0.740, pct_chg: -0.27 }));
  quotes.set('510300.SH', quoteRow({ ts_code: '510300.SH', name: '沪深300ETF', close: 4.12, pre_close: 4.0, pct_chg: 3.0 }));
  quotes.set('159920.SZ', quoteRow({ ts_code: '159920.SZ', name: '恒生ETF', close: 1.30, pre_close: 1.26, pct_chg: 3.17 }));

  const res = await runMidday({ portfolioDb, marketDb, briefDir, quotes });
  assert.equal(res.planned_actions_source, 'execution_plan');
  assert.equal(res.planned_actions_total_count, 6);
  assert.equal(res.planned_actions_check.length, 6, '第 4～6 条计划动作必须全部进入核对，不得静默丢腿');
  assert.deepEqual(res.planned_actions_check.map(a => a.code), actions.map(a => a.code));
  // 第 4～6 条（first_section 截断之外）同样被完整核验。
  assert.equal(res.planned_actions_check[3].legs[0].ts_code, '159920.SZ');
  assert.equal(res.planned_actions_check[3].legs[0].execution_check, 'BLOCKED_ETF_PREMIUM_OR_STALE_NAV');
  assert.equal(res.planned_actions_check[4].legs[0].ts_code, '600001.SH');
  assert.equal(res.planned_actions_check[4].legs[0].sell_suspend_mode, 'PORTFOLIO_THRUST_HOLD_UNTIL_CLOSE');
  assert.equal(res.planned_actions_check[5].legs[0].sell_suspend_mode, 'INSTRUMENT_RECLAIM_MA20');

  // 旧日报无 execution_plan：退回 first_section 并如实标注来源。
  writePlanBrief(briefDir, actions, { executionPlan: false });
  const fallback = await runMidday({ portfolioDb, marketDb, briefDir, quotes });
  assert.equal(fallback.planned_actions_source, 'first_section_fallback');
  assert.equal(fallback.planned_actions_total_count, 3);
  assert.equal(fallback.planned_actions_check.length, 3);

  // 完全没有计划动作区块：来源必须显式为 none。
  writePlanBrief(briefDir, [], { executionPlan: false, firstSection: false });
  const none = await runMidday({ portfolioDb, marketDb, briefDir, quotes });
  assert.equal(none.planned_actions_source, 'none');
  assert.equal(none.planned_actions_total_count, 0);
});

test('RC-2: 跨锚涨幅/量能错配绝不拼成同锚放量突刺', async t => {
  const { marketDb, portfolioDb, briefDir } = setupFixture(t);
  writePlanBrief(briefDir, [
    sellAction('P3-REGIME-ALIGN-SELL-600001.SH', '600001.SH', 'P3_REGIME_ALIGN_CLEAR_NON_TARGET', { priceMilli: 10_000 }),
  ]);
  // 沪深300 +2.2% 但缩量 0.95x；创业板 -2.5% 但放量 1.60x；中证500 +0.5% / 0.90x。
  const quotes = anchorQuoteSet({
    hs300Pct: 2.2,
    hs300Amount: 26_125_000,
    csi500Pct: 0.5,
    csi500Amount: 19_800_000,
    chinextPct: -2.5,
    chinextAmount: 26_400_000,
  });
  // 标的已收复 MA20（10.20 >= 10.00）：唯一能阻止误暂停的就是“同锚相干”判定。
  quotes.set('600001.SH', quoteRow({ ts_code: '600001.SH', name: '样本主板股', open: 10.10, close: 10.20, pre_close: 10.0, pct_chg: 2.0 }));
  quotes.set('159558.SZ', quoteRow({ ts_code: '159558.SZ', close: 0.85 }));

  const res = await runMidday({ portfolioDb, marketDb, briefDir, quotes });
  const leg = res.planned_actions_check[0].legs[0];
  assert.equal(res.anchor_thrust.triggered, false);
  assert.equal(res.anchor_thrust.qualifying_anchor_code, null);
  assert.equal(leg.anchor_thrust.triggered, false);
  assert.equal(leg.anchor_thrust.qualifying_anchor_code, null);
  assert.equal(leg.anchor_max_gain_pct, null, '不得用沪深300涨幅拼创业板量能');
  assert.equal(leg.anchor_max_vol_pace, null);
  assert.deepEqual(
    leg.anchor_thrust.strongest_coherent_pair,
    { ts_code: '000300.SH', pct_chg: 2.2, midday_volume_pace_ratio: 0.95 },
    '诊断只能暴露单锚完整观测',
  );
  assert.equal(leg.execution_check, 'SELL_CHECK_ORDER');
  assert.equal(leg.suspend_sell_on_thrust_reversal, false);
});

test('RC-3: 11·27 真实反包形态——P3 组合收敛暂缓、P1_MA20_EXIT 仍核对、硬止损护栏为 null', async t => {
  const { marketDb, portfolioDb, briefDir } = setupFixture(t);
  seed159558Ma20(marketDb, 0.787);
  writePlanBrief(briefDir, [
    sellAction('P3-REGIME-ALIGN-CLEAR-159558.SZ', '159558.SZ', 'P3_REGIME_ALIGN_CLEAR_NON_TARGET', { quantity: 10000, priceMilli: 770 }),
    sellAction('P1-MA20-EXIT-159558.SZ', '159558.SZ', 'P1_MA20_EXIT', { quantity: 10000, priceMilli: 770 }),
    sellAction('P1-HARD-STOP-159558.SZ', '159558.SZ', 'P1_HARD_STOP_8PCT', { quantity: 10000, priceMilli: 770 }),
    sellAction('MERGED-P3-P1-159558.SZ', '159558.SZ', 'P3_REGIME_ALIGN_TRIM_OVERWEIGHT+P1_MA20_EXIT', { quantity: 10000, priceMilli: 770 }),
  ]);
  const quotes = realShapeThrustAnchors();
  quotes.set('600001.SH', quoteRow({ ts_code: '600001.SH', close: 10.05 }));
  // 昨收 0.720、MA20 0.787（偏离 -8.5%）；开盘 0.725、现价 0.770（+6.94% 真阳线，尚未收复 MA20）。
  quotes.set('159558.SZ', quoteRow({
    ts_code: '159558.SZ', name: '半导体设备ETF', open: 0.725, high: 0.775, low: 0.724,
    close: 0.770, pre_close: 0.720, pct_chg: 6.94,
  }));

  const res = await runMidday({ portfolioDb, marketDb, briefDir, quotes });
  const [p3, ma20Exit, hardStop, merged] = res.planned_actions_check.map(act => act.legs[0]);

  assert.equal(res.anchor_thrust.triggered, true);
  assert.equal(res.anchor_thrust.qualifying_anchor_code, '000300.SH');
  assert.equal(res.anchor_thrust.qualifying_anchor_gain_pct, 2.6);
  assert.equal(res.anchor_thrust.qualifying_anchor_vol_pace, 1.45);

  // P3 组合/非目标收敛：低于 MA20 但日内真阳线反攻 => 暂缓 13:00 卖出，留待尾盘重算。
  assert.equal(p3.sell_suspend_mode, 'PORTFOLIO_THRUST_HOLD_UNTIL_CLOSE');
  assert.equal(p3.reclaim_ma20, false);
  assert.equal(p3.instrument_counterattack_ok, true);
  assert.equal(p3.execution_check, 'SUSPEND_SELL_ON_THRUST_REVERSAL');
  assert.equal(p3.suspend_sell_on_thrust_reversal, true);
  assert.match(p3.suspend_reason_zh, /13:00/);
  assert.match(p3.suspend_reason_zh, /14:45–15:00/);
  assert.match(p3.suspend_reason_zh, /M2_BREADTH_THRUST/);

  // 标的趋势破位：同一价格未收复 MA20，仍按原计划核对（不享受组合缓卖豁免）。
  assert.equal(ma20Exit.sell_suspend_mode, 'INSTRUMENT_RECLAIM_MA20');
  assert.equal(ma20Exit.execution_check, 'SELL_CHECK_ORDER');

  // 纪律红线：硬止损永不挂起，且护栏必须为 null。
  assert.equal(hardStop.execution_guard, null);
  assert.equal(hardStop.execution_check, 'SELL_CHECK_ORDER');
  assert.equal(hardStop.suspend_sell_on_thrust_reversal, false);

  // 合并腿同时含 P3 与 P1_MA20_EXIT：更严格的 INSTRUMENT 语义胜出。
  assert.equal(merged.sell_suspend_mode, 'INSTRUMENT_RECLAIM_MA20');
  assert.equal(merged.execution_check, 'SELL_CHECK_ORDER');
});

test('RC-3: 标的逆势走弱/假阳/高开低走时 P3 卖出不得盲目豁免', async t => {
  const { marketDb, portfolioDb, briefDir } = setupFixture(t);
  seed159558Ma20(marketDb, 0.787);
  writePlanBrief(briefDir, [
    sellAction('P3-REGIME-ALIGN-CLEAR-159558.SZ', '159558.SZ', 'P3_REGIME_ALIGN_CLEAR_NON_TARGET', { quantity: 10000, priceMilli: 770 }),
  ]);

  const runWithInstrument = async instrumentQuote => {
    const quotes = realShapeThrustAnchors();
    quotes.set('600001.SH', quoteRow({ ts_code: '600001.SH', close: 10.05 }));
    quotes.set('159558.SZ', quoteRow({ ts_code: '159558.SZ', name: '半导体设备ETF', ...instrumentQuote }));
    return runMidday({ portfolioDb, marketDb, briefDir, quotes });
  };

  // (a) 逆势走弱：现价 0.715 低于昨收 0.720（虽有同锚放量突刺，标的未确认反攻）。
  const weak = await runWithInstrument({ open: 0.712, close: 0.715, pre_close: 0.720, pct_chg: -0.69 });
  assert.equal(weak.anchor_thrust.triggered, true);
  assert.equal(weak.planned_actions_check[0].legs[0].instrument_counterattack_ok, false);
  assert.equal(weak.planned_actions_check[0].legs[0].execution_check, 'SELL_CHECK_ORDER');

  // (b) 高开低走收阴：open 0.760 -> live 0.740，涨幅 +2.78% 但现价低于开盘 => 假阳不豁免。
  const highOpenLowClose = await runWithInstrument({ open: 0.760, close: 0.740, pre_close: 0.720, pct_chg: 2.78 });
  assert.equal(highOpenLowClose.planned_actions_check[0].legs[0].instrument_counterattack_ok, false);
  assert.equal(highOpenLowClose.planned_actions_check[0].legs[0].execution_check, 'SELL_CHECK_ORDER');

  // (c) 明显下跌：-2.78%。
  const falling = await runWithInstrument({ open: 0.722, close: 0.700, pre_close: 0.720, pct_chg: -2.78 });
  assert.equal(falling.planned_actions_check[0].legs[0].instrument_counterattack_ok, false);
  assert.equal(falling.planned_actions_check[0].legs[0].execution_check, 'SELL_CHECK_ORDER');
});

test('RC-3: 旧版持久化 execution_guard（无 mode / min_intraday_rebound_pct）向后兼容为组合语义与 2.5%', async t => {
  const { marketDb, portfolioDb, briefDir } = setupFixture(t);
  seed159558Ma20(marketDb, 0.787);
  writePlanBrief(briefDir, [
    sellAction('P3-REGIME-ALIGN-TRIM-159558.SZ', '159558.SZ', 'P3_REGIME_ALIGN_TRIM_OVERWEIGHT', {
      quantity: 10000,
      priceMilli: 770,
      executionGuard: {
        sell: { suspend_sell_on_reclaim: { enabled: true, reclaim_ma20: true, anchor_min_gain_pct: 2.0, anchor_min_vol_pace: 1.3 } },
      },
    }),
  ]);
  const quotes = realShapeThrustAnchors();
  quotes.set('600001.SH', quoteRow({ ts_code: '600001.SH', close: 10.05 }));
  quotes.set('159558.SZ', quoteRow({
    ts_code: '159558.SZ', name: '半导体设备ETF', open: 0.725, high: 0.775, low: 0.724,
    close: 0.770, pre_close: 0.720, pct_chg: 6.94,
  }));

  const res = await runMidday({ portfolioDb, marketDb, briefDir, quotes });
  const guard = res.planned_actions_check[0].legs[0].execution_guard.sell.suspend_sell_on_reclaim;
  assert.equal(guard.mode, 'PORTFOLIO_THRUST_HOLD_UNTIL_CLOSE');
  assert.equal(guard.min_intraday_rebound_pct, 2.5);
  assert.equal(res.planned_actions_check[0].legs[0].execution_check, 'SUSPEND_SELL_ON_THRUST_REVERSAL');
});

test('B-04: POST_CLOSE 在 15:00 收盘后短路返回 POST_CLOSE 状态且不抓盘中行情', async t => {
  const { marketDb, portfolioDb, briefDir } = setupFixture(t);
  let called = 0;
  // 2026-11-26 15:05:00 Asia/Shanghai == 2026-11-26T07:05:00Z
  const nowMs = Date.parse('2026-11-26T07:05:00Z');
  const res = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'acc-midday',
    briefDir,
    nowMs,
    fetchQuotes: async () => {
      called++;
      return new Map();
    },
  });
  assert.equal(res.status, 'POST_CLOSE');
  assert.equal(res.read_only, true);
  assert.equal(res.is_trade_day, true);
  assert.equal(res.session_phase, 'POST_CLOSE');
  assert.equal(res.next_trade_day, '20261127');
  assert.deepEqual(res.planned_actions_check, []);
  assert.match(res.message_zh, /已收盘/);
  assert.equal(called, 0);
});
