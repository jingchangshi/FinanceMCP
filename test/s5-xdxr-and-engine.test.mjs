import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const dir = mkdtempSync(join(tmpdir(), 'ashare-s5-engine-'));
const asharePath = join(dir, 'ashare.sqlite');
const researchPath = join(dir, 'research.sqlite');
const portfolioPath = join(dir, 'portfolio.sqlite');
const admissionDir = join(dir, 'private-admission');
mkdirSync(admissionDir, { recursive: true, mode: 0o700 });
chmodSync(admissionDir, 0o700);
const admissionPath = join(admissionDir, 's5-admission.sqlite');

process.env.ASHARE_DATA_DIR = dir;
process.env.ASHARE_DB_PATH = asharePath;
process.env.ASHARE_RESEARCH_DB_PATH = researchPath;
process.env.ASHARE_PORTFOLIO_DB_PATH = portfolioPath;
process.env.ASHARE_S5_ADMISSION_DB = admissionPath;
process.env.ASHARE_PRIVATE_PORTFOLIO_TOKEN = 'test-s5-private-token';
process.env.ASHARE_PORTFOLIO_ENABLED = '1';

const { openAshareDb, openResearchDb, upsertRows } = await import('../build/ashare/db.js');
const { backfillS5EtfHistory, resolveFundNavPremium } = await import('../build/ashare/etf.js');
const { xdxrReferencePreClose } = await import('../build/ashare/freeProviderRouter.js');
const { S5_DOM_HRP_RISK_CODES, S5_DOM_HRP_DEFENSIVE_CODES, S5_DOM_HRP_ALL_CODES } = await import('../build/ashare/etfDeclarations.js');
const { loadCausalEtfAdjustedReturns } = await import('../build/ashare/etfReturns.js');
const {
  S5_EXECUTION_SUBSTITUTES,
  S5_TRANSITION_FACTOR_PROXIES,
  S5_OVERLAY_EXTRA_CODES,
  S5_EXECUTION_OVERLAY_PAYLOAD,
  S5_EXECUTION_OVERLAY_SHA256,
} = await import('../build/contracts/s5ExecutionOverlay.js');
const { lastTradingDayOfMonth } = await import('../build/ashare/calendar.js');
const { openPortfolioDb } = await import('../build/portfolio/db.js');
const { importSnapshot } = await import('../build/portfolio/account.js');
const { confirmRealAccount, initBaseline, recordEvent } = await import('../build/portfolio/ledger.js');
const { defaultS5AdmissionDbPath, loadS5DomHrpPolicy, recordS5AdmissionAction } = await import('../build/portfolio/s5Policy.js');
const { StrategyAdmissionStore } = await import('../build/ashare/strategyAdmission.js');
const {
  buildS5DomHrpReport,
  computeS5TransitionStateHash,
  recordS5ShadowObservation,
  renderS5DomHrpMarkdown,
} = await import('../build/portfolio/s5DomHrpEngine.js');
const { writeDailyBrief } = await import('../build/portfolio/dailyBrief.js');
const {
  abortS5Transition,
  accelerateS5Transition,
  advanceS5Transition,
  buildLegacyExitSchedule,
  evaluateActiveS5Transition,
  startS5Transition,
} = await import('../build/portfolio/s5TransitionGlide.js');
const {
  S5_REPORT_TOOL_NAME,
  dispatchPrivateTool,
  dispatchTool,
  getAvailableToolList,
  getPrivateToolList,
  isToolAvailable,
} = await import('../build/dispatch.js');
const {
  S5_DOM_HRP_RELEASE,
  S5_DOM_HRP_RELEASE_SHA256,
  S5_DOM_HRP_CONTENT_HASH,
  S5_DOM_HRP_IMPLEMENTATION_SHA256,
} = await import('../build/contracts/generated/s5ActiveBundle.js');
const { weekdays } = await import('./ashare-fixture.mjs');

function buildFullMonthCalendar(startYmd, count) {
  const days = weekdays(startYmd, count);
  const firstMonth = days[0].slice(0, 6);
  const lastMonth = days.at(-1).slice(0, 6);
  const out = [];
  const d0 = new Date(Date.UTC(+firstMonth.slice(0, 4), +firstMonth.slice(4, 6) - 1, 1));
  const lastYear = +lastMonth.slice(0, 4);
  const lastM = +lastMonth.slice(4, 6);
  const dEnd = new Date(Date.UTC(lastYear, lastM, 0));
  const openSet = new Set(days);
  let prevOpen = null;
  for (let cur = new Date(d0); cur <= dEnd; cur.setUTCDate(cur.getUTCDate() + 1)) {
    const ymd = cur.toISOString().slice(0, 10).replace(/-/g, '');
    const isOpen = openSet.has(ymd) ? 1 : 0;
    out.push({ cal_date: ymd, is_open: isOpen, pretrade_date: prevOpen });
    if (isOpen === 1) prevOpen = ymd;
  }
  return { days, calRows: out };
}

test('XDXR category 1, 11, 12 reference pre-close and lastTradingDayOfMonth', () => {
  // Category 1: dividend 0.50 per 10 shares -> (3.00 * 10 - 0.50) / 10 = 2.95
  assert.equal(
    xdxrReferencePreClose({ date: '20260618', category: 1, fenhong: 0.5, peigujia: 0, songzhuangu: 0, peigu: 0, suogu: null }, 3.0),
    2.95,
  );
  // Category 11: 2-for-1 ETF split (suogu=2.0) -> 1.602 / 2.0 = 0.801
  assert.equal(
    xdxrReferencePreClose({ date: '20211025', category: 11, fenhong: null, peigujia: null, songzhuangu: null, peigu: null, suogu: 2.0 }, 1.602),
    0.801,
  );
  // Category 12: reverse split contraction (suogu=0.5) -> 2.0 / 0.5 = 4.0
  assert.equal(
    xdxrReferencePreClose({ date: '20230510', category: 12, fenhong: null, peigujia: null, songzhuangu: null, peigu: null, suogu: 0.5 }, 2.0),
    4.0,
  );
  // Sequential events on the same date: cat 1 dividend then cat 11 split
  const step1 = xdxrReferencePreClose({ date: '20260618', category: 1, fenhong: 1.0, peigujia: 0, songzhuangu: 0, peigu: 0, suogu: null }, 4.1);
  const step2 = xdxrReferencePreClose({ date: '20260618', category: 11, fenhong: null, peigujia: null, songzhuangu: null, peigu: null, suogu: 2.0 }, step1);
  assert.equal(step1, 4.0);
  assert.equal(step2, 2.0);
});

