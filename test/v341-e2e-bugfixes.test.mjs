import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const scratch = mkdtempSync(join(tmpdir(), 'v341-e2e-bugfixes-'));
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
const { runActionEngine } = await import('../build/portfolio/actionEngine.js');
const { describeBriefReadiness } = await import('../build/portfolio/briefReadiness.js');
const { DAILY_BRIEF_SCHEMA, writeDailyBrief } = await import('../build/portfolio/dailyBrief.js');
const { buildDailyReport } = await import('../build/portfolio/dailyReport.js');
const { evaluateAccountStatus } = await import('../build/portfolio/decision.js');
const {
  evaluateSuspendSellGuard,
  executionGuardForLeg,
  sellExecutionGuardForReasonCodes,
} = await import('../build/portfolio/executionGuard.js');
const { calculateFees, resolveFeeRules } = await import('../build/portfolio/fees.js');
const { confirmRealAccount, initBaseline, setAccountCompleteness } = await import('../build/portfolio/ledger.js');
const { buildIntradayMiddayCheck } = await import('../build/portfolio/middayCheck.js');
const { buildInvestmentResearchBundle } = await import('../build/portfolio/researchBundle.js');
const { persistRiskAnchor, evaluateStrategyRouter } = await import('../build/portfolio/strategyRouter.js');
const { loadApprovedV3Policy } = await import('../build/portfolio/v3Policy.js');
const { evaluateV35ShadowGate } = await import('../build/portfolio/v35ShadowGate.js');

const ASOF = '20261130';
const PREV = '20261127';
const NEXT = '20261201';
const ACCOUNT = 'acc-v341-bugfixes';

function makeMarketDb(dir) {
  const marketPath = join(dir, 'market.sqlite');
  const market = openAshareDb(marketPath);
  const insertDay = market.prepare('INSERT OR REPLACE INTO trade_cal (cal_date, is_open, pretrade_date) VALUES (?, 1, ?)');
  insertDay.run('20261125', '20261124');
  insertDay.run('20261126', '20261125');
  insertDay.run(PREV, '20261126');
  insertDay.run(ASOF, PREV);
  insertDay.run(NEXT, ASOF);
  market.prepare('INSERT OR REPLACE INTO market_fundamental_daily (trade_date, erp_pct_756, bp_pct_756) VALUES (?, ?, ?)')
    .run(ASOF, 0.5, 0.5);
  return { marketPath, market };
}

function seedPortfolio(dir, marketPath, {
  accountId = ACCOUNT,
  asOf = ASOF,
  baselineAsOf = asOf,
  cashCents = 0,
  wealthCents = 0,
  holdings = [],
  peakNavCents = null,
} = {}) {
  const db = openPortfolioDb(join(dir, 'portfolio.sqlite'), { marketPath });
  const secMv = holdings.reduce((s, h) => s + h.market_value_cents, 0);
  const totalAssets = secMv + cashCents + wealthCents;
  importSnapshot(db, {
    snapshot_id: `snap-${baselineAsOf}`,
    as_of: baselineAsOf,
    source: 'fixture',
    note: '',
    warnings: [],
    is_current: false,
    positions: holdings,
    totals: {
      total_assets_cents: totalAssets,
      cash_cents: cashCents,
      securities_mv_cents: secMv,
      wealth_cents: wealthCents,
      unrealized_pnl_cents: 0,
    },
  });
  initBaseline(db, accountId, { asOf: baselineAsOf, snapshotId: `snap-${baselineAsOf}` });
  markSnapshotCurrent(db, `snap-${baselineAsOf}`, { confirmedBy: 'fixture' });
  confirmRealAccount(db, accountId, { confirm: true, note: 'fixture' });
  db.prepare('INSERT OR REPLACE INTO account_meta(key, value) VALUES (?, ?)')
    .run(`initial_principal_cents:${accountId}`, String(peakNavCents ?? totalAssets));
  return db;
}

function seedVerifiedRiskAnchor(db, market, { accountId = ACCOUNT, asOf, holdings, cashCents, wealthCents = 0 }) {
  const secMv = holdings.reduce((s, h) => s + h.market_value_cents, 0);
  const totalAssetsCents = secMv + cashCents + wealthCents;
  const policy = loadApprovedV3Policy({ accountId, asOf });
  const router = evaluateStrategyRouter({
    portfolioDb: db,
    marketDb: market,
    accountId,
    asOf,
    currentNavCents: totalAssetsCents,
    displayNavCents: totalAssetsCents,
    marketRegime: regime('DEFENSIVE', 'BALANCED', 0.5),
    policy,
  });
  assert.equal(persistRiskAnchor(db, router), true, `anchor must persist cleanly for ${asOf}`);
}

function regime(tier = 'OFFENSIVE', style = 'BALANCED', pctAboveMa60 = 0.5) {
  return {
    schema: 'ashare-market-regime/1.0',
    as_of_trade_date: ASOF,
    available: true,
    regime: tier,
    raw_regime: tier,
    target_equity_bps: tier === 'OFFENSIVE' ? 8500 : tier === 'STRUCTURAL' ? 6000 : 2500,
    target_equity_pct: tier === 'OFFENSIVE' ? 85 : tier === 'STRUCTURAL' ? 60 : 25,
    hysteresis_held: false,
    crash_override: false,
    style,
    style_spread_20d_pct: 0,
    value_anchor: {},
    growth_anchor: {},
    breadth: { pct_above_ma60: pctAboveMa60 },
    history: [],
    regime_label_zh: tier,
    style_label_zh: style,
    summary_zh: '',
    notes: [],
    ice10_active: false,
    ice10_remaining_days: 0,
  };
}

function etfCand(code, category, priceMilli, { latestBarDate = ASOF, score = 0.5 } = {}) {
  return {
    rank: 1,
    ts_code: code,
    category,
    category_label: category,
    name: code,
    name_source: 'fund_basic',
    held: false,
    included: true,
    eligibility: 'eligible',
    status: 'OK',
    status_reasons: [],
    as_of_trade_date: ASOF,
    filters: { premium_discount: { state: 'pass', value_pct: 0, premium_bps: 0, buy_blocked: false } },
    data: {
      bars_used: 60,
      latest_bar_date: latestBarDate,
      latest_close_milli: priceMilli,
      unit_nav: priceMilli / 1000,
      nav_date: latestBarDate,
      premium_bps: 0,
      nav_stale: false,
      buy_blocked: false,
      coverage: { fund_basic: true, fund_daily: true, fund_adj: true, fund_share: true, fund_nav: true, latest_trade_date: latestBarDate },
    },
    exclusions: [],
    score,
    score_components: {},
    source: 'server_cache',
    research: {},
  };
}

function stockCand(code, priceMilli = 10_000) {
  return {
    ts_code: code,
    name: `股${code.slice(0, 6)}`,
    trade_date: ASOF,
    entry_ref_price_milli: priceMilli,
    hard_stop_price_milli: Math.round(priceMilli * 0.92),
    entry_ref_price_cny: priceMilli / 1000,
    max_chase_price_cny: (priceMilli / 1000) * 1.02,
    hard_stop_price_cny: (priceMilli * 0.92) / 1000,
    stop_loss_pct: -8,
    setup_label_zh: '缩量回踩20日线',
    reasons_zh: ['QualityCore v2 合格'],
  };
}

function chassisCandidates() {
  return [
    etfCand('159549.SZ', 'industry_theme', 1000, { score: 0.4 }),
    etfCand('159207.SZ', 'industry_theme', 1000, { score: 0.35 }),
    etfCand('518880.SH', 'gold', 5000, { score: 0.3 }),
    etfCand('159205.SZ', 'broad_based', 1000, { score: 0.25 }),
    etfCand('159330.SZ', 'broad_based', 1000, { score: 0.2 }),
  ];
}

