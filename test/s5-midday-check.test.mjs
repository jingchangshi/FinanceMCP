import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openAshareDb, openResearchDb, upsertRows } from '../build/ashare/db.js';
import { lastTradingDayOfMonth } from '../build/ashare/calendar.js';
import { portfolioToolDefinitions } from '../build/ashare/definitions.js';
import { S5_DOM_HRP_DEFENSIVE_CODES, S5_DOM_HRP_RISK_CODES } from '../build/ashare/etfDeclarations.js';
import { S5_EXECUTION_OVERLAY_SHA256 } from '../build/contracts/s5ExecutionOverlay.js';
import { S5_DOM_HRP_CONTENT_HASH } from '../build/contracts/s5DomHrpRelease.js';
import { openPortfolioDb } from '../build/portfolio/db.js';
import { importSnapshot } from '../build/portfolio/account.js';
import { confirmRealAccount, initBaseline, recordEvent } from '../build/portfolio/ledger.js';
import { writeDailyBrief } from '../build/portfolio/dailyBrief.js';
import {
  buildIntradayMiddayCheck,
  MIDDAY_CHECK_SCHEMA,
  S5_MIDDAY_CHECK_SCHEMA,
  S5_MIDDAY_STRATEGY_ID,
} from '../build/portfolio/middayCheck.js';
import { buildS5DomHrpReport } from '../build/portfolio/s5DomHrpEngine.js';
import { recordS5AdmissionAction } from '../build/portfolio/s5Policy.js';
import { startS5Transition } from '../build/portfolio/s5TransitionGlide.js';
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

