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
const { backfillS5EtfHistory } = await import('../build/ashare/etf.js');
const { xdxrReferencePreClose } = await import('../build/ashare/freeProviderRouter.js');
const { S5_DOM_HRP_RISK_CODES, S5_DOM_HRP_DEFENSIVE_CODES } = await import('../build/ashare/etfDeclarations.js');
const { loadCausalEtfAdjustedReturns } = await import('../build/ashare/etfReturns.js');
const { lastTradingDayOfMonth } = await import('../build/ashare/calendar.js');
const { openPortfolioDb } = await import('../build/portfolio/db.js');
const { importSnapshot } = await import('../build/portfolio/account.js');
const { confirmRealAccount, initBaseline, recordEvent } = await import('../build/portfolio/ledger.js');
const { defaultS5AdmissionDbPath, loadS5DomHrpPolicy, recordS5AdmissionAction } = await import('../build/portfolio/s5Policy.js');
const { StrategyAdmissionStore } = await import('../build/ashare/strategyAdmission.js');
const {
  buildS5DomHrpReport,
  recordS5ShadowObservation,
  renderS5DomHrpMarkdown,
} = await import('../build/portfolio/s5DomHrpEngine.js');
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
          // Give 518880.SH (gold, typically high HRP weight) a +3.0% (+300bps) premium on asOf
          const nav = (code === '518880.SH' && d === asOf)
            ? Number((px / 1.03).toFixed(4))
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

    // 518880.SH +3.0% premium blocked
    assert.ok(
      shadowReport.blocked_buys.some(b => b.ts_code === '518880.SH' && b.reason === 'ETF_PREMIUM_ABOVE_250BPS'),
      'expected 518880.SH blocked for +3.0% premium (> 250bps)',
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

after(() => {
  delete process.env.ASHARE_S5_ADMISSION_DB;
  delete process.env.ASHARE_PRIVATE_PORTFOLIO_TOKEN;
});