function quoteRow(code, overrides = {}) {
  return {
    ts_code: code,
    name: code,
    trade_date: NEXT,
    quote_time: '11:30:00',
    open: 1.0,
    high: 1.05,
    low: 0.99,
    close: 1.0,
    pre_close: 1.0,
    pct_chg: 0,
    amount: 10_000,
    ...overrides,
  };
}

test('Bug #1: merged P0_DRAWDOWN_GRADUAL_CAP + P3_* leg produces null guard and never pauses intraday', () => {
  assert.equal(sellExecutionGuardForReasonCodes(['P0_DRAWDOWN_GRADUAL_CAP']), null);
  assert.equal(sellExecutionGuardForReasonCodes(['P0_DRAWDOWN_GRADUAL_CAP', 'P3_REGIME_ALIGN_CLEAR_NON_TARGET']), null);
  assert.equal(executionGuardForLeg({
    side: 'SELL',
    reason: 'P0_DRAWDOWN_GRADUAL_CAP+P3_REGIME_ALIGN_CLEAR_NON_TARGET',
    execution_guard: {
      sell: { suspend_sell_on_reclaim: { enabled: true, reclaim_ma20: true, anchor_min_gain_pct: 2.0, anchor_min_vol_pace: 1.3 } },
    },
  }), null);
  const res = evaluateSuspendSellGuard({
    livePriceCny: 10.6,
    ma20Cny: 10.0,
    openCny: 10.0,
    preCloseCny: 10.0,
    instrumentPctChg: 6.0,
    anchors: [{ ts_code: '000300.SH', pct_chg: 2.6, midday_volume_pace_ratio: 1.5 }],
    guard: executionGuardForLeg({ side: 'SELL', reason: 'P0_DRAWDOWN_GRADUAL_CAP+P3_REGIME_ALIGN_TRIM_OVERWEIGHT' })?.sell ?? null,
  });
  assert.equal(res.status, 'SELL_CHECK_ORDER');
  assert.equal(res.suspended, false);
});

test('Bug #2 (B-03): merged P0+P3 sell on non-super ETF subject to ¥5 min commission reconciles with 0 error', t => {
  const dir = mkdtempSync(join(scratch, 'b03-'));
  const { marketPath, market } = makeMarketDb(dir);
  // At PREV: 24,000 shares @ 1.20 = 2,880,000c + 1,520,000c cash = 4,400,000c peak NAV.
  // At ASOF: 24,000 shares @ 1.00 = 2,400,000c + 1,520,000c cash = 3,920,000c NAV (10.91% drawdown -> L1 STAGE1_CAP_50, maxEquity = 1,960,000c).
  // P0 sells 500,000c (5,000 shares @ 1.00, fee 500c); P3 sells 900,000c (9,000 shares @ 1.00, fee 500c).
  // Merged leg sells 14,000 shares (1,400,000c) for a single ¥5 (500c) min commission -> 500c fee delta restored to workingCashCents.
  upsertRows(market, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'], [
    { ts_code: '159558.SZ', trade_date: PREV, open: 1.2, high: 1.2, low: 1.2, close: 1.2, pre_close: 1.2, pct_chg: 0, vol: 1e6, amount: 1e6 },
    { ts_code: '159558.SZ', trade_date: ASOF, open: 1.0, high: 1.0, low: 1.0, close: 1.0, pre_close: 1.2, pct_chg: -16.67, vol: 1e6, amount: 1e6 },
  ]);
  const prevHoldings = [{
    ts_code: '159558.SZ',
    name: '半导体设备ETF',
    quantity: 24_000,
    sellable_quantity: 24_000,
    price_milli: 1200,
    ref_price_milli: 1200,
    ref_cost_milli: 1200,
    market_value_cents: 2_880_000,
    latest_bar_date: PREV,
    bar_quality: 'READY',
  }];
  const holdings = [{
    ts_code: '159558.SZ',
    name: '半导体设备ETF',
    quantity: 24_000,
    sellable_quantity: 24_000,
    price_milli: 1000,
    ref_price_milli: 1000,
    ref_cost_milli: 1200,
    market_value_cents: 2_400_000,
    latest_bar_date: ASOF,
    bar_quality: 'READY',
  }];
  const db = seedPortfolio(dir, marketPath, {
    baselineAsOf: PREV,
    cashCents: 1_520_000,
    holdings: prevHoldings,
    peakNavCents: 4_400_000,
  });
  seedVerifiedRiskAnchor(db, market, { asOf: PREV, holdings: prevHoldings, cashCents: 1_520_000 });
  t.after(() => { db.close(); market.close(); });

  const policy = loadApprovedV3Policy({ accountId: ACCOUNT, asOf: ASOF });
  const out = runActionEngine({
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    asOf: ASOF,
    policy,
    holdings,
    cashCents: 1_520_000,
    wealthCents: 0,
    totalAssetsCents: 3_920_000,
    marketRegime: regime('DEFENSIVE', 'BALANCED', 0.5),
    candidates: { schema: 'ashare-etf-candidate-screen/1.0', candidates: chassisCandidates() },
    stockSwingScreen: { candidates: [] },
    sectorPioneerScreen: { candidates: [] },
  });

  const mergedSellAction = out.actions.find(a => a.legs.some(l => l.side === 'SELL' && l.ts_code === '159558.SZ'));
  assert.ok(mergedSellAction, 'should emit merged P0+P3 sell for 159558.SZ');
  const sellLeg = mergedSellAction.legs[0];
  assert.match(sellLeg.reason, /P0_DRAWDOWN_GRADUAL_CAP/);
  assert.match(sellLeg.reason, /P3_REGIME_ALIGN_CLEAR_NON_TARGET/);
  const rules = resolveFeeRules({ db, accountId: ACCOUNT, code: '159558.SZ', kind: 'ETF', asOf: ASOF });
  const expectedMergedFees = calculateFees(sellLeg.gross_cents, 'sell', rules).total_cents;
  assert.equal(sellLeg.fees_cents, expectedMergedFees, 'merged sell must compute fee once on merged gross');
  assert.equal(sellLeg.execution_guard, undefined, 'merged P0+P3 leg must have no suspend guard');

  const cash = out.align_summary.cash_reservoir;
  assert.equal(cash.reconciliation_error_cents, 0, 'cash reconciliation error must be 0 after merged fee adjustment');
  assert.equal(cash.ending_cash_cents, cash.starting_cash_cents + cash.sell_proceeds_net_cents - cash.buy_outflow_net_cents);

  // Also verify briefReadiness sees zero PLAN_CASH_RECONCILIATION_MISMATCH
  assert.equal(persistRiskAnchor(db, out.router), true);
  setAccountCompleteness(db, ACCOUNT, { as_of: ASOF, reported_events_through: ASOF, unreported_trade_risk: false }, { confirm: true, recordedBy: 'test' });
  const brief = {
    schema: DAILY_BRIEF_SCHEMA,
    report_id: 'b03-brief',
    as_of_trade_date: ASOF,
    expected_next_trade_date: NEXT,
    account_id: ACCOUNT,
    account_status: 'REAL_ACCOUNT_VERIFIED',
    status: 'ACTIONABLE',
    actionable: true,
    generated_at: new Date().toISOString(),
    holdings,
    execution_plan: { count: out.actions.length, actions: out.actions },
    v3_cockpit: {
      align_summary: out.align_summary,
      router: { risk_evidence_version: 1, risk_anchor_status: 'VERIFIED' },
      policy_release: { version: 'v3.4.1', treat_wealth_as_cash_equivalent: true },
    },
  };
  const readiness = describeBriefReadiness({ db, market, accountId: ACCOUNT, tradeDate: ASOF, brief });
  assert.equal(readiness.reasons.includes('PLAN_CASH_RECONCILIATION_MISMATCH'), false);
});

