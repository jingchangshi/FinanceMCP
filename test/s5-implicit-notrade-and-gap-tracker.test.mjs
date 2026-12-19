import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { closeAshareDb, openAshareDb, upsertRows } = await import(
  pathToFileURL(resolve(repoRoot, 'build/ashare/db.js')).href,
);
const { S5_DOM_HRP_ALL_CODES, S5_DOM_HRP_RISK_CODES } = await import(
  pathToFileURL(resolve(repoRoot, 'build/ashare/etfDeclarations.js')).href,
);
const { lastTradingDayOfMonth } = await import(
  pathToFileURL(resolve(repoRoot, 'build/ashare/calendar.js')).href,
);
const { S5_EXECUTION_SUBSTITUTES } = await import(
  pathToFileURL(resolve(repoRoot, 'build/contracts/s5ExecutionOverlay.js')).href,
);
const { openPortfolioDb } = await import(
  pathToFileURL(resolve(repoRoot, 'build/portfolio/db.js')).href,
);
const { importSnapshot } = await import(
  pathToFileURL(resolve(repoRoot, 'build/portfolio/account.js')).href,
);
const { confirmRealAccount, initBaseline, setAccountCompleteness } = await import(
  pathToFileURL(resolve(repoRoot, 'build/portfolio/ledger.js')).href,
);
const { buildS5DomHrpReport, renderS5DomHrpMarkdown } = await import(
  pathToFileURL(resolve(repoRoot, 'build/portfolio/s5DomHrpEngine.js')).href,
);
const { recordS5AdmissionAction } = await import(
  pathToFileURL(resolve(repoRoot, 'build/portfolio/s5Policy.js')).href,
);
const { startS5Transition } = await import(
  pathToFileURL(resolve(repoRoot, 'build/portfolio/s5TransitionGlide.js')).href,
);
const { runPortfolioTool } = await import(
  pathToFileURL(resolve(repoRoot, 'build/portfolio/tools.js')).href,
);