test('Causal ETF adjusted returns isolate future dates, preserve nulls, and report ineligible reasons', () => {
  const db = openAshareDb(join(dir, 'causal-returns-test.sqlite'));
  try {
    const { days, calRows } = buildFullMonthCalendar('20260701', 80);
    upsertRows(db, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

    // Pick a confirmed month-end date with >= 65 prior trading days
    let asOf = null;
    for (let i = 65; i < days.length - 2; i++) {
      const check = lastTradingDayOfMonth(db, days[i]);
      if (check?.last) {
        asOf = days[i];
        break;
      }
    }
    assert.ok(asOf, 'expected a month-end trading day in fixture');
    const futureDay = days[days.indexOf(asOf) + 1];

    const bars = [];
    const adjs = [];
    for (let idx = 0; idx < S5_DOM_HRP_RISK_CODES.length; idx++) {
      const code = S5_DOM_HRP_RISK_CODES[idx];
      let price = 1.0 + idx * 0.25;
      for (let t = 0; t < days.length; t++) {
        const d = days[t];
        // Inject huge jump after asOf to prove strict causality
        const wave = Math.sin((t + 1) * (idx + 1) * 0.31) * 0.012 + 0.0004;
        price = Number((price * (d > asOf ? 1.9 : (1 + wave))).toFixed(4));
        // Skip one bar mid-history for the last asset to test null preservation
        if (code === S5_DOM_HRP_RISK_CODES[7] && t === 10) continue;
        bars.push({
          ts_code: code,
          trade_date: d,
          open: price,
          high: price * 1.01,
          low: price * 0.99,
          close: price,
          pre_close: price,
          change: 0,
          pct_chg: 0,
          vol: 10000,
          amount: 5000,
        });
        adjs.push({ ts_code: code, trade_date: d, adj_factor: 1.0 + (t > 20 ? 0.05 * idx : 0) });
      }
    }
    upsertRows(db, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'], bars);
    upsertRows(db, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], adjs);

    const panel = loadCausalEtfAdjustedReturns(db, {
      codes: S5_DOM_HRP_RISK_CODES,
      asOf,
      lookbackTradeDays: 60,
      minEligibleAssets: 4,
    });
    assert.equal(panel.status, 'OK');
    assert.equal(panel.eligibleAssets.length, 8);
    assert.equal(panel.dates.length, 60);
    assert.ok(panel.dates.at(-1) <= asOf);
    assert.ok(!panel.dates.includes(futureDay));

    // Remove asOf bar & adj for one asset -> DEGRADED with exact reason
    db.prepare('DELETE FROM fund_daily WHERE ts_code = ? AND trade_date = ?').run('159980.SZ', asOf);
    db.prepare('DELETE FROM fund_adj WHERE ts_code = ? AND trade_date = ?').run('159985.SZ', asOf);
    const degraded = loadCausalEtfAdjustedReturns(db, {
      codes: S5_DOM_HRP_RISK_CODES,
      asOf,
      lookbackTradeDays: 60,
      minEligibleAssets: 4,
    });
    assert.equal(degraded.status, 'DEGRADED');
    assert.equal(degraded.ineligibleAssets.find(x => x.ts_code === '159980.SZ')?.reason, 'MISSING_ASOF_BAR');
    assert.equal(degraded.ineligibleAssets.find(x => x.ts_code === '159985.SZ')?.reason, 'MISSING_ADJ_FACTOR');
  } finally {
    db.close();
  }
});

test('StrategyAdmissionStore fail-closed lifecycle and permissions', () => {
  const freshAdmission = join(admissionDir, 'lifecycle-s5.sqlite');
  const before = loadS5DomHrpPolicy({ accountId: 'real-main', asOf: '20261130', admissionDbPath: freshAdmission });
  assert.equal(before.admissionStatus, 'SHADOW_ONLY');
  assert.equal(before.canExecuteLive, false);

  const granted = recordS5AdmissionAction({
    action: 'GRANT',
    accountId: 'real-main',
    reason: 'shadow phase passed',
    operator: 'tester',
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: '2099-01-01T00:00:00.000Z',
    admissionDbPath: freshAdmission,
  });
  assert.equal(granted.policy.admissionStatus, 'APPROVED_LIVE');
  assert.equal(granted.policy.canExecuteLive, true);
  assert.equal(statSync(admissionDir).mode & 0o777, 0o700);
  assert.equal(statSync(freshAdmission).mode & 0o777, 0o600);

  const suspended = recordS5AdmissionAction({
    action: 'SUSPEND',
    accountId: 'real-main',
    reason: 'pause test',
    operator: 'tester',
    admissionDbPath: freshAdmission,
  });
  assert.equal(suspended.policy.admissionStatus, 'SHADOW_ONLY');
  assert.equal(suspended.policy.canExecuteLive, false);

  const resumed = recordS5AdmissionAction({
    action: 'RESUME',
    accountId: 'real-main',
    reason: 'resume test',
    operator: 'tester',
    admissionDbPath: freshAdmission,
  });
  assert.equal(resumed.policy.admissionStatus, 'APPROVED_LIVE');
  assert.equal(resumed.policy.canExecuteLive, true);

  const revoked = recordS5AdmissionAction({
    action: 'REVOKE',
    accountId: 'real-main',
    reason: 'revoke test',
    operator: 'tester',
    admissionDbPath: freshAdmission,
  });
  assert.equal(revoked.policy.admissionStatus, 'SHADOW_ONLY');
  assert.equal(revoked.policy.canExecuteLive, false);
});

test('recordS5AdmissionAction normalizes ISO timestamps, rejects bad dates before DB creation, and resolves omitted operator', () => {
  const badDbPath = join(admissionDir, 'never-created-bad-date.sqlite');
  assert.throws(
    () => recordS5AdmissionAction({
      action: 'GRANT',
      accountId: 'real-main',
      reason: 'bad date guard',
      validFrom: 'not-a-date',
      validUntil: '2027-12-31T00:00:00Z',
      admissionDbPath: badDbPath,
    }),
    /invalid_admission_time/,
  );
  assert.equal(existsSync(badDbPath), false, 'invalid date must fail before creating admission DB file');

  const normDbPath = join(admissionDir, 'normalized-s5-admit.sqlite');
  const granted = recordS5AdmissionAction({
    action: 'GRANT',
    accountId: 'real-main',
    reason: 'iso normalization and default operator',
    validFrom: '2026-12-10T00:00:00Z',
    validUntil: '2027-12-31T00:00:00Z',
    admissionDbPath: normDbPath,
  });
  assert.equal(granted.recorded, 'GRANT');
  assert.equal(granted.policy.admissionStatus, 'APPROVED_LIVE');
  assert.equal(granted.policy.canExecuteLive, true);
  assert.equal(granted.policy.latestAdmissionValidFrom, '2026-12-10T00:00:00.000Z');
  assert.equal(granted.policy.latestAdmissionValidUntil, '2027-12-31T00:00:00.000Z');

  const store = new StrategyAdmissionStore(normDbPath, { readOnly: true });
  try {
    const events = store.history();
    assert.equal(events.length, 1);
    assert.equal(events[0].valid_from, '2026-12-10T00:00:00.000Z');
    assert.equal(events[0].valid_until, '2027-12-31T00:00:00.000Z');
    assert.equal(typeof events[0].operator, 'string');
    assert.ok(events[0].operator.trim().length > 0, 'omitted operator should resolve to non-empty operator');
  } finally {
    store.close();
  }
});

test('E2E S5 engine on ¥69,052 portfolio: Scheme B, legacy exit, T+1 lock, +3.0% NAV guard, shadow idempotency & MCP dispatch', async () => {
  const ashareDb = openAshareDb(asharePath);
  const portfolioDb = openPortfolioDb(portfolioPath, { marketPath: asharePath });
  const researchDb = openResearchDb(researchPath, asharePath);

  try {
    // Ensure distinct DB realpaths
    assert.notEqual(realpathSync(asharePath), realpathSync(researchPath));
    assert.notEqual(realpathSync(asharePath), realpathSync(portfolioPath));
    assert.notEqual(realpathSync(researchPath), realpathSync(portfolioPath));

    const { days, calRows } = buildFullMonthCalendar('20260701', 90);
    upsertRows(ashareDb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

    let asOf = null;
    for (let i = 66; i < days.length - 1; i++) {
      if (lastTradingDayOfMonth(ashareDb, days[i])?.last) {
        asOf = days[i];
        break;
      }
    }
    assert.ok(asOf, 'expected month-end date');
    const asOfDash = `${asOf.slice(0, 4)}-${asOf.slice(4, 6)}-${asOf.slice(6, 8)}`;
    const baselineDate = days[10];
    const baselineDash = `${baselineDate.slice(0, 4)}-${baselineDate.slice(4, 6)}-${baselineDate.slice(6, 8)}`;

    const allCodes = [...S5_DOM_HRP_RISK_CODES, ...S5_DOM_HRP_DEFENSIVE_CODES, '516080.SH', '560390.SH'];
    const barRows = [];
    const adjRows = [];
    const navRows = [];
    const closeOnAsOf = new Map();

    for (let idx = 0; idx < allCodes.length; idx++) {
      const code = allCodes[idx];
      let px = code === '511010.SH' || code === '511880.SH' ? 100.0 : 1.0 + idx * 0.15;
      for (let t = 0; t < days.length; t++) {
        const d = days[t];
        const ret = code === '511010.SH' || code === '511880.SH'
          ? 0.0001
          : Math.sin((t + 1) * (idx + 2) * 0.27) * 0.011 + 0.0003;
        px = Number((px * (1 + ret)).toFixed(4));
        if (d === asOf) closeOnAsOf.set(code, px);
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
          amount: 10000,
        });
        adjRows.push({ ts_code: code, trade_date: d, adj_factor: 1.0 });
        if (d <= asOf) {
          // Give 518880.SH (gold, typically high HRP weight) a +4.5% (+450bps > +400bps limit) premium on asOf
          const nav = (code === '518880.SH' && d === asOf)
            ? Number((px / 1.045).toFixed(4))
            : px;
          navRows.push({
            ts_code: code,
            ann_date: null,
            nav_date: d,
            unit_nav: nav,
            accum_nav: nav,
            adj_nav: nav,
          });
        }
      }
    }

    upsertRows(ashareDb, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'], barRows);
    upsertRows(ashareDb, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], adjRows);
    upsertRows(ashareDb, 'fund_nav', ['ts_code', 'ann_date', 'nav_date', 'unit_nav', 'accum_nav', 'adj_nav'], navRows);

    // Ephemeral ¥69,052 portfolio: 516080.SH legacy holding (~¥29,052) + ¥40,000 cash
    const legacyPriceMilli = Math.round(closeOnAsOf.get('516080.SH') * 1000);
    const legacyQty = Math.floor(2_905_200 / (legacyPriceMilli * 10)) * 100;
    const legacyMvCents = Math.round((legacyQty * legacyPriceMilli) / 10);
    const cashCents = 6_905_200 - legacyMvCents;

    importSnapshot(portfolioDb, {
      snapshot_id: 's5-test-snap-1',
      as_of: baselineDash,
      source: 'test_fixture',
      note: 'S5 E2E test ¥69,052',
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
        total_assets_cents: 6_905_200,
        securities_mv_cents: legacyMvCents,
        cash_cents: cashCents,
        wealth_cents: 0,
        unrealized_pnl_cents: 0,
      },
    }, { confirmCurrent: true, confirmedBy: 'test-user' });

    initBaseline(portfolioDb, 'real-main', {
      asOf: baselineDate,
      snapshotId: 's5-test-snap-1',
      cashCents,
    });
    confirmRealAccount(portfolioDb, 'real-main', { confirm: true, note: 'test confirm' });

    // Buy 560390.SH on asOf itself (T+1 locked -> sellable_quantity = 0)
    const t1PriceMilli = Math.round(closeOnAsOf.get('560390.SH') * 1000);
    const t1GrossCents = Math.round((500 * t1PriceMilli) / 10);
    recordEvent(portfolioDb, {
      event_id: 'buy-t1-legacy-1',
      account_id: 'real-main',
      event_type: 'TRADE_BUY',
      occurred_on: asOf,
      ts_code: '560390.SH',
      quantity: 500,
      price_milli: t1PriceMilli,
      gross_cents: t1GrossCents,
      fee_cents: 500,
      tax_cents: 0,
      source: 'synthetic',
    });

    // Deliberately omit account_completeness -> Scheme B must NOT block execution!
    const shadowReport = buildS5DomHrpReport({
      portfolioDb,
      ashareDb,
      researchDb,
      accountId: 'real-main',
      asOf,
      admissionDbPath: join(admissionDir, 'nonexistent-s5-admission.sqlite'),
    });

    assert.equal(shadowReport.status, 'OK');
    assert.equal(shadowReport.admission_status, 'SHADOW_ONLY');
    assert.equal(shadowReport.can_present_as_executable, false);
    assert.equal(shadowReport.broker_blocked, false, 'Scheme B unconfirmed no-trades must not block');
    assert.equal(shadowReport.cadence.rebalance_decision, 'REBALANCE');

    // New S5DomHrpReport metadata & summary fields
    assert.equal(shadowReport.expected_next_trade_date, days[days.indexOf(asOf) + 1]);
    assert.match(shadowReport.report_id, /^[0-9a-f]{64}$/);
    assert.equal(shadowReport.strategy.overlay_sha256, S5_EXECUTION_OVERLAY_SHA256);
    assert.equal(shadowReport.transition_state_hash, computeS5TransitionStateHash(null));
    assert.ok(!Number.isNaN(Date.parse(shadowReport.generated_at)), 'generated_at must be valid ISO timestamp');
    assert.match(shadowReport.generated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    const expectedSellGross = shadowReport.legs.filter(l => l.side === 'SELL').reduce((s, l) => s + l.gross_cents, 0);
    const expectedBuyGross = shadowReport.legs.filter(l => l.side === 'BUY').reduce((s, l) => s + l.gross_cents, 0);
    const expectedFees = shadowReport.legs.reduce(
      (s, l) => s + (l.fees.actual_fee_estimate_cents ?? (l.fees.commission_cents + l.fees.transfer_fee_cents + l.fees.stamp_duty_cents)),
      0,
    );
    assert.equal(shadowReport.summary.total_sell_gross_cents, expectedSellGross);
    assert.equal(shadowReport.summary.total_buy_gross_cents, expectedBuyGross);
    assert.equal(shadowReport.summary.estimated_fees_total_cents, expectedFees);
    assert.equal(
      shadowReport.summary.projected_securities_mv_cents,
      shadowReport.account.securities_mv_cents + expectedBuyGross - expectedSellGross,
    );
    assert.equal(shadowReport.summary.legacy_holdings_count, 2);
    assert.equal(shadowReport.summary.s5_risk_holdings_count, 0);

    // Legacy 516080.SH exited, 560390.SH T+1 locked
    const exitLeg = shadowReport.legs.find(l => l.action === 'EXIT_LEGACY' && l.ts_code === '516080.SH');
    assert.ok(exitLeg, 'expected EXIT_LEGACY leg for 516080.SH');
    assert.equal(exitLeg.shares, legacyQty);
    assert.equal(exitLeg.fees.commission_cents >= 500, true, 'Eastmoney normal ETF min ¥5 fee');
    assert.ok(
      shadowReport.skipped_legs.some(s => s.ts_code === '560390.SH' && s.reason === 'SKIPPED_T1_LOCKED'),
      'expected 560390.SH skipped due to T+1 lock',
    );

    // 518880.SH +4.5% premium blocked (> 400bps execution-overlay limit)
    assert.ok(
      shadowReport.blocked_buys.some(b => b.ts_code === '518880.SH' && b.reason === 'ETF_PREMIUM_ABOVE_LIMIT'),
      'expected 518880.SH blocked for +4.5% premium (> 400bps)',
    );
    assert.equal(shadowReport.legs.some(l => l.side === 'BUY' && l.ts_code === '518880.SH'), false);

    // Remaining buy legs have 100-share lots, >= ¥1000 notional, +200bps chase guard, funding tags
    const buyLegs = shadowReport.legs.filter(l => l.side === 'BUY');
    assert.ok(buyLegs.length > 0, 'expected at least one S5 buy leg');
    for (const leg of buyLegs) {
      assert.equal(leg.shares % 100, 0);
      assert.ok(leg.gross_cents >= 100_000);
      assert.equal(leg.buy_chase_guard_bps, 200);
      assert.ok(['CASH_READY', 'FUNDING_DEPENDENT_ON_SELLS'].includes(leg.funding_status));
    }

    // Markdown rendering
    const md = renderS5DomHrpMarkdown(shadowReport);
    assert.ok(md.includes('S5_DOM_HRP_CAP35_CASH'));
    assert.ok(md.includes(shadowReport.provenance_tag));

    // Shadow observation idempotency
    const obs1 = recordS5ShadowObservation(researchDb, shadowReport);
    assert.equal(obs1.inserted, true);
    assert.equal(obs1.duplicate, false);
    const obs2 = recordS5ShadowObservation(researchDb, shadowReport);
    assert.equal(obs2.inserted, false);
    assert.equal(obs2.duplicate, true);
    assert.equal(obs2.observation_id, obs1.observation_id);
    const obsCount = researchDb.prepare('SELECT COUNT(*) n FROM s5_shadow_observations').get().n;
    assert.equal(obsCount, 1);

    // Grant live admission -> can_present_as_executable becomes true
    recordS5AdmissionAction({
      action: 'GRANT',
      accountId: 'real-main',
      reason: 'E2E grant check',
      operator: 'tester',
      validFrom: '2026-01-01T00:00:00.000Z',
      validUntil: '2099-01-01T00:00:00.000Z',
      admissionDbPath: admissionPath,
    });
    const liveReport = buildS5DomHrpReport({
      portfolioDb,
      ashareDb,
      accountId: 'real-main',
      asOf,
      admissionDbPath: admissionPath,
      defensiveModeOverride: 'TREASURY_ETF',
    });
    assert.equal(liveReport.admission_status, 'APPROVED_LIVE');
    assert.equal(liveReport.can_present_as_executable, true);
    assert.equal(liveReport.config.defensive_reservoir_mode, 'TREASURY_ETF');

    // Public /mcp rejection & Private /private/mcp dispatch
    assert.equal(isToolAvailable(S5_REPORT_TOOL_NAME), false);
    assert.equal(getAvailableToolList().some(t => t.name === S5_REPORT_TOOL_NAME), false);
    await assert.rejects(
      () => dispatchTool(S5_REPORT_TOOL_NAME, { as_of: asOf }),
      /private_endpoint_required/,
    );
    assert.equal(getPrivateToolList().some(t => t.name === S5_REPORT_TOOL_NAME), true);

    const mcpJsonRes = await dispatchPrivateTool(S5_REPORT_TOOL_NAME, { account_id: 'real-main', as_of: asOf });
    const parsedMcp = JSON.parse(mcpJsonRes.content[0].text);
    assert.equal(parsedMcp.schema, 's5-dom-hrp-report/1.0');
    assert.equal(parsedMcp.as_of, asOf);
    assert.equal(parsedMcp.can_present_as_executable, true);

    const mcpMdRes = await dispatchPrivateTool(S5_REPORT_TOOL_NAME, { account_id: 'real-main', as_of: asOf, format: 'markdown' });
    assert.ok(mcpMdRes.content[0].text.includes('S5 国内 8-ETF Ward HRP'));

    // CLI E2E: portfolio-s5-report --output writes JSON and Markdown atomically (0700 dir, 0600 file)
    const cliOutDir = join(dir, 'cli-s5-briefs');
    const jsonOutPath = join(cliOutDir, `s5-${asOf}.json`);
    const mdOutPath = join(cliOutDir, `s5-${asOf}.md`);
    const cliEntry = join(REPO_ROOT, 'build', 'cli', 'ashareCli.js');

    const jsonCli = spawnSync(process.execPath, [
      cliEntry,
      'portfolio-s5-report',
      '--account', 'real-main',
      '--date', asOf,
      '--db', portfolioPath,
      '--market-db', asharePath,
      '--admission-db', admissionPath,
      '--format', 'json',
      '--output', jsonOutPath,
    ], { encoding: 'utf8' });
    assert.equal(jsonCli.status, 0, `JSON CLI failed: ${jsonCli.stderr}`);
    const jsonMeta = JSON.parse(jsonCli.stdout);
    assert.deepEqual(jsonMeta, {
      ok: true,
      output: jsonOutPath,
      as_of: asOf,
      account_id: 'real-main',
      admission_status: 'APPROVED_LIVE',
      rebalance_decision: 'REBALANCE',
    });
    assert.equal(statSync(cliOutDir).mode & 0o777, 0o700);
    assert.equal(statSync(jsonOutPath).mode & 0o777, 0o600);
    const writtenJson = JSON.parse(readFileSync(jsonOutPath, 'utf8'));
    assert.equal(writtenJson.schema, 's5-dom-hrp-report/1.0');
    assert.equal(writtenJson.as_of, asOf);
    assert.equal(writtenJson.account_id, 'real-main');

    const mdCli = spawnSync(process.execPath, [
      cliEntry,
      'portfolio-s5-report',
      '--account', 'real-main',
      '--date', asOf,
      '--db', portfolioPath,
      '--market-db', asharePath,
      '--admission-db', admissionPath,
      '--format', 'markdown',
      '--output', mdOutPath,
    ], { encoding: 'utf8' });
    assert.equal(mdCli.status, 0, `Markdown CLI failed: ${mdCli.stderr}`);
    const mdMeta = JSON.parse(mdCli.stdout);
    assert.deepEqual(mdMeta, {
      ok: true,
      output: mdOutPath,
      as_of: asOf,
      account_id: 'real-main',
      admission_status: 'APPROVED_LIVE',
      rebalance_decision: 'REBALANCE',
    });
    assert.equal(statSync(mdOutPath).mode & 0o777, 0o600);
    const writtenMd = readFileSync(mdOutPath, 'utf8');
    assert.ok(writtenMd.includes('S5_DOM_HRP_CAP35_CASH'));
    assert.ok(writtenMd.includes('S5 国内 8-ETF Ward HRP'));
    assert.deepEqual(
      readdirSync(cliOutDir).filter(name => name.includes('.tmp-')),
      [],
      'atomic output must not leave temp files behind',
    );
  } finally {
    researchDb.close();
    portfolioDb.close();
    ashareDb.close();
  }
});