test('Bug #3a: stock candidate pool parity pre-estimates funding for #3 candidate when top-2 are already held', t => {
  const dir = mkdtempSync(join(scratch, 'b3a-'));
  const { marketPath, market } = makeMarketDb(dir);
  // Hold top 2 stock candidates (600001.SH & 600002.SH) + legacy bond 159649.SZ; #3 (600003.SH) is in screenedStockCandidates.
  // Total assets = 12,000,000 (120k >= 100k BP1 threshold), max stock positions = 3 in test policy so #3 can open.
  const holdings = [
    { ts_code: '600001.SH', name: '股1', quantity: 1000, sellable_quantity: 1000, price_milli: 10_000, ref_price_milli: 10_000, ref_cost_milli: 10_000, market_value_cents: 1_000_000, latest_bar_date: ASOF, bar_quality: 'READY' },
    { ts_code: '600002.SH', name: '股2', quantity: 1000, sellable_quantity: 1000, price_milli: 10_000, ref_price_milli: 10_000, ref_cost_milli: 10_000, market_value_cents: 1_000_000, latest_bar_date: ASOF, bar_quality: 'READY' },
    { ts_code: '159649.SZ', name: '国债ETF', quantity: 100_000, sellable_quantity: 100_000, price_milli: 1000, ref_price_milli: 1000, ref_cost_milli: 1000, market_value_cents: 10_000_000, latest_bar_date: ASOF, bar_quality: 'READY' },
  ];
  const db = seedPortfolio(dir, marketPath, { cashCents: 0, holdings, peakNavCents: 12_000_000 });
  t.after(() => { db.close(); market.close(); });

  const basePolicy = loadApprovedV3Policy({ accountId: ACCOUNT, asOf: ASOF });
  const policy = { ...basePolicy, stock_max_positions: 3, stock_bp1_reverify_nav_cny: 95_000 };
  const out = runActionEngine({
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    asOf: ASOF,
    policy,
    holdings,
    cashCents: 0,
    wealthCents: 0,
    totalAssetsCents: 12_000_000,
    marketRegime: regime('OFFENSIVE', 'BALANCED', 0.6),
    candidates: { schema: 'ashare-etf-candidate-screen/1.0', candidates: [etfCand('159649.SZ', 'bond', 1000)] },
    stockSwingScreen: { candidates: [stockCand('600001.SH'), stockCand('600002.SH'), stockCand('600003.SH')] },
    sectorPioneerScreen: { candidates: [] },
  });

  const fundingIdx = out.actions.findIndex(a => a.code === 'P3-BOND-RESERVOIR-FUNDING');
  const stock3Idx = out.actions.findIndex(a => a.code === 'P3-STOCK-SWING-BUY-600003.SH');
  assert.ok(fundingIdx >= 0, 'must fund #3 candidate from screenedStockCandidates');
  assert.ok(stock3Idx > fundingIdx, 'stock #3 buy must emit after bond funding sell');
  assert.equal(out.align_summary.cash_reservoir.reconciliation_error_cents, 0);
});

test('Bug #3b: multi-bond liquidation loops across multiple legacy bond ETFs until shortfall is covered', t => {
  const dir = mkdtempSync(join(scratch, 'b3b-'));
  const { marketPath, market } = makeMarketDb(dir);
  // Hold two legacy bond ETFs: 511010.SH (25,000 CNY) and 511260.SH (25,000 CNY) + 50,000 CNY cash? No, 0 cash + 50k + 50k?
  // Let's hold 511010.SH (25,000 CNY) + 511260.SH (25,000 CNY) + 518880.SH gold (10,000 CNY) + 159549 (15,000) -> Wait:
  // If total = 100,000 CNY: 511010.SH = 25,000 CNY, 511260.SH = 25,000 CNY, 159549.SZ = 15,000 CNY, 518880.SH = 10,000 CNY, cash = 25,000?
  // Wait: in OFFENSIVE (85% equity, 15% defensive = 15,000 CNY):
  // Hold 511010.SH (20,000 CNY = 200 shares @ 100 CNY) + 511260.SH (30,000 CNY = 300 shares @ 100 CNY) + 159549.SZ (50,000 CNY)? No, chassis needs 60k -> shortfall 45k?
  // Let's hold 511010.SH (25,000 CNY = 250 lots? qty 25000 @ 1.00), 511260.SH (25,000 CNY = qty 25000 @ 1.00), cash = 0, and 159549.SZ = 0, 518880.SH = 0, total = 50,000 CNY? Or 100,000 CNY:
  // 511010.SH = 30,000 CNY (3,000,000c), 511260.SH = 30,000 CNY (3,000,000c), 159549.SZ = 40,000 CNY (4,000,000c) -> Wait:
  // In OFFENSIVE: equity target = 85,000 CNY (defensive target = 15,000 CNY). Chassis gap is 45,000 CNY -> shortfall = 45,000 CNY!
  // Neither 511010.SH (30k) nor 511260.SH (30k) alone can cover 45k, so BOTH must be liquidated!
  const holdings = [
    { ts_code: '511010.SH', name: '国债ETF', quantity: 30_000, sellable_quantity: 30_000, price_milli: 1000, ref_price_milli: 1000, ref_cost_milli: 1000, market_value_cents: 3_000_000, latest_bar_date: ASOF, bar_quality: 'READY' },
    { ts_code: '511260.SH', name: '十年国债', quantity: 30_000, sellable_quantity: 30_000, price_milli: 1000, ref_price_milli: 1000, ref_cost_milli: 1000, market_value_cents: 3_000_000, latest_bar_date: ASOF, bar_quality: 'READY' },
    { ts_code: '159549.SZ', name: '159549', quantity: 40_000, sellable_quantity: 40_000, price_milli: 1000, ref_price_milli: 1000, ref_cost_milli: 1000, market_value_cents: 4_000_000, latest_bar_date: ASOF, bar_quality: 'READY' },
  ];
  const db = seedPortfolio(dir, marketPath, { cashCents: 0, holdings, peakNavCents: 10_000_000 });
  t.after(() => { db.close(); market.close(); });

  const policy = loadApprovedV3Policy({ accountId: ACCOUNT, asOf: ASOF });
  const out = runActionEngine({
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    asOf: ASOF,
    policy,
    holdings,
    cashCents: 0,
    wealthCents: 0,
    totalAssetsCents: 10_000_000,
    marketRegime: regime('OFFENSIVE', 'BALANCED', 0.6),
    candidates: {
      schema: 'ashare-etf-candidate-screen/1.0',
      candidates: [...chassisCandidates(), etfCand('511010.SH', 'bond', 1000), etfCand('511260.SH', 'bond', 1000)],
    },
    stockSwingScreen: { candidates: [] },
    sectorPioneerScreen: { candidates: [] },
  });

  const funding = out.actions.find(a => a.code === 'P3-BOND-RESERVOIR-FUNDING');
  assert.ok(funding, 'must emit bond funding action');
  assert.equal(funding.legs.length, 2, 'must liquidate across both held bond ETFs');
  assert.deepEqual(funding.legs.map(l => l.ts_code).sort(), ['511010.SH', '511260.SH']);
  assert.equal(out.align_summary.cash_reservoir.reconciliation_error_cents, 0);
});

