import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openAshareDb, openResearchDb, upsertRows } from '../build/ashare/db.js';
import { lastTradingDayOfMonth } from '../build/ashare/calendar.js';
import { S5_DOM_HRP_DEFENSIVE_CODES, S5_DOM_HRP_RISK_CODES } from '../build/ashare/etfDeclarations.js';
import { openPortfolioDb } from '../build/portfolio/db.js';
import { importSnapshot } from '../build/portfolio/account.js';
import { confirmRealAccount, initBaseline, recordEvent, validateLedger } from '../build/portfolio/ledger.js';
import { writeDailyBrief } from '../build/portfolio/dailyBrief.js';
import { evaluateBuyExecutionGuard } from '../build/portfolio/executionGuard.js';
import { buildIntradayMiddayCheck } from '../build/portfolio/middayCheck.js';
import {
  buildS5DomHrpReport,
  recordS5ShadowObservation,
  renderS5DomHrpMarkdown,
} from '../build/portfolio/s5DomHrpEngine.js';
import { recordS5AdmissionAction } from '../build/portfolio/s5Policy.js';
import { advanceS5Transition, startS5Transition } from '../build/portfolio/s5TransitionGlide.js';
import { weekdays } from './ashare-fixture.mjs';

function quoteRow(over) {
  const symbol = over.ts_code.split('.')[0];
  return {
    ts_code: over.ts_code,
    symbol,
    name: over.name ?? over.ts_code,
    trade_date: over.trade_date,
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
    turnover_rate: 1.0,
    pe_ttm: null,
    pb: null,
    volume_ratio: 1.0,
    circ_mv: null,
    total_mv: null,
    up_limit: null,
    down_limit: null,
  };
}

function shanghaiMs(ymd, hour, minute) {
  const y = Number(ymd.slice(0, 4));
  const m = Number(ymd.slice(4, 6)) - 1;
  const d = Number(ymd.slice(6, 8));
  return Date.UTC(y, m, d, hour, minute, 0) - 8 * 3600_000;
}

function buildCalendar(startYmd, count) {
  const days = weekdays(startYmd, count);
  const firstMonth = days[0].slice(0, 6);
  const lastMonth = days.at(-1).slice(0, 6);
  const d0 = new Date(Date.UTC(+firstMonth.slice(0, 4), +firstMonth.slice(4, 6) - 1, 1));
  const dEnd = new Date(Date.UTC(+lastMonth.slice(0, 4), +lastMonth.slice(4, 6), 0));
  const openSet = new Set(days);
  const calRows = [];
  let prevOpen = null;
  for (let cur = new Date(d0); cur <= dEnd; cur.setUTCDate(cur.getUTCDate() + 1)) {
    const ymd = cur.toISOString().slice(0, 10).replace(/-/g, '');
    const isOpen = openSet.has(ymd) ? 1 : 0;
    calRows.push({ cal_date: ymd, is_open: isOpen, pretrade_date: prevOpen });
    if (isOpen === 1) prevOpen = ymd;
  }
  return { days, calRows };
}

function actualFeeCents(fees) {
  return fees.actual_fee_estimate_cents
    ?? (fees.commission_cents + fees.transfer_fee_cents + fees.stamp_duty_cents);
}

function setupFixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ashare-s5-hardening-'));
  const prevEnv = {
    ASHARE_PRIMARY_STRATEGY: process.env.ASHARE_PRIMARY_STRATEGY,
    ASHARE_S5_ADMISSION_DB: process.env.ASHARE_S5_ADMISSION_DB,
    ASHARE_STRATEGY_ADMISSION_DB_PATH: process.env.ASHARE_STRATEGY_ADMISSION_DB_PATH,
    ASHARE_PORTFOLIO_DB_PATH: process.env.ASHARE_PORTFOLIO_DB_PATH,
    ASHARE_DB_PATH: process.env.ASHARE_DB_PATH,
  };
  t.after(() => {
    for (const [key, val] of Object.entries(prevEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const marketDbPath = join(dir, 'ashare.sqlite');
  const portfolioDbPath = join(dir, 'portfolio.sqlite');
  const researchDbPath = join(dir, 'research.sqlite');
  const admissionDir = join(dir, 'admission');
  mkdirSync(admissionDir, { recursive: true, mode: 0o700 });
  chmodSync(admissionDir, 0o700);
  const admissionDbPath = join(admissionDir, 'strategy-admission.sqlite');
  const briefDir = join(dir, 'daily-briefs');
  mkdirSync(briefDir, { recursive: true });

  process.env.ASHARE_DB_PATH = marketDbPath;
  process.env.ASHARE_PORTFOLIO_DB_PATH = portfolioDbPath;
  process.env.ASHARE_S5_ADMISSION_DB = admissionDbPath;
  delete process.env.ASHARE_STRATEGY_ADMISSION_DB_PATH;
  delete process.env.ASHARE_PRIMARY_STRATEGY;

  const marketDb = openAshareDb(marketDbPath);
  t.after(() => marketDb.close());
  const portfolioDb = openPortfolioDb(portfolioDbPath, { writable: true, marketPath: marketDbPath });
  t.after(() => portfolioDb.close());
  const researchDb = openResearchDb(researchDbPath, marketDbPath);
  t.after(() => researchDb.close());

  const { days, calRows } = buildCalendar('20260701', 105);
  upsertRows(marketDb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

  let prevDate = null;
  for (let i = 66; i < days.length - 10; i++) {
    if (lastTradingDayOfMonth(marketDb, days[i])?.last) {
      prevDate = days[i];
      break;
    }
  }
  assert.ok(prevDate, 'expected a month-end trading day');
  const prevIdx = days.indexOf(prevDate);
  const todayDate = days[prevIdx + 1];

  const extraCodes = options.extraCodes ?? ['516080.SH', '159558.SZ'];
  const allCodes = [...new Set([...S5_DOM_HRP_RISK_CODES, ...S5_DOM_HRP_DEFENSIVE_CODES, ...extraCodes])];
  const barRows = [];
  const adjRows = [];
  const navRows = [];
  const idxRows = [];
  const closeByDate = new Map();

  for (let idx = 0; idx < allCodes.length; idx++) {
    const code = allCodes[idx];
    let px = code === '511010.SH' || code === '511880.SH' ? 100.0 : 1.0 + idx * 0.12;
    for (let tIdx = 0; tIdx < days.length; tIdx++) {
      const d = days[tIdx];
      const ret = code === '511010.SH' || code === '511880.SH'
        ? 0.0001
        : Math.sin((tIdx + 1) * (idx + 2) * 0.27) * 0.011 + 0.0003;
      px = Number((px * (1 + ret)).toFixed(4));
      if (!closeByDate.has(d)) closeByDate.set(d, new Map());
      closeByDate.get(d).set(code, px);
      barRows.push({
        ts_code: code,
        trade_date: d,
        open: px,
        high: Number((px * 1.01).toFixed(4)),
        low: Number((px * 0.99).toFixed(4)),
        close: px,
        pre_close: px,
        change: 0,
        pct_chg: Number((ret * 100).toFixed(4)),
        vol: 50000,
        amount: 20000,
      });
      adjRows.push({ ts_code: code, trade_date: d, adj_factor: 1.0 });
      navRows.push({
        ts_code: code,
        ann_date: d,
        nav_date: d,
        unit_nav: px,
        accum_nav: px,
        adj_nav: px,
      });
    }
  }
  for (const d of days) {
    idxRows.push({ ts_code: '000300.SH', trade_date: d, open: 3900, high: 3920, low: 3880, close: 3900, pre_close: 3900, pct_chg: 0, vol: 100000, amount: 50000000 });
    idxRows.push({ ts_code: '000905.SH', trade_date: d, open: 5900, high: 5920, low: 5880, close: 5900, pre_close: 5900, pct_chg: 0, vol: 100000, amount: 40000000 });
    idxRows.push({ ts_code: '399006.SZ', trade_date: d, open: 2200, high: 2220, low: 2180, close: 2200, pre_close: 2200, pct_chg: 0, vol: 100000, amount: 30000000 });
  }
  upsertRows(marketDb, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'], barRows);
  upsertRows(marketDb, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], adjRows);
  upsertRows(marketDb, 'fund_nav', ['ts_code', 'ann_date', 'nav_date', 'unit_nav', 'accum_nav', 'adj_nav'], navRows);
  upsertRows(marketDb, 'index_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'], idxRows);

  const baselineDate = days[10];
  const baselineDash = `${baselineDate.slice(0, 4)}-${baselineDate.slice(4, 6)}-${baselineDate.slice(6, 8)}`;
  const closeOnPrev = closeByDate.get(prevDate);

  const positions = options.positions ?? [
    {
      ts_code: '516080.SH',
      name: '创新药ETF',
      quantity: 10_000,
      ref_price_milli: Math.round(closeOnPrev.get('516080.SH') * 1000),
      ref_cost_milli: Math.round(closeOnPrev.get('516080.SH') * 1000),
      market_value_cents: Math.round((10_000 * Math.round(closeOnPrev.get('516080.SH') * 1000)) / 10),
    },
  ];
  const secMv = positions.reduce((s, p) => s + p.market_value_cents, 0);
  const cashCents = options.cashCents ?? 10_000_000;
  const wealthCents = options.wealthCents ?? 0;

  importSnapshot(portfolioDb, {
    snapshot_id: 'snap-hardening',
    as_of: baselineDash,
    source: 'test_fixture',
    note: 's5 hardening fixture',
    warnings: [],
    is_current: true,
    positions,
    totals: {
      total_assets_cents: secMv + cashCents + wealthCents,
      securities_mv_cents: secMv,
      cash_cents: cashCents,
      wealth_cents: wealthCents,
      unrealized_pnl_cents: 0,
    },
  }, { confirmCurrent: true, confirmedBy: 'tester' });
  initBaseline(portfolioDb, 'real-main', { asOf: baselineDate, snapshotId: 'snap-hardening', cashCents });
  confirmRealAccount(portfolioDb, 'real-main', { confirm: true, note: 'test' });

  if (options.grantLive !== false) {
    recordS5AdmissionAction({
      action: 'GRANT',
      accountId: 'real-main',
      reason: 'hardening regression live grant',
      operator: 'tester',
      validFrom: '2026-01-01T00:00:00.000Z',
      validUntil: '2099-01-01T00:00:00.000Z',
      admissionDbPath,
    });
  }

  return {
    dir,
    marketDb,
    portfolioDb,
    researchDb,
    admissionDbPath,
    briefDir,
    days,
    prevIdx,
    prevDate,
    todayDate,
    closeByDate,
    closeOnPrev,
  };
}

function buildQuotes(report, todayDate, closeOnPrev, overrides = new Map()) {
  const quotes = new Map([
    ['000300.SH', quoteRow({ ts_code: '000300.SH', name: '沪深300', trade_date: todayDate, close: 3910, pre_close: 3900, pct_chg: 0.26, amount: 30000000 })],
    ['000905.SH', quoteRow({ ts_code: '000905.SH', name: '中证500', trade_date: todayDate, close: 5915, pre_close: 5900, pct_chg: 0.25, amount: 24000000 })],
    ['399006.SZ', quoteRow({ ts_code: '399006.SZ', name: '创业板指', trade_date: todayDate, close: 2210, pre_close: 2200, pct_chg: 0.45, amount: 18000000 })],
  ]);
  const codes = new Set([
    ...(report?.holdings ?? []).map(h => h.ts_code),
    ...(report?.legs ?? []).map(l => l.ts_code),
    '516080.SH',
  ]);
  for (const code of codes) {
    const ref = closeOnPrev.get(code) ?? 1.5;
    quotes.set(code, quoteRow({ ts_code: code, trade_date: todayDate, close: ref, pre_close: ref, pct_chg: 0 }));
  }
  for (const [k, v] of overrides) quotes.set(k, v);
  return quotes;
}

test('P0-1: T+1 ETF sell unsettled at T close does not broker-block T+1 open, and middayCheck clears stale cached settlement blocker', async t => {
  const { marketDb, portfolioDb, researchDb, admissionDbPath, briefDir, prevDate, todayDate, closeOnPrev } = setupFixture(t);

  // Record a T+1 ETF sell on prevDate (settles_on = todayDate)
  const pxMilli = Math.round(closeOnPrev.get('516080.SH') * 1000);
  const grossCents = Math.round((5_000 * pxMilli) / 10);
  recordEvent(portfolioDb, {
    event_id: 'sell-t1-prev',
    account_id: 'real-main',
    event_type: 'TRADE_SELL',
    occurred_on: prevDate,
    settled_on: todayDate,
    ts_code: '516080.SH',
    quantity: 5_000,
    price_milli: pxMilli,
    gross_cents: grossCents,
    fee_cents: 500,
    tax_cents: 0,
    source: 'synthetic',
  });

  // 1) EOD report on prevDate allows T+1 settlement settling on expected_next_trade_date (todayDate)
  const report = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: prevDate,
    admissionDbPath,
  });
  assert.equal(report.expected_next_trade_date, todayDate);
  assert.ok(report.account.unsettled_cash_cents > 0, 'sell proceeds still unsettled at T close');
  assert.equal(report.broker_blocked, false, 'T+1 settlement settling by next open must NOT broker-block');
  assert.equal(report.can_present_as_executable, true);
  assert.ok(
    report.warnings.some(w => w.includes('pending_settlement_settles_by_next_open')),
    `expected pending_settlement_settles_by_next_open warning, got ${JSON.stringify(report.warnings)}`,
  );

  // 2) Live midday check on todayDate (recomputed / fresh) allows execution
  const quotes = buildQuotes(report, todayDate, closeOnPrev);
  const liveRes = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    researchDb,
    accountId: 'real-main',
    briefDir,
    nowMs: shanghaiMs(todayDate, 10, 15),
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });
  assert.equal(liveRes.status, 'OK');
  assert.equal(liveRes.can_execute, true);
  assert.ok(liveRes.planned_legs_check.some(l => l.side === 'BUY' && l.verdict === 'WITHIN_BUY_ZONE'));

  // 3) Stale cached s5-<prevDate>.json carrying legacy account_settlement_pending blocker is cleared on T+1 open
  writeDailyBrief(join(briefDir, `s5-${prevDate}.json`), {
    ...report,
    broker_blocked: true,
    broker_blockers: [{ code: 'account_settlement_pending', detail: 'stale T-1 unsettled sell' }],
  });
  const cachedRes = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    researchDb,
    accountId: 'real-main',
    briefDir,
    nowMs: shanghaiMs(todayDate, 10, 15),
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });
  assert.equal(cachedRes.brief_source, 'cached');
  assert.equal(cachedRes.can_execute, true, 'settled T+1 funds at T+1 open must clear stale account_settlement_pending');
  assert.ok(cachedRes.warnings.includes('prior_settlement_cleared_at_open'));
  assert.ok(cachedRes.planned_legs_check.some(l => l.side === 'BUY' && l.verdict === 'WITHIN_BUY_ZONE'));
});

test('P0-2: same-day sell fill + missing s5 brief cache does not trigger futureEvents lockout in middayCheck', async t => {
  const { marketDb, portfolioDb, researchDb, admissionDbPath, briefDir, prevDate, todayDate, closeOnPrev } = setupFixture(t);

  // Baseline EOD report on prevDate (NOT written to briefDir -> forces cache-miss recompute)
  const priorReport = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: prevDate,
    admissionDbPath,
  });
  const sellLeg = priorReport.legs.find(l => l.action === 'EXIT_LEGACY' && l.ts_code === '516080.SH');
  assert.ok(sellLeg, 'expected legacy sell leg for 516080.SH');

  // Record same-day (todayDate) fill for the sell leg BEFORE middayCheck runs
  recordEvent(portfolioDb, {
    event_id: 'same-day-sell-fill-1',
    account_id: 'real-main',
    event_type: 'TRADE_SELL',
    occurred_on: todayDate,
    ts_code: sellLeg.ts_code,
    quantity: sellLeg.shares,
    price_milli: sellLeg.ref_price_milli,
    gross_cents: sellLeg.gross_cents,
    fee_cents: actualFeeCents(sellLeg.fees),
    tax_cents: 0,
    source: 'synthetic',
  });

  const quotes = buildQuotes(priorReport, todayDate, closeOnPrev);
  const res = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    researchDb,
    accountId: 'real-main',
    briefDir,
    nowMs: shanghaiMs(todayDate, 10, 30),
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });

  assert.equal(res.brief_source, 'recomputed');
  assert.equal(res.status, 'OK');
  assert.equal(res.can_execute, true, `same-day fill must not trigger futureEvents lockout: ${JSON.stringify(res.warnings)}`);
  assert.equal(res.warnings.some(w => w.includes('account_reconstruction_unavailable')), false);
  const checkedSell = res.planned_legs_check.find(l => l.ts_code === '516080.SH' && l.side === 'SELL');
  assert.equal(checkedSell?.verdict, 'ALREADY_EXECUTED');
  assert.ok(res.planned_legs_check.some(l => l.side === 'BUY' && l.verdict === 'WITHIN_BUY_ZONE'));
});