function setupS5MiddayFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ashare-s5-midday-'));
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

  const { days, calRows } = buildCalendar('20260701', 90);
  upsertRows(marketDb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

  let prevDate = null;
  for (let i = 66; i < days.length - 2; i++) {
    if (lastTradingDayOfMonth(marketDb, days[i])?.last) {
      prevDate = days[i];
      break;
    }
  }
  assert.ok(prevDate, 'expected a month-end trading day with >= 66 prior open sessions');
  const prevIdx = days.indexOf(prevDate);
  const todayDate = days[prevIdx + 1];
  const closedDay = calRows.find(r => r.is_open === 0 && r.cal_date > prevDate)?.cal_date;
  assert.ok(closedDay, 'expected a closed weekend day after prevDate');

  const allCodes = [...S5_DOM_HRP_RISK_CODES, ...S5_DOM_HRP_DEFENSIVE_CODES, '516080.SH'];
  const barRows = [];
  const adjRows = [];
  const navRows = [];
  const idxRows = [];
  const closeOnPrev = new Map();

  for (let idx = 0; idx < allCodes.length; idx++) {
    const code = allCodes[idx];
    let px = code === '511010.SH' || code === '511880.SH' ? 100.0 : 1.0 + idx * 0.12;
    for (let tIdx = 0; tIdx <= prevIdx + 1; tIdx++) {
      const d = days[tIdx];
      const ret = code === '511010.SH' || code === '511880.SH'
        ? 0.0001
        : Math.sin((tIdx + 1) * (idx + 2) * 0.27) * 0.011 + 0.0003;
      px = Number((px * (1 + ret)).toFixed(4));
      if (d === prevDate) closeOnPrev.set(code, px);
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

  for (let tIdx = 0; tIdx <= prevIdx + 1; tIdx++) {
    const d = days[tIdx];
    idxRows.push({ ts_code: '000300.SH', trade_date: d, open: 3900, high: 3920, low: 3880, close: 3900, pre_close: 3900, pct_chg: 0, vol: 100000, amount: 50000000 });
    idxRows.push({ ts_code: '000905.SH', trade_date: d, open: 5900, high: 5920, low: 5880, close: 5900, pre_close: 5900, pct_chg: 0, vol: 100000, amount: 40000000 });
    idxRows.push({ ts_code: '399006.SZ', trade_date: d, open: 2200, high: 2220, low: 2180, close: 2200, pre_close: 2200, pct_chg: 0, vol: 100000, amount: 30000000 });
  }

  upsertRows(marketDb, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'], barRows);
  upsertRows(marketDb, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], adjRows);
  upsertRows(marketDb, 'fund_nav', ['ts_code', 'ann_date', 'nav_date', 'unit_nav', 'accum_nav', 'adj_nav'], navRows);
  upsertRows(marketDb, 'index_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'], idxRows);

  // Ephemeral portfolio: 516080.SH legacy (~¥15,000) + ¥85,000 cash = ¥100,000 total
  const baselineDate = days[10];
  const baselineDash = `${baselineDate.slice(0, 4)}-${baselineDate.slice(4, 6)}-${baselineDate.slice(6, 8)}`;
  const legacyPriceMilli = Math.round(closeOnPrev.get('516080.SH') * 1000);
  const legacyQty = Math.floor(1_500_000 / (legacyPriceMilli * 10)) * 100;
  const legacyMvCents = Math.round((legacyQty * legacyPriceMilli) / 10);
  const cashCents = 10_000_000 - legacyMvCents;

  importSnapshot(portfolioDb, {
    snapshot_id: 's5-midday-snap-1',
    as_of: baselineDash,
    source: 'test_fixture',
    note: 'S5 midday test portfolio',
    warnings: [],
    is_current: true,
    positions: [{
      ts_code: '516080.SH',
      name: '创新药ETF',
      quantity: legacyQty,
      ref_price_milli: legacyPriceMilli,
      ref_cost_milli: legacyPriceMilli,
      market_value_cents: legacyMvCents,
    }],
    totals: {
      total_assets_cents: 10_000_000,
      securities_mv_cents: legacyMvCents,
      cash_cents: cashCents,
      wealth_cents: 0,
      unrealized_pnl_cents: 0,
    },
  }, { confirmCurrent: true, confirmedBy: 'test-user' });

  initBaseline(portfolioDb, 'real-main', {
    asOf: baselineDate,
    snapshotId: 's5-midday-snap-1',
    cashCents,
  });
  confirmRealAccount(portfolioDb, 'real-main', { confirm: true, note: 'test confirm' });

  return {
    marketDb,
    portfolioDb,
    admissionDbPath,
    briefDir,
    days,
    prevIdx,
    prevDate,
    todayDate,
    closedDay,
    closeOnPrev,
  };
}

function buildQuotesForReport(s5Report, tradeDate, closeOnPrev, overrides = new Map()) {
  const quotes = new Map([
    ['000300.SH', quoteRow({ ts_code: '000300.SH', name: '沪深300', trade_date: tradeDate, close: 3910, pct_chg: 0.26, amount: 30000000 })],
    ['000905.SH', quoteRow({ ts_code: '000905.SH', name: '中证500', trade_date: tradeDate, close: 5915, pct_chg: 0.25, amount: 24000000 })],
    ['399006.SZ', quoteRow({ ts_code: '399006.SZ', name: '创业板指', trade_date: tradeDate, close: 2205, pct_chg: 0.23, amount: 18000000 })],
  ]);

  const codes = new Set([
    ...(s5Report?.holdings ?? []).map(h => h.ts_code),
    ...(s5Report?.legs ?? []).map(l => l.ts_code),
  ]);
  for (const code of codes) {
    if (overrides.has(code)) {
      quotes.set(code, overrides.get(code));
      continue;
    }
    const refClose = closeOnPrev.get(code) ?? 1.0;
    quotes.set(code, quoteRow({
      ts_code: code,
      trade_date: tradeDate,
      close: Number((refClose * 1.005).toFixed(4)),
      pre_close: refClose,
      pct_chg: 0.5,
    }));
  }
  return quotes;
}

test('Strategy routing: explicit s5, auto+ASHARE_PRIMARY_STRATEGY=s5, and unset defaulting to V3', async t => {
  const { marketDb, portfolioDb, briefDir, prevDate, todayDate, closeOnPrev } = setupS5MiddayFixture(t);
  const nowMs = shanghaiMs(todayDate, 11, 45);
  const s5Report = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    accountId: 'real-main',
    asOf: prevDate,
  });
  const quotes = buildQuotesForReport(s5Report, todayDate, closeOnPrev);

  // 1) Explicit strategy: 's5'
  const explicitS5 = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'real-main',
    briefDir,
    nowMs,
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });
  assert.equal(explicitS5.schema, S5_MIDDAY_CHECK_SCHEMA);
  assert.equal(explicitS5.strategy_id, S5_MIDDAY_STRATEGY_ID);
  assert.equal(explicitS5.brief_source, 'recomputed');

  // 2) strategy: 'auto' with ASHARE_PRIMARY_STRATEGY='s5' -> routes to S5
  process.env.ASHARE_PRIMARY_STRATEGY = 's5';
  const autoS5 = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'real-main',
    briefDir,
    nowMs,
    strategy: 'auto',
    fetchQuotes: async () => quotes,
  });
  assert.equal(autoS5.schema, S5_MIDDAY_CHECK_SCHEMA);
  assert.equal(autoS5.strategy_id, S5_MIDDAY_STRATEGY_ID);

  // 3) ASHARE_PRIMARY_STRATEGY unset -> strategy: 'auto' defaults cleanly to V3
  delete process.env.ASHARE_PRIMARY_STRATEGY;
  const autoV3 = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'real-main',
    briefDir,
    nowMs,
    strategy: 'auto',
    fetchQuotes: async () => quotes,
  });
  assert.equal(autoV3.schema, MIDDAY_CHECK_SCHEMA);
  assert.equal(autoV3.read_only, true);
});