test('Bug #3c: excess-funding resize shrinks bond sell lots when actual buys need less than pre-estimated', t => {
  const dir = mkdtempSync(join(scratch, 'b3c-'));
  const { marketPath, market } = makeMarketDb(dir);
  // Pre-estimate includes both stock intent (500,000+ cents) and chassis gold ETF (gap 1,000,000 cents).
  // Suppose cash=0, bond=50,000 CNY (159649.SZ @ 10.00 CNY = 1,000 cents/lot = 5,000 shares),
  // and chassis has 518880.SH priced at 12,000 milli (12.00 CNY -> 1 lot = 1,200,000 cents) while its gap is 1,000,000 cents:
  // wait: 1,000,000 >= minOrderCents (500,000) so pre-estimate? Wait: pre-estimate calls sizeEtfBuy too!
  // How do actual buys spend strictly less than pre-estimated?
  // Because pre-estimate computes stockIntentNetCents + sectorIntentNetCents + etfIntentNetCents where
  // etfIntentNetCents uses cashRoomNowCents WITHOUT subtracting stockIntentNetCents, OR when stock consumes cash/room
  // so remainingRiskEquityRoomCents shrinks chassis budget below gold minOrderCents (500,000)!
  // Here: total = 100,000 CNY (10,000,000c). Target equity in STRUCTURAL (60%) = 6,000,000c.
  // Hold 159549.SZ = 3,500,000c + 159649.SZ = 6,500,000c (6,500 shares @ 10.00 CNY). Cash = 0.
  // Remaining equity room = 2,500,000c. Defensive target = 4,000,000c => defensive excess = 2,500,000c.
  // Stock pioneer target = 1,500,000c. Stock candidate 600001.SH takes ~1,490,000c leaving ~1,010,000c equity room.
  // Chassis has gold 518880.SH (target 1,000,000c, minOrder 500,000c) and value 159205.SZ (target 2,000,000c).
  // Total chassis gap = 3,000,000c. With remaining room ~1,010,000c, scale = 1,010,000 / 3,000,000 = 0.336 ->
  // gold budget = 336,000c < 500,000c minOrder! So gold is skipped!
  // Meanwhile pre-estimate had intentRoomCents = 2,500,000 -> after stock (~1,490,000), intentRoom = 1,010,000...
  // What if chassis has ONE candidate (159205.SZ) @ 80,000 milli (80 CNY -> 1 lot = 800,000c), and stock takes 1,800,000c?
  // Let's construct exact zero-buy resize too:
  // If 159205.SZ has price 6,000,000 milli (impossible) or stock + etf pre-estimate competes for cash:
  // Wait: if stockIntentNetCents = 1,500,000c AND etfIntentNetCents = 2,500,000c (using total cashRoomNowCents = 2,500,000c!),
  // intendedBuyNetCents = 4,000,000c -> bond sells max 2,500,000c... no, make bond = 7,500,000c, defensiveTarget = 4,000,000c (defExcess = 3,500,000c):
  // If stock takes 1,500,000c and chassis has ONLY gold 518880.SH (gap 1,000,000c, minOrder 500,000c) AND 159205.SZ (gap 2,000,000c):
  // Wait: what if `stock` takes `1,500,000`, `workingCashCents` after stock is `1,000,000`, and `gold` `minOrder` is `500,000`?
  // Even simpler: put `pioneer` + `chassis` where `etfIntentNetCents` scales with `cashRoomNowCents` while actual chassis scales with `remainingRiskEquityRoomCents` OR `workingCashCents`:
  // Hold 159549.SZ (5,000,000c) + 159649.SZ (5,000,000c = 5,000 shares @ 10.00 CNY), cash = 0, total = 10,000,000c (100k).
  // Regime = STRUCTURAL (60% equity = 6,000,000c -> remaining equity room = 1,000,000c; defensive target = 4,000,000c -> excess = 1,000,000c).
  // Suppose we hold 159649.SZ = 7,000,000c (7,000 shares @ 10.00 CNY), 159549.SZ = 3,000,000c, cash = 0.
  // In OFFENSIVE (85% equity = 8,500,000c, remaining room = 5,500,000c; defensive target = 1,500,000c, excess = 5,500,000c):
  // Stock candidate priced at 150,000 milli (150 CNY/share -> 1 lot = 1,500,000c = 15,000 CNY):
  // If pioneer target = 2,125,000c (25% of 8.5M? No, pioneer is 15-20% -> 1,800,000c = 18%), stock buys 1 lot (1,500,000c).
  // What if stock pre-estimate saw `stockIntentNetCents = 1,500,000`, AND sector pioneer (`sector_pioneer_enabled: true`) saw `sectorIntentNetCents = 1,500,000`, AND chassis saw `etfIntentNetCents = 2,500,000`?
  // Wait: why would actual buys spend LESS than pre-estimated?
  // Look at `L2198-2228` vs `L2530-2556`:
  // In `L2208`, `deployBudgetCents = Math.min(intentGapCents, cashRoomNowCents, intentRoomCents)`.
  // In `L2543`, `budgetCents = Math.min(Math.floor(pending.gapCents * budgetScale), remainingRiskEquityRoomCents)`.
  // Look at `L2238` vs `L2469` or `L2545`:
  // In `L2545`: `if (pending.heldCents > 0 && !allowSubBandTopUp && budgetCents < pending.slotDriftBandCents) continue;`!
  // Pre-estimate (`L2263`) does NOT have that `budgetCents < pending.slotDriftBandCents` skip!
  // AND `L2263` uses `intentScale` (from `intentRoomCents`) BEFORE `stockBuysAdded` fees shrink `workingCashCents`!
  // Let's trigger that exact case: held chassis slot (e.g. `518880.SH` held = 600,000c, target = 1,000,000c -> gap = 400,000c? No, gap >= 500k and `slotDriftBand` = 400k, held = 450,000c, gap = 550,000c) where `budgetCents` drops below `slotDriftBandCents` or `minOrderCents`!
  const holdings = [
    { ts_code: '518880.SH', name: '黄金ETF', quantity: 45_000, sellable_quantity: 45_000, price_milli: 1000, ref_price_milli: 1000, ref_cost_milli: 1000, market_value_cents: 4_500_000, latest_bar_date: ASOF, bar_quality: 'READY' },
    { ts_code: '159649.SZ', name: '国债ETF', quantity: 55_000, sellable_quantity: 55_000, price_milli: 10_000, ref_price_milli: 10_000, ref_cost_milli: 10_000, market_value_cents: 5_500_000, latest_bar_date: ASOF, bar_quality: 'READY' },
  ];
  // wait: 55,000 shares @ 10,000 milli = 55,000,000c! Fix quantity: 5,500 shares @ 10,000 milli = 5,500,000c.
  holdings[1].quantity = 5500;
  holdings[1].sellable_quantity = 5500;
  // Hold 518880.SH at 400,000c (4000 shares @ 1.00, target 1,000,000c -> gap 600,000c >= 500,000 minOrder and >= 400,000 driftBand),
  // plus 159549.SZ at 3,600,000c, plus 159649.SZ at 6,000,000c (6,000 shares @ 10.00 CNY -> 1 lot = 100,000c).
  // Total = 10,000,000c. In DEFENSIVE/ICE_10 (35% cap = 3,500,000c)? No, in STRUCTURAL (60% cap = 6,000,000c -> room = 2,000,000c).
  // Wait: in STRUCTURAL, 518880.SH (gap 600k), 159205.SZ (target 2,000,000c, gap 2,000,000c), totalChassisGap = 2,600,000c.
  // Intent room = 2,000,000c -> intentScale = 2,000,000 / 2,600,000 = 0.769 -> gold intent budget = 461,538c < 500,000 minOrder? Then pre-estimate ALREADY skips gold!
  // Make gold gap = 700,000c (held = 300,000c, wait: driftBand = 400,000c), 159205.SZ gap = 2,000,000c (total = 2,700,000c).
  // Make defensiveExcess = 2,200,000c (cash = 0, bond = 6,200,000c, equity held = 3,800,000c -> equity room = 2,200,000c).
  // In pre-estimate: 700,000 * (2,200,000 / 2,700,000) = 570,370c >= 500,000 -> gold is INCLUDED in pre-estimate!
  // Now suppose `stock` or `sector` candidate takes 500,000c during actual execution? No, then `stock` was also in pre-estimate unless:
  // Look at `L2390-2396` vs `L2208`:
  // Or look at `L2541-2556`: if gold `minOrder` is 500,000c and `sectorPioneer` took `workingCashCents`?
  // Wait: if `workingCashCents` after funding is `2,200,000c` (for 22 lots @ 10.00 CNY), and `159205.SZ` is priced at `10,000` milli (10.00 CNY) while `budgetCents = 1,629,629c`:
  // `sizeEtfBuy` buys `1,600,000c` (`1600` shares). Gold buys `500,000c` (`500` shares). Total spent = `2,100,000c`, leaving `100,000c` (< 1 lot after buffer).
  // What if `159205.SZ` is priced at `90,000` milli (90.00 CNY -> 1 lot = `900,000c`!) and `159549.SZ` is priced at `90,000` milli?!
  // Then `intentNet` = `1,800,000c`? No, `sizeEtfBuy` is used in pre-estimate too!
  // How CAN actual buys differ from pre-estimate?
  // Look at `L2261`: `intentScale = Math.min(1, intentRoomCents / totalChassisGapCents, cashRoomNowCents / totalChassisGapCents);`
  // Notice `L2261` uses `cashRoomNowCents` (WITHOUT subtracting `stockIntentNetCents` and `sectorIntentNetCents`!)
  // AND `L2263` uses `intentRoomCents`, which IS decremented in `L2276`, EXCEPT `intentScale` was computed ONCE before the loop!
  // Even better: when `sectorIntentNetCents` > 0 (e.g., `1,500,000c` for a sector pioneer), `L2261` used `cashRoomNowCents` (say `2,500,000c`), NOT `cashRoomNowCents - stockIntentNetCents - sectorIntentNetCents` (`1,000,000c`)!
  // Wait: then `etfIntentNetCents` ALSO used `intentRoomCents` (which WAS decremented by `sectorIntentNetCents`).
  // What about `L2548` vs `L2267`:
  // In `L2270` (pre-estimate): `availableCashCents: budgetCents * 2` (unlimited cash!).
  // In `L2551` (actual): `availableCashCents: workingCashCents - cashBufferCents`!
  // Suppose `fundingShortfallCents` WAS partially funded (or `budgetCents` for chassis #1 was `600,000c` while `sizeEtfBuy` in `L2548` had `workingCashCents - cashBufferCents = 450,000c < 500,000c minOrder` -> skipped!), OR suppose `stock` #1 had `availableCashCents` in `L2393` smaller than `L2215`, leaving `450,000c` unused cash (`> cashBufferCents + 100,000c` 1 lot)!
  // Let's test BOTH:
  // Case 1 (Zero buys after funding -> funding cancelled):
  //   Hold 159649.SZ (5,000 shares @ 10.00 CNY = 5,000,000c) + cash 5,000,000c? No, if cash = 0:
  //   Hold 159649.SZ (10,000 shares @ 10.00 CNY = 10,000,000c).
  //   Suppose `159549.SZ` is priced at `20,000` milli (20 CNY/share -> 1 lot = `200,000c`), and `159207.SZ` is priced at `1,000` milli...
  //   Wait: if `cashBefore = 4,000,000c` (`40,000` CNY), `bond = 6,000,000c` (`60,000` CNY), `total = 10,000,000c`.
  //   In `STRUCTURAL` (60% equity = 6,000,000c -> defensive target = 4,000,000c, `cashRoomNowCents = 6,000,000c`).
  //   Wait: if `stock` takes `1,500,000c` (1,500 shares @ 10.00), and chassis `518880.SH` (held = 500,000c -> gap = 500,000c) needs `500,000c`,
  //   and `allowSubBandTopUp = false` (`regimeOrStyleChanged = false`):
  //   Wait: at `L2178`, `gapCents >= slotDriftBandCents` (500k >= 400k), so `pendingChassisBuys` includes gold (`gap = 500,000c`, `minOrder = 500,000c`).
  //   At `L2261` (pre-estimate): `intentRoom = 5,500,000c - 1,500,000c = 4,000,000c`. If `totalChassisGap = 4,500,000c`, `intentScale = 4/4.5 = 0.888`.
  //   Gold `budgetCents = 500,000 * 0.888 = 444,444 < 500,000` -> skipped in pre-estimate too.
  //   What if `gold` had `gap = 520,000c`, `totalChassisGap = 2,000,000c`, `intentRoom = 1,950,000c` -> `gold budget = 507,000 >= 500,000` in pre-estimate!
  //   Then in actual (`L2533`), `cashRoomCents = defensiveAfterPioneers - targetDefensive + min(cashBuffer, stockFees)` is LESS than `remainingRiskEquityRoomCents` because `stock` fees reduced `defensiveAfterPioneers`, OR `bond` sell fee reduced `defensiveAfterPioneers` by say `3,000c`!
  //   Let's check the arithmetic!
  //   Suppose `totalAssets = 10,000,000c`, `cash = 0`, `159649.SZ` = `6,200` shares @ `10,000` milli (`6,200,000c`), `159549.SZ` = `3,800,000c`?
  //   No, make `518880.SH` held = `480,000c` (`480`? qty must be multiple of 100: `400` shares @ `1,200` milli? Wait: `4,800` shares @ `1,000` milli = `480,000c`), target = `1,000,000c` -> `gap = 520,000c`!
  //   `159549.SZ` held = `0` (target `750,000c`), `159207.SZ` held = `0` (target `750,000c`), `159205.SZ` held = `2,000,000c`? Wait: in STRUCTURAL (`60%` = `6,000,000c`):
  //   `518880.SH` = `10%` (`1,000,000c`), `159549` = `7.5%` (`750,000c`), `159207` = `7.5%` (`750,000c`), `159205` = `17.5%` (`1,750,000c`), `159330` = `17.5%` (`1,750,000c`).
  //   Hold `518880.SH` (`480,000c`), `159205.SZ` (`1,750,000c`), `159330.SZ` (`1,750,000c`) -> equity held = `3,980,000c`.
  //   Hold `159649.SZ` (`6,020` shares @ `1,000`? Make price `10,000` milli = 10.00 CNY -> `600`? `6,020` is 60.2 lots -> `6,000` shares = `6,000,000c`, plus `cash = 20,000c`!).
  //   Wait: `total = 10,000,000c`. Target defensive = `4,000,000c`. `defensiveAssetsNow = 6,020,000c`. `cashRoomNowCents = 2,020,000c`.
  //   `remainingRiskEquityRoomCents = 6,000,000 - 3,980,000 = 2,020,000c`.
  //   `pendingChassisBuys`:
  //   - `159549.SZ`: gap `750,000c`
  //   - `159207.SZ`: gap `750,000c`
  //   - `518880.SH`: gap `520,000c` (`1,000,000 - 480,000`)
  //   Total chassis gap = `2,020,000c`!
  //   Pre-estimate: `intentScale = 1` -> buys `750k + 750k + 520k = 2,020,000c`!
  //   WAIT: if `159649.SZ` is `6,000` shares @ `10,000` milli = `6,000,000c` and `cash = 20,000c`:
  //   `availableCashForBuys = 10,000c`, `shortfall = ~2,010,000c`, sells `21` lots (`2,100,000c` gross, fee `525c`, net `2,099,475c`).
  //   Still buys all 3 (`750k + 750k + 520k`), `budgetScale = (2,020,000 - 525) / 2,020,000 = 0.9997` -> `520,000 * 0.9997 = 519,864 >= 500,000`!
  //   AHA! Look at what happens if `gold` gap is `500,000c` (held = `500,000c`) and `159649.SZ` sell fee is `500c` (or `1000c`!):
  //   In pre-estimate (`L2261`): `cashRoomNowCents = 2,000,000c`, `totalChassisGap = 2,000,000c` -> `intentScale = 1` -> `gold budget = 500,000c >= 500,000c`!
  //   So pre-estimate includes `500,000c` for gold (`intendedBuyNetCents = 2,000,000c`)!
  //   Bond sells `20` lots (`2,000,000c` gross, `500c` fee, `1,999,500c` net -> wait: with `cash = 20,000c`, `available = 10,000c`, `shortfall = 1,990,000c`, sells `20` lots!).
  //   Now at `L2530-2536` (actual chassis execution):
  //   `defensiveAfterPioneers = 6,019,500c` (down by `500c` bond sell fee!).
  //   `cashRoomCents = 6,019,500 - 4,000,000 = 2,019,500c`? Wait: if `cash = 0` (`defensiveAssetsNow = 6,000,000c`, `totalChassisGap = 2,000,000c`):
  //   Then `defensiveAfterPioneers = 5,999,500c` -> `cashRoomCents = 1,999,500c` -> `budgetScale = 1,999,500 / 2,000,000 = 0.99975`!
  //   Then `gold budget = Math.floor(500,000 * 0.99975) = 499,875 < 500,000` (minOrderCents)!
  //   So `gold` IS SKIPPED in actual execution!
  //   Without excess-funding resize, `bond` would have sold `20` lots (`1,999,500c`) when actual buys only spent `1,500,000c` (`750k + 750k`), leaving `499,500c` idle cash (~5 lots)!
  //   WITH our excess-funding resize, `bond` shrinks from `20` lots down to `16` lots (`1,600,000c` gross, `1,599,500c` net), leaving `< 1` lot above `cashBufferCents` (`99,500 < 100,000`) and `reconciliation_error_cents === 0`!
  //   HOW CLEAN IS THAT!! Let's verify the numbers!
  //   Hold: 518880.SH = 500,000c (5000 shares @ 1000 milli? wait: 500 shares @ 10000 milli = 500,000c),
  //   159205.SZ = 1,750,000c, 159330.SZ = 1,750,000c, 159649.SZ = 6,000 shares @ 10,000 milli = 6,000,000c, cash = 0.
  //   Total = 10,000,000c!
  const h = [
    { ts_code: '518880.SH', name: '黄金ETF', quantity: 500, sellable_quantity: 500, price_milli: 10_000, ref_price_milli: 10_000, ref_cost_milli: 10_000, market_value_cents: 500_000, latest_bar_date: ASOF, bar_quality: 'READY' },
    { ts_code: '159205.SZ', name: '159205', quantity: 17_500, sellable_quantity: 17_500, price_milli: 1000, ref_price_milli: 1000, ref_cost_milli: 1000, market_value_cents: 1_750_000, latest_bar_date: ASOF, bar_quality: 'READY' },
    { ts_code: '159330.SZ', name: '159330', quantity: 17_500, sellable_quantity: 17_500, price_milli: 1000, ref_price_milli: 1000, ref_cost_milli: 1000, market_value_cents: 1_750_000, latest_bar_date: ASOF, bar_quality: 'READY' },
    { ts_code: '159649.SZ', name: '国债ETF', quantity: 6000, sellable_quantity: 6000, price_milli: 10_000, ref_price_milli: 10_000, ref_cost_milli: 10_000, market_value_cents: 6_000_000, latest_bar_date: ASOF, bar_quality: 'READY' },
  ];
  const db = seedPortfolio(dir, marketPath, { cashCents: 0, holdings: h, peakNavCents: 10_000_000 });
  t.after(() => { db.close(); market.close(); });

  const policy = loadApprovedV3Policy({ accountId: ACCOUNT, asOf: ASOF });
  const out = runActionEngine({
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    asOf: ASOF,
    policy,
    holdings: h,
    cashCents: 0,
    wealthCents: 0,
    totalAssetsCents: 10_000_000,
    marketRegime: regime('STRUCTURAL', 'BALANCED', 0.5),
    regimeOrStyleChanged: true,
    candidates: {
      schema: 'ashare-etf-candidate-screen/1.0',
      candidates: [
        etfCand('159549.SZ', 'industry_theme', 1000, { score: 0.4 }),
        etfCand('159207.SZ', 'industry_theme', 1000, { score: 0.35 }),
        etfCand('518880.SH', 'gold', 10_000, { score: 0.3 }),
        etfCand('159205.SZ', 'broad_based', 1000, { score: 0.25 }),
        etfCand('159330.SZ', 'broad_based', 1000, { score: 0.2 }),
        etfCand('159649.SZ', 'bond', 10_000, { score: 0.1 }),
      ],
    },
    stockSwingScreen: { candidates: [] },
    sectorPioneerScreen: { candidates: [] },
  });

  const funding = out.actions.find(a => a.code === 'P3-BOND-RESERVOIR-FUNDING');
  assert.ok(funding, 'funding action should still be present for the executed 159549+159207 buys');
  const sellLeg = funding.legs[0];
  assert.equal(sellLeg.quantity, 1500, 'bond sell must shrink from 2000 to minimal 1500 shares when gold buy is skipped');
  assert.equal(out.align_summary.cash_reservoir.reconciliation_error_cents, 0);
  assert.ok(out.align_summary.cash_reservoir.ending_cash_cents < 110_000, 'excess cash above buffer + 1 lot must be eliminated');
});