test('P0-3: WEALTH_REDEEM updates wealth_cents & settled_cash_cents dynamically in S5 report, glide anchor, and middayCheck with zero double-counting', async t => {
  const { marketDb, portfolioDb, researchDb, admissionDbPath, briefDir, days, prevIdx, prevDate, todayDate, closeOnPrev } = setupFixture(t, {
    cashCents: 500_000,
    wealthCents: 3_000_000,
  });

  const beforeReport = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: prevDate,
    admissionDbPath,
  });
  assert.equal(beforeReport.account.wealth_cents, 3_000_000);
  assert.equal(beforeReport.account.settled_cash_cents, 500_000);
  const expectedTotalAssets = beforeReport.account.total_assets_cents;

  // Start glide anchored on prevDate, then redeem ¥20,000 wealth on prevDate (and also test post-anchor redeem)
  const d1 = days[prevIdx - 1];
  const d2 = days[prevIdx + 2];
  const d3 = days[prevIdx + 5];
  startS5Transition(researchDb, {
    accountId: 'real-main',
    tranches: 3,
    dates: [d1, d2, d3],
    legacyPositions: [{ ts_code: '516080.SH', market_value_cents: beforeReport.account.securities_mv_cents }],
    note: 'p0-3 wealth redeem glide test',
  });

  // Redeem ¥20,000 on prevDate (after anchor d1!)
  recordEvent(portfolioDb, {
    event_id: 'wealth-redeem-p03',
    account_id: 'real-main',
    event_type: 'WEALTH_REDEEM',
    occurred_on: prevDate,
    cash_delta_cents: 2_000_000,
    source: 'synthetic',
    note: '赎回天天宝 20000 元',
  });

  const validation = validateLedger(portfolioDb, 'real-main');
  assert.equal(validation.ok, true, `ledger must have zero violations: ${JSON.stringify(validation.violations)}`);

  const afterReport = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: prevDate,
    admissionDbPath,
  });
  assert.equal(afterReport.account.wealth_cents, 1_000_000, 'wealth_cents must drop from 30k to 10k');
  assert.equal(afterReport.account.settled_cash_cents, 2_500_000, 'settled_cash_cents must rise from 5k to 25k');
  assert.equal(afterReport.account.total_assets_cents, expectedTotalAssets, 'cash + wealth must be strictly conserved (zero double-counting)');
  // Base weights at anchor d1 must sum to ~1.0 (using d1's pre-redemption wealth_cents + d1's cash)
  const anchorCashWeight = afterReport.transition_glide.base_weights['CASH_EQUIVALENT'];
  const anchorRiskSum = S5_DOM_HRP_RISK_CODES.reduce((s, c) => s + (afterReport.transition_glide.base_weights[c] ?? 0), 0);
  assert.ok(anchorCashWeight > 0 && anchorCashWeight < 1, `anchor CASH_EQUIVALENT weight must be sane, got ${anchorCashWeight}`);
  assert.ok(anchorCashWeight + anchorRiskSum <= 1.0001);

  // Cache report and run middayCheck on todayDate: hash matches, no stale invalidation, dynamic live_wealth_cents
  writeDailyBrief(join(briefDir, `s5-${prevDate}.json`), afterReport);
  const quotes = buildQuotes(afterReport, todayDate, closeOnPrev);
  const middayRes = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    researchDb,
    accountId: 'real-main',
    briefDir,
    nowMs: shanghaiMs(todayDate, 10, 30),
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });
  assert.equal(middayRes.brief_source, 'cached');
  assert.equal(middayRes.brief_stale_invalidated, false);
  assert.equal(middayRes.live_account.live_wealth_cents, 1_000_000);
  assert.equal(middayRes.live_account.live_cash_cents, 2_500_000);
});

test('P0-5 & P1-1: frozen anchor w*, exact target weight sum === 1.0, overdue warning, and pending-advance resilience with premium-blocked ETF', async t => {
  const { marketDb, portfolioDb, researchDb, admissionDbPath, days, prevIdx, closeByDate } = setupFixture(t, {
    extraCodes: ['159558.SZ', '516080.SH'],
    cashCents: 15_000_000,
    positions: [
      {
        ts_code: '159558.SZ',
        name: '半导体设备ETF',
        quantity: 20_000,
        ref_price_milli: 1500,
        ref_cost_milli: 1500,
        market_value_cents: 3_000_000,
      },
      {
        ts_code: '516080.SH',
        name: '创新药ETF',
        quantity: 10_000,
        ref_price_milli: 1200,
        ref_cost_milli: 1200,
        market_value_cents: 1_200_000,
      },
    ],
  });

  const d1 = days[prevIdx];
  const d1Plus1 = days[prevIdx + 1];
  const d2 = days[prevIdx + 3];
  const d3 = days[prevIdx + 6];

  startS5Transition(researchDb, {
    accountId: 'real-main',
    tranches: 3,
    dates: [d1, d2, d3],
    legacyPositions: [
      { ts_code: '159558.SZ', market_value_cents: 3_000_000 },
      { ts_code: '516080.SH', market_value_cents: 1_200_000 },
    ],
    note: 'p0-5 frozen anchor & exact sum test',
  });

  const rD1 = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: d1,
    admissionDbPath,
  });

  // 1) Exact target weight sum: sum(risk + deferred_legacy + defensive) === 1.0
  const deferredSumD1 = rD1.holdings
    .filter(h => !h.is_unmanaged && h.is_deferred_legacy)
    .reduce((s, h) => s + (h.current_weight ?? 0), 0);
  assert.ok(deferredSumD1 > 0, 'expected nonzero deferred legacy weight in tranche 1');
  const riskTargetSumD1 = S5_DOM_HRP_RISK_CODES.reduce((s, c) => s + (rD1.transition_glide.tranche_target_weights[c] ?? 0), 0);
  const defTargetD1 = rD1.transition_glide.tranche_target_weights['CASH_EQUIVALENT'] ?? 0;
  assert.ok(
    Math.abs((riskTargetSumD1 + deferredSumD1 + defTargetD1) - 1.0) < 1e-9,
    `expected risk(${riskTargetSumD1}) + deferred(${deferredSumD1}) + def(${defTargetD1}) === 1.0`,
  );

  // 2) Perturb d1+1 close sharply on 518880.SH so d1+1 HRP target_weights shift noticeably
  const origGoldD1Plus1 = closeByDate.get(d1Plus1).get('518880.SH');
  const shockedGold = Number((origGoldD1Plus1 * 1.12).toFixed(4));
  marketDb.prepare('UPDATE fund_daily SET close = ?, high = ?, open = ? WHERE ts_code = ? AND trade_date = ?')
    .run(shockedGold, shockedGold, shockedGold, '518880.SH', d1Plus1);
  marketDb.prepare('UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?')
    .run(shockedGold, shockedGold, shockedGold, '518880.SH', d1Plus1);

  const rD1Plus1 = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: d1Plus1,
    admissionDbPath,
  });
  assert.ok(
    Math.abs((rD1Plus1.allocation.target_weights['518880.SH'] ?? 0) - (rD1.allocation.target_weights['518880.SH'] ?? 0)) > 1e-4,
    'unanchored daily HRP target on d1+1 should have shifted after shock',
  );
  for (const c of S5_DOM_HRP_RISK_CODES) {
    assert.ok(
      Math.abs(rD1Plus1.transition_glide.tranche_target_weights[c] - rD1.transition_glide.tranche_target_weights[c]) < 1e-9,
      `tranche_target_weights[${c}] must stay frozen at anchorDate ${d1} across d1+1`,
    );
  }

  // 3) Permanently premium-block 159985.SZ on d2, execute all actionable tranche-1 legs on d1+1,
  //    then evaluate on d2 WITHOUT calling advance -> must be TRANCHE_EXECUTED_PENDING_ADVANCE + GLIDE_TRANCHE_OVERDUE!
  const d2SoybeanClose = marketDb.prepare('SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date = ?')
    .get('159985.SZ', d2).close;
  const blockedSoyNav = Number((d2SoybeanClose / 1.05).toFixed(4)); // +5% premium
  marketDb.prepare('UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?')
    .run(blockedSoyNav, blockedSoyNav, blockedSoyNav, '159985.SZ', d2);

  // Also restore 518880.SH price on d1+1 so fills match d1+1 closes cleanly
  let fillSeq = 0;
  for (const leg of rD1Plus1.legs) {
    if (leg.side === 'BUY' && leg.ts_code === '159985.SZ') continue; // intentionally unexecuted (blocked on d2)
    const fee = actualFeeCents(leg.fees);
    recordEvent(portfolioDb, {
      event_id: `p05-fill-${fillSeq++}`,
      account_id: 'real-main',
      event_type: leg.side === 'BUY' ? 'TRADE_BUY' : 'TRADE_SELL',
      occurred_on: d1Plus1,
      ts_code: leg.ts_code,
      quantity: leg.shares,
      price_milli: leg.ref_price_milli,
      gross_cents: leg.gross_cents,
      fee_cents: fee,
      tax_cents: 0,
      source: 'synthetic',
    });
  }

  // Align d2 prices to d1+1 closes so already-filled legs don't generate drift legs on d2
  for (const code of [...S5_DOM_HRP_RISK_CODES, '516080.SH', '159558.SZ']) {
    const px = marketDb.prepare('SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date = ?').get(code, d1Plus1).close;
    marketDb.prepare('UPDATE fund_daily SET close = ?, open = ?, high = ?, low = ? WHERE ts_code = ? AND trade_date = ?')
      .run(px, px, px, px, code, d2);
    if (code !== '159985.SZ') {
      marketDb.prepare('UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?')
        .run(px, px, px, code, d2);
    } else {
      const nav5 = Number((px / 1.05).toFixed(4));
      marketDb.prepare('UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?')
        .run(nav5, nav5, nav5, '159985.SZ', d2);
    }
  }

  const rD2Overdue = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: d2,
    admissionDbPath,
  });
  assert.equal(rD2Overdue.transition_glide.tranche_index, 1);
  assert.equal(rD2Overdue.transition_glide.is_tranche_overdue, true);
  assert.equal(rD2Overdue.transition_glide.next_tranche_date, d2);
  assert.ok(
    rD2Overdue.blocked_buys.some(b => b.ts_code === '159985.SZ' && b.reason === 'ETF_PREMIUM_ABOVE_LIMIT'),
    '159985.SZ should remain premium-blocked (> 400bps)',
  );
  assert.equal(rD2Overdue.legs.length, 0, `expected zero actionable legs left, got ${JSON.stringify(rD2Overdue.legs.map(l => `${l.ts_code}:${l.gross_cents}`))}`);
  assert.equal(
    rD2Overdue.transition_glide.tranche_status,
    'TRANCHE_EXECUTED_PENDING_ADVANCE',
    'permanently premium-blocked 159985.SZ must NOT prevent TRANCHE_EXECUTED_PENDING_ADVANCE',
  );
  assert.ok(
    rD2Overdue.warnings.some(w => w.startsWith('GLIDE_TRANCHE_OVERDUE:') && w.includes(`第 1/3 批`) && w.includes(d2)),
    `expected GLIDE_TRANCHE_OVERDUE warning, got ${JSON.stringify(rD2Overdue.warnings)}`,
  );
});