test('S5 midday brief_source: cached s5-<prevDate>.json vs live recomputed fallback', async t => {
  const { marketDb, portfolioDb, briefDir, prevDate, todayDate, closeOnPrev } = setupS5MiddayFixture(t);
  const nowMs = shanghaiMs(todayDate, 11, 45);
  const s5Report = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    accountId: 'real-main',
    asOf: prevDate,
  });
  const quotes = buildQuotesForReport(s5Report, todayDate, closeOnPrev);

  // Before writing cached brief -> recomputed
  const recomputed = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'real-main',
    briefDir,
    nowMs,
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });
  assert.equal(recomputed.brief_source, 'recomputed');
  assert.equal(recomputed.prior_signal_date, prevDate);

  // Write cached s5-<prevDate>.json -> cached
  writeDailyBrief(join(briefDir, `s5-${prevDate}.json`), s5Report);
  const cached = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'real-main',
    briefDir,
    nowMs,
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });
  assert.equal(cached.brief_source, 'cached');
  assert.equal(cached.prior_signal_date, prevDate);
  assert.equal(cached.rebalance_decision, s5Report.cadence.rebalance_decision);
});

test('S5 midday execution guards & admission: SHADOW_ONLY vs APPROVED_LIVE, +2.5% chase, +4.5% premium, stale NAV', async t => {
  const {
    marketDb,
    portfolioDb,
    admissionDbPath,
    briefDir,
    days,
    prevIdx,
    prevDate,
    todayDate,
    closeOnPrev,
  } = setupS5MiddayFixture(t);
  const nowMs = shanghaiMs(todayDate, 11, 45);

  const s5Report = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    accountId: 'real-main',
    asOf: prevDate,
  });
  assert.equal(s5Report.cadence.rebalance_decision, 'REBALANCE');
  const buyLegs = s5Report.legs.filter(l => l.side === 'BUY');
  assert.ok(buyLegs.length >= 4, `expected >= 4 BUY legs, got ${buyLegs.length}`);
  const sellLeg = s5Report.legs.find(l => l.action === 'EXIT_LEGACY' && l.ts_code === '516080.SH');
  assert.ok(sellLeg, 'expected EXIT_LEGACY sell leg for 516080.SH');

  writeDailyBrief(join(briefDir, `s5-${prevDate}.json`), s5Report);

  const chaseLeg = buyLegs[0];
  const premiumLeg = buyLegs[1];
  const staleNavLeg = buyLegs[2];
  const okBuyLeg = buyLegs[3];

  const chaseClose = Number((chaseLeg.ref_price_cny * 1.025).toFixed(4)); // +2.5% > +2%
  const premClose = Number((premiumLeg.ref_price_cny * 1.005).toFixed(4));
  const staleClose = Number((staleNavLeg.ref_price_cny * 1.005).toFixed(4));
  const okClose = Number((okBuyLeg.ref_price_cny * 1.005).toFixed(4));

  // Keep chase/ok NAV aligned to live price, set > +4.0% premium (+4.5%) on premiumLeg, make staleNavLeg NAV > 3 trade days old
  marketDb.prepare('UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?')
    .run(chaseClose, chaseClose, chaseClose, chaseLeg.ts_code, todayDate);
  const premNav = Number((premClose / 1.045).toFixed(4));
  marketDb.prepare('UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?')
    .run(premNav, premNav, premNav, premiumLeg.ts_code, todayDate);
  const cutoffDate = days[prevIdx - 4];
  marketDb.prepare('DELETE FROM fund_nav WHERE ts_code = ? AND nav_date > ?')
    .run(staleNavLeg.ts_code, cutoffDate);

  const overrides = new Map([
    [chaseLeg.ts_code, quoteRow({ ts_code: chaseLeg.ts_code, trade_date: todayDate, close: chaseClose, pre_close: chaseLeg.ref_price_cny, pct_chg: 2.5 })],
    [premiumLeg.ts_code, quoteRow({ ts_code: premiumLeg.ts_code, trade_date: todayDate, close: premClose, pre_close: premiumLeg.ref_price_cny, pct_chg: 0.5 })],
    [staleNavLeg.ts_code, quoteRow({ ts_code: staleNavLeg.ts_code, trade_date: todayDate, close: staleClose, pre_close: staleNavLeg.ref_price_cny, pct_chg: 0.5 })],
    [okBuyLeg.ts_code, quoteRow({ ts_code: okBuyLeg.ts_code, trade_date: todayDate, close: okClose, pre_close: okBuyLeg.ref_price_cny, pct_chg: 0.5 })],
  ]);
  const quotes = buildQuotesForReport(s5Report, todayDate, closeOnPrev, overrides);

  // 1) Before admission grant -> SHADOW_ONLY, can_execute === false, all legs BLOCKED_NOT_ADMITTED
  const shadowRes = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'real-main',
    briefDir,
    nowMs,
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });
  assert.equal(shadowRes.status, 'OK');
  assert.equal(shadowRes.admission_status, 'SHADOW_ONLY');
  assert.equal(shadowRes.can_execute, false);
  for (const leg of shadowRes.planned_legs_check) {
    assert.equal(leg.verdict, 'BLOCKED_NOT_ADMITTED');
  }
  assert.equal(
    shadowRes.planned_legs_check.find(l => l.ts_code === chaseLeg.ts_code)?.guard_status,
    'SKIP_CHASE_ABOVE_2PCT',
  );
  assert.equal(
    shadowRes.planned_legs_check.find(l => l.ts_code === okBuyLeg.ts_code)?.guard_status,
    'WITHIN_BUY_ZONE',
  );

  // 2) Grant live admission -> APPROVED_LIVE, can_execute === true, exact per-leg verdicts
  recordS5AdmissionAction({
    action: 'GRANT',
    accountId: 'real-main',
    reason: 'midday live test grant',
    operator: 'tester',
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: '2099-01-01T00:00:00.000Z',
    admissionDbPath,
  });
  writeDailyBrief(join(briefDir, `s5-${prevDate}.json`), {
    ...s5Report,
    admission_status: 'APPROVED_LIVE',
    can_present_as_executable: true,
  });

  const liveRes = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'real-main',
    briefDir,
    nowMs,
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });
  assert.equal(liveRes.status, 'OK');
  assert.equal(liveRes.admission_status, 'APPROVED_LIVE');
  assert.equal(liveRes.can_execute, true);

  const checkSell = liveRes.planned_legs_check.find(l => l.ts_code === '516080.SH');
  assert.equal(checkSell?.verdict, 'SELL_READY');

  const checkChase = liveRes.planned_legs_check.find(l => l.ts_code === chaseLeg.ts_code);
  assert.equal(checkChase?.verdict, 'SKIP_CHASE_ABOVE_2PCT');

  const checkPremium = liveRes.planned_legs_check.find(l => l.ts_code === premiumLeg.ts_code);
  assert.equal(checkPremium?.verdict, 'BLOCKED_ETF_PREMIUM_OR_STALE_NAV');
  assert.equal(checkPremium?.premium_blocked, true);

  const checkStale = liveRes.planned_legs_check.find(l => l.ts_code === staleNavLeg.ts_code);
  assert.equal(checkStale?.verdict, 'BLOCKED_ETF_PREMIUM_OR_STALE_NAV');
  assert.ok((checkStale?.nav_lag_trade_days ?? 0) > 3);

  const checkOk = liveRes.planned_legs_check.find(l => l.ts_code === okBuyLeg.ts_code);
  assert.equal(checkOk?.verdict, 'WITHIN_BUY_ZONE');
});