test('Generated s5ActiveBundle contract matches signed TactiCore S5 v1.0.0 release JSON', () => {
  const releasePath = join(
    REPO_ROOT,
    'submodules',
    'TactiCore',
    'research',
    'ashare',
    'releases',
    's5_dom_hrp_cap35_release_v1.0.0.json',
  );
  const rawBytes = readFileSync(releasePath);
  const fileSha256 = createHash('sha256').update(rawBytes).digest('hex');
  const releaseJson = JSON.parse(rawBytes.toString('utf8'));

  assert.equal(S5_DOM_HRP_RELEASE_SHA256, fileSha256);
  assert.deepEqual(S5_DOM_HRP_RELEASE, releaseJson);
  assert.equal(S5_DOM_HRP_CONTENT_HASH, releaseJson.content_hash);
  assert.equal(S5_DOM_HRP_IMPLEMENTATION_SHA256, releaseJson.strategy.implementation_sha256);
});

test('defaultS5AdmissionDbPath resolves sibling of ASHARE_PORTFOLIO_DB_PATH when explicit admission envs are unset', () => {
  const savedS5 = process.env.ASHARE_S5_ADMISSION_DB;
  const savedShared = process.env.ASHARE_STRATEGY_ADMISSION_DB_PATH;
  const savedPortfolio = process.env.ASHARE_PORTFOLIO_DB_PATH;
  try {
    delete process.env.ASHARE_S5_ADMISSION_DB;
    delete process.env.ASHARE_STRATEGY_ADMISSION_DB_PATH;
    const customPortfolio = join(dir, 'custom-portfolio-dir', 'portfolio.sqlite');
    process.env.ASHARE_PORTFOLIO_DB_PATH = customPortfolio;
    assert.equal(defaultS5AdmissionDbPath(), join(dir, 'custom-portfolio-dir', 'strategy-admission.sqlite'));
  } finally {
    if (savedS5 === undefined) delete process.env.ASHARE_S5_ADMISSION_DB;
    else process.env.ASHARE_S5_ADMISSION_DB = savedS5;
    if (savedShared === undefined) delete process.env.ASHARE_STRATEGY_ADMISSION_DB_PATH;
    else process.env.ASHARE_STRATEGY_ADMISSION_DB_PATH = savedShared;
    if (savedPortfolio === undefined) delete process.env.ASHARE_PORTFOLIO_DB_PATH;
    else process.env.ASHARE_PORTFOLIO_DB_PATH = savedPortfolio;
  }
});