test('P1-2: executionGuard fails closed on missing NAV when requested; S5 middayCheck enforces missing NAV, EOD hysteresis lock, and implied intraday premium under NAV lag', async t => {
  // 1) Direct unit check on evaluateBuyExecutionGuard
  const missingClosed = evaluateBuyExecutionGuard({
    livePriceCny: 1.5,
    refPriceCny: 1.5,
    isEtf: true,
    nav: null,
    failClosedOnMissingNav: true,
  });
  assert.equal(missingClosed.status, 'BLOCKED_ETF_PREMIUM_OR_STALE_NAV');
  assert.equal(missingClosed.premium_blocked, true);
  assert.equal(missingClosed.block_reason, 'ETF_NAV_MISSING');

  // 2) Full S5 middayCheck scenario
  const { marketDb, portfolioDb, researchDb, admissionDbPath, briefDir, days, prevIdx, prevDate, todayDate, closeOnPrev } = setupFixture(t);
  const report = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: prevDate,
    admissionDbPath,
  });
  const buyLegs = report.legs.filter(l => l.side === 'BUY');
  assert.ok(buyLegs.length >= 4, `expected >= 4 BUY legs, got ${buyLegs.length}`);

  const missingNavLeg = buyLegs[0];
  const hysteresisLeg = buyLegs[1];
  const lagRallyOkLeg = buyLegs[2];
  const lagSpikeBadLeg = buyLegs[3];

  // (a) Missing fund_nav -> fail closed (ETF_NAV_MISSING)
  marketDb.prepare('DELETE FROM fund_nav WHERE ts_code = ?').run(missingNavLeg.ts_code);

  // (b) 2-day NAV lag on lagRallyOkLeg & lagSpikeBadLeg (latest nav_date = days[prevIdx - 1] < prevDate)
  const lagDate = days[prevIdx - 1];
  const lagCloseOk = marketDb.prepare('SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date = ?')
    .get(lagRallyOkLeg.ts_code, lagDate).close;
  // On lagDate: unit_nav === close (0% same-date premium); on prevDate: +3.0% close; today: +1.5% intraday rally -> raw live/staleNav = +4.55% > 4.0%, implied = +1.5% <= 4.0%!
  const prevCloseOk = Number((lagCloseOk * 1.03).toFixed(4));
  const liveCloseOk = Number((prevCloseOk * 1.015).toFixed(4));
  marketDb.prepare('DELETE FROM fund_nav WHERE ts_code = ? AND nav_date > ?').run(lagRallyOkLeg.ts_code, lagDate);
  marketDb.prepare('UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?')
    .run(lagCloseOk, lagCloseOk, lagCloseOk, lagRallyOkLeg.ts_code, lagDate);
  marketDb.prepare('UPDATE fund_daily SET close = ? WHERE ts_code = ? AND trade_date = ?')
    .run(prevCloseOk, lagRallyOkLeg.ts_code, prevDate);

  // For lagSpikeBadLeg: 0% same-date premium on lagDate, +4.5% intraday spike above priorClose -> MUST be blocked (> +4.0%)!
  const lagCloseBad = marketDb.prepare('SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date = ?')
    .get(lagSpikeBadLeg.ts_code, lagDate).close;
  const prevCloseBad = lagSpikeBadLeg.ref_price_cny;
  const liveCloseBad = Number((prevCloseBad * 1.045).toFixed(4));
  marketDb.prepare('DELETE FROM fund_nav WHERE ts_code = ? AND nav_date > ?').run(lagSpikeBadLeg.ts_code, lagDate);
  marketDb.prepare('UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?')
    .run(lagCloseBad, lagCloseBad, lagCloseBad, lagSpikeBadLeg.ts_code, lagDate);

  // Write cached brief carrying EOD hysteresis lock for hysteresisLeg and same-date 0 bps nav_check for lag legs
  const patchedReport = {
    ...report,
    blocked_buys: [
      ...report.blocked_buys,
      {
        ts_code: hysteresisLeg.ts_code,
        reason: 'ETF_PREMIUM_HYSTERESIS_LOCKED',
        nav_check: {
          unit_nav: hysteresisLeg.ref_price_cny,
          nav_date: prevDate,
          lag_trade_days: 0,
          nav_stale: false,
          premium_bps: 40,
          premium_pct: 0.4,
          buy_blocked: false,
          block_reason: null,
        },
      },
    ],
    legs: report.legs.map(l => {
      if (l.ts_code === lagRallyOkLeg.ts_code) {
        return {
          ...l,
          ref_price_cny: prevCloseOk,
          nav_check: {
            unit_nav: lagCloseOk,
            nav_date: lagDate,
            lag_trade_days: 1,
            nav_stale: false,
            premium_bps: 0,
            premium_pct: 0,
            buy_blocked: false,
            block_reason: null,
            premium_basis: 'same_nav_date_close',
            close_used_date: lagDate,
          },
        };
      }
      if (l.ts_code === lagSpikeBadLeg.ts_code) {
        return {
          ...l,
          nav_check: {
            unit_nav: lagCloseBad,
            nav_date: lagDate,
            lag_trade_days: 1,
            nav_stale: false,
            premium_bps: 0,
            premium_pct: 0,
            buy_blocked: false,
            block_reason: null,
            premium_basis: 'same_nav_date_close',
            close_used_date: lagDate,
          },
        };
      }
      return l;
    }),
  };
  writeDailyBrief(join(briefDir, `s5-${prevDate}.json`), patchedReport);

  const overrides = new Map([
    [missingNavLeg.ts_code, quoteRow({ ts_code: missingNavLeg.ts_code, trade_date: todayDate, close: missingNavLeg.ref_price_cny, pre_close: missingNavLeg.ref_price_cny, pct_chg: 0 })],
    [hysteresisLeg.ts_code, quoteRow({ ts_code: hysteresisLeg.ts_code, trade_date: todayDate, close: hysteresisLeg.ref_price_cny, pre_close: hysteresisLeg.ref_price_cny, pct_chg: 0 })],
    [lagRallyOkLeg.ts_code, quoteRow({ ts_code: lagRallyOkLeg.ts_code, trade_date: todayDate, close: liveCloseOk, pre_close: prevCloseOk, pct_chg: 1.5 })],
    [lagSpikeBadLeg.ts_code, quoteRow({ ts_code: lagSpikeBadLeg.ts_code, trade_date: todayDate, close: liveCloseBad, pre_close: prevCloseBad, pct_chg: 4.5 })],
  ]);
  const quotes = buildQuotes(patchedReport, todayDate, closeOnPrev, overrides);

  const res = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    researchDb,
    accountId: 'real-main',
    briefDir,
    nowMs: shanghaiMs(todayDate, 10, 30),
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });

  const checkMissing = res.planned_legs_check.find(l => l.ts_code === missingNavLeg.ts_code);
  assert.equal(checkMissing?.verdict, 'BLOCKED_ETF_PREMIUM_OR_STALE_NAV', 'missing NAV must fail closed in S5');
  assert.equal(checkMissing?.premium_blocked, true);
  assert.equal(checkMissing?.nav_block_reason, 'ETF_NAV_MISSING');

  const checkHyst = res.planned_legs_check.find(l => l.ts_code === hysteresisLeg.ts_code);
  assert.equal(checkHyst?.verdict, 'BLOCKED_ETF_PREMIUM_OR_STALE_NAV', 'EOD hysteresis lock must stay blocked intraday');
  assert.equal(checkHyst?.premium_blocked, true);

  const checkLagOk = res.planned_legs_check.find(l => l.ts_code === lagRallyOkLeg.ts_code);
  assert.equal(checkLagOk?.premium_blocked, false, 'normal +1.5% intraday move on 0%-premium lagged ETF must NOT be falsely blocked');
  assert.equal(checkLagOk?.verdict, 'CAUTION_NEAR_2PCT');
  assert.ok(Math.abs((checkLagOk?.live_premium_pct ?? 99) - 1.5) < 0.05);

  const checkLagBad = res.planned_legs_check.find(l => l.ts_code === lagSpikeBadLeg.ts_code);
  assert.equal(checkLagBad?.premium_blocked, true, '+4.5% genuine intraday spike must STILL be blocked (> +4.0%)');
  assert.equal(checkLagBad?.verdict, 'BLOCKED_ETF_PREMIUM_OR_STALE_NAV');
});