test('S5 midday short-circuits: NON_TRADING_DAY, POST_CLOSE, and QUOTE_UNAVAILABLE', async t => {
  const { marketDb, portfolioDb, briefDir, todayDate, closedDay } = setupS5MiddayFixture(t);

  let quoteCalls = 0;
  const countingNoopFetch = async () => {
    quoteCalls++;
    return new Map();
  };

  // 1) NON_TRADING_DAY
  const nonTrading = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'real-main',
    briefDir,
    nowMs: shanghaiMs(closedDay, 11, 45),
    strategy: 's5',
    fetchQuotes: countingNoopFetch,
  });
  assert.equal(nonTrading.schema, S5_MIDDAY_CHECK_SCHEMA);
  assert.equal(nonTrading.status, 'NON_TRADING_DAY');
  assert.equal(nonTrading.is_trade_day, false);
  assert.equal(nonTrading.session_phase, 'CLOSED_HOLIDAY');
  assert.equal(nonTrading.can_execute, false);
  assert.equal(quoteCalls, 0);

  // 2) POST_CLOSE (15:10 Asia/Shanghai)
  const postClose = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'real-main',
    briefDir,
    nowMs: shanghaiMs(todayDate, 15, 10),
    strategy: 's5',
    fetchQuotes: countingNoopFetch,
  });
  assert.equal(postClose.schema, S5_MIDDAY_CHECK_SCHEMA);
  assert.equal(postClose.status, 'POST_CLOSE');
  assert.equal(postClose.session_phase, 'POST_CLOSE');
  assert.equal(postClose.can_execute, false);
  assert.deepEqual(postClose.planned_legs_check, []);
  assert.equal(quoteCalls, 0);

  // 3) QUOTE_UNAVAILABLE (fetchQuotes throws)
  const quoteErr = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'real-main',
    briefDir,
    nowMs: shanghaiMs(todayDate, 11, 45),
    strategy: 's5',
    fetchQuotes: async () => {
      throw new Error('upstream quote timeout');
    },
  });
  assert.equal(quoteErr.schema, S5_MIDDAY_CHECK_SCHEMA);
  assert.equal(quoteErr.status, 'QUOTE_UNAVAILABLE');
  assert.equal(quoteErr.can_execute, false);
  assert.ok(quoteErr.warnings.includes('quote_fetch_failed'));

  // 4) QUOTE_UNAVAILABLE (empty quote map for today)
  const quoteEmpty = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'real-main',
    briefDir,
    nowMs: shanghaiMs(todayDate, 11, 45),
    strategy: 's5',
    fetchQuotes: async () => new Map(),
  });
  assert.equal(quoteEmpty.schema, S5_MIDDAY_CHECK_SCHEMA);
  assert.equal(quoteEmpty.status, 'QUOTE_UNAVAILABLE');
  assert.equal(quoteEmpty.can_execute, false);
});