function buildCalendarRange(startYmd, endYmd) {
  const days = [];
  const calRows = [];
  let cur = new Date(Date.UTC(
    Number(startYmd.slice(0, 4)),
    Number(startYmd.slice(4, 6)) - 1,
    Number(startYmd.slice(6, 8)),
  ));
  const end = new Date(Date.UTC(
    Number(endYmd.slice(0, 4)),
    Number(endYmd.slice(4, 6)) - 1,
    Number(endYmd.slice(6, 8)),
  ));
  let prevOpen = null;
  while (cur <= end) {
    const dow = cur.getUTCDay();
    const ymd = cur.toISOString().slice(0, 10).replace(/-/g, '');
    const isOpen = dow !== 0 && dow !== 6 ? 1 : 0;
    calRows.push({ cal_date: ymd, is_open: isOpen, pretrade_date: prevOpen ?? ymd });
    if (isOpen === 1) {
      days.push(ymd);
      prevOpen = ymd;
    }
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return { days, calRows };
}

function createS5Fixture(t, opts = {}) {
  const startYmd = opts.startYmd ?? '20260701';
  const endYmd = opts.endYmd ?? '20261231';
  const accountId = opts.accountId ?? 'real-main';
  const baselineDate = opts.baselineDate ?? '20261215';

  const dir = mkdtempSync(join(tmpdir(), 's5-implicit-gap-'));
  const asharePath = join(dir, 'ashare.sqlite');
  const portfolioPath = join(dir, 'portfolio.sqlite');
  const researchPath = join(dir, 'research.sqlite');
  const admissionDbPath = join(dir, 'admission.sqlite');

  const ashareDb = openAshareDb(asharePath);
  const portfolioDb = openPortfolioDb(portfolioPath, { marketPath: asharePath });
  const researchDb = new DatabaseSync(researchPath);

  t.after(() => {
    closeAshareDb();
    researchDb.close();
    portfolioDb.close();
    ashareDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const { days, calRows } = buildCalendarRange(startYmd, endYmd);
  upsertRows(ashareDb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

  const barRows = [];
  const adjRows = [];
  const navRows = [];
  const priceByCodeDate = new Map();

  for (let idx = 0; idx < S5_DOM_HRP_ALL_CODES.length; idx++) {
    const code = S5_DOM_HRP_ALL_CODES[idx];
    const isSub = Object.values(S5_EXECUTION_SUBSTITUTES).includes(code);
    const canIdx = isSub
      ? S5_DOM_HRP_ALL_CODES.indexOf(Object.entries(S5_EXECUTION_SUBSTITUTES).find(([, s]) => s === code)[0])
      : idx;
    let navPx = code === '511010.SH' || code === '511880.SH' ? 100.0 : 1.2 + canIdx * 0.15;
    for (let k = 0; k < days.length; k++) {
      const d = days[k];
      const baseRet = code === '511010.SH' || code === '511880.SH'
        ? 0.0001
        : Math.sin((k + 1) * (canIdx + 2) * 0.27) * 0.011 + 0.0003;
      const ret = isSub ? baseRet + Math.cos(k * 0.5) * 0.00015 : baseRet;
      navPx = Number((navPx * (1 + ret)).toFixed(4));
      priceByCodeDate.set(`${code}:${d}`, navPx);
      barRows.push({
        ts_code: code,
        trade_date: d,
        open: navPx,
        high: Number((navPx * 1.008).toFixed(4)),
        low: Number((navPx * 0.992).toFixed(4)),
        close: navPx,
        pre_close: navPx,
        change: 0,
        pct_chg: Number((ret * 100).toFixed(4)),
        vol: 100000,
        amount: 30000,
      });
      adjRows.push({ ts_code: code, trade_date: d, adj_factor: 1.0 });
      navRows.push({
        ts_code: code,
        ann_date: null,
        nav_date: d,
        unit_nav: navPx,
        accum_nav: navPx,
        adj_nav: navPx,
      });
    }
  }

  upsertRows(
    ashareDb,
    'fund_daily',
    ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'],
    barRows,
  );
  upsertRows(ashareDb, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], adjRows);
  upsertRows(ashareDb, 'fund_nav', ['ts_code', 'ann_date', 'nav_date', 'unit_nav', 'accum_nav', 'adj_nav'], navRows);

  const baselineIso = `${baselineDate.slice(0, 4)}-${baselineDate.slice(4, 6)}-${baselineDate.slice(6, 8)}`;
  const positions = opts.positions ?? [];
  const secMvCents = positions.reduce((s, p) => s + p.market_value_cents, 0);
  const cashCents = opts.cashCents ?? 10_000_000;
  const wealthCents = opts.wealthCents ?? 0;

  importSnapshot(portfolioDb, {
    snapshot_id: `snap-${baselineDate}`,
    as_of: baselineIso,
    source: 'synthetic-s5-test',
    note: 'fixture baseline',
    warnings: [],
    is_current: true,
    positions,
    totals: {
      total_assets_cents: secMvCents + cashCents + wealthCents,
      securities_mv_cents: secMvCents,
      cash_cents: cashCents,
      wealth_cents: wealthCents,
      unrealized_pnl_cents: 0,
    },
  }, { confirmCurrent: true });

  initBaseline(portfolioDb, accountId, {
    snapshotId: `snap-${baselineDate}`,
    asOf: baselineDate,
  });
  confirmRealAccount(portfolioDb, accountId, {
    confirm: true,
    confirmedBy: 'test-operator',
    note: 'synthetic real account verification',
  });

  recordS5AdmissionAction({
    action: 'GRANT',
    accountId,
    reason: 'live override test grant',
    operator: 'test-operator',
    validFrom: '2026-07-01T00:00:00Z',
    validUntil: '2027-12-31T23:59:59Z',
    admissionDbPath,
  });

  return {
    dir,
    accountId,
    asharePath,
    portfolioPath,
    researchPath,
    admissionDbPath,
    ashareDb,
    portfolioDb,
    researchDb,
    days,
    priceByCodeDate,
  };
}

function withPortfolioEnv(t, fx, fn) {
  const env = {
    ASHARE_PORTFOLIO_ENABLED: '1',
    ASHARE_DATA_DIR: fx.dir,
    ASHARE_DB_PATH: fx.asharePath,
    ASHARE_PORTFOLIO_DB_PATH: fx.portfolioPath,
    ASHARE_DAILY_BRIEF_DIR: join(fx.dir, 'briefs'),
  };
  const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  const restore = () => {
    closeAshareDb();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  return Promise.resolve().then(fn).finally(restore);
}

test('Test 1: implicit no-new-trades suppresses stale-snapshot risk noise in S5 & portfolio summary', async t => {
  const fx = createS5Fixture(t, { baselineDate: '20261215' });
  const reportedThrough = '20261215';
  const asOf = '20261218';

  setAccountCompleteness(fx.portfolioDb, fx.accountId, {
    as_of: reportedThrough,
    reported_events_through: reportedThrough,
    unreported_trade_risk: false,
    note: 'confirmed after last trade on 20261215',
  }, { confirm: true, recordedBy: 'test-operator' });

  const report = buildS5DomHrpReport({
    portfolioDb: fx.portfolioDb,
    ashareDb: fx.ashareDb,
    researchDb: fx.researchDb,
    accountId: fx.accountId,
    asOf,
    admissionDbPath: fx.admissionDbPath,
  });

  assert.equal(report.status, 'OK');
  assert.equal(report.broker_blocked, false);
  assert.equal(report.broker_blockers.length, 0);
  assert.equal(report.can_present_as_executable, true);

  // Raw field preserved for backward compatibility; effective & declaration expose implicit semantics
  assert.equal(report.account.unreported_trade_risk, true);
  assert.equal(report.account.effective_unreported_trade_risk, false);
  assert.equal(report.account.declaration.policy, 'implicit_no_new_trades_unless_reported');
  assert.equal(report.account.declaration.risk_basis, 'expired');
  assert.equal(report.account.declaration.blocks_execution, false);
  assert.equal(report.account.declaration.implicit_no_new_trades_assumed, true);
  assert.equal(report.account.declaration.reported_events_through, reportedThrough);
  assert.match(report.account.declaration.note, /默认自 20261215 之后无新增交易/);

  // No noisy account_snapshot_stale warning under implicit no-new-trades
  assert.equal(
    report.warnings.some(w => w.startsWith('account_snapshot_stale')),
    false,
    `unexpected account_snapshot_stale in warnings: ${JSON.stringify(report.warnings)}`,
  );

  // Markdown rendering uses calm implicit-no-new-trades phrasing
  const md = renderS5DomHrpMarkdown(report);
  assert.doesNotMatch(md, /未上报风险:\s*`?true`?/);
  assert.match(md, /事件申报: 默认无新增交易（最近确认至 20261215，不阻断执行）/);

  // Cross-check ashare_portfolio_summary additive event_completeness fields
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-18T12:20:00Z') });
  await withPortfolioEnv(t, fx, async () => {
    const res = await runPortfolioTool('ashare_portfolio_summary', {
      account_id: fx.accountId,
      as_of_trade_date: asOf,
      include_checks: true,
    });
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.status, 'OK');
    assert.equal(parsed.event_completeness.coverage, 'NOT_CONFIRMED_THROUGH_REPLAY_DATE');
    assert.equal(parsed.event_completeness.policy, 'implicit_no_new_trades_unless_reported');
    assert.equal(parsed.event_completeness.implicit_no_new_trades_assumed, true);
    assert.equal(parsed.event_completeness.blocks_execution, false);
    assert.equal(parsed.event_completeness.reported_events_through, reportedThrough);
  });
});

test('Test 2: explicit unreported_trade_risk STILL hard-blocks execution in S5 & summary', async t => {
  const fx = createS5Fixture(t, { baselineDate: '20261215' });
  const asOf = '20261218';

  setAccountCompleteness(fx.portfolioDb, fx.accountId, {
    as_of: asOf,
    reported_events_through: '20261215',
    unreported_trade_risk: true,
    note: 'manual trade not yet entered',
  }, { confirm: true, recordedBy: 'test-operator' });

  const report = buildS5DomHrpReport({
    portfolioDb: fx.portfolioDb,
    ashareDb: fx.ashareDb,
    researchDb: fx.researchDb,
    accountId: fx.accountId,
    asOf,
    admissionDbPath: fx.admissionDbPath,
  });

  assert.equal(report.broker_blocked, true);
  assert.ok(
    report.broker_blockers.some(b => b.code === 'unreported_trade_risk'),
    `expected unreported_trade_risk blocker, got ${JSON.stringify(report.broker_blockers)}`,
  );
  assert.equal(report.account.declaration.risk_basis, 'explicit');
  assert.equal(report.account.declaration.blocks_execution, true);
  assert.equal(report.account.declaration.implicit_no_new_trades_assumed, false);
  assert.equal(report.account.effective_unreported_trade_risk, true);
  assert.equal(report.can_present_as_executable, false);
  // Stale-snapshot warning is preserved when execution is explicitly blocked
  assert.ok(report.warnings.some(w => w.startsWith('account_snapshot_stale')));

  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-18T12:20:00Z') });
  await withPortfolioEnv(t, fx, async () => {
    const res = await runPortfolioTool('ashare_portfolio_summary', {
      account_id: fx.accountId,
      as_of_trade_date: asOf,
      include_checks: true,
    });
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.event_completeness.coverage, 'UNREPORTED_TRADE_RISK');
    assert.equal(parsed.event_completeness.blocks_execution, true);
    assert.equal(parsed.event_completeness.implicit_no_new_trades_assumed, false);
  });
});

test('Test 3: premium_gap_tracking tracks prolonged 25-day / 2-month-end block in BOTH REBALANCE and WAITING without altering HRP or orders', t => {
  // Choose an asOf that is a month-end so 25 consecutive trading days ending on 2026-12-31
  // covers BOTH 2026-11-30 (Nov month-end) and 2026-12-31 (Dec month-end) -> 2 missed month-ends!
  const fx = createS5Fixture(t, { baselineDate: '20261215', startYmd: '20260701', endYmd: '20261231' });
  const asOf = '20261231';
  assert.equal(lastTradingDayOfMonth(fx.ashareDb, asOf)?.last, true, '20261231 must be Dec month-end');
  assert.equal(lastTradingDayOfMonth(fx.ashareDb, '20261130')?.last, true, '20261130 must be Nov month-end');

  const asOfIdx = fx.days.indexOf(asOf);
  assert.ok(asOfIdx >= 30, 'need sufficient history before asOf');

  const blockedWindow = fx.days.slice(asOfIdx - 24, asOfIdx + 1); // exactly 25 consecutive open days
  assert.equal(blockedWindow.length, 25);
  assert.ok(blockedWindow.includes('20261130'), '25-day window must span Nov month-end 20261130');
  assert.ok(blockedWindow.includes('20261231'), '25-day window must include Dec month-end 20261231');

  const firstBlockedDate = blockedWindow[0];
  const targetCode = '159985.SZ';

  // Seed deterministic close & unit_nav trajectories on 159985.SZ so:
  // - On firstBlockedDate: close = 2.0900, unit_nav = 2.0000 (+450 bps > +400 bps -> blocked)
  // - Linearly drift to asOf: close = 2.3100, unit_nav = 2.2000 (+500 bps > +400 bps -> blocked)
  //   -> missed_nav_return_pct = (2.20 / 2.00 - 1) * 100 = +10.00%
  //   -> missed_price_return_pct = (2.31 / 2.09 - 1) * 100 = +10.53%
  const updateDaily = fx.ashareDb.prepare(
    'UPDATE fund_daily SET open = ?, high = ?, low = ?, close = ?, pre_close = ? WHERE ts_code = ? AND trade_date = ?',
  );
  const updateNav = fx.ashareDb.prepare(
    'UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?',
  );

  // Day before firstBlockedDate must NOT be blocked (premium = 0 bps)
  const dayBeforeFirst = fx.days[asOfIdx - 25];
  const prevClose = fx.priceByCodeDate.get(`${targetCode}:${dayBeforeFirst}`);
  updateNav.run(prevClose, prevClose, prevClose, targetCode, dayBeforeFirst);

  for (let i = 0; i < blockedWindow.length; i++) {
    const d = blockedWindow[i];
    const frac = i / (blockedWindow.length - 1);
    const navVal = Number((2.0 + 0.2 * frac).toFixed(4));
    const premMult = 1.045 + 0.005 * frac; // 1.045 (+450bps) -> 1.050 (+500bps)
    const closeVal = Number((navVal * premMult).toFixed(4));
    updateDaily.run(closeVal, closeVal, closeVal, closeVal, closeVal, targetCode, d);
    updateNav.run(navVal, navVal, navVal, targetCode, d);
  }

  setAccountCompleteness(fx.portfolioDb, fx.accountId, {
    as_of: '20261215',
    reported_events_through: '20261215',
    unreported_trade_risk: false,
  }, { confirm: true, recordedBy: 'test-operator' });

  // 3A: REBALANCE mode (month-end, zero holding in 159985.SZ)
  const rebalanceReport = buildS5DomHrpReport({
    portfolioDb: fx.portfolioDb,
    ashareDb: fx.ashareDb,
    researchDb: fx.researchDb,
    accountId: fx.accountId,
    asOf,
    admissionDbPath: fx.admissionDbPath,
  });

  assert.equal(rebalanceReport.cadence.rebalance_decision, 'REBALANCE');
  assert.ok(rebalanceReport.blocked_buys.some(b => b.ts_code === targetCode));
  assert.equal(rebalanceReport.premium_gap_tracking.observational_only, true);
  assert.equal(rebalanceReport.premium_gap_tracking.summary.tracked_count, 1);
  assert.equal(rebalanceReport.premium_gap_tracking.summary.prolonged_gap_count, 1);
  assert.equal(rebalanceReport.premium_gap_tracking.summary.max_consecutive_blocked_trade_days, 25);
  assert.equal(rebalanceReport.premium_gap_tracking.summary.max_missed_month_end_rebalances, 2);

  const itemReb = rebalanceReport.premium_gap_tracking.items.find(i => i.ts_code === targetCode);
  assert.ok(itemReb, '159985.SZ must be tracked in REBALANCE');
  assert.equal(itemReb.consecutive_blocked_trade_days, 25);
  assert.equal(itemReb.first_blocked_date, firstBlockedDate);
  assert.equal(itemReb.missed_month_end_rebalances, 2);
  assert.equal(itemReb.alert_level, 'PROLONGED_GAP');
  assert.equal(itemReb.lookback_truncated, false);
  assert.equal(itemReb.missed_nav_return_pct, 10);
  assert.equal(itemReb.missed_price_return_pct, 10.53);
  assert.ok(itemReb.final_target_weight > 0);
  assert.equal(itemReb.current_weight, 0);
  assert.ok(itemReb.final_weight_gap > 0);
  assert.ok(itemReb.final_gap_notional_cny > 0);

  const md = renderS5DomHrpMarkdown(rebalanceReport);
  assert.match(md, /\[PROLONGED_GAP\] `159985\.SZ`/);
  assert.match(md, /连续拦截 \*\*25\*\* 交易日/);
  assert.match(md, /错过月末调仓 \*\*2\*\* 次/);

  // 3B: WAITING mode (active transition glide scheduled in the future -> HOLD_OFF_CADENCE / WAITING)
  startS5Transition(fx.researchDb, {
    accountId: fx.accountId,
    tranches: 3,
    dates: ['20270105', '20270112', '20270119'],
    note: 'future glide tranche to test WAITING gap tracking',
  });

  const waitingReport = buildS5DomHrpReport({
    portfolioDb: fx.portfolioDb,
    ashareDb: fx.ashareDb,
    researchDb: fx.researchDb,
    accountId: fx.accountId,
    asOf,
    admissionDbPath: fx.admissionDbPath,
  });

  assert.equal(waitingReport.cadence.rebalance_decision, 'HOLD_OFF_CADENCE');
  assert.equal(waitingReport.transition_glide?.tranche_status, 'WAITING');
  assert.equal(waitingReport.legs.length, 0);
  assert.equal(waitingReport.blocked_buys.length, 0);

  // Even during WAITING, premium_gap_tracking STILL tracks 159985.SZ accurately!
  const itemWait = waitingReport.premium_gap_tracking.items.find(i => i.ts_code === targetCode);
  assert.ok(itemWait, '159985.SZ must STILL be tracked during WAITING');
  assert.equal(itemWait.consecutive_blocked_trade_days, 25);
  assert.equal(itemWait.first_blocked_date, firstBlockedDate);
  assert.equal(itemWait.missed_month_end_rebalances, 2);
  assert.equal(itemWait.alert_level, 'PROLONGED_GAP');
  assert.equal(itemWait.missed_nav_return_pct, 10);
  assert.equal(itemWait.missed_price_return_pct, 10.53);

  // 3C: Verify HRP target_weights & orders are 100% invariant to historical NAV gap length
  // (Keep identical close prices on all days, but set unit_nav = close on the 24 earlier days
  // so only asOf is blocked — HRP target_weights and legs must remain byte-for-byte identical!)
  const researchFresh = new DatabaseSync(':memory:');
  t.after(() => researchFresh.close());
  for (let i = 0; i < blockedWindow.length - 1; i++) {
    const d = blockedWindow[i];
    const row = fx.ashareDb.prepare('SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date = ?').get(targetCode, d);
    updateNav.run(row.close, row.close, row.close, targetCode, d);
  }
  const singleDayBlockReport = buildS5DomHrpReport({
    portfolioDb: fx.portfolioDb,
    ashareDb: fx.ashareDb,
    researchDb: researchFresh,
    accountId: fx.accountId,
    asOf,
    admissionDbPath: fx.admissionDbPath,
  });
  assert.deepEqual(singleDayBlockReport.allocation.target_weights, rebalanceReport.allocation.target_weights);
  assert.deepEqual(singleDayBlockReport.legs, rebalanceReport.legs);
  assert.equal(singleDayBlockReport.premium_gap_tracking.items[0].consecutive_blocked_trade_days, 1);
  assert.equal(singleDayBlockReport.premium_gap_tracking.items[0].missed_month_end_rebalances, 1);
  assert.equal(singleDayBlockReport.premium_gap_tracking.items[0].alert_level, 'WATCH');
});

test('Test 4: short 3-day non-month-end block emits ACTIVE_BLOCK with 0 missed month-ends', t => {
  const fx = createS5Fixture(t, { baselineDate: '20261215', startYmd: '20260701', endYmd: '20261231' });
  const asOf = '20261218'; // mid-month Friday (not month-end)
  assert.equal(lastTradingDayOfMonth(fx.ashareDb, asOf)?.last, false);

  const asOfIdx = fx.days.indexOf(asOf);
  const shortWindow = fx.days.slice(asOfIdx - 2, asOfIdx + 1); // 3 trading days: Dec 16, 17, 18
  assert.equal(shortWindow.length, 3);

  const targetCode = '159985.SZ';
  const updateNav = fx.ashareDb.prepare(
    'UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?',
  );
  for (const d of shortWindow) {
    const closePx = fx.priceByCodeDate.get(`${targetCode}:${d}`);
    const navLow = Number((closePx / 1.05).toFixed(4)); // +500 bps > +400 bps
    updateNav.run(navLow, navLow, navLow, targetCode, d);
  }

  setAccountCompleteness(fx.portfolioDb, fx.accountId, {
    as_of: '20261215',
    reported_events_through: '20261215',
    unreported_trade_risk: false,
  }, { confirm: true, recordedBy: 'test-operator' });

  const report = buildS5DomHrpReport({
    portfolioDb: fx.portfolioDb,
    ashareDb: fx.ashareDb,
    researchDb: fx.researchDb,
    accountId: fx.accountId,
    asOf,
    admissionDbPath: fx.admissionDbPath,
  });

  const item = report.premium_gap_tracking.items.find(i => i.ts_code === targetCode);
  assert.ok(item, '159985.SZ must be tracked on 3-day block');
  assert.equal(item.consecutive_blocked_trade_days, 3);
  assert.equal(item.first_blocked_date, shortWindow[0]);
  assert.equal(item.missed_month_end_rebalances, 0);
  assert.equal(item.alert_level, 'ACTIVE_BLOCK');
  assert.equal(report.premium_gap_tracking.summary.watch_count, 0);
  assert.equal(report.premium_gap_tracking.summary.prolonged_gap_count, 0);
});