test('P1-3: 1-day NAV lag repeating d4 <= +1.5% NAV on d5 does not double-count to unlock hysteresis prematurely', t => {
  const { marketDb, portfolioDb, researchDb, admissionDbPath, days, prevIdx, prevDate } = setupFixture(t);

  // Trailing 5 sessions ending on prevDate (d5): [d1, d2, d3, d4, d5]
  const d2 = days[prevIdx - 3];
  const d3 = days[prevIdx - 2];
  const d4 = days[prevIdx - 1];
  const d5 = prevDate;
  const targetCode = '518880.SH';

  const closeAt = d => marketDb.prepare('SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date = ?').get(targetCode, d).close;
  // d2: +450 bps breach (> 400 bps); d3: +180 bps (> 150 bps unlock); d4: +40 bps (<= 150 bps); d5: NO NAV row (1-day lag repeats d4!)
  marketDb.prepare('UPDATE fund_nav SET unit_nav = ? WHERE ts_code = ? AND nav_date = ?')
    .run(Number((closeAt(d2) / 1.045).toFixed(4)), targetCode, d2);
  marketDb.prepare('UPDATE fund_nav SET unit_nav = ? WHERE ts_code = ? AND nav_date = ?')
    .run(Number((closeAt(d3) / 1.018).toFixed(4)), targetCode, d3);
  marketDb.prepare('UPDATE fund_nav SET unit_nav = ? WHERE ts_code = ? AND nav_date = ?')
    .run(Number((closeAt(d4) / 1.004).toFixed(4)), targetCode, d4);
  marketDb.prepare('DELETE FROM fund_nav WHERE ts_code = ? AND nav_date = ?')
    .run(targetCode, d5);

  const lockedReport = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: d5,
    admissionDbPath,
  });
  assert.ok(
    lockedReport.blocked_buys.some(b => b.ts_code === targetCode && b.reason === 'ETF_PREMIUM_HYSTERESIS_LOCKED'),
    'single d4 NAV repeated on d5 under 1-day lag MUST NOT double-count to unlock hysteresis',
  );

  // Now publish genuine distinct d5 NAV at +120 bps -> 2 distinct nav_dates (d4, d5) <= +150 bps -> UNLOCKS!
  const d5Nav = Number((closeAt(d5) / 1.012).toFixed(4));
  upsertRows(marketDb, 'fund_nav', ['ts_code', 'ann_date', 'nav_date', 'unit_nav', 'accum_nav', 'adj_nav'], [{
    ts_code: targetCode,
    ann_date: d5,
    nav_date: d5,
    unit_nav: d5Nav,
    accum_nav: d5Nav,
    adj_nav: d5Nav,
  }]);
  const unlockedReport = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: d5,
    admissionDbPath,
  });
  assert.equal(
    unlockedReport.blocked_buys.some(b => b.ts_code === targetCode),
    false,
    '2 distinct nav_dates (d4, d5) <= +150 bps must unlock hysteresis',
  );
});

test('P1-4 & P2-5: execution cash buffer accounts for sell/buy slippage and +2% buy-chase limit headroom; markdown separates settled cash and buying power', t => {
  // First measure the largest BUY leg with abundant cash so we can set exact tight immediate cash!
  const probe = setupFixture(t, {
    cashCents: 10_000_000,
    wealthCents: 5_000_000,
  });
  const probeReport = buildS5DomHrpReport({
    portfolioDb: probe.portfolioDb,
    ashareDb: probe.marketDb,
    researchDb: probe.researchDb,
    accountId: 'real-main',
    asOf: probe.prevDate,
    admissionDbPath: probe.admissionDbPath,
  });
  const firstBuy = probeReport.legs.find(l => l.side === 'BUY');
  const firstSell = probeReport.legs.find(l => l.side === 'SELL');
  assert.ok(firstBuy, 'expected at least one BUY leg');
  assert.ok(firstSell, 'expected at least one SELL leg');

  // Verify SELL net_cash_delta_cents deducts BOTH actual fee AND slippage_estimate_cents
  const sellExpectedNet = firstSell.gross_cents - actualFeeCents(firstSell.fees) - (firstSell.fees.slippage_estimate_cents ?? 0);
  assert.equal(firstSell.net_cash_delta_cents, sellExpectedNet, 'SELL net_cash_delta_cents must deduct fee + slippage');
  // Verify BUY net_cash_delta_cents includes BOTH actual fee AND slippage_estimate_cents
  const buyExpectedOut = firstBuy.gross_cents + actualFeeCents(firstBuy.fees) + (firstBuy.fees.slippage_estimate_cents ?? 0);
  assert.equal(firstBuy.net_cash_delta_cents, -buyExpectedOut, 'BUY net_cash_delta_cents must include fee + slippage');

  // Now create a fixture where immediate cash covers `gross + fee + slippage` of the largest BUY leg,
  // but is LESS than `Math.ceil(gross * 1.02) + fee` (so +1.5%..+2.0% open gap would bounce if marked CASH_READY!)
  const tightImmediateCash = buyExpectedOut + 100; // ¥1 above gross+fee+slippage, well below +2% headroom
  const tightWealth = 15_000_000 - tightImmediateCash;
  const tight = setupFixture(t, {
    cashCents: tightImmediateCash,
    wealthCents: tightWealth,
  });
  const tightReport = buildS5DomHrpReport({
    portfolioDb: tight.portfolioDb,
    ashareDb: tight.marketDb,
    researchDb: tight.researchDb,
    accountId: 'real-main',
    asOf: tight.prevDate,
    admissionDbPath: tight.admissionDbPath,
  });
  const tightFirstBuy = tightReport.legs.find(l => l.side === 'BUY' && l.ts_code === firstBuy.ts_code);
  assert.ok(tightFirstBuy, 'expected same first BUY leg');
  const requiredAtLimit = Math.ceil(tightFirstBuy.gross_cents * 1.02) + actualFeeCents(tightFirstBuy.fees);
  assert.ok(tightImmediateCash >= tightFirstBuy.gross_cents + actualFeeCents(tightFirstBuy.fees));
  assert.ok(tightImmediateCash < requiredAtLimit);
  assert.equal(
    tightFirstBuy.funding_status,
    'FUNDING_DEPENDENT_ON_REDEMPTION',
    'BUY leg lacking +2% limit headroom in immediate cash must NOT be tagged CASH_READY',
  );

  // P2-5: Markdown accurately distinguishes settled_cash_cents and buying_power_cents (incl. unsettled)
  const md = renderS5DomHrpMarkdown(tightReport);
  assert.ok(md.includes('已交收现金:'), 'markdown must show settled cash explicitly');
  assert.ok(md.includes('可用购买力（含未交收）:'), 'markdown must label buying_power_cents accurately');
});