test('ashare_intraday_midday_check MCP schema stays compatible (strategy optional, required=[])', () => {
  const tool = portfolioToolDefinitions.find(t => t.name === 'ashare_intraday_midday_check');
  assert.ok(tool, 'expected ashare_intraday_midday_check in portfolioToolDefinitions');
  assert.deepEqual(tool.inputSchema.required, []);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(tool.inputSchema.properties.strategy.enum, ['auto', 's5', 'v3']);
});

test('P0-6 S5 midday: mandatory content_hash, account_state_hash mismatch recompute, strict T+1 sellable_quantity, and fill subtraction', async t => {
  const {
    marketDb,
    portfolioDb,
    admissionDbPath,
    briefDir,
    prevDate,
    todayDate,
    closeOnPrev,
  } = setupS5MiddayFixture(t);
  const nowMs = shanghaiMs(todayDate, 11, 45);

  recordS5AdmissionAction({
    action: 'GRANT',
    accountId: 'real-main',
    reason: 'P0-6 midday test grant',
    operator: 'tester',
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: '2099-01-01T00:00:00.000Z',
    admissionDbPath,
  });

  const s5Report = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    accountId: 'real-main',
    asOf: prevDate,
  });
  assert.match(s5Report.account.account_state_hash, /^[0-9a-f]{64}$/);
  assert.equal(s5Report.cadence.rebalance_decision, 'REBALANCE');
  const sellLeg = s5Report.legs.find(l => l.action === 'EXIT_LEGACY' && l.ts_code === '516080.SH');
  const buyLegs = s5Report.legs.filter(l => l.side === 'BUY');
  assert.ok(sellLeg && buyLegs.length >= 2);

  // 1) Brief missing strategy.content_hash -> rejected and recomputed
  const badHashBrief = structuredClone(s5Report);
  delete badHashBrief.strategy.content_hash;
  writeDailyBrief(join(briefDir, `s5-${prevDate}.json`), badHashBrief);

  const quotes = buildQuotesForReport(s5Report, todayDate, closeOnPrev);
  const resBadHash = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'real-main',
    briefDir,
    nowMs,
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });
  assert.equal(resBadHash.brief_source, 'recomputed');

  // 2) Brief with mismatched account_state_hash -> invalidated and recomputed
  const staleHashBrief = structuredClone(s5Report);
  staleHashBrief.account.account_state_hash = '0'.repeat(64);
  writeDailyBrief(join(briefDir, `s5-${prevDate}.json`), staleHashBrief);
  const resStaleHash = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'real-main',
    briefDir,
    nowMs,
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });
  assert.equal(resStaleHash.brief_source, 'recomputed');
  assert.ok(resStaleHash.warnings.includes('cached_brief_state_mismatch_recomputed'));

  // 3) Valid brief cached, then execute partial BUY on buyLegs[0], full SELL on sellLeg, and a fresh T+1 BUY on 560390.SH today
  writeDailyBrief(join(briefDir, `s5-${prevDate}.json`), s5Report);

  const partialBuyQty = Math.min(100, buyLegs[0].shares - 100);
  assert.ok(partialBuyQty > 0);
  const buy0PxMilli = Math.round(buyLegs[0].ref_price_cny * 1000);
  recordEvent(portfolioDb, {
    event_id: 'midday-partial-buy-1',
    account_id: 'real-main',
    event_type: 'TRADE_BUY',
    occurred_on: todayDate,
    ts_code: buyLegs[0].ts_code,
    quantity: partialBuyQty,
    price_milli: buy0PxMilli,
    gross_cents: Math.round((partialBuyQty * buy0PxMilli) / 10),
    fee_cents: 500,
    tax_cents: 0,
    source: 'synthetic',
  });

  const sellPxMilli = Math.round(sellLeg.ref_price_cny * 1000);
  recordEvent(portfolioDb, {
    event_id: 'midday-full-sell-1',
    account_id: 'real-main',
    event_type: 'TRADE_SELL',
    occurred_on: todayDate,
    ts_code: sellLeg.ts_code,
    quantity: sellLeg.shares,
    price_milli: sellPxMilli,
    gross_cents: Math.round((sellLeg.shares * sellPxMilli) / 10),
    fee_cents: 500,
    tax_cents: 0,
    source: 'synthetic',
  });

  // Fresh equity ETF buy today (560390.SH not in prior brief) -> strict T+1 sellable_quantity must be 0!
  recordEvent(portfolioDb, {
    event_id: 'midday-fresh-t1-buy',
    account_id: 'real-main',
    event_type: 'TRADE_BUY',
    occurred_on: todayDate,
    ts_code: '560390.SH',
    quantity: 300,
    price_milli: 1500,
    gross_cents: 45_000,
    fee_cents: 500,
    tax_cents: 0,
    source: 'synthetic',
  });

  quotes.set('560390.SH', quoteRow({ ts_code: '560390.SH', trade_date: todayDate, close: 1.51, pre_close: 1.50, pct_chg: 0.67 }));

  const fillRes = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    accountId: 'real-main',
    briefDir,
    nowMs,
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });
  assert.equal(fillRes.brief_source, 'cached', 'today fills must not invalidate prior-day cached brief');

  const checkSell = fillRes.planned_legs_check.find(l => l.ts_code === sellLeg.ts_code);
  assert.equal(checkSell.executed_today_shares, sellLeg.shares);
  assert.equal(checkSell.remaining_shares, 0);
  assert.equal(checkSell.verdict, 'ALREADY_EXECUTED');

  const checkPartialBuy = fillRes.planned_legs_check.find(l => l.ts_code === buyLegs[0].ts_code);
  assert.equal(checkPartialBuy.executed_today_shares, partialBuyQty);
  assert.equal(checkPartialBuy.remaining_shares, buyLegs[0].shares - partialBuyQty);
  assert.equal(checkPartialBuy.verdict, 'PARTIAL_EXECUTED');

  const freshT1Holding = fillRes.holdings_live.find(h => h.ts_code === '560390.SH');
  assert.equal(freshT1Holding?.quantity, 300);
  assert.equal(freshT1Holding?.sellable_quantity, 0, 'strict T+1 must never fall back to pos.quantity');
});