test('Partial-overlap transition: holding 518880.SH + legacy 516080.SH exits 516080.SH and adjusts delta on 518880.SH', () => {
  const pAsharePath = join(dir, 'ashare-partial.sqlite');
  const pPortfolioPath = join(dir, 'portfolio-partial.sqlite');
  const pAshareDb = openAshareDb(pAsharePath);
  const pPortfolioDb = openPortfolioDb(pPortfolioPath, { marketPath: pAsharePath });

  try {
    const { days, calRows } = buildFullMonthCalendar('20260701', 90);
    upsertRows(pAshareDb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

    let asOf = null;
    for (let i = 66; i < days.length - 1; i++) {
      if (lastTradingDayOfMonth(pAshareDb, days[i])?.last) {
        asOf = days[i];
        break;
      }
    }
    assert.ok(asOf, 'expected month-end date');
    const baselineDate = days[10];
    const baselineDash = `${baselineDate.slice(0, 4)}-${baselineDate.slice(4, 6)}-${baselineDate.slice(6, 8)}`;

    const allCodes = [...S5_DOM_HRP_RISK_CODES, ...S5_DOM_HRP_DEFENSIVE_CODES, '516080.SH'];
    const barRows = [];
    const adjRows = [];
    const navRows = [];
    const closeOnAsOf = new Map();

    for (let idx = 0; idx < allCodes.length; idx++) {
      const code = allCodes[idx];
      let px = code === '511010.SH' || code === '511880.SH' ? 100.0 : 1.0 + idx * 0.15;
      for (let t = 0; t < days.length; t++) {
        const d = days[t];
        const ret = code === '511010.SH' || code === '511880.SH'
          ? 0.0001
          : Math.sin((t + 1) * (idx + 2) * 0.27) * 0.011 + 0.0003;
        px = Number((px * (1 + ret)).toFixed(4));
        if (d === asOf) closeOnAsOf.set(code, px);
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
          amount: 10000,
        });
        adjRows.push({ ts_code: code, trade_date: d, adj_factor: 1.0 });
        if (d <= asOf) {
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
    }

    upsertRows(pAshareDb, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'], barRows);
    upsertRows(pAshareDb, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], adjRows);
    upsertRows(pAshareDb, 'fund_nav', ['ts_code', 'ann_date', 'nav_date', 'unit_nav', 'accum_nav', 'adj_nav'], navRows);

    // Hold overweight 518880.SH (~50% of ¥100,000 -> exceeds 35% cap -> REBALANCE_TRIM) + legacy 516080.SH (~20%) + cash (~30%)
    const goldPriceMilli = Math.round(closeOnAsOf.get('518880.SH') * 1000);
    const goldQty = Math.floor(5_000_000 / (goldPriceMilli * 10)) * 100;
    const goldMvCents = Math.round((goldQty * goldPriceMilli) / 10);

    const legacyPriceMilli = Math.round(closeOnAsOf.get('516080.SH') * 1000);
    const legacyQty = Math.floor(2_000_000 / (legacyPriceMilli * 10)) * 100;
    const legacyMvCents = Math.round((legacyQty * legacyPriceMilli) / 10);

    const cashCents = 10_000_000 - goldMvCents - legacyMvCents;

    importSnapshot(pPortfolioDb, {
      snapshot_id: 's5-partial-snap-1',
      as_of: baselineDash,
      source: 'test_fixture',
      note: 'S5 partial-overlap transition test',
      warnings: [],
      is_current: true,
      positions: [
        {
          ts_code: '518880.SH',
          name: '黄金ETF',
          quantity: goldQty,
          ref_price_milli: goldPriceMilli,
          ref_cost_milli: goldPriceMilli,
          market_value_cents: goldMvCents,
        },
        {
          ts_code: '516080.SH',
          name: '创新药ETF',
          quantity: legacyQty,
          ref_price_milli: legacyPriceMilli,
          ref_cost_milli: legacyPriceMilli,
          market_value_cents: legacyMvCents,
        },
      ],
      totals: {
        total_assets_cents: 10_000_000,
        securities_mv_cents: goldMvCents + legacyMvCents,
        cash_cents: cashCents,
        wealth_cents: 0,
        unrealized_pnl_cents: 0,
      },
    }, { confirmCurrent: true, confirmedBy: 'test-user' });

    initBaseline(pPortfolioDb, 'real-main', {
      asOf: baselineDate,
      snapshotId: 's5-partial-snap-1',
      cashCents,
    });
    confirmRealAccount(pPortfolioDb, 'real-main', { confirm: true, note: 'test confirm' });

    const report = buildS5DomHrpReport({
      portfolioDb: pPortfolioDb,
      ashareDb: pAshareDb,
      accountId: 'real-main',
      asOf,
      admissionDbPath: admissionPath,
    });

    assert.equal(report.status, 'OK');
    assert.equal(report.cadence.has_legacy_holdings, true);
    assert.equal(report.cadence.needs_initial_entry, false);
    assert.equal(report.cadence.rebalance_decision, 'REBALANCE');
    assert.equal(report.summary.legacy_holdings_count, 1);
    assert.equal(report.summary.s5_risk_holdings_count, 1);

    const goldHolding = report.holdings.find(h => h.ts_code === '518880.SH');
    assert.equal(goldHolding?.is_s5_risk, true);
    assert.equal(goldHolding?.is_legacy, false);

    const exitLegacy = report.legs.find(l => l.action === 'EXIT_LEGACY' && l.ts_code === '516080.SH');
    assert.ok(exitLegacy, 'expected EXIT_LEGACY leg for 516080.SH');
    assert.equal(exitLegacy.shares, legacyQty);

    const goldDelta = report.legs.find(
      l => l.ts_code === '518880.SH' && (l.action === 'REBALANCE_TRIM' || l.action === 'REBALANCE_ADD'),
    );
    assert.ok(goldDelta, 'expected delta adjustment leg (REBALANCE_TRIM or REBALANCE_ADD) on held 518880.SH');
    assert.equal(goldDelta.action, 'REBALANCE_TRIM');
    assert.ok(goldDelta.shares < goldQty, 'partial trim should keep target slice of 518880.SH');
  } finally {
    pPortfolioDb.close();
    pAshareDb.close();
  }
});

test('recordS5ShadowObservation revisions & strict conflict guard', () => {
  const revResearchPath = join(dir, 'research-revisions.sqlite');
  const revAshareStubPath = join(dir, 'ashare-revisions-stub.sqlite');
  const rdb = openResearchDb(revResearchPath, revAshareStubPath);

  const makeReport = ({
    accountId = 'real-main',
    asOf = '20261210',
    status = 'OK',
    admissionStatus = 'SHADOW_ONLY',
    totalAssetsCents = 6_905_200,
    l1Distance = 0.25,
    generatedAt = '2026-12-10T07:30:00.000Z',
  } = {}) => ({
    account_id: accountId,
    as_of: asOf,
    generated_at: generatedAt,
    status,
    admission_status: admissionStatus,
    strategy: {
      id: 'S5_DOM_HRP_CAP35_CASH',
      version: '1.0.0',
      content_hash: S5_DOM_HRP_CONTENT_HASH,
    },
    cadence: { rebalance_decision: 'REBALANCE' },
    allocation: {
      rebalance_triggered: true,
      l1_distance: l1Distance,
      defensive_overflow_weight: 0.1,
      target_weights: { '518880.SH': 0.35, '510300.SH': 0.55 },
    },
    account: { total_assets_cents: totalAssetsCents },
    config: { defensive_reservoir_mode: 'CASH' },
    legs: [],
  });

  try {
    // 1) Prior SHADOW_ONLY -> subsequent APPROVED_LIVE appends to revisions and leaves base row unchanged
    const shadowBase = makeReport({ asOf: '20261210', status: 'OK', admissionStatus: 'SHADOW_ONLY' });
    const baseObs = recordS5ShadowObservation(rdb, shadowBase);
    assert.equal(baseObs.inserted, true);
    assert.equal(baseObs.superseded, false);

    const liveRevised = makeReport({ asOf: '20261210', status: 'OK', admissionStatus: 'APPROVED_LIVE' });
    const rev1 = recordS5ShadowObservation(rdb, liveRevised);
    assert.equal(rev1.superseded, true);
    assert.equal(rev1.inserted, true);
    assert.equal(rev1.supersede_reason, 'admission_status_changed');
    assert.equal(rev1.parent_observation_id, baseObs.observation_id);

    const baseCount = rdb.prepare('SELECT COUNT(*) n FROM s5_shadow_observations WHERE as_of = ?').get('20261210').n;
    assert.equal(baseCount, 1);
    const baseRow = rdb.prepare('SELECT observation_id, admission_status, report_sha256 FROM s5_shadow_observations WHERE as_of = ?').get('20261210');
    assert.equal(baseRow.observation_id, baseObs.observation_id);
    assert.equal(baseRow.admission_status, 'SHADOW_ONLY');
    assert.equal(baseRow.report_sha256, baseObs.report_sha256);

    // Repeating identical revised report returns duplicate === true, superseded === true, same revision_id
    const rev1Dup = recordS5ShadowObservation(rdb, {
      ...liveRevised,
      generated_at: '2026-12-10T08:00:00.000Z',
    });
    assert.equal(rev1Dup.duplicate, true);
    assert.equal(rev1Dup.inserted, false);
    assert.equal(rev1Dup.superseded, true);
    assert.equal(rev1Dup.observation_id, rev1.observation_id);

    // 2) Prior NOT_READY (with APPROVED_LIVE) -> subsequent OK (with APPROVED_LIVE) -> prior_observation_not_ok
    const notReadyBase = makeReport({ asOf: '20261211', status: 'NOT_READY', admissionStatus: 'APPROVED_LIVE' });
    const nrObs = recordS5ShadowObservation(rdb, notReadyBase);
    assert.equal(nrObs.inserted, true);

    const okRevised = makeReport({ asOf: '20261211', status: 'OK', admissionStatus: 'APPROVED_LIVE' });
    const nrRev = recordS5ShadowObservation(rdb, okRevised);
    assert.equal(nrRev.superseded, true);
    assert.equal(nrRev.inserted, true);
    assert.equal(nrRev.supersede_reason, 'prior_observation_not_ok');
    assert.equal(nrRev.parent_observation_id, nrObs.observation_id);

    // 3) Conflicting OK report with identical admission_status and allowSupersede unset/false throws conflict
    const conflictBase = makeReport({ asOf: '20261212', status: 'OK', admissionStatus: 'APPROVED_LIVE', totalAssetsCents: 6_905_200 });
    recordS5ShadowObservation(rdb, conflictBase);

    const conflictingOk = makeReport({ asOf: '20261212', status: 'OK', admissionStatus: 'APPROVED_LIVE', totalAssetsCents: 7_000_000 });
    assert.throws(
      () => recordS5ShadowObservation(rdb, conflictingOk),
      /s5_shadow_observation_conflict/,
    );
    assert.throws(
      () => recordS5ShadowObservation(rdb, conflictingOk, { allowSupersede: false }),
      /s5_shadow_observation_conflict/,
    );

    // 4) Same conflicting OK report with { allowSupersede: true } appends cleanly with explicit_supersede
    const explicitRev = recordS5ShadowObservation(rdb, conflictingOk, { allowSupersede: true });
    assert.equal(explicitRev.superseded, true);
    assert.equal(explicitRev.inserted, true);
    assert.equal(explicitRev.supersede_reason, 'explicit_supersede');

    // 5) Overlay contract upgrade (overlay_sha256 changed, transition_state_hash unchanged) supersedes cleanly;
    //    subsequent conflict with same overlay_sha256 & transition_state_hash still throws s5_shadow_observation_conflict
    const overlayBase = {
      ...makeReport({ asOf: '20261213', status: 'OK', admissionStatus: 'APPROVED_LIVE' }),
      transition_state_hash: 'h-state-0',
      strategy: {
        id: 'S5_DOM_HRP_CAP35_CASH',
        version: '1.0.0',
        content_hash: S5_DOM_HRP_CONTENT_HASH,
        overlay_sha256: 'overlay-v1',
      },
    };
    const overlayObs = recordS5ShadowObservation(rdb, overlayBase);
    assert.equal(overlayObs.inserted, true);

    const overlayUpgraded = {
      ...overlayBase,
      strategy: {
        ...overlayBase.strategy,
        overlay_sha256: 'overlay-v2',
      },
    };
    const overlayRev = recordS5ShadowObservation(rdb, overlayUpgraded);
    assert.equal(overlayRev.superseded, true);
    assert.equal(overlayRev.inserted, true);
    assert.equal(overlayRev.supersede_reason, 'overlay_contract_upgraded');
    assert.equal(overlayRev.parent_observation_id, overlayObs.observation_id);

    assert.throws(
      () => recordS5ShadowObservation(rdb, { ...overlayUpgraded, account: { total_assets_cents: 7_100_000 } }),
      /s5_shadow_observation_conflict/,
    );
  } finally {
    rdb.close();
  }
});

test('backfillS5EtfHistory enforces pre-close vs post-close cutoff using deterministic nowMs', async () => {
  const bfDbPath = join(dir, 'ashare-backfill-nowms.sqlite');
  const bfDb = openAshareDb(bfDbPath);
  const testCode = '518880.SH';

  try {
    const { calRows } = buildFullMonthCalendar('20261201', 10);
    upsertRows(bfDb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

    const mockRouter = async (api) => {
      if (api === 'fund_daily') {
        return [
          { ts_code: testCode, trade_date: '20261209', open: 6.1, high: 6.15, low: 6.08, close: 6.12, pre_close: 6.09, change: 0.03, pct_chg: 0.49, vol: 10000, amount: 6120 },
          { ts_code: testCode, trade_date: '20261210', open: 6.13, high: 6.2, low: 6.11, close: 6.18, pre_close: 6.12, change: 0.06, pct_chg: 0.98, vol: 12000, amount: 7416 },
        ];
      }
      if (api === 'fund_adj') {
        return [
          { ts_code: testCode, trade_date: '20261209', adj_factor: 1.0 },
          { ts_code: testCode, trade_date: '20261210', adj_factor: 1.0 },
        ];
      }
      if (api === 'fund_nav') {
        return [
          { ts_code: testCode, ann_date: '20261209', nav_date: '20261209', unit_nav: 6.11, accum_nav: 6.11, adj_nav: 6.11 },
          { ts_code: testCode, ann_date: '20261210', nav_date: '20261210', unit_nav: 6.17, accum_nav: 6.17, adj_nav: 6.17 },
        ];
      }
      return [];
    };

    // Pre-close: 2026-12-10 13:50:00+08:00 (before 15:05 CST close)
    const preCloseMs = Date.parse('2026-12-10T13:50:00+08:00');
    const preSummary = await backfillS5EtfHistory(bfDb, mockRouter, {
      codes: [testCode],
      nowMs: preCloseMs,
    });
    assert.equal(preSummary.end_date, '20261209');
    const preDailyDates = bfDb.prepare('SELECT trade_date FROM fund_daily WHERE ts_code = ? ORDER BY trade_date').all(testCode).map(r => r.trade_date);
    const preAdjDates = bfDb.prepare('SELECT trade_date FROM fund_adj WHERE ts_code = ? ORDER BY trade_date').all(testCode).map(r => r.trade_date);
    assert.deepEqual(preDailyDates, ['20261209']);
    assert.deepEqual(preAdjDates, ['20261209']);
    assert.ok(preDailyDates.every(d => d <= '20261209'));
    assert.ok(preAdjDates.every(d => d <= '20261209'));

    // Post-close: 2026-12-10 15:10:00+08:00 (after 15:05 CST close)
    const postCloseMs = Date.parse('2026-12-10T15:10:00+08:00');
    const postSummary = await backfillS5EtfHistory(bfDb, mockRouter, {
      codes: [testCode],
      nowMs: postCloseMs,
    });
    assert.equal(postSummary.end_date, '20261210');
    const postDailyDates = bfDb.prepare('SELECT trade_date FROM fund_daily WHERE ts_code = ? ORDER BY trade_date').all(testCode).map(r => r.trade_date);
    const postAdjDates = bfDb.prepare('SELECT trade_date FROM fund_adj WHERE ts_code = ? ORDER BY trade_date').all(testCode).map(r => r.trade_date);
    const postNavDates = bfDb.prepare('SELECT nav_date FROM fund_nav WHERE ts_code = ? ORDER BY nav_date').all(testCode).map(r => r.nav_date);
    assert.deepEqual(postDailyDates, ['20261209', '20261210']);
    assert.deepEqual(postAdjDates, ['20261209', '20261210']);
    assert.deepEqual(postNavDates, ['20261209', '20261210']);
  } finally {
    bfDb.close();
  }
});

function seedFullS5MarketFixture(ashareDb, { days, asOf, extraCodes = [] }) {
  const allCodes = [...new Set([...S5_DOM_HRP_ALL_CODES, ...extraCodes])];
  const barRows = [];
  const adjRows = [];
  const navRows = [];
  const closeOnAsOf = new Map();

  for (let idx = 0; idx < allCodes.length; idx++) {
    const code = allCodes[idx];
    const isSub = Object.values(S5_EXECUTION_SUBSTITUTES).includes(code);
    // Keep substitute returns closely aligned to canonical returns so TE <= 0.02
    const canIdx = isSub
      ? allCodes.indexOf(Object.entries(S5_EXECUTION_SUBSTITUTES).find(([, s]) => s === code)[0])
      : idx;
    let px = code === '511010.SH' || code === '511880.SH' ? 100.0 : 1.0 + canIdx * 0.15;
    for (let t = 0; t < days.length; t++) {
      const d = days[t];
      const baseRet = code === '511010.SH' || code === '511880.SH'
        ? 0.0001
        : Math.sin((t + 1) * (canIdx + 2) * 0.27) * 0.011 + 0.0003;
      const ret = isSub ? baseRet + Math.cos(t * 0.5) * 0.0002 : baseRet;
      px = Number((px * (1 + ret)).toFixed(4));
      if (d === asOf) closeOnAsOf.set(code, px);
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
        vol: 100000,
        amount: isSub ? 30000 : 25000, // 30,000 * 1000 = ¥30,000,000 >= ¥20M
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

  upsertRows(ashareDb, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'], barRows);
  upsertRows(ashareDb, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], adjRows);
  upsertRows(ashareDb, 'fund_nav', ['ts_code', 'ann_date', 'nav_date', 'unit_nav', 'accum_nav', 'adj_nav'], navRows);
  return closeOnAsOf;
}

test('P0-1 Execution-layer same-index substitutes: pure L0 SHA-256, 4 objective checks, canonical+substitute L1 aggregation, and sell canonical first', () => {
  const expectedSha = createHash('sha256')
    .update(JSON.stringify(S5_EXECUTION_OVERLAY_PAYLOAD), 'utf8')
    .digest('hex');
  assert.equal(S5_EXECUTION_OVERLAY_SHA256, expectedSha);
  for (const c of S5_OVERLAY_EXTRA_CODES) {
    assert.ok(S5_DOM_HRP_ALL_CODES.includes(c), `${c} must be in S5_DOM_HRP_ALL_CODES`);
  }

  const subAsharePath = join(dir, 'ashare-p01-sub.sqlite');
  const subPortPath = join(dir, 'portfolio-p01-sub.sqlite');
  const aDb = openAshareDb(subAsharePath);
  const pDb = openPortfolioDb(subPortPath, { marketPath: subAsharePath });

  try {
    // 130 trading days so after excluding first 40 post-IPO days, >= 60 steady-state days remain before asOf
    const { days, calRows } = buildFullMonthCalendar('20260401', 130);
    upsertRows(aDb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);
    let asOf = null;
    for (let i = 105; i < days.length - 1; i++) {
      if (lastTradingDayOfMonth(aDb, days[i])?.last) {
        asOf = days[i];
        break;
      }
    }
    assert.ok(asOf);
    const baselineDate = days[10];
    const baselineDash = `${baselineDate.slice(0, 4)}-${baselineDate.slice(4, 6)}-${baselineDate.slice(6, 8)}`;

    const closeOnAsOf = seedFullS5MarketFixture(aDb, { days, asOf, extraCodes: ['516080.SH'] });

    // Force 159337.SZ to fail 20d turnover (null amount -> fail-safe false)
    aDb.prepare('UPDATE fund_daily SET amount = NULL WHERE ts_code = ? AND trade_date = ?').run('159337.SZ', asOf);
    // Force 159205.SZ to have high steady-state unit_nav tracking error (> 1.5% annualized)
    const teRows = aDb.prepare('SELECT nav_date, unit_nav FROM fund_nav WHERE ts_code = ? AND nav_date <= ? ORDER BY nav_date ASC').all('159205.SZ', asOf);
    const updNavStmt = aDb.prepare('UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?');
    const updCloseStmt = aDb.prepare('UPDATE fund_daily SET close = ? WHERE ts_code = ? AND trade_date = ?');
    for (let i = 0; i < teRows.length; i++) {
      const alt = Number((teRows[i].unit_nav * (i % 2 === 0 ? 1.01 : 0.99)).toFixed(4));
      updNavStmt.run(alt, alt, alt, '159205.SZ', teRows[i].nav_date);
      updCloseStmt.run(alt, '159205.SZ', teRows[i].nav_date);
    }

    // Hold substitute 159330.SZ + canonical 510300.SH overweight -> trim should sell canonical 510300.SH first!
    const px300 = Math.round(closeOnAsOf.get('510300.SH') * 1000);
    const px330 = Math.round(closeOnAsOf.get('159330.SZ') * 1000);
    const mv300 = Math.round((20000 * px300) / 10);
    const mv330 = Math.round((30000 * px330) / 10);
    const cashCents = 10_000_000 - mv300 - mv330;

    importSnapshot(pDb, {
      snapshot_id: 'snap-p01',
      as_of: baselineDash,
      source: 'test_fixture',
      note: 'P0-1 test',
      warnings: [],
      is_current: true,
      positions: [
        { ts_code: '510300.SH', name: '沪深300ETF', quantity: 20000, ref_price_milli: px300, ref_cost_milli: px300, market_value_cents: mv300 },
        { ts_code: '159330.SZ', name: '东财沪深300ETF', quantity: 30000, ref_price_milli: px330, ref_cost_milli: px330, market_value_cents: mv330 },
      ],
      totals: { total_assets_cents: 10_000_000, securities_mv_cents: mv300 + mv330, cash_cents: cashCents, wealth_cents: 0, unrealized_pnl_cents: 0 },
    }, { confirmCurrent: true, confirmedBy: 'tester' });
    initBaseline(pDb, 'real-main', { asOf: baselineDate, snapshotId: 'snap-p01', cashCents });
    confirmRealAccount(pDb, 'real-main', { confirm: true, note: 'test' });

    const report = buildS5DomHrpReport({
      portfolioDb: pDb,
      ashareDb: aDb,
      accountId: 'real-main',
      asOf,
      admissionDbPath: admissionPath,
    });
    assert.equal(report.status, 'OK');
    assert.equal(report.substitute_diagnostics.length, 3);

    const d300 = report.substitute_diagnostics.find(d => d.canonical_code === '510300.SH');
    assert.equal(d300.eligible_for_buy, true);
    assert.equal(d300.selected_buy_code, '159330.SZ');

    const d500 = report.substitute_diagnostics.find(d => d.canonical_code === '510500.SH');
    assert.equal(d500.eligible_for_buy, false);
    assert.equal(d500.checks.turnover_ok, false);
    assert.equal(d500.selected_buy_code, '510500.SH');

    const dGem = report.substitute_diagnostics.find(d => d.canonical_code === '159915.SZ');
    assert.equal(dGem.eligible_for_buy, false);
    assert.equal(dGem.checks.tracking_error_ok, false);
    assert.equal(dGem.selected_buy_code, '159915.SZ');

    // Held substitute maps to canonical 510300.SH and sums into current_weights['510300.SH']
    const h330 = report.holdings.find(h => h.ts_code === '159330.SZ');
    assert.equal(h330.is_s5_substitute, true);
    assert.equal(h330.is_legacy, false);
    assert.equal(h330.canonical_signal_code, '510300.SH');
    assert.equal(report.allocation.current_weights['159330.SZ'], undefined);
    assert.ok(Math.abs(report.allocation.current_weights['510300.SH'] - (mv300 + mv330) / 10_000_000) < 1e-6);

    // Trim must sell canonical 510300.SH first
    const trim300 = report.legs.find(l => l.side === 'SELL' && l.ts_code === '510300.SH');
    assert.ok(trim300, 'expected non-whitelist canonical 510300.SH sold first on trim');

    // Never buy both canonical and substitute in one rebalance
    const buyCodes = new Set(report.legs.filter(l => l.side === 'BUY').map(l => l.ts_code));
    for (const [can, sub] of Object.entries(S5_EXECUTION_SUBSTITUTES)) {
      assert.equal(buyCodes.has(can) && buyCodes.has(sub), false);
    }
  } finally {
    pDb.close();
    aDb.close();
  }
});

test('P0-2 Transition glide: bin-packing, 3-tranche w_k monotonicity, proxy offset, <=10 legs/tranche, CLI, and prospective_oos_days', () => {
  // Bin-packing preserves whole positions (< ¥20,000 never split) across tranches 1..K-1
  const schedule = buildLegacyExitSchedule([
    { ts_code: '159558.SZ', market_value_cents: 1_800_000 },
    { ts_code: '516080.SH', market_value_cents: 1_200_000 },
    { ts_code: '560390.SH', market_value_cents: 700_000 },
    { ts_code: '159549.SZ', market_value_cents: 2_500_000 }, // factor proxy -> excluded from pure legacy exit schedule!
  ], 3);
  assert.deepEqual(schedule['1'], ['159558.SZ']);
  assert.deepEqual(schedule['2'].sort(), ['516080.SH', '560390.SH']);
  assert.deepEqual(schedule['3'], []);

  const gAshare = join(dir, 'ashare-p02-glide.sqlite');
  const gPort = join(dir, 'portfolio-p02-glide.sqlite');
  const gResearch = join(dir, 'research-p02-glide.sqlite');
  const aDb = openAshareDb(gAshare);
  const pDb = openPortfolioDb(gPort, { marketPath: gAshare });
  const rDb = openResearchDb(gResearch, gAshare);

  try {
    const { days, calRows } = buildFullMonthCalendar('20260701', 90);
    upsertRows(aDb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);
    const d1 = days[72];
    const d2 = days[75];
    const d3 = days[78];
    const preD1 = days[71];
    const baselineDate = days[10];
    const baselineDash = `${baselineDate.slice(0, 4)}-${baselineDate.slice(4, 6)}-${baselineDate.slice(6, 8)}`;

    const closeD1 = seedFullS5MarketFixture(aDb, { days, asOf: d1, extraCodes: ['159558.SZ', '516080.SH'] });
    const pxProxy = Math.round(closeD1.get('159549.SZ') * 1000);
    const pxLegacy1 = Math.round(closeD1.get('159558.SZ') * 1000);
    const pxLegacy2 = Math.round(closeD1.get('516080.SH') * 1000);
    const mvProxy = Math.round((5000 * pxProxy) / 10);
    const mvL1 = Math.round((5000 * pxLegacy1) / 10);
    const mvL2 = Math.round((3000 * pxLegacy2) / 10);
    const cashCents = 10_000_000 - mvProxy - mvL1 - mvL2;

    importSnapshot(pDb, {
      snapshot_id: 'snap-p02',
      as_of: baselineDash,
      source: 'test_fixture',
      note: 'P0-2 glide',
      warnings: [],
      is_current: true,
      positions: [
        { ts_code: '159549.SZ', name: '红利低波100ETF', quantity: 5000, ref_price_milli: pxProxy, ref_cost_milli: pxProxy, market_value_cents: mvProxy },
        { ts_code: '159558.SZ', name: '半导体设备ETF', quantity: 5000, ref_price_milli: pxLegacy1, ref_cost_milli: pxLegacy1, market_value_cents: mvL1 },
        { ts_code: '516080.SH', name: '创新药ETF', quantity: 3000, ref_price_milli: pxLegacy2, ref_cost_milli: pxLegacy2, market_value_cents: mvL2 },
      ],
      totals: { total_assets_cents: 10_000_000, securities_mv_cents: mvProxy + mvL1 + mvL2, cash_cents: cashCents, wealth_cents: 0, unrealized_pnl_cents: 0 },
    }, { confirmCurrent: true, confirmedBy: 'tester' });
    initBaseline(pDb, 'real-main', { asOf: baselineDate, snapshotId: 'snap-p02', cashCents });
    confirmRealAccount(pDb, 'real-main', { confirm: true, note: 'test' });

    // Pre-glide report hashes before CLI start
    const beforeStartReport = buildS5DomHrpReport({
      portfolioDb: pDb,
      ashareDb: aDb,
      researchDb: rDb,
      accountId: 'real-main',
      asOf: d1,
      admissionDbPath: admissionPath,
    });
    assert.equal(beforeStartReport.strategy.overlay_sha256, S5_EXECUTION_OVERLAY_SHA256);
    assert.equal(beforeStartReport.transition_state_hash, computeS5TransitionStateHash(null));

    // Pre-glide shadow observation recorded BEFORE portfolio-s5-glide start
    const obsBeforeStart = recordS5ShadowObservation(rDb, beforeStartReport);
    assert.equal(obsBeforeStart.inserted, true);
    assert.equal(obsBeforeStart.superseded, false);

    // Pre-seed cached daily-briefs/s5-<d1>.json in dirname(gPort)/daily-briefs (with ASHARE_DAILY_BRIEF_DIR unset)
    const glideBriefPath = join(dir, 'daily-briefs', `s5-${d1}.json`);
    writeDailyBrief(glideBriefPath, beforeStartReport);

    // CLI start: automatically refreshes existing s5-<d1>.json
    const cliEntry = join(REPO_ROOT, 'build', 'cli', 'ashareCli.js');
    const cliEnv = { ...process.env };
    delete cliEnv.ASHARE_DAILY_BRIEF_DIR;
    const cliStart = spawnSync(process.execPath, [
      cliEntry,
      'portfolio-s5-glide',
      'start',
      '--account', 'real-main',
      '--tranches', '3',
      '--dates', `${d1},${d2},${d3}`,
      '--date', d1,
      '--note', 'start 3-tranche glide',
      '--db', gPort,
      '--market-db', gAshare,
      '--research-db', gResearch,
      '--admission-db', admissionPath,
    ], { encoding: 'utf8', env: cliEnv });
    assert.equal(cliStart.status, 0, cliStart.stderr);
    const started = JSON.parse(cliStart.stdout);
    assert.equal(started.action, 'START');
    assert.equal(started.tranche_index, 1);
    assert.equal(started.total_tranches, 3);
    assert.equal(started.brief_cache_refreshed, true);
    assert.equal(started.refreshed_brief_date, d1);

    const refreshedAfterStart = JSON.parse(readFileSync(glideBriefPath, 'utf8'));
    assert.equal(refreshedAfterStart.transition_glide?.tranche_index, 1);
    assert.notEqual(refreshedAfterStart.transition_state_hash, beforeStartReport.transition_state_hash);
    assert.notEqual(refreshedAfterStart.report_id, beforeStartReport.report_id);

    // Before d1 -> HOLD_OFF_CADENCE (no auto-execution early!)
    const preReport = buildS5DomHrpReport({
      portfolioDb: pDb,
      ashareDb: aDb,
      researchDb: rDb,
      accountId: 'real-main',
      asOf: preD1,
      admissionDbPath: admissionPath,
    });
    assert.equal(preReport.cadence.rebalance_decision, 'HOLD_OFF_CADENCE');
    assert.equal(preReport.legs.length, 0);
    assert.equal(preReport.transition_glide.is_tranche_due, false);

    // On d1 -> Tranche 1 due: exits 159558.SZ ONLY, keeps 516080.SH deferred, keeps 159549.SZ proxy, <= 10 legs
    const r1 = buildS5DomHrpReport({
      portfolioDb: pDb,
      ashareDb: aDb,
      researchDb: rDb,
      accountId: 'real-main',
      asOf: d1,
      admissionDbPath: admissionPath,
    });
    assert.equal(r1.cadence.rebalance_decision, 'REBALANCE');
    assert.equal(r1.strategy.overlay_sha256, S5_EXECUTION_OVERLAY_SHA256);
    assert.notEqual(r1.transition_state_hash, beforeStartReport.transition_state_hash);
    assert.notEqual(r1.report_id, beforeStartReport.report_id);
    assert.equal(r1.transition_state_hash, refreshedAfterStart.transition_state_hash);
    assert.equal(r1.report_id, refreshedAfterStart.report_id);
    assert.ok(r1.legs.length <= 10, 'tranche leg count must be <= 10');
    assert.equal(r1.legs.some(l => l.action === 'EXIT_LEGACY' && l.ts_code === '159558.SZ'), true);
    assert.equal(r1.legs.some(l => l.ts_code === '516080.SH'), false, 'deferred legacy must stay untouched in tranche 1');
    assert.equal(r1.legs.some(l => l.ts_code === '159549.SZ'), false, 'factor proxy must stay held in tranche 1');
    const h516 = r1.holdings.find(h => h.ts_code === '516080.SH');
    assert.equal(h516.is_deferred_legacy, true);
    const hProxy = r1.holdings.find(h => h.ts_code === '159549.SZ');
    assert.equal(hProxy.is_transition_proxy, true);
    // Monotonic tranche target w_1 <= w_star when increasing from 0
    for (const c of S5_DOM_HRP_RISK_CODES) {
      const wk = r1.transition_glide.tranche_target_weights[c];
      const wStar = r1.allocation.target_weights[c] ?? 0;
      const wCur = r1.allocation.current_weights[c] ?? 0;
      if (wStar >= wCur) assert.ok(wk >= wCur - 1e-9 && wk <= wStar + 1e-9);
      else assert.ok(wk <= wCur + 1e-9 && wk >= wStar - 1e-9);
    }

    // Record shadow observation after startS5Transition -> appends transition_state_changed revision without conflict,
    // while identical status + admission_status + transition_state_hash + overlay_sha256 still throws conflict
    const obsAfterStart = recordS5ShadowObservation(rDb, r1);
    assert.equal(obsAfterStart.superseded, true);
    assert.equal(obsAfterStart.inserted, true);
    assert.equal(obsAfterStart.supersede_reason, 'transition_state_changed');
    assert.equal(obsAfterStart.parent_observation_id, obsBeforeStart.observation_id);
    assert.throws(
      () => recordS5ShadowObservation(rDb, {
        ...r1,
        account: { ...r1.account, total_assets_cents: r1.account.total_assets_cents + 10_000 },
      }),
      /s5_shadow_observation_conflict/,
    );

    // Accelerate to final tranche K=3 -> exits 159549.SZ proxy + remaining legacy cleanly
    const accRes = accelerateS5Transition(rDb, { accountId: 'real-main', asOf: d2, note: 'accelerate to final' });
    assert.equal(accRes.state.tranche_index, 3);
    assert.equal(accRes.state.is_tranche_due, true);

    const rFinal = buildS5DomHrpReport({
      portfolioDb: pDb,
      ashareDb: aDb,
      researchDb: rDb,
      accountId: 'real-main',
      asOf: d2,
      admissionDbPath: admissionPath,
    });
    assert.equal(rFinal.strategy.prospective_oos_days, 1);
    assert.equal(rFinal.legs.some(l => l.action === 'EXIT_LEGACY' && l.ts_code === '159549.SZ'), true, 'proxy must exit at final tranche K');
    assert.equal(rFinal.legs.some(l => l.action === 'EXIT_LEGACY' && l.ts_code === '516080.SH'), true, 'remaining legacy must exit at final tranche K');

    // Advance past K=3 via CLI -> refreshes existing s5-<d2>.json, and advance/abort with no file returns brief_cache_refreshed: false
    const d2BriefPath = join(dir, 'daily-briefs', `s5-${d2}.json`);
    writeDailyBrief(d2BriefPath, rFinal);
    const cliAdvance = spawnSync(process.execPath, [
      cliEntry,
      'portfolio-s5-glide',
      'advance',
      '--account', 'real-main',
      '--date', d2,
      '--note', 'completed',
      '--db', gPort,
      '--market-db', gAshare,
      '--research-db', gResearch,
      '--admission-db', admissionPath,
    ], { encoding: 'utf8', env: cliEnv });
    assert.equal(cliAdvance.status, 0, cliAdvance.stderr);
    const advOut = JSON.parse(cliAdvance.stdout);
    assert.equal(advOut.state.status, 'COMPLETED');
    assert.equal(advOut.brief_cache_refreshed, true);
    assert.equal(advOut.refreshed_brief_date, d2);
    const refreshedAfterAdv = JSON.parse(readFileSync(d2BriefPath, 'utf8'));
    assert.equal(refreshedAfterAdv.transition_glide?.status, 'COMPLETED');
    assert.notEqual(refreshedAfterAdv.transition_state_hash, rFinal.transition_state_hash);
    assert.notEqual(refreshedAfterAdv.report_id, rFinal.report_id);
    assert.equal(evaluateActiveS5Transition(rDb, 'real-main', d3).status, 'COMPLETED');

    startS5Transition(rDb, { accountId: 'real-main', tranches: 3, dates: [d1, d2, d3], note: 'second cycle' });
    const aborted = abortS5Transition(rDb, { accountId: 'real-main', note: 'manual abort' });
    assert.equal(aborted.state.status, 'ABORTED');
  } finally {
    rDb.close();
    pDb.close();
    aDb.close();
  }
});

test('Glide tranche anchored to scheduled-date replay: no daily re-step after fills, pending-advance status, tranche 2 uses its own anchor', () => {
  const gAshare = join(dir, 'ashare-glide-anchor.sqlite');
  const gPort = join(dir, 'portfolio-glide-anchor.sqlite');
  const gResearch = join(dir, 'research-glide-anchor.sqlite');
  const aDb = openAshareDb(gAshare);
  const pDb = openPortfolioDb(gPort, { marketPath: gAshare });
  const rDb = openResearchDb(gResearch, gAshare);
  const build = (asOf) => buildS5DomHrpReport({
    portfolioDb: pDb,
    ashareDb: aDb,
    researchDb: rDb,
    accountId: 'real-main',
    asOf,
    admissionDbPath: admissionPath,
  });
  const legKey = (l) => `${l.action}|${l.side}|${l.ts_code}`;

  try {
    const { days, calRows } = buildFullMonthCalendar('20260701', 90);
    upsertRows(aDb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);
    const d1 = days[72];
    const d2 = days[76];
    const d3 = days[80];
    const dPlus1 = days[73];
    const dFill = days[74];
    const baselineDate = days[10];
    const baselineDash = `${baselineDate.slice(0, 4)}-${baselineDate.slice(4, 6)}-${baselineDate.slice(6, 8)}`;

    const closeD1 = seedFullS5MarketFixture(aDb, { days, asOf: d1, extraCodes: ['159558.SZ'] });
    const pxLegacy = Math.round(closeD1.get('159558.SZ') * 1000);
    const mvLegacy = Math.round((5000 * pxLegacy) / 10);
    const cashCents = 20_000_000 - mvLegacy;
    importSnapshot(pDb, {
      snapshot_id: 'snap-glide-anchor',
      as_of: baselineDash,
      source: 'test_fixture',
      note: 'glide anchor',
      warnings: [],
      is_current: true,
      positions: [
        { ts_code: '159558.SZ', name: '半导体设备ETF', quantity: 5000, ref_price_milli: pxLegacy, ref_cost_milli: pxLegacy, market_value_cents: mvLegacy },
      ],
      totals: { total_assets_cents: 20_000_000, securities_mv_cents: mvLegacy, cash_cents: cashCents, wealth_cents: 0, unrealized_pnl_cents: 0 },
    }, { confirmCurrent: true, confirmedBy: 'tester' });
    initBaseline(pDb, 'real-main', { asOf: baselineDate, snapshotId: 'snap-glide-anchor', cashCents });
    confirmRealAccount(pDb, 'real-main', { confirm: true, note: 'test' });

    startS5Transition(rDb, {
      accountId: 'real-main',
      tranches: 3,
      dates: [d1, d2, d3],
      legacyPositions: [{ ts_code: '159558.SZ', market_value_cents: mvLegacy }],
      note: 'anchor glide',
    });

    // On the anchor date itself, w_base == today's weights -> identical to the classic 1/(K-k+1) step.
    const rD1 = build(d1);
    assert.equal(rD1.cadence.rebalance_decision, 'REBALANCE');
    assert.equal(rD1.transition_glide.anchor_date, d1);
    assert.equal(rD1.transition_glide.tranche_status, 'TRANCHE_DUE');
    for (const c of S5_DOM_HRP_RISK_CODES) {
      const wCur = rD1.allocation.current_weights[c] ?? 0;
      const wStar = rD1.allocation.target_weights[c] ?? 0;
      const expected = wCur + (wStar - wCur) / 3;
      assert.ok(Math.abs(rD1.transition_glide.tranche_target_weights[c] - expected) < 1e-9, `${c} anchor-day step`);
      assert.ok(Math.abs((rD1.transition_glide.base_weights[c] ?? 0) - wCur) < 1e-9, `${c} anchor-day w_base`);
    }

    // d1+1, before execution: same tranche-1 legs (same set of actions/codes).
    const rBefore = build(dPlus1);
    assert.equal(rBefore.cadence.rebalance_decision, 'REBALANCE');
    assert.equal(rBefore.transition_glide.anchor_date, d1);
    const tranche1Buys = rBefore.legs.filter(l => l.side === 'BUY');
    assert.ok(tranche1Buys.length >= 2, 'tranche 1 must buy several S5 legs');
    assert.deepEqual(rBefore.legs.map(legKey).sort(), rD1.legs.map(legKey).sort());
    assert.ok(rBefore.legs.some(l => l.action === 'EXIT_LEGACY' && l.ts_code === '159558.SZ'));

    // Record fills matching tranche-1 legs (executed on the next trading day).
    let n = 0;
    for (const leg of rBefore.legs) {
      const tax = leg.fees.stamp_duty_cents ?? 0;
      const fee = actualFeeCentsForTest(leg.fees) - tax;
      recordEvent(pDb, {
        event_id: `glide-anchor-fill-${n++}`,
        account_id: 'real-main',
        event_type: leg.side === 'BUY' ? 'TRADE_BUY' : 'TRADE_SELL',
        occurred_on: dFill,
        ts_code: leg.ts_code,
        quantity: leg.shares,
        price_milli: leg.ref_price_milli,
        gross_cents: leg.gross_cents,
        fee_cents: fee,
        tax_cents: tax,
        source: 'synthetic',
      });
    }

    // Next day without `advance`: must NOT compute another 1/3 step.
    const rAfter = build(dFill);
    assert.equal(rAfter.transition_glide.tranche_index, 1);
    assert.equal(rAfter.transition_glide.anchor_date, d1);
    const reBuys = rAfter.legs.filter(l => l.side === 'BUY');
    assert.deepEqual(reBuys.map(l => `${l.ts_code}:${l.gross_cents}`), [], 'executed tranche must not re-step buys daily');
    assert.equal(rAfter.legs.length, 0);
    assert.equal(rAfter.transition_glide.tranche_status, 'TRANCHE_EXECUTED_PENDING_ADVANCE');
    assert.ok(rAfter.warnings.some(w => w.includes('portfolio-s5-glide advance')));
    assert.equal(rAfter.transition_state_hash, rBefore.transition_state_hash, 'hash depends on events (anchor date), not weights');

    // Advance -> tranche 2 computes from its own anchor (d2), base = post-fill state.
    advanceS5Transition(rDb, { accountId: 'real-main', note: 'tranche 1 done', asOf: d2 });
    const preD2 = build(days[75]);
    assert.equal(preD2.transition_glide.tranche_index, 2);
    assert.equal(preD2.transition_glide.tranche_status, 'WAITING');
    assert.equal(preD2.legs.length, 0);
    const rD2 = build(d2);
    assert.equal(rD2.transition_glide.tranche_index, 2);
    assert.equal(rD2.transition_glide.anchor_date, d2);
    assert.equal(rD2.transition_glide.tranche_status, 'TRANCHE_DUE');
    assert.notEqual(rD2.transition_state_hash, rAfter.transition_state_hash);
    for (const c of S5_DOM_HRP_RISK_CODES) {
      const wCur = rD2.allocation.current_weights[c] ?? 0;
      const wStar = rD2.allocation.target_weights[c] ?? 0;
      assert.ok(Math.abs((rD2.transition_glide.base_weights[c] ?? 0) - wCur) < 1e-9, `${c} tranche-2 w_base`);
      assert.ok(Math.abs(rD2.transition_glide.tranche_target_weights[c] - (wCur + (wStar - wCur) / 2)) < 1e-9, `${c} tranche-2 step`);
    }
    assert.ok(rD2.legs.some(l => l.side === 'BUY'), 'tranche 2 must produce new buys');
  } finally {
    rDb.close();
    pDb.close();
    aDb.close();
  }
});

function actualFeeCentsForTest(fees) {
  return fees.actual_fee_estimate_cents
    ?? (fees.commission_cents + fees.transfer_fee_cents + fees.stamp_duty_cents);
}

test('P0-3, P0-4, P0-5, P0-7, P0-8: EXIT_LEGACY_ONLY, odd-lot liquidation, unmanaged codes, domestic_etf same-date NAV & hysteresis, B2 partial freeze, B3 incomplete cal, wealth redemption & live_override', () => {
  const aPath = join(dir, 'ashare-p03-p08.sqlite');
  const pPath = join(dir, 'portfolio-p03-p08.sqlite');
  const aDb = openAshareDb(aPath);
  const pDb = openPortfolioDb(pPath, { marketPath: aPath });

  try {
    const { days, calRows } = buildFullMonthCalendar('20260701', 90);
    upsertRows(aDb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

    // Pick a NON-month-end trading day >= index 70
    let nonMonthEnd = null;
    for (let i = 70; i < days.length - 5; i++) {
      const mc = lastTradingDayOfMonth(aDb, days[i]);
      if (mc && mc.last === false) {
        nonMonthEnd = days[i];
        break;
      }
    }
    assert.ok(nonMonthEnd, 'expected non-month-end trading day');
    const nmeIdx = days.indexOf(nonMonthEnd);
    const baselineDate = days[10];
    const baselineDash = `${baselineDate.slice(0, 4)}-${baselineDate.slice(4, 6)}-${baselineDate.slice(6, 8)}`;

    const closeMap = seedFullS5MarketFixture(aDb, { days, asOf: nonMonthEnd, extraCodes: ['516080.SH', '159241.SZ'] });

    // Hold:
    // - S5 risk 518880.SH (so s5RiskHeldMvCents > 0)
    // - Legacy 516080.SH with odd lot 550 shares (must liquidate all 550 shares, lots=6!)
    // - Unmanaged 159241.SZ (excluded from liquidation and drift!)
    // - Wealth ¥30,000 + Cash ¥5,000 -> BUY legs need wealth redemption!
    const pxGold = Math.round(closeMap.get('518880.SH') * 1000);
    const pxLeg = Math.round(closeMap.get('516080.SH') * 1000);
    const pxUnm = Math.round(closeMap.get('159241.SZ') * 1000);
    const mvGold = Math.round((2000 * pxGold) / 10);
    const mvLeg = Math.round((550 * pxLeg) / 10);
    const mvUnm = Math.round((3000 * pxUnm) / 10);
    const cashCents = 500_000;
    const wealthCents = 3_000_000;

    importSnapshot(pDb, {
      snapshot_id: 'snap-p03',
      as_of: baselineDash,
      source: 'test_fixture',
      note: 'P0-3..8',
      warnings: [],
      is_current: true,
      positions: [
        { ts_code: '518880.SH', name: '黄金ETF', quantity: 2000, ref_price_milli: pxGold, ref_cost_milli: pxGold, market_value_cents: mvGold },
        { ts_code: '516080.SH', name: '创新药ETF', quantity: 550, ref_price_milli: pxLeg, ref_cost_milli: pxLeg, market_value_cents: mvLeg },
        { ts_code: '159241.SZ', name: '航空航天ETF', quantity: 3000, ref_price_milli: pxUnm, ref_cost_milli: pxUnm, market_value_cents: mvUnm },
      ],
      totals: {
        total_assets_cents: mvGold + mvLeg + mvUnm + cashCents + wealthCents,
        securities_mv_cents: mvGold + mvLeg + mvUnm,
        cash_cents: cashCents,
        wealth_cents: wealthCents,
        unrealized_pnl_cents: 0,
      },
    }, { confirmCurrent: true, confirmedBy: 'tester' });
    initBaseline(pDb, 'real-main', { asOf: baselineDate, snapshotId: 'snap-p03', cashCents });
    confirmRealAccount(pDb, 'real-main', { confirm: true, note: 'test' });

    // P0-3: Off-month-end with S5 held + legacy held -> EXIT_LEGACY_ONLY, full 550 odd-lot exit, unmanaged untouched
    const exitOnlyReport = buildS5DomHrpReport({
      portfolioDb: pDb,
      ashareDb: aDb,
      accountId: 'real-main',
      asOf: nonMonthEnd,
      admissionDbPath: admissionPath,
      unmanagedCodes: ['159241.SZ'],
    });
    assert.equal(exitOnlyReport.cadence.rebalance_decision, 'EXIT_LEGACY_ONLY');
    assert.equal(exitOnlyReport.legs.length, 1);
    assert.equal(exitOnlyReport.legs[0].action, 'EXIT_LEGACY');
    assert.equal(exitOnlyReport.legs[0].ts_code, '516080.SH');
    assert.equal(exitOnlyReport.legs[0].shares, 550);
    assert.equal(exitOnlyReport.legs[0].lots, 6);
    assert.equal(exitOnlyReport.legs[0].execution_window, '09:15-09:25_OPEN_OR_CONTINUOUS');
    const unmHolding = exitOnlyReport.holdings.find(h => h.ts_code === '159241.SZ');
    assert.equal(unmHolding.is_unmanaged, true);
    assert.equal(unmHolding.is_legacy, false);
    assert.equal(unmHolding.current_weight, null);
    assert.equal(exitOnlyReport.account.unmanaged_mv_cents, mvUnm);
    // P0-7: buying_power_cents excludes wealth_cents
    assert.equal(exitOnlyReport.account.buying_power_cents, cashCents);
    // P0-8: live_override & release_production_admission surfaced
    assert.equal(exitOnlyReport.strategy.release_production_admission, 'NOT_APPROVED');
    assert.equal(exitOnlyReport.strategy.live_override, true);

    // P0-4: sameDateNavClose + domestic_etf + 2-close hysteresis unlock
    const dLag = days[nmeIdx - 1];
    aDb.prepare('DELETE FROM fund_nav WHERE ts_code = ? AND nav_date = ?').run('510500.SH', nonMonthEnd);
    const closeOnLag = aDb.prepare('SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date = ?').get('510500.SH', dLag).close;
    const sameNavCheck = resolveFundNavPremium(aDb, '510500.SH', closeOnLag * 1.05, nonMonthEnd, 'domestic_etf', {
      maxPremiumBps: 250,
      maxLagTradeDays: 3,
      sameDateNavClose: true,
    });
    assert.equal(sameNavCheck.premium_basis, 'same_nav_date_close');
    assert.equal(sameNavCheck.close_used_date, dLag);
    assert.equal(sameNavCheck.buy_blocked, false);

    // Inject +450 bps premium 2 days ago (> 400bps limit), then +180 bps on nonMonthEnd (under 400bps, but > 150bps hysteresis unlock!)
    const spikeDay = days[nmeIdx - 2];
    const spikeClose = aDb.prepare('SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date = ?').get('510880.SH', spikeDay).close;
    aDb.prepare('UPDATE fund_nav SET unit_nav = ? WHERE ts_code = ? AND nav_date = ?').run(Number((spikeClose / 1.045).toFixed(4)), '510880.SH', spikeDay);
    const cur510880Close = closeMap.get('510880.SH');
    aDb.prepare('UPDATE fund_nav SET unit_nav = ? WHERE ts_code = ? AND nav_date = ?').run(Number((cur510880Close / 1.018).toFixed(4)), '510880.SH', nonMonthEnd);

    // Pick next month-end for full rebalance checks (P0-4 hysteresis, P0-5 B2 suspended freeze, P0-7 redemption flag)
    let monthEnd = null;
    for (let i = nmeIdx; i < days.length - 1; i++) {
      if (lastTradingDayOfMonth(aDb, days[i])?.last) {
        monthEnd = days[i];
        break;
      }
    }
    assert.ok(monthEnd);
    const meIdx = days.indexOf(monthEnd);
    const meSpike = days[meIdx - 2];
    const meSpikeClose = aDb.prepare('SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date = ?').get('510880.SH', meSpike).close;
    const meClose = aDb.prepare('SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date = ?').get('510880.SH', monthEnd).close;
    aDb.prepare('UPDATE fund_nav SET unit_nav = ? WHERE ts_code = ? AND nav_date = ?').run(Number((meSpikeClose / 1.045).toFixed(4)), '510880.SH', meSpike);
    aDb.prepare('UPDATE fund_nav SET unit_nav = ? WHERE ts_code = ? AND nav_date = ?').run(Number((meClose / 1.018).toFixed(4)), '510880.SH', monthEnd);

    // P0-5 B2: Suspend 159985.SZ on monthEnd (delete asOf bar), while holding 518880.SH active and 159985.SZ NOT held,
    // AND suspend held 518880.SH to test frozen weight scaling!
    aDb.prepare('DELETE FROM fund_daily WHERE ts_code = ? AND trade_date = ?').run('518880.SH', monthEnd);
    const b2Report = buildS5DomHrpReport({
      portfolioDb: pDb,
      ashareDb: aDb,
      accountId: 'real-main',
      asOf: monthEnd,
      admissionDbPath: admissionPath,
      unmanagedCodes: ['159241.SZ'],
    });
    assert.equal(b2Report.status, 'DEGRADED');
    assert.equal(b2Report.cadence.rebalance_decision, 'REBALANCE');
    const frozenGold = b2Report.holdings.find(h => h.ts_code === '518880.SH');
    assert.equal(frozenGold.suspended_frozen, true);
    assert.ok(b2Report.warnings.some(w => w.includes('suspended_asset_frozen:518880.SH')));
    const targetSum = Object.values(b2Report.allocation.target_weights).reduce((s, w) => s + w, 0);
    assert.ok(Math.abs(targetSum - 1.0) < 1e-6, `scaled target weights must sum to 1.0, got ${targetSum}`);
    assert.equal(b2Report.legs.some(l => l.ts_code === '518880.SH'), false, 'suspended frozen asset must not be traded');
    assert.ok(b2Report.blocked_buys.some(b => b.ts_code === '510880.SH' && b.reason === 'ETF_PREMIUM_HYSTERESIS_LOCKED'));
    // P0-7: BUY legs exceed cashCents (¥5k) and draw from wealthCents (¥30k) -> FUNDING_DEPENDENT_ON_REDEMPTION
    assert.ok(
      b2Report.legs.some(l => l.side === 'BUY' && l.funding_status === 'FUNDING_DEPENDENT_ON_REDEMPTION' && l.execution_window === 'AFTER_WEALTH_REDEMPTION_LIMIT'),
      'expected BUY leg tagged FUNDING_DEPENDENT_ON_REDEMPTION',
    );

    // A missing as-of bar combined with a missing adjustment factor is not a pure
    // suspension signal and must fail closed instead of entering Partial Freeze.
    aDb.prepare('DELETE FROM fund_adj WHERE ts_code = ? AND trade_date = ?').run('510300.SH', monthEnd);
    const mixedMissingReport = buildS5DomHrpReport({
      portfolioDb: pDb,
      ashareDb: aDb,
      accountId: 'real-main',
      asOf: monthEnd,
      admissionDbPath: admissionPath,
      unmanagedCodes: ['159241.SZ'],
    });
    assert.equal(mixedMissingReport.status, 'NOT_READY');
    assert.equal(mixedMissingReport.cadence.rebalance_decision, 'FAIL_CLOSED');
    assert.equal(mixedMissingReport.can_present_as_executable, false);

    // P0-5 B3: Incomplete trade_cal -> FAIL_CLOSED + NOT_READY
    const monthEndCalSuffix = `${monthEnd.slice(0, 6)}%`;
    aDb.prepare('DELETE FROM trade_cal WHERE cal_date > ? AND cal_date LIKE ?').run(monthEnd, monthEndCalSuffix);
    // Ensure monthEnd isn't itself the last calendar day by picking a mid-month day and deleting end-of-month cal
    const midMonth = days[meIdx - 5];
    aDb.prepare('DELETE FROM trade_cal WHERE cal_date > ?').run(midMonth);
    const b3Report = buildS5DomHrpReport({
      portfolioDb: pDb,
      ashareDb: aDb,
      accountId: 'real-main',
      asOf: midMonth,
      admissionDbPath: admissionPath,
    });
    assert.equal(b3Report.status, 'NOT_READY');
    assert.equal(b3Report.cadence.rebalance_decision, 'FAIL_CLOSED');
    assert.equal(b3Report.can_present_as_executable, false);
    assert.ok(b3Report.reasons.includes('trade_calendar_incomplete_for_month_end'));
  } finally {
    pDb.close();
    aDb.close();
  }
});

after(() => {
  delete process.env.ASHARE_S5_ADMISSION_DB;
  delete process.env.ASHARE_PRIVATE_PORTFOLIO_TOKEN;
});