test('R2 P0-2: repeated buildS5DomHrpReport -> recordS5ShadowObservation on same date produces identical report_sha256 despite prospective_oos_days incrementing 0 -> 1', t => {
  const { marketDb, portfolioDb, researchDb, admissionDbPath, prevDate } = setupFixture(t);

  const report1 = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: prevDate,
    admissionDbPath,
  });
  assert.equal(report1.status, 'OK');
  assert.equal(report1.strategy.prospective_oos_days, 0);

  const obs1 = recordS5ShadowObservation(researchDb, report1);
  assert.equal(obs1.inserted, true);
  assert.equal(obs1.duplicate, false);
  assert.equal(obs1.conflict, false);
  assert.equal(obs1.superseded, false);

  // Rebuild on the exact same trade date with zero data/ledger changes; prospective_oos_days increments to 1
  const report2 = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: prevDate,
    admissionDbPath,
  });
  assert.equal(report2.status, 'OK');
  assert.equal(report2.strategy.prospective_oos_days, 1);

  // Recording again WITHOUT allowSupersede must hash identically and return duplicate: true, conflict: false
  const obs2 = recordS5ShadowObservation(researchDb, report2);
  assert.equal(obs2.report_sha256, obs1.report_sha256);
  assert.equal(obs2.observation_id, obs1.observation_id);
  assert.equal(obs2.inserted, false);
  assert.equal(obs2.duplicate, true);
  assert.equal(obs2.conflict, false);
  assert.equal(obs2.superseded, false);

  const revCount = researchDb.prepare('SELECT COUNT(*) AS n FROM s5_shadow_observation_revisions').get().n;
  assert.equal(revCount, 0, 'idempotent re-run must not pollute s5_shadow_observation_revisions');
});

test('R2 P1-2: BUY lot sizing respects +2% limit-price cash budget so zero-sell account never emits FUNDING_DEPENDENT_ON_SELLS', t => {
  const buyingPowerCents = 6_900_000; // ¥69,000
  const { marketDb, portfolioDb, researchDb, admissionDbPath, prevDate } = setupFixture(t, {
    positions: [],
    cashCents: buyingPowerCents,
    wealthCents: 0,
  });

  const report = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: prevDate,
    admissionDbPath,
  });
  assert.equal(report.status, 'OK');
  assert.equal(report.account.buying_power_cents, buyingPowerCents);
  assert.equal(report.account.wealth_cents, 0);

  const sellLegs = report.legs.filter(l => l.side === 'SELL');
  const buyLegs = report.legs.filter(l => l.side === 'BUY');
  assert.equal(sellLegs.length, 0, 'expected zero sell legs');
  assert.ok(buyLegs.length > 0, 'expected nonzero buy legs for initial entry');

  const badFundingLegs = buyLegs.filter(l => l.funding_status === 'FUNDING_DEPENDENT_ON_SELLS');
  assert.equal(
    badFundingLegs.length,
    0,
    `zero-sell account must never emit FUNDING_DEPENDENT_ON_SELLS: ${JSON.stringify(badFundingLegs.map(l => l.ts_code))}`,
  );
  assert.ok(
    buyLegs.every(l => l.funding_status === 'CASH_READY'),
    `all buy legs with wealth=0 and zero sells must be CASH_READY, got ${JSON.stringify(buyLegs.map(l => `${l.ts_code}:${l.funding_status}`))}`,
  );

  const totalLimitCostCents = buyLegs.reduce(
    (sum, leg) =>
      sum + Math.ceil(leg.gross_cents * (1 + (leg.buy_chase_guard_bps ?? 0) / 10000)) + actualFeeCents(leg.fees),
    0,
  );
  assert.ok(
    totalLimitCostCents <= buyingPowerCents,
    `sum of +2% limit-price buy costs + fees (${totalLimitCostCents}) must be <= buyingPower (${buyingPowerCents})`,
  );
});

test('R2 P1-3: middayCheck invalidates cached broker_blocked=false brief and blocks execution on same-day wealth_negative violation', async t => {
  const { marketDb, portfolioDb, researchDb, admissionDbPath, briefDir, prevDate, todayDate, closeOnPrev } = setupFixture(t, {
    cashCents: 1_000_000,
    wealthCents: 2_000_000,
  });

  const priorReport = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: prevDate,
    admissionDbPath,
  });
  assert.equal(priorReport.status, 'OK');
  assert.equal(priorReport.broker_blocked, false);
  writeDailyBrief(join(briefDir, `s5-${prevDate}.json`), priorReport);

  // Today user records an erroneous over-redemption exceeding ¥20,000 wealth -> wealth_negative!
  recordEvent(portfolioDb, {
    event_id: 'erroneous-over-redeem-r2-p13',
    account_id: 'real-main',
    event_type: 'WEALTH_REDEEM',
    occurred_on: todayDate,
    cash_delta_cents: 5_000_000,
    source: 'synthetic',
    note: 'erroneous over-redeem causing wealth_negative',
  });
  const validation = validateLedger(portfolioDb, 'real-main');
  assert.equal(validation.ok, false);
  assert.ok(validation.violations.some(v => v.code === 'wealth_negative'));

  const quotes = buildQuotes(priorReport, todayDate, closeOnPrev);
  const res = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    researchDb,
    accountId: 'real-main',
    briefDir,
    nowMs: shanghaiMs(todayDate, 10, 30),
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });

  assert.equal(res.brief_stale_invalidated, true, 'must invalidate cached brief when live priorEval.ok flips to false');
  assert.equal(res.brief_source, 'recomputed');
  assert.equal(res.can_execute, false, 'same-day ledger violation must force can_execute = false');
  assert.ok(
    res.warnings.some(w => w.startsWith('broker_blocked:')),
    `expected broker_blocked warning, got ${JSON.stringify(res.warnings)}`,
  );
  assert.ok(res.planned_legs_check.length > 0, 'expected planned legs to be checked');
  assert.ok(
    res.planned_legs_check.every(l => l.verdict === 'BLOCKED_NOT_ADMITTED'),
    'all planned legs must be blocked when broker_blocked is active',
  );
});

test('R2 P2-3c: same-day bought substitute ETF (159330.SZ) displays canonical 510300.SH target_weight in middayCheck.holdings_live', async t => {
  const { marketDb, portfolioDb, researchDb, admissionDbPath, briefDir, prevDate, todayDate, closeOnPrev } = setupFixture(t, {
    extraCodes: ['516080.SH', '159330.SZ'],
    cashCents: 10_000_000,
  });

  const priorReport = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: prevDate,
    admissionDbPath,
  });
  const canonicalTargetWeight = priorReport.allocation.target_weights['510300.SH'] ?? 0;
  assert.ok(canonicalTargetWeight > 0, `expected positive 510300.SH target_weight, got ${canonicalTargetWeight}`);
  assert.equal(
    priorReport.holdings.some(h => h.ts_code === '159330.SZ'),
    false,
    '159330.SZ must not be held on prevDate prior to same-day buy',
  );
  writeDailyBrief(join(briefDir, `s5-${prevDate}.json`), priorReport);

  // Record same-day buy of substitute ETF 159330.SZ
  const subPx = closeOnPrev.get('159330.SZ');
  const subPxMilli = Math.round(subPx * 1000);
  const qty = 2_000;
  const grossCents = Math.round((qty * subPxMilli) / 10);
  recordEvent(portfolioDb, {
    event_id: 'same-day-sub-buy-159330',
    account_id: 'real-main',
    event_type: 'TRADE_BUY',
    occurred_on: todayDate,
    ts_code: '159330.SZ',
    quantity: qty,
    price_milli: subPxMilli,
    gross_cents: grossCents,
    fee_cents: 100,
    tax_cents: 0,
    source: 'synthetic',
    note: 'same-day buy of 159330.SZ substitute for 510300.SH',
  });

  const quotes = buildQuotes(
    priorReport,
    todayDate,
    closeOnPrev,
    new Map([
      ['159330.SZ', quoteRow({ ts_code: '159330.SZ', name: '沪深300ETF华夏', trade_date: todayDate, close: subPx, pre_close: subPx, pct_chg: 0 })],
    ]),
  );
  const res = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    researchDb,
    accountId: 'real-main',
    briefDir,
    nowMs: shanghaiMs(todayDate, 10, 30),
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });

  assert.equal(res.status, 'OK');
  const subHolding = res.holdings_live.find(h => h.ts_code === '159330.SZ');
  assert.ok(subHolding, '159330.SZ should appear in holdings_live');
  assert.equal(subHolding.role, 'S5_SUBSTITUTE');
  assert.ok(subHolding.target_weight > 0, `substitute ETF target_weight must be > 0, got ${subHolding.target_weight}`);
  assert.equal(
    subHolding.target_weight,
    canonicalTargetWeight,
    'substitute ETF 159330.SZ must display canonical 510300.SH target_weight',
  );
});