test('S5 midday invalidates stale brief on startS5Transition, overlay_sha256 mismatch, and admission flip', async t => {
  const {
    marketDb,
    portfolioDb,
    admissionDbPath,
    briefDir,
    days,
    prevIdx,
    prevDate,
    todayDate,
    closeOnPrev,
  } = setupS5MiddayFixture(t);
  const nowMs = shanghaiMs(todayDate, 11, 45);
  const researchDir = mkdtempSync(join(tmpdir(), 'ashare-s5-midday-res-'));
  t.after(() => rmSync(researchDir, { recursive: true, force: true }));
  const researchDb = openResearchDb(join(researchDir, 'research.sqlite'), process.env.ASHARE_DB_PATH);
  t.after(() => researchDb.close());

  // 1) Pre-glide cached brief written before startS5Transition
  const preGlideReport = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: prevDate,
  });
  writeDailyBrief(join(briefDir, `s5-${prevDate}.json`), preGlideReport);

  // Start a 3-tranche glide due on prevDate
  startS5Transition(researchDb, {
    accountId: 'real-main',
    tranches: 3,
    dates: [prevDate, '20990105', '20990110'],
    legacyPositions: [{ ts_code: '516080.SH', market_value_cents: 1_500_000 }],
    note: 'midday stale transition test',
  });

  const livePostGlide = buildS5DomHrpReport({
    portfolioDb,
    ashareDb: marketDb,
    researchDb,
    accountId: 'real-main',
    asOf: prevDate,
  });
  const quotes = buildQuotesForReport(livePostGlide, todayDate, closeOnPrev);

  const afterGlideRes = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    researchDb,
    accountId: 'real-main',
    briefDir,
    nowMs,
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });
  assert.equal(afterGlideRes.brief_stale_invalidated, true);
  assert.equal(afterGlideRes.brief_source, 'recomputed');
  assert.equal(afterGlideRes.prior_report_id, livePostGlide.report_id);
  assert.equal(afterGlideRes.strategy.content_hash, S5_DOM_HRP_CONTENT_HASH);
  assert.equal(afterGlideRes.strategy.overlay_sha256, S5_EXECUTION_OVERLAY_SHA256);
  assert.equal(afterGlideRes.account_state_hash, livePostGlide.account.account_state_hash);
  assert.equal(afterGlideRes.transition_state_hash, livePostGlide.transition_state_hash);
  assert.equal(afterGlideRes.planned_legs_check.length, livePostGlide.legs.length);
  assert.deepEqual(
    afterGlideRes.planned_legs_check.map(l => ({ ts_code: l.ts_code, side: l.side, shares: l.shares })),
    livePostGlide.legs.map(l => ({ ts_code: l.ts_code, side: l.side, shares: l.shares })),
  );

  // 2) Cached brief with missing/mismatched overlay_sha256 -> invalidated and recomputed
  const missingOverlayBrief = structuredClone(livePostGlide);
  delete missingOverlayBrief.strategy.overlay_sha256;
  writeDailyBrief(join(briefDir, `s5-${prevDate}.json`), missingOverlayBrief);
  const resMissingOverlay = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    researchDb,
    accountId: 'real-main',
    briefDir,
    nowMs,
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });
  assert.equal(resMissingOverlay.brief_stale_invalidated, true);
  assert.equal(resMissingOverlay.brief_source, 'recomputed');

  const wrongOverlayBrief = structuredClone(livePostGlide);
  wrongOverlayBrief.strategy.overlay_sha256 = 'f'.repeat(64);
  writeDailyBrief(join(briefDir, `s5-${prevDate}.json`), wrongOverlayBrief);
  const resWrongOverlay = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    researchDb,
    accountId: 'real-main',
    briefDir,
    nowMs,
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });
  assert.equal(resWrongOverlay.brief_stale_invalidated, true);
  assert.equal(resWrongOverlay.brief_source, 'recomputed');

  // 3) Cached SHADOW_ONLY brief invalidated when admission flips to APPROVED_LIVE
  writeDailyBrief(join(briefDir, `s5-${prevDate}.json`), livePostGlide);
  recordS5AdmissionAction({
    action: 'GRANT',
    accountId: 'real-main',
    reason: 'flip SHADOW_ONLY -> APPROVED_LIVE invalidation test',
    operator: 'tester',
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: '2099-01-01T00:00:00.000Z',
    admissionDbPath,
  });
  const resAdmissionFlip = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    researchDb,
    accountId: 'real-main',
    briefDir,
    nowMs,
    strategy: 's5',
    fetchQuotes: async () => quotes,
  });
  assert.equal(resAdmissionFlip.brief_stale_invalidated, true);
  assert.equal(resAdmissionFlip.brief_source, 'recomputed');
  assert.equal(resAdmissionFlip.admission_status, 'APPROVED_LIVE');
});