test('Bug #3d: stale bond quote marks P3-BOND-RESERVOIR-FUNDING leg executable: false (fail-closed)', t => {
  const dir = mkdtempSync(join(scratch, 'b3d-'));
  const { marketPath, market } = makeMarketDb(dir);
  const holdings = [
    { ts_code: '159649.SZ', name: '国债ETF', quantity: 10_000, sellable_quantity: 10_000, price_milli: 10_000, ref_price_milli: 10_000, ref_cost_milli: 10_000, market_value_cents: 10_000_000, latest_bar_date: ASOF, bar_quality: 'READY' },
  ];
  const db = seedPortfolio(dir, marketPath, { cashCents: 0, holdings, peakNavCents: 10_000_000 });
  t.after(() => { db.close(); market.close(); });

  const policy = loadApprovedV3Policy({ accountId: ACCOUNT, asOf: ASOF });
  const out = runActionEngine({
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    asOf: ASOF,
    policy,
    holdings,
    cashCents: 0,
    wealthCents: 0,
    totalAssetsCents: 10_000_000,
    marketRegime: regime('OFFENSIVE', 'BALANCED', 0.6),
    candidates: {
      schema: 'ashare-etf-candidate-screen/1.0',
      candidates: [...chassisCandidates(), etfCand('159649.SZ', 'bond', 9000, { latestBarDate: PREV })],
    },
    stockSwingScreen: { candidates: [] },
    sectorPioneerScreen: { candidates: [] },
  });

  const funding = out.actions.find(a => a.code === 'P3-BOND-RESERVOIR-FUNDING');
  assert.ok(funding);
  assert.equal(funding.legs[0].executable, false, 'stale-quote funding sell must fail closed as executable: false');
  assert.equal(funding.legs[0].price_milli, 10_000, 'must fall back to holding reference price, not stale candidate close');
  assert.ok(out.blockers.some(b => b.includes('159649.SZ') && b.includes('按持仓参考价计价')));
  assert.equal(out.align_summary.cash_reservoir.reconciliation_error_cents, 0);
});