function setupProxyTrimFixture(t, { divVolAmplitude, positions, cashCents, extraCloseTargets = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'ashare-s5-proxy-trim-'));
  const prevEnv = {
    ASHARE_PRIMARY_STRATEGY: process.env.ASHARE_PRIMARY_STRATEGY,
    ASHARE_S5_ADMISSION_DB: process.env.ASHARE_S5_ADMISSION_DB,
    ASHARE_STRATEGY_ADMISSION_DB_PATH: process.env.ASHARE_STRATEGY_ADMISSION_DB_PATH,
    ASHARE_PORTFOLIO_DB_PATH: process.env.ASHARE_PORTFOLIO_DB_PATH,
    ASHARE_DB_PATH: process.env.ASHARE_DB_PATH,
  };
  t.after(() => {
    for (const [key, val] of Object.entries(prevEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const marketDbPath = join(dir, 'ashare.sqlite');
  const portfolioDbPath = join(dir, 'portfolio.sqlite');
  const researchDbPath = join(dir, 'research.sqlite');
  const admissionDir = join(dir, 'admission');
  mkdirSync(admissionDir, { recursive: true, mode: 0o700 });
  chmodSync(admissionDir, 0o700);
  const admissionDbPath = join(admissionDir, 'strategy-admission.sqlite');
  const briefDir = join(dir, 'daily-briefs');
  mkdirSync(briefDir, { recursive: true });

  process.env.ASHARE_DB_PATH = marketDbPath;
  process.env.ASHARE_PORTFOLIO_DB_PATH = portfolioDbPath;
  process.env.ASHARE_S5_ADMISSION_DB = admissionDbPath;
  delete process.env.ASHARE_STRATEGY_ADMISSION_DB_PATH;
  delete process.env.ASHARE_PRIMARY_STRATEGY;

  const marketDb = openAshareDb(marketDbPath);
  t.after(() => marketDb.close());
  const portfolioDb = openPortfolioDb(portfolioDbPath, { writable: true, marketPath: marketDbPath });
  t.after(() => portfolioDb.close());
  const researchDb = openResearchDb(researchDbPath, marketDbPath);
  t.after(() => researchDb.close());

  // Calendar covering 2026-09-01 through late Jan 2027 (>85 trading days, includes 20261229..20261231 and 20270104..20270115)
  const { days, calRows } = buildCalendar('20260901', 105);
  upsertRows(marketDb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);
  assert.ok(days.includes('20261231'), 'expected 20261231 in weekday calendar');
  assert.ok(days.includes('20261229'), 'expected 20261229 in weekday calendar');
  assert.ok(days.includes('20261230'), 'expected 20261230 in weekday calendar');

  const allCodes = [...new Set([...S5_DOM_HRP_RISK_CODES, ...S5_DOM_HRP_DEFENSIVE_CODES, '159207.SZ', '159549.SZ'])];
  const barRows = [];
  const adjRows = [];
  const navRows = [];
  const idxRows = [];
  const closeByDate = new Map();

  const targetCloseIdx = days.indexOf('20261231');
  for (let idx = 0; idx < allCodes.length; idx++) {
    const code = allCodes[idx];
    const rawSeries = [];
    let px = code === '511010.SH' || code === '511880.SH' ? 100.0 : 1.0 + idx * 0.1;
    for (let tIdx = 0; tIdx < days.length; tIdx++) {
      let ret;
      if (code === '511010.SH' || code === '511880.SH') {
        ret = 0.0001;
      } else if (code === '510880.SH') {
        // High volatility on 510880.SH drives a controlled low HRP target weight
        ret = tIdx >= targetCloseIdx - 2 && tIdx <= targetCloseIdx
          ? 0
          : Math.sin((tIdx + 1) * 1.37) * divVolAmplitude;
      } else if (code === '159207.SZ') {
        ret = tIdx >= targetCloseIdx - 2 && tIdx <= targetCloseIdx ? 0 : 0.0002;
      } else {
        ret = Math.sin((tIdx + 1) * (idx + 2) * 0.41) * 0.008;
      }
      px = px * (1 + ret);
      rawSeries.push(px);
    }
    const desiredClose = extraCloseTargets[code];
    const scale = desiredClose ? desiredClose / rawSeries[targetCloseIdx] : 1;
    for (let tIdx = 0; tIdx < days.length; tIdx++) {
      const d = days[tIdx];
      const finalPx = Number((rawSeries[tIdx] * scale).toFixed(4));
      if (!closeByDate.has(d)) closeByDate.set(d, new Map());
      closeByDate.get(d).set(code, finalPx);
      barRows.push({
        ts_code: code,
        trade_date: d,
        open: finalPx,
        high: Number((finalPx * 1.01).toFixed(4)),
        low: Number((finalPx * 0.99).toFixed(4)),
        close: finalPx,
        pre_close: finalPx,
        change: 0,
        pct_chg: 0,
        vol: 50000,
        amount: 20000,
      });
      adjRows.push({ ts_code: code, trade_date: d, adj_factor: 1.0 });
      navRows.push({
        ts_code: code,
        ann_date: d,
        nav_date: d,
        unit_nav: finalPx,
        accum_nav: finalPx,
        adj_nav: finalPx,
      });
    }
  }
  for (const d of days) {
    idxRows.push({ ts_code: '000300.SH', trade_date: d, open: 3900, high: 3920, low: 3880, close: 3900, pre_close: 3900, pct_chg: 0, vol: 100000, amount: 50000000 });
    idxRows.push({ ts_code: '000905.SH', trade_date: d, open: 5900, high: 5920, low: 5880, close: 5900, pre_close: 5900, pct_chg: 0, vol: 100000, amount: 40000000 });
    idxRows.push({ ts_code: '399006.SZ', trade_date: d, open: 2200, high: 2220, low: 2180, close: 2200, pre_close: 2200, pct_chg: 0, vol: 100000, amount: 30000000 });
  }
  upsertRows(marketDb, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'], barRows);
  upsertRows(marketDb, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], adjRows);
  upsertRows(marketDb, 'fund_nav', ['ts_code', 'ann_date', 'nav_date', 'unit_nav', 'accum_nav', 'adj_nav'], navRows);
  upsertRows(marketDb, 'index_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'], idxRows);

  const baselineDate = days[10];
  const baselineDash = `${baselineDate.slice(0, 4)}-${baselineDate.slice(4, 6)}-${baselineDate.slice(6, 8)}`;
  const secMv = positions.reduce((s, p) => s + p.market_value_cents, 0);
  importSnapshot(portfolioDb, {
    snapshot_id: 'snap-proxy-trim',
    as_of: baselineDash,
    source: 'test_fixture',
    note: 'proxy trimOrder regression fixture',
    warnings: [],
    is_current: true,
    positions,
    totals: {
      total_assets_cents: secMv + cashCents,
      securities_mv_cents: secMv,
      cash_cents: cashCents,
      wealth_cents: 0,
      unrealized_pnl_cents: 0,
    },
  }, { confirmCurrent: true, confirmedBy: 'tester' });
  initBaseline(portfolioDb, 'real-main', { asOf: baselineDate, snapshotId: 'snap-proxy-trim', cashCents });
  confirmRealAccount(portfolioDb, 'real-main', { confirm: true, note: 'test' });
  recordS5AdmissionAction({
    action: 'GRANT',
    accountId: 'real-main',
    reason: 'proxy trim regression live grant',
    operator: 'tester',
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: '2099-01-01T00:00:00.000Z',
    admissionDbPath,
  });

  return { marketDb, portfolioDb, researchDb, admissionDbPath, briefDir, days, closeByDate };
}

test('R3 Test A: non-final Tranche 2 net trim sells transition proxy 159207.SZ FIRST and does NOT sell canonical 510880.SH when excess < proxy MV', async t => {
  const { marketDb, portfolioDb, researchDb, admissionDbPath, briefDir, days, closeByDate } = setupProxyTrimFixture(t, {
    divVolAmplitude: 0.0175,
    extraCloseTargets: { '510880.SH': 1.0, '159207.SZ': 1.0 },
    positions: [
      {
        ts_code: '510880.SH',
        name: '红利ETF',
        quantity: 5_000,
        ref_price_milli: 1000,
        ref_cost_milli: 1000,
        market_value_cents: 500_000, // ¥5,000
      },
      {
        ts_code: '159207.SZ',
        name: '广发智选高股息ETF',
        quantity: 2_600,
        ref_price_milli: 1000,
        ref_cost_milli: 1000,
        market_value_cents: 260_000, // ¥2,600
      },
    ],
    cashCents: 9_240_000, // total ¥100,000
  });

  startS5Transition(researchDb, {
    accountId: 'real-main',
    tranches: 3,
    dates: ['20261215', '20261231', '20270115'],
    note: 'proxy trim test A',
  });
  advanceS5Transition(researchDb, { accountId: 'real-main', asOf: '20261215', note: 'advance to tranche 2' });

  const report = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: '20261231',
    admissionDbPath,
  });

  assert.equal(report.status, 'OK');
  assert.equal(report.cadence.rebalance_decision, 'REBALANCE');
  assert.equal(report.transition_glide?.tranche_index, 2);
  assert.equal(report.transition_glide?.total_tranches, 3);

  const managed = report.account.managed_assets_cents;
  const targetWeight510880 = report.transition_glide.tranche_target_weights['510880.SH'];
  const targetCents510880 = Math.round(targetWeight510880 * managed);
  const excessCents = 760_000 - targetCents510880;
  assert.ok(
    excessCents >= 100_000 && excessCents < 260_000,
    `expected excess between ¥1,000 and ¥2,600 (target ~¥5,600), got target=${targetCents510880}c excess=${excessCents}c`,
  );

  const proxyTrimLeg = report.legs.find(l => l.ts_code === '159207.SZ' && l.side === 'SELL');
  const canonicalSellLeg = report.legs.find(l => l.ts_code === '510880.SH' && l.side === 'SELL');
  assert.ok(proxyTrimLeg, 'expected REBALANCE_TRIM SELL leg on transition proxy 159207.SZ');
  assert.equal(proxyTrimLeg.action, 'REBALANCE_TRIM');
  assert.equal(proxyTrimLeg.canonical_signal_code, '510880.SH');
  assert.equal(proxyTrimLeg.shares % 100, 0, 'partial proxy trim must use 100-share lots');
  assert.equal(proxyTrimLeg.shares, Math.floor(excessCents / 10_000) * 100);
  assert.ok(proxyTrimLeg.shares < 2_600, 'partial proxy trim must not over-sell proxy');
  assert.ok(proxyTrimLeg.gross_cents >= 100_000, 'partial proxy trim must respect minLegCents');
  assert.ok(proxyTrimLeg.note.includes('过渡期代理'), `expected clear proxy trim note, got: ${proxyTrimLeg.note}`);
  assert.equal(canonicalSellLeg, undefined, 'canonical 510880.SH must NOT be sold while proxy 159207.SZ absorbs the trim');

  const proxyHolding = report.holdings.find(h => h.ts_code === '159207.SZ');
  assert.ok(proxyHolding && proxyHolding.target_weight < proxyHolding.current_weight);

  // Confirm middayCheck on next trading day handles REBALANCE_TRIM SELL on 159207.SZ cleanly
  const nextDate = days[days.indexOf('20261231') + 1];
  writeDailyBrief(join(briefDir, 's5-20261231.json'), report);
  const quotes = buildQuotes(report, nextDate, closeByDate.get('20261231'));
  const midday = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    researchDb,
    accountId: 'real-main',
    briefDir,
    nowMs: shanghaiMs(nextDate, 10, 30),
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });
  assert.equal(midday.status, 'OK');
  const checkedProxyLeg = midday.planned_legs_check.find(l => l.ts_code === '159207.SZ' && l.side === 'SELL');
  assert.equal(checkedProxyLeg?.action, 'REBALANCE_TRIM');
  assert.equal(checkedProxyLeg?.verdict, 'SELL_READY');
  assert.equal(checkedProxyLeg?.shares, proxyTrimLeg.shares);
});

test('R3 Test B: non-final Tranche 2 net trim where target < proxy MV liquidates 159207.SZ completely (incl. odd lot) FIRST, then trims 510880.SH only for remaining excess', t => {
  const proxyPriceCny = 1.2683;
  const proxyPriceMilli = Math.round(proxyPriceCny * 1000); // 1268
  const proxyShares = 2_050; // includes 50-share odd lot!
  const proxyMvCents = Math.round((proxyShares * proxyPriceMilli) / 10); // 259,940c (~¥2,600)

  const { marketDb, portfolioDb, researchDb, admissionDbPath } = setupProxyTrimFixture(t, {
    divVolAmplitude: 0.032,
    extraCloseTargets: { '510880.SH': 1.0, '159207.SZ': proxyPriceCny },
    positions: [
      {
        ts_code: '159207.SZ',
        name: '广发智选高股息ETF',
        quantity: proxyShares,
        ref_price_milli: proxyPriceMilli,
        ref_cost_milli: proxyPriceMilli,
        market_value_cents: proxyMvCents,
      },
    ],
    cashCents: 10_000_000 - proxyMvCents, // total ¥100,000
  });

  // Tranche 2 anchored at 20261229 (before 510880.SH buy on 20261230), so Tranche 2 target drops below proxy MV (~¥2,000 < ¥2,600)
  startS5Transition(researchDb, {
    accountId: 'real-main',
    tranches: 3,
    dates: ['20261215', '20261229', '20270115'],
    note: 'proxy trim test B',
  });
  advanceS5Transition(researchDb, { accountId: 'real-main', asOf: '20261215', note: 'advance to tranche 2' });

  // Buy ¥5,000 of canonical 510880.SH on 20261230 (settled / sellable on 20261231, after anchor 20261229)
  recordEvent(portfolioDb, {
    event_id: 'buy-510880-post-anchor',
    account_id: 'real-main',
    event_type: 'TRADE_BUY',
    occurred_on: '20261230',
    ts_code: '510880.SH',
    quantity: 5_000,
    price_milli: 1000,
    gross_cents: 500_000,
    fee_cents: 500,
    tax_cents: 0,
    source: 'synthetic',
    note: 'post-anchor canonical buy before tranche 2 evaluation',
  });

  const report = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: '20261231',
    admissionDbPath,
  });

  assert.equal(report.status, 'OK');
  assert.equal(report.cadence.rebalance_decision, 'REBALANCE');
  assert.equal(report.transition_glide?.tranche_index, 2);
  assert.equal(report.transition_glide?.total_tranches, 3);

  const managed = report.account.managed_assets_cents;
  const targetWeight510880 = report.transition_glide.tranche_target_weights['510880.SH'];
  const targetCents510880 = Math.round(targetWeight510880 * managed);
  const proxyHolding = report.holdings.find(h => h.ts_code === '159207.SZ');
  const canHolding = report.holdings.find(h => h.ts_code === '510880.SH');
  assert.ok(proxyHolding && canHolding);
  const actualProxyMv = proxyHolding.market_value_cents;
  const actualCombinedMv = actualProxyMv + canHolding.market_value_cents;
  const totalExcessCents = actualCombinedMv - targetCents510880;
  assert.ok(
    targetCents510880 < actualProxyMv && targetCents510880 > 100_000,
    `expected target (${targetCents510880}c) strictly below proxy MV (${actualProxyMv}c) and above ¥1,000`,
  );

  const proxyIdx = report.legs.findIndex(l => l.ts_code === '159207.SZ' && l.side === 'SELL');
  const canIdx = report.legs.findIndex(l => l.ts_code === '510880.SH' && l.side === 'SELL');
  assert.ok(proxyIdx >= 0, 'expected REBALANCE_TRIM SELL on transition proxy 159207.SZ');
  assert.ok(canIdx >= 0, 'expected REBALANCE_TRIM SELL on canonical 510880.SH for remaining excess');
  assert.ok(proxyIdx < canIdx, `proxy 159207.SZ (idx ${proxyIdx}) must be sold strictly BEFORE canonical 510880.SH (idx ${canIdx})`);

  const proxyLeg = report.legs[proxyIdx];
  const canLeg = report.legs[canIdx];
  assert.equal(proxyLeg.action, 'REBALANCE_TRIM');
  assert.equal(proxyLeg.canonical_signal_code, '510880.SH');
  assert.equal(proxyLeg.shares, proxyShares, 'proxy 159207.SZ must be FULLY liquidated including odd lot (2050 shares)');
  assert.equal(proxyLeg.lots, Math.ceil(proxyShares / 100));
  assert.ok(proxyLeg.note.includes('过渡期代理'), `expected clear proxy liquidation note, got: ${proxyLeg.note}`);
  assert.equal(proxyHolding.target_weight, 0, 'fully liquidated proxy target_weight must be 0');

  const expectedRemainingExcess = totalExcessCents - proxyLeg.gross_cents;
  const expectedCanShares = Math.floor(expectedRemainingExcess / 10_000) * 100;
  assert.equal(canLeg.action, 'REBALANCE_TRIM');
  assert.equal(canLeg.shares, expectedCanShares, 'canonical 510880.SH must be trimmed ONLY for remaining excess after proxy full liquidation');
  assert.ok(canLeg.shares < 5_000, 'canonical 510880.SH must preserve target position rather than liquidating 100%');
});