test('Bug #4 (Live Monitoring Separation): BROKER_UNVERIFIED preserves execution_check while surfacing monitoring_check, rightSideHintZh, and stop/MA20 alerts', async t => {
  const dir = mkdtempSync(join(scratch, 'b4-mon-'));
  const { marketPath, market } = makeMarketDb(dir);
  const holdings = [
    { ts_code: '600001.SH', name: '样本主板股', quantity: 2000, sellable_quantity: 2000, price_milli: 10_000, ref_price_milli: 10_000, ref_cost_milli: 10_000, market_value_cents: 2_000_000, latest_bar_date: ASOF, bar_quality: 'READY' },
  ];
  const db = seedPortfolio(dir, marketPath, {
    cashCents: 8_000_000,
    holdings,
    peakNavCents: 10_000_000,
  });
  seedVerifiedRiskAnchor(db, market, { asOf: ASOF, holdings, cashCents: 8_000_000 });
  t.after(() => { db.close(); market.close(); });

  // Seed MA20 = 10.0 for 600001.SH and anchors for thrust
  const insertStock = market.prepare('INSERT INTO daily (ts_code, trade_date, open, high, low, close, pre_close, pct_chg, vol, amount) VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (let d = 1; d <= 20; d++) {
    insertStock.run('600001.SH', `202611${String(d).padStart(2, '0')}`, 10, 10, 10, 10, 10, 0, 1000, 100_000);
  }
  const insertIdx = market.prepare('INSERT INTO index_daily (ts_code, trade_date, close, amount) VALUES (?,?,?,?)');
  for (let d = 1; d <= 20; d++) {
    const dt = `202611${String(d).padStart(2, '0')}`;
    insertIdx.run('000300.SH', dt, 3900, 50_000_000);
    insertIdx.run('000905.SH', dt, 5900, 40_000_000);
    insertIdx.run('399006.SZ', dt, 2200, 30_000_000);
  }

  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-30T10:00:00Z') });
  setAccountCompleteness(db, ACCOUNT, { as_of: ASOF, reported_events_through: ASOF, unreported_trade_risk: false }, { confirm: true, recordedBy: 'fixture' });

  const briefDir = join(dir, 'briefs');
  const actions = [
    {
      priority: 'P3',
      code: 'P3-SELL',
      kind: 'REDUCE',
      legs: [{ executable: true, side: 'SELL', ts_code: '600001.SH', name: '样本主板股', quantity: 1000, price_milli: 10_000, gross_cents: 1_000_000, fees_cents: 1_000, net_cents: 999_000, reason: 'P3_REGIME_ALIGN_CLEAR_NON_TARGET' }],
    },
    {
      priority: 'P3',
      code: 'P3-BUY-CHASE',
      kind: 'ADD',
      legs: [{ executable: true, side: 'BUY', ts_code: '510300.SH', name: '沪深300ETF', quantity: 1000, price_milli: 4000, gross_cents: 400_000, fees_cents: 500, net_cents: 400_500 }],
    },
    {
      priority: 'P3',
      code: 'P3-BUY-ZONE',
      kind: 'ADD',
      legs: [{ executable: true, side: 'BUY', ts_code: '159549.SZ', name: '159549', quantity: 1000, price_milli: 1000, gross_cents: 100_000, fees_cents: 5, net_cents: 100_005 }],
    },
  ];
  writeDailyBrief(join(briefDir, `${ASOF}.json`), {
    schema: DAILY_BRIEF_SCHEMA,
    report_id: 'b4-mon-brief',
    as_of_trade_date: ASOF,
    expected_next_trade_date: NEXT,
    account_id: ACCOUNT,
    account_status: 'REAL_ACCOUNT_VERIFIED',
    status: 'ACTIONABLE',
    actionable: true,
    generated_at: '2026-11-30T10:05:00Z',
    holdings,
    execution_plan: { count: actions.length, actions },
    v3_cockpit: {
      align_summary: {
        target_equity_cap_bps: 3500,
        post_action_risk_equity_bps: 1500,
        cash_reservoir: {
          starting_cash_cents: 8_000_000,
          sell_proceeds_net_cents: 999_000,
          buy_outflow_net_cents: 500_505,
          ending_cash_cents: 8_498_495,
          total_leg_fees_cents: 1505,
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

  // Note: 600001.SH dropped to 9.10 (breached -8% stop 9.20 & below MA20 10.0), while 510300.SH gapped +3% (SKIP_CHASE_ABOVE_2PCT).
  const quotes = new Map([
    ['000300.SH', quoteRow('000300.SH', { close: 3985, pre_close: 3900, pct_chg: 2.18, amount: 40_000_000 })],
    ['000905.SH', quoteRow('000905.SH', { close: 5900, pre_close: 5900, pct_chg: 0, amount: 12_000_000 })],
    ['399006.SZ', quoteRow('399006.SZ', { close: 2200, pre_close: 2200, pct_chg: 0, amount: 8_000_000 })],
    ['600001.SH', quoteRow('600001.SH', { close: 9.10, open: 9.10, pre_close: 10.0, pct_chg: -9.0 })],
    ['510300.SH', quoteRow('510300.SH', { close: 4.12, open: 4.12, pre_close: 4.0, pct_chg: 3.0 })],
    ['159549.SZ', quoteRow('159549.SZ', { close: 1.0, open: 1.0, pre_close: 1.0, pct_chg: 0 })],
  ]);

  const policy = loadApprovedV3Policy({ accountId: ACCOUNT, asOf: ASOF });
  const res = await buildIntradayMiddayCheck({
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    briefDir,
    nowMs: Date.parse('2026-12-01T03:45:00Z'),
    policy,
    fetchQuotes: async () => quotes,
  });

  assert.equal(res.execution_readiness.state, 'BROKER_UNVERIFIED');
  assert.ok(res.right_side_inflection_watch?.midday_hint_zh, 'rightSideHintZh must NOT be suppressed when BROKER_UNVERIFIED');
  const [sellAct, chaseAct, zoneAct] = res.planned_actions_check;
  assert.equal(sellAct.legs[0].execution_check, 'BROKER_UNVERIFIED');
  assert.equal(sellAct.legs[0].monitoring_check, 'SELL_CHECK_ORDER');
  assert.equal(chaseAct.legs[0].execution_check, 'BROKER_UNVERIFIED');
  assert.equal(chaseAct.legs[0].monitoring_check, 'SKIP_CHASE_ABOVE_2PCT');
  assert.equal(zoneAct.legs[0].execution_check, 'BROKER_UNVERIFIED');
  assert.equal(zoneAct.legs[0].monitoring_check, 'WITHIN_BUY_ZONE');

  const hStock = res.holdings_check.find(h => h.ts_code === '600001.SH');
  assert.equal(hStock.execution_blocked_by, 'BROKER_UNVERIFIED');
  assert.ok(hStock.intraday_flags.includes('STOP_BREACHED_INTRADAY_WATCH_CLOSE'));
  assert.ok(hStock.intraday_flags.includes('BELOW_MA20_WATCH_CLOSE'));
  assert.ok(res.afternoon_checklist_zh.some(line => line.includes('跌破 -8% 硬止损') && line.includes('BROKER_UNVERIFIED')));
  assert.ok(res.afternoon_checklist_zh.some(line => line.includes('低于 MA20') && line.includes('BROKER_UNVERIFIED')));
  assert.ok(res.afternoon_checklist_zh.some(line => line.includes('放弃追高') && line.includes('BROKER_UNVERIFIED')));
});

test('Bug #5 (A-02): retrospective completeness declaration keeps ACTIONABLE & blocks_execution=false, sets recorded_late=true and blocks VERIFIED nav_performance_eligible', t => {
  const dir = mkdtempSync(join(scratch, 'b5-'));
  const marketPath = join(dir, 'market.sqlite');
  const market = openAshareDb(marketPath);
  const b5Days = weekdays('20260701', 110).filter(d => d <= ASOF);
  const b5Prev = b5Days.at(-2);
  const b5AsOf = b5Days.at(-1);
  upsertRows(market, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], [
    ...b5Days.map((cal_date, i) => ({ cal_date, is_open: 1, pretrade_date: b5Days[i - 1] ?? null })),
    { cal_date: NEXT, is_open: 1, pretrade_date: b5AsOf },
  ]);
  upsertRows(market, 'market_fundamental_daily', ['trade_date', 'erp_pct_756', 'bp_pct_756'],
    b5Days.map(trade_date => ({ trade_date, erp_pct_756: 0.5, bp_pct_756: 0.5 })));
  upsertRows(market, 'stock_basic', ['ts_code', 'symbol', 'name', 'industry', 'list_date', 'list_status'], [
    { ts_code: '600001.SH', symbol: '600001', name: '样本股', industry: '行业', list_date: '20180101', list_status: 'L' },
  ]);
  upsertRows(market, 'daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'],
    b5Days.map(trade_date => ({ ts_code: '600001.SH', trade_date, open: 10, high: 10.1, low: 9.9, close: 10, pre_close: 10, pct_chg: 0, vol: 1e5, amount: 2e5 })));
  upsertRows(market, 'adj_factor', ['ts_code', 'trade_date', 'adj_factor'],
    b5Days.map(trade_date => ({ ts_code: '600001.SH', trade_date, adj_factor: 1 })));
  upsertRows(market, 'stk_limit', ['ts_code', 'trade_date', 'up_limit', 'down_limit'],
    b5Days.map(trade_date => ({ ts_code: '600001.SH', trade_date, up_limit: 11, down_limit: 9 })));
  upsertRows(market, 'daily_basic', ['ts_code', 'trade_date', 'turnover_rate', 'pe_ttm', 'pb', 'circ_mv', 'total_mv'],
    b5Days.map(trade_date => ({ ts_code: '600001.SH', trade_date, turnover_rate: 1.5, pe_ttm: 20, pb: 2, circ_mv: 1e6, total_mv: 1.2e6 })));
  upsertRows(market, 'sync_log', ['dataset', 'key', 'rows', 'status', 'message', 'synced_at'], [
    { dataset: 'suspend_d', key: b5Prev, rows: 0, status: 'ok', message: null, synced_at: `${b5Prev.slice(0, 4)}-${b5Prev.slice(4, 6)}-${b5Prev.slice(6, 8)}T15:00:00+08:00` },
    { dataset: 'suspend_d', key: b5AsOf, rows: 0, status: 'ok', message: null, synced_at: `${b5AsOf.slice(0, 4)}-${b5AsOf.slice(4, 6)}-${b5AsOf.slice(6, 8)}T15:00:00+08:00` },
  ]);
  upsertRows(market, 'index_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'],
    Object.keys(CORE_INDICES).flatMap(code =>
      b5Days.map(trade_date => ({ ts_code: code, trade_date, open: 3500, high: 3510, low: 3490, close: 3500, pre_close: 3500, pct_chg: 0, vol: 1e8, amount: 1e8 })),
    ));
  upsertRows(market, 'fund_basic', ['ts_code', 'name', 'fund_type', 'invest_type', 'benchmark', 'status', 'market'], [
    { ts_code: '159558.SZ', name: '半导体设备ETF', fund_type: '股票型', invest_type: '被动指数型', benchmark: '半导体', status: 'L', market: 'E' },
  ]);
  upsertRows(market, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'],
    b5Days.map(trade_date => ({ ts_code: '159558.SZ', trade_date, open: 1, high: 1, low: 1, close: 1, pre_close: 1, pct_chg: 0, vol: 1e6, amount: 1e6 })));
  upsertRows(market, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'],
    b5Days.map(trade_date => ({ ts_code: '159558.SZ', trade_date, adj_factor: 1 })));
  upsertRows(market, 'fund_share', ['ts_code', 'trade_date', 'fd_share', 'fund_type', 'market'],
    b5Days.map(trade_date => ({ ts_code: '159558.SZ', trade_date, fd_share: 1e8, fund_type: '股票型', market: 'E' })));
  upsertRows(market, 'fund_nav', ['ts_code', 'ann_date', 'nav_date', 'unit_nav', 'accum_nav', 'adj_nav'],
    b5Days.map(trade_date => ({ ts_code: '159558.SZ', ann_date: trade_date, nav_date: trade_date, unit_nav: 1, accum_nav: 1, adj_nav: 1 })));
  const reportFile = join(dir, 'market-report.json');
  writeFileSync(reportFile, JSON.stringify({
    report_id: `mkt-rep-${b5AsOf}`,
    schema: 'ashare-report-1.0.0',
    as_of_trade_date: b5AsOf,
    generated_at: `${b5AsOf.slice(0, 4)}-${b5AsOf.slice(4, 6)}-${b5AsOf.slice(6, 8)}T21:40:00+08:00`,
    status: 'READY',
    run_mode: 'live',
    market: { regime: 'defensive', regime_label: '防守', judgement: ['测试'], indices: [{ ts_code: '000300.SH', name: '沪深300', close: 3500, pct_chg: 0 }], breadth: { stocks: 5000, up: 1000, down: 3500, flat: 500, up_ratio: 0.2 } },
    sectors: { top: [{ industry: '行业', rank: 1 }], bottom: [], all: [] },
    watchlist: { count: 0, members: [], added: [], removed: [] },
    signals: { market_summary: [] },
  }));
  market.prepare('INSERT OR REPLACE INTO report(report_id, trade_date, status, generated_at, path, run_mode) VALUES (?,?,?,?,?,?)')
    .run(`mkt-rep-${b5AsOf}`, b5AsOf, 'READY', `${b5AsOf.slice(0, 4)}-${b5AsOf.slice(4, 6)}-${b5AsOf.slice(6, 8)}T21:40:00+08:00`, reportFile, 'live');

  const holdings = [
    { ts_code: '159558.SZ', name: '半导体设备ETF', quantity: 20_000, sellable_quantity: 20_000, price_milli: 1000, ref_price_milli: 1000, ref_cost_milli: 1000, market_value_cents: 2_000_000, latest_bar_date: b5AsOf, bar_quality: 'READY' },
  ];
  const db = seedPortfolio(dir, marketPath, {
    asOf: b5AsOf,
    cashCents: 8_000_000,
    holdings,
    peakNavCents: 10_000_000,
  });
  seedVerifiedRiskAnchor(db, market, { asOf: b5AsOf, holdings, cashCents: 8_000_000 });
  t.after(() => { db.close(); market.close(); });

  // Record completeness on 2026-12-01 (retrospectively after ASOF = 20261130 and after bundle generatedAt 2026-11-30T12:00:00Z)
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-01T02:00:00Z') });
  setAccountCompleteness(db, ACCOUNT, { as_of: ASOF, reported_events_through: ASOF, unreported_trade_risk: false }, { confirm: true, recordedBy: 'retrospective-user' });

  const status = evaluateAccountStatus(db, {
    snapshot_id: `snap-${ASOF}`,
    as_of: ASOF,
    is_current: true,
    positions: holdings,
    totals: { cash_cents: 8_000_000, securities_mv_cents: 2_000_000 },
  }, ACCOUNT, ASOF, { generatedAt: '2026-11-30T12:00:00Z' });

  assert.equal(status.recorded_late, true);
  assert.equal(status.declaration.recorded_late, true);
  assert.equal(status.declaration.blocks_execution, false);
  assert.ok(status.declaration.warnings.some(w => w.code === 'DECLARATION_RECORDED_LATE'));

  const bundle = buildInvestmentResearchBundle({
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    asOfTradeDate: ASOF,
    now: new Date('2026-11-30T12:00:00Z'),
  });
  assert.equal(bundle.account_verification.recorded_late, true);
  assert.equal(bundle.account_verification.dimensions.unreported_trade_risk.status, 'UNCONFIRMED_RISK');
  assert.notEqual(bundle.account_verification.dimensions.nav_performance_eligible.status, 'VERIFIED');
  assert.equal(bundle.account_verification.dimensions.nav_performance_eligible.status, 'UNCONFIRMED_RISK');

  // Direct buildDailyReport also stays ACTIONABLE with recorded_late: true
  const dailyReport = buildDailyReport({
    portfolioDb: db,
    marketDb: market,
    accountId: ACCOUNT,
    snapshotId: `snap-${ASOF}`,
    asOfTradeDate: ASOF,
  });
  assert.equal(dailyReport.status, 'ACTIONABLE');
  assert.equal(dailyReport.gate.satisfied, true);
  assert.equal(dailyReport.gate.declaration.recorded_late, true);
  assert.equal(dailyReport.gate.declaration.blocks_execution, false);
});

test('Bug #6: v35ShadowGate filters empty reason_code segments after + split', () => {
  const res = evaluateV35ShadowGate({
    side: 'SELL',
    sleeve: 'CHASSIS',
    reason_codes: ['P3_REGIME_ALIGN_TRIM_OVERWEIGHT+'],
    proposed_quantity: 1000,
    nondeferrable_quantity: 0,
    crash_override: false,
    l2_locked: false,
    p0_reduce_applied: false,
    technical_regime: 'WEAK_BEAR',
    histogram_condition_met: false,
    as_of_trade_date: '20261201',
    grace: null,
    previous_stop: null,
  });
  assert.equal(res.reason, 'REBOUND_NOT_CONFIRMED');
  assert.notEqual(res.reason, 'OUTSIDE_SCOPE');
});
