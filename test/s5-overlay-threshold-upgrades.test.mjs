import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { openAshareDb, upsertRows } = await import(pathToFileURL(resolve(repoRoot, 'build/ashare/db.js')).href);
const { backfillS5EtfHistory } = await import(pathToFileURL(resolve(repoRoot, 'build/ashare/etf.js')).href);
const { S5_DOM_HRP_ALL_CODES, S5_DOM_HRP_RISK_CODES } = await import(
  pathToFileURL(resolve(repoRoot, 'build/ashare/etfDeclarations.js')).href,
);
const { lastTradingDayOfMonth } = await import(pathToFileURL(resolve(repoRoot, 'build/ashare/calendar.js')).href);
const { clearFreeProviderCache, fetchFreeDataset } = await import(
  pathToFileURL(resolve(repoRoot, 'build/ashare/freeProviderRouter.js')).href,
);
const {
  S5_EXECUTION_OVERLAY,
  S5_EXECUTION_OVERLAY_PAYLOAD,
  S5_EXECUTION_OVERLAY_SHA256,
  S5_EXECUTION_OVERLAY_THRESHOLDS,
  S5_EXECUTION_SUBSTITUTES,
} = await import(pathToFileURL(resolve(repoRoot, 'build/contracts/s5ExecutionOverlay.js')).href);
const { openPortfolioDb } = await import(pathToFileURL(resolve(repoRoot, 'build/portfolio/db.js')).href);
const { importSnapshot } = await import(pathToFileURL(resolve(repoRoot, 'build/portfolio/account.js')).href);
const { initBaseline, confirmRealAccount } = await import(
  pathToFileURL(resolve(repoRoot, 'build/portfolio/ledger.js')).href,
);
const { buildS5DomHrpReport } = await import(pathToFileURL(resolve(repoRoot, 'build/portfolio/s5DomHrpEngine.js')).href);
const { loadS5DomHrpPolicy, recordS5AdmissionAction } = await import(
  pathToFileURL(resolve(repoRoot, 'build/portfolio/s5Policy.js')).href,
);
const { buildIntradayMiddayCheck } = await import(pathToFileURL(resolve(repoRoot, 'build/portfolio/middayCheck.js')).href);

function buildFullMonthCalendar(startYmd, countDays) {
  const days = [];
  const calRows = [];
  let y = Number(startYmd.slice(0, 4));
  let m = Number(startYmd.slice(4, 6)) - 1;
  let d = Number(startYmd.slice(6, 8));
  let cur = new Date(Date.UTC(y, m, d));
  let prevOpen = null;
  while (days.length < countDays) {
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
  const lastMonth = cur.getUTCMonth();
  while (cur.getUTCMonth() === lastMonth) {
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

function createFixture(t, numDays = 140) {
  const dir = mkdtempSync(join(tmpdir(), 's5-overlay-upgrade-'));
  const asharePath = join(dir, 'ashare.sqlite');
  const portfolioPath = join(dir, 'portfolio.sqlite');
  const admissionDbPath = join(dir, 'admission.sqlite');
  const ashareDb = openAshareDb(asharePath);
  const portfolioDb = openPortfolioDb(portfolioPath, { marketPath: asharePath });

  t.after(() => {
    portfolioDb.close();
    ashareDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const { days, calRows } = buildFullMonthCalendar('20260202', numDays);
  upsertRows(ashareDb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

  let asOf = null;
  for (let i = Math.min(115, days.length - 5); i < days.length - 2; i++) {
    if (lastTradingDayOfMonth(ashareDb, days[i])?.last) {
      asOf = days[i];
      break;
    }
  }
  assert.ok(asOf, 'must find month-end asOf');
  const asOfIdx = days.indexOf(asOf);

  const barRows = [];
  const adjRows = [];
  const navRows = [];
  const closeOnAsOf = new Map();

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
      if (d === asOf) closeOnAsOf.set(code, navPx);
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
        amount: 30000, // ¥30,000,000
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

  const baselineDate = days[5];
  const baselineDash = `${baselineDate.slice(0, 4)}-${baselineDate.slice(4, 6)}-${baselineDate.slice(6, 8)}`;
  const cashCents = 10_000_000; // ¥100,000 all-cash initial entry so all 8 canonicals get BUY legs
  importSnapshot(
    portfolioDb,
    {
      snapshot_id: 'snap-upgrade-1',
      as_of: baselineDash,
      source: 'test_fixture',
      note: 'overlay threshold upgrade test',
      warnings: [],
      is_current: true,
      positions: [],
      totals: {
        total_assets_cents: cashCents,
        securities_mv_cents: 0,
        cash_cents: cashCents,
        wealth_cents: 0,
        unrealized_pnl_cents: 0,
      },
    },
    { confirmCurrent: true, confirmedBy: 'tester' },
  );
  initBaseline(portfolioDb, 'real-main', { asOf: baselineDate, snapshotId: 'snap-upgrade-1', cashCents });
  confirmRealAccount(portfolioDb, 'real-main', { confirm: true, note: 'test confirm' });

  recordS5AdmissionAction({
    action: 'GRANT',
    accountId: 'real-main',
    reason: 'overlay upgrade test grant',
    operator: 'tester',
    validFrom: '2026-01-01T00:00:00.000Z',
    validUntil: '2099-01-01T00:00:00.000Z',
    admissionDbPath,
  });

  return { dir, ashareDb, portfolioDb, admissionDbPath, days, asOf, asOfIdx, closeOnAsOf };
}

test('Overlay contract SHA-256 & s5Policy premium guard wiring (400 bps / 150 bps / 5M / 2M)', () => {
  assert.deepEqual(S5_EXECUTION_OVERLAY, S5_EXECUTION_OVERLAY_PAYLOAD);
  const expectedSha = createHash('sha256')
    .update(JSON.stringify(S5_EXECUTION_OVERLAY_PAYLOAD), 'utf8')
    .digest('hex');
  assert.equal(S5_EXECUTION_OVERLAY_SHA256, expectedSha);
  assert.equal(S5_EXECUTION_OVERLAY_THRESHOLDS.min_20d_avg_amount_cny, 5_000_000);
  assert.equal(S5_EXECUTION_OVERLAY_THRESHOLDS.min_20d_single_day_amount_cny, 2_000_000);
  assert.equal(S5_EXECUTION_OVERLAY_THRESHOLDS.max_nav_tracking_error_annualized_pct, 1.5);
  assert.equal(S5_EXECUTION_OVERLAY_THRESHOLDS.min_overlap_days, 60);
  assert.equal(S5_EXECUTION_OVERLAY_THRESHOLDS.exclude_ipo_days, 40);
  assert.equal(S5_EXECUTION_OVERLAY_THRESHOLDS.max_mean_abs_close_nav_dev_bps, 25);
  assert.equal(S5_EXECUTION_OVERLAY_THRESHOLDS.max_fallback_5d_close_te_pct, 3.5);
  assert.equal(S5_EXECUTION_OVERLAY_THRESHOLDS.min_fallback_5d_periods, 12);
  assert.equal(S5_EXECUTION_OVERLAY_THRESHOLDS.premium_guard_buy_max_bps, 400);
  assert.equal(S5_EXECUTION_OVERLAY_THRESHOLDS.premium_hysteresis_unlock_max_bps, 150);

  const policy = loadS5DomHrpPolicy();
  assert.equal(policy.etfPremiumGuardBps, 400);
  assert.equal(policy.etfPremiumHysteresisUnlockBps, 150);
  assert.equal(policy.etfPremiumHysteresisConsecutiveCloses, 2);
  assert.equal(policy.etfNavMaxLagTradeDays, 3);
});

test('1) Substitute with 15M ADV (min 4M), ~3.5% 1d close TE (pure close bounce), ~0.50% unit_nav TE & ~12 bps |close/NAV-1| PASSES and routes buy to 免五 substitute', t => {
  const { ashareDb, portfolioDb, admissionDbPath, days, asOf, asOfIdx } = createFixture(t, 140);

  // Configure 159337.SZ (Eastmoney CSI 500 substitute for 510500.SH):
  // - 20d ADV = ¥15M, min single day = ¥4M (amounts in fund_daily are in 千元)
  // - Steady-state unit_nav TE ≈ 0.50% (daily ±0.0315% diff -> 0.000315 * sqrt(252) ≈ 0.50%)
  // - Pure close-vs-NAV bounce of ±12 bps alternating every day -> 1-day close TE ≈ 3.8% (> 2.0%), mean |close/NAV-1| = 12 bps (<= 25 bps)!
  const canNavRows = ashareDb.prepare(
    'SELECT nav_date, unit_nav FROM fund_nav WHERE ts_code = ? AND nav_date <= ? ORDER BY nav_date ASC',
  ).all('510500.SH', asOf);
  const updBar = ashareDb.prepare('UPDATE fund_daily SET close = ?, open = ?, high = ?, low = ?, amount = ? WHERE ts_code = ? AND trade_date = ?');
  const updNav = ashareDb.prepare('UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?');

  let subNav = canNavRows[0].unit_nav;
  for (let i = 0; i < canNavRows.length; i++) {
    const d = canNavRows[i].nav_date;
    if (i > 0) {
      const canRet = canNavRows[i].unit_nav / canNavRows[i - 1].unit_nav - 1;
      const navDrift = (i % 2 === 0 ? 1 : -1) * 0.00031; // ≈ 0.50% annualized NAV TE
      subNav = Number((subNav * (1 + canRet + navDrift)).toFixed(4));
    }
    // Alternating ±12 bps close bounce -> 24 bps daily close diff -> ~3.8% 1-day close TE!
    const bounce = (i % 2 === 0 ? 1 : -1) * 0.0012;
    const subClose = Number((subNav * (1 + bounce)).toFixed(4));
    // Trailing 20d amounts: 1 day at ¥4M (4000 千元), 19 days at ¥15.58M -> 20d avg ≈ ¥15M
    const isMinDay = d === days[asOfIdx - 3];
    const amtK = isMinDay ? 4000 : 15578.95;
    updNav.run(subNav, subNav, subNav, '159337.SZ', d);
    updBar.run(subClose, subClose, subClose, subClose, amtK, '159337.SZ', d);
  }

  const report = buildS5DomHrpReport({
    portfolioDb,
    ashareDb,
    accountId: 'real-main',
    asOf,
    admissionDbPath,
  });
  assert.equal(report.status, 'OK');
  assert.equal(report.config.etf_premium_guard_bps, 400);
  assert.equal(report.config.etf_premium_hysteresis_unlock_bps, 150);

  const d500 = report.substitute_diagnostics.find(d => d.canonical_code === '510500.SH');
  assert.ok(d500, 'expected diagnostic for 510500.SH -> 159337.SZ');
  assert.equal(d500.eligible_for_buy, true, `expected eligible, rejections=${JSON.stringify(d500.rejection_reasons)}`);
  assert.equal(d500.selected_buy_code, '159337.SZ');
  assert.equal(d500.checks.te_basis, 'unit_nav');
  assert.ok(d500.checks.avg_20d_amount_cny >= 14_900_000 && d500.checks.avg_20d_amount_cny <= 15_100_000);
  assert.equal(d500.checks.min_20d_single_day_amount_cny, 4_000_000);
  assert.ok(d500.checks.nav_te_annualized_pct > 0.3 && d500.checks.nav_te_annualized_pct <= 1.0, `got ${d500.checks.nav_te_annualized_pct}%`);
  assert.ok(d500.checks.mean_abs_close_nav_dev_bps >= 10 && d500.checks.mean_abs_close_nav_dev_bps <= 15, `got ${d500.checks.mean_abs_close_nav_dev_bps} bps`);
  assert.equal(d500.checks.close_nav_dev_ok, true);
  assert.equal(d500.checks.tracking_error_ok, true);

  // Confirm buy leg was actually routed to 免五 substitute 159337.SZ (and NOT canonical 510500.SH)
  const buySub = report.legs.find(l => l.side === 'BUY' && l.ts_code === '159337.SZ');
  assert.ok(buySub, 'expected BUY leg routed to 159337.SZ');
  assert.equal(buySub.canonical_signal_code, '510500.SH');
  assert.equal(report.legs.some(l => l.side === 'BUY' && l.ts_code === '510500.SH'), false);
});

test('2) Rejects adjacent-index NAV TE (4.7%), illiquid min-day (<2M), illiquid avg (<5M), and wide close/NAV spread (35 bps > 25 bps)', t => {
  const { ashareDb, portfolioDb, admissionDbPath, days, asOf, asOfIdx } = createFixture(t, 140);

  // (a) 159330.SZ: adjacent-index unit_nav TE ≈ 4.7% (> 1.5%) -> REJECTED!
  const can300Nav = ashareDb.prepare(
    'SELECT nav_date, unit_nav FROM fund_nav WHERE ts_code = ? AND nav_date <= ? ORDER BY nav_date ASC',
  ).all('510300.SH', asOf);
  const updBar = ashareDb.prepare('UPDATE fund_daily SET close = ?, open = ?, high = ?, low = ? WHERE ts_code = ? AND trade_date = ?');
  const updNav = ashareDb.prepare('UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?');
  let sub330 = can300Nav[0].unit_nav;
  for (let i = 0; i < can300Nav.length; i++) {
    const d = can300Nav[i].nav_date;
    if (i > 0) {
      const rc = can300Nav[i].unit_nav / can300Nav[i - 1].unit_nav - 1;
      const diff = (i % 2 === 0 ? 1 : -1) * 0.00296; // 0.00296 * sqrt(252) ≈ 4.70%
      sub330 = Number((sub330 * (1 + rc + diff)).toFixed(4));
    }
    updNav.run(sub330, sub330, sub330, '159330.SZ', d);
    updBar.run(sub330, sub330, sub330, sub330, '159330.SZ', d);
  }

  // (b) 159337.SZ: 20d avg ¥15M (>= 5M) EXCEPT 1 single day drops to ¥1.5M (< ¥2M floor) -> REJECTED!
  ashareDb.prepare('UPDATE fund_daily SET amount = 15500 WHERE ts_code = ? AND trade_date <= ?').run('159337.SZ', asOf);
  ashareDb.prepare('UPDATE fund_daily SET amount = 1500 WHERE ts_code = ? AND trade_date = ?').run('159337.SZ', days[asOfIdx - 5]);

  // (c) 159205.SZ: tight 0.3% NAV TE, high liquidity ¥30M, BUT wide mean |close/NAV-1| = 35 bps (> 25 bps) -> REJECTED!
  const nav205Rows = ashareDb.prepare(
    'SELECT nav_date, unit_nav FROM fund_nav WHERE ts_code = ? AND nav_date <= ? ORDER BY nav_date ASC',
  ).all('159205.SZ', asOf);
  for (let i = 0; i < nav205Rows.length; i++) {
    const d = nav205Rows[i].nav_date;
    const u = nav205Rows[i].unit_nav;
    const c = Number((u * (i % 2 === 0 ? 1.0035 : 0.9965)).toFixed(4)); // |close/NAV - 1| = 35 bps
    updBar.run(c, c, c, c, '159205.SZ', d);
  }

  const r1 = buildS5DomHrpReport({ portfolioDb, ashareDb, accountId: 'real-main', asOf, admissionDbPath });

  const d300 = r1.substitute_diagnostics.find(d => d.canonical_code === '510300.SH');
  assert.equal(d300.eligible_for_buy, false);
  assert.equal(d300.checks.tracking_error_ok, false);
  assert.ok(d300.checks.nav_te_annualized_pct > 4.0 && d300.checks.nav_te_annualized_pct < 5.5, `got ${d300.checks.nav_te_annualized_pct}%`);
  assert.equal(d300.selected_buy_code, '510300.SH');

  const d500 = r1.substitute_diagnostics.find(d => d.canonical_code === '510500.SH');
  assert.equal(d500.eligible_for_buy, false);
  assert.equal(d500.checks.turnover_ok, false);
  assert.equal(d500.checks.min_20d_single_day_amount_cny, 1_500_000);
  assert.ok(d500.rejection_reasons.includes('turnover_20d_min_day_below_2m'));
  assert.equal(d500.selected_buy_code, '510500.SH');

  const dGem = r1.substitute_diagnostics.find(d => d.canonical_code === '159915.SZ');
  assert.equal(dGem.eligible_for_buy, false);
  assert.equal(dGem.checks.tracking_error_ok, true);
  assert.equal(dGem.checks.close_nav_dev_ok, false);
  assert.ok(dGem.checks.mean_abs_close_nav_dev_bps >= 30, `got ${dGem.checks.mean_abs_close_nav_dev_bps}`);
  assert.ok(dGem.rejection_reasons.includes('mean_abs_close_nav_dev_above_25bps'));
  assert.equal(dGem.selected_buy_code, '159915.SZ');

  // (d) Also test 20d ADV = ¥4M (< ¥5M) with every day >= ¥2M -> REJECTED with turnover_20d_avg_below_5m!
  ashareDb.prepare('UPDATE fund_daily SET amount = 4000 WHERE ts_code = ? AND trade_date <= ?').run('159337.SZ', asOf);
  const r2 = buildS5DomHrpReport({ portfolioDb, ashareDb, accountId: 'real-main', asOf, admissionDbPath });
  const d500LowAvg = r2.substitute_diagnostics.find(d => d.canonical_code === '510500.SH');
  assert.equal(d500LowAvg.eligible_for_buy, false);
  assert.equal(d500LowAvg.checks.turnover_ok, false);
  assert.equal(d500LowAvg.checks.avg_20d_amount_cny, 4_000_000);
  assert.equal(d500LowAvg.checks.min_20d_single_day_amount_cny, 4_000_000);
  assert.ok(d500LowAvg.rejection_reasons.includes('turnover_20d_avg_below_5m'));
});

test('3) Excludes first 40 post-IPO noisy days from steady-state unit_nav TE', t => {
  const { ashareDb, portfolioDb, admissionDbPath, days, asOf } = createFixture(t, 140);

  // Inject massive ±2% daily unit_nav noise during the FIRST 40 post-IPO trading days (days[0..39]) of 159330.SZ,
  // while days[40..] remain ultra-clean (≤ 0.4% TE)!
  const updNav = ashareDb.prepare('UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?');
  const updBar = ashareDb.prepare('UPDATE fund_daily SET close = ?, open = ?, high = ?, low = ? WHERE ts_code = ? AND trade_date = ?');
  for (let i = 0; i < 40; i++) {
    const d = days[i];
    const row = ashareDb.prepare('SELECT unit_nav FROM fund_nav WHERE ts_code = ? AND nav_date = ?').get('159330.SZ', d);
    const noisy = Number((row.unit_nav * (i % 2 === 0 ? 1.025 : 0.975)).toFixed(4));
    updNav.run(noisy, noisy, noisy, '159330.SZ', d);
    updBar.run(noisy, noisy, noisy, noisy, '159330.SZ', d);
  }

  const report = buildS5DomHrpReport({ portfolioDb, ashareDb, accountId: 'real-main', asOf, admissionDbPath });
  const d300 = report.substitute_diagnostics.find(d => d.canonical_code === '510300.SH');
  assert.equal(d300.eligible_for_buy, true, `first 40 noisy IPO days must be excluded; got ${JSON.stringify(d300)}`);
  assert.equal(d300.checks.ipo_days_excluded, 40);
  assert.equal(d300.checks.te_basis, 'unit_nav');
  assert.ok(d300.checks.nav_te_annualized_pct <= 1.5, `expected steady-state TE <= 1.5%, got ${d300.checks.nav_te_annualized_pct}%`);
  assert.equal(d300.selected_buy_code, '159330.SZ');
});

test('4) Fallback 5-day non-overlapping adjusted close TE works when < 60 steady-state NAV rows exist', t => {
  const { ashareDb, portfolioDb, admissionDbPath, days, asOf, asOfIdx } = createFixture(t, 140);

  // Keep only trailing 20 fund_nav rows (< 60 steady-state overlap) for 159330.SZ so engine falls back to 5d close TE!
  const navCutoff = days[asOfIdx - 19];
  ashareDb.prepare('DELETE FROM fund_nav WHERE ts_code = ? AND nav_date < ?').run('159330.SZ', navCutoff);

  const report = buildS5DomHrpReport({ portfolioDb, ashareDb, accountId: 'real-main', asOf, admissionDbPath });
  const d300 = report.substitute_diagnostics.find(d => d.canonical_code === '510300.SH');
  assert.equal(d300.checks.te_basis, 'close_5d_fallback');
  assert.ok(d300.checks.fallback_5d_periods >= 12, `expected >= 12 5d periods, got ${d300.checks.fallback_5d_periods}`);
  assert.ok(d300.checks.fallback_5d_close_te_pct !== null && d300.checks.fallback_5d_close_te_pct <= 3.5);
  assert.equal(d300.checks.tracking_error_ok, true);
  assert.equal(d300.eligible_for_buy, true);
  assert.equal(d300.selected_buy_code, '159330.SZ');

  // Now inject high 5-day drift (> 3.5% annualized) into 159330.SZ close & confirm fallback rejects!
  const barRows = ashareDb.prepare(
    'SELECT trade_date, close FROM fund_daily WHERE ts_code = ? AND trade_date <= ? ORDER BY trade_date ASC',
  ).all('159330.SZ', asOf);
  const updBar = ashareDb.prepare('UPDATE fund_daily SET close = ?, open = ?, high = ?, low = ? WHERE ts_code = ? AND trade_date = ?');
  for (let i = 40; i < barRows.length; i++) {
    // Flip sign every 5 trading days by ±2% so 5-day non-overlapping TE spikes > 15%
    const block = Math.floor((i - 40) / 5);
    const mult = block % 2 === 0 ? 1.02 : 0.98;
    const alt = Number((barRows[i].close * mult).toFixed(4));
    updBar.run(alt, alt, alt, alt, '159330.SZ', barRows[i].trade_date);
  }
  const rFail = buildS5DomHrpReport({ portfolioDb, ashareDb, accountId: 'real-main', asOf, admissionDbPath });
  const d300Fail = rFail.substitute_diagnostics.find(d => d.canonical_code === '510300.SH');
  assert.equal(d300Fail.checks.te_basis, 'close_5d_fallback');
  assert.equal(d300Fail.checks.tracking_error_ok, false);
  assert.equal(d300Fail.eligible_for_buy, false);
  assert.equal(d300Fail.selected_buy_code, '510300.SH');
});

test('5) Premium guard +4.0% (+3.2% ALLOWED, +4.67% BLOCKED) & hysteresis unlock at <= +1.5% across 2 distinct nav_dates (locked at +1.8%)', async t => {
  const { ashareDb, portfolioDb, admissionDbPath, days, asOf, asOfIdx } = createFixture(t, 140);

  const closeAt = (code, d) =>
    ashareDb.prepare('SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date = ?').get(code, d).close;
  const setNav = (code, d, premRatio) => {
    const c = closeAt(code, d);
    const u = Number((c / (1 + premRatio)).toFixed(4));
    ashareDb.prepare('UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?')
      .run(u, u, u, code, d);
  };

  // (a) 518880.SH at +3.2% (<= +4.0%) -> ALLOWED; 159985.SZ at +4.67% (> +4.0%) -> BLOCKED!
  setNav('518880.SH', asOf, 0.032);
  setNav('159985.SZ', asOf, 0.0467);

  const r1 = buildS5DomHrpReport({ portfolioDb, ashareDb, accountId: 'real-main', asOf, admissionDbPath });
  assert.equal(r1.blocked_buys.some(b => b.ts_code === '518880.SH'), false, '+3.2% premium must be ALLOWED under +4.0% cap');
  assert.ok(r1.legs.some(l => l.side === 'BUY' && l.ts_code === '518880.SH'), 'expected BUY leg for 518880.SH at +3.2%');
  assert.ok(
    r1.blocked_buys.some(b => b.ts_code === '159985.SZ' && b.reason === 'ETF_PREMIUM_ABOVE_LIMIT'),
    '+4.67% premium must be BLOCKED with ETF_PREMIUM_ABOVE_LIMIT',
  );

  // Also verify middayCheck honors +4.0% cap (+3.2% ALLOWED, +4.67% BLOCKED)
  const todayDate = days[asOfIdx + 1];
  const goldLeg = r1.legs.find(l => l.side === 'BUY' && l.ts_code === '518880.SH');
  const otherBuyLeg = r1.legs.find(l => l.side === 'BUY' && l.ts_code !== '518880.SH');
  assert.ok(goldLeg && otherBuyLeg);
  // Set todayDate NAV on goldLeg so live premium is +3.2%, and on otherBuyLeg so live premium is +4.67%
  ashareDb.prepare('UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?')
    .run(Number((goldLeg.ref_price_cny / 1.032).toFixed(4)), Number((goldLeg.ref_price_cny / 1.032).toFixed(4)), Number((goldLeg.ref_price_cny / 1.032).toFixed(4)), goldLeg.ts_code, todayDate);
  ashareDb.prepare('UPDATE fund_nav SET unit_nav = ?, accum_nav = ?, adj_nav = ? WHERE ts_code = ? AND nav_date = ?')
    .run(Number((otherBuyLeg.ref_price_cny / 1.0467).toFixed(4)), Number((otherBuyLeg.ref_price_cny / 1.0467).toFixed(4)), Number((otherBuyLeg.ref_price_cny / 1.0467).toFixed(4)), otherBuyLeg.ts_code, todayDate);

  const prevEnvAdm = process.env.ASHARE_S5_ADMISSION_DB;
  process.env.ASHARE_S5_ADMISSION_DB = admissionDbPath;
  try {
    const midday = await buildIntradayMiddayCheck({
      portfolioDb,
      marketDb: ashareDb,
      accountId: 'real-main',
      nowMs: Date.parse(`${todayDate.slice(0, 4)}-${todayDate.slice(4, 6)}-${todayDate.slice(6, 8)}T11:30:00+08:00`),
      strategy: 's5',
      fetchQuotes: async codes => {
        const m = new Map();
        for (const c of codes) {
          const leg = r1.legs.find(l => l.ts_code === c);
          const px = leg ? leg.ref_price_cny : 3000;
          m.set(c, {
            ts_code: c,
            name: c,
            trade_date: todayDate,
            quote_time: '11:30:00',
            close: px,
            open: px,
            high: px,
            low: px,
            pre_close: px,
            pct_chg: 0,
            vol: 100000,
            amount: 30000,
          });
        }
        return m;
      },
    });
    const goldChk = midday.planned_legs_check.find(l => l.ts_code === goldLeg.ts_code);
    const otherChk = midday.planned_legs_check.find(l => l.ts_code === otherBuyLeg.ts_code);
    assert.equal(goldChk?.premium_blocked, false, 'intraday +3.2% must be ALLOWED under +4.0% cap');
    assert.equal(goldChk?.verdict, 'WITHIN_BUY_ZONE');
    assert.equal(otherChk?.premium_blocked, true, 'intraday +4.67% must be BLOCKED under +4.0% cap');
    assert.equal(otherChk?.verdict, 'BLOCKED_ETF_PREMIUM_OR_STALE_NAV');
  } finally {
    if (prevEnvAdm === undefined) delete process.env.ASHARE_S5_ADMISSION_DB;
    else process.env.ASHARE_S5_ADMISSION_DB = prevEnvAdm;
  }

  // (b) Hysteresis unlock check on 510880.SH:
  // Breach +4.67% on d-2, then +1.8% on d-1 and +1.8% on asOf -> STAYS LOCKED (> +1.5%)!
  const dMinus2 = days[asOfIdx - 2];
  const dMinus1 = days[asOfIdx - 1];
  setNav('510880.SH', dMinus2, 0.0467);
  setNav('510880.SH', dMinus1, 0.018);
  setNav('510880.SH', asOf, 0.018);
  const rLocked = buildS5DomHrpReport({ portfolioDb, ashareDb, accountId: 'real-main', asOf, admissionDbPath });
  assert.ok(
    rLocked.blocked_buys.some(b => b.ts_code === '510880.SH' && b.reason === 'ETF_PREMIUM_HYSTERESIS_LOCKED'),
    '+1.8% (> +1.5% unlock) must keep hysteresis LOCKED',
  );

  // Drop both distinct nav_dates (d-1 and asOf) to +1.4% (<= +1.5%) -> UNLOCKS!
  setNav('510880.SH', dMinus1, 0.014);
  setNav('510880.SH', asOf, 0.014);
  const rUnlocked = buildS5DomHrpReport({ portfolioDb, ashareDb, accountId: 'real-main', asOf, admissionDbPath });
  assert.equal(
    rUnlocked.blocked_buys.some(b => b.ts_code === '510880.SH'),
    false,
    '2 distinct nav_dates at +1.4% (<= +1.5%) must UNLOCK hysteresis',
  );
});

test('6) resolveFundNav pagination fetches >20 historical NAV rows (310 rows across 16 pages) & backfillS5EtfHistory persists 450d history', async t => {
  const dir = mkdtempSync(join(tmpdir(), 's5-nav-paginate-'));
  const ashareDb = openAshareDb(join(dir, 'ashare.sqlite'));
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    clearFreeProviderCache();
    ashareDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Build 310 synthetic trading days spanning ~450 calendar days ending 20261211
  const { days, calRows } = buildFullMonthCalendar('20250901', 310);
  upsertRows(ashareDb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);
  const endDate = days[days.length - 1];
  const newestFirstDays = [...days].reverse(); // 310 rows, newest first (Eastmoney lsjz order)

  const requestedPages = [];
  globalThis.fetch = async url => {
    const u = new URL(String(url));
    if (u.hostname === 'api.fund.eastmoney.com' && u.pathname === '/f10/lsjz') {
      const pageIndex = Number(u.searchParams.get('pageIndex') || '1');
      const pageSize = Math.min(20, Number(u.searchParams.get('pageSize') || '20'));
      const startIso = u.searchParams.get('startDate');
      const endIso = u.searchParams.get('endDate');
      const startYmd = startIso ? startIso.replace(/-/g, '') : '00000000';
      const endYmd = endIso ? endIso.replace(/-/g, '') : '99999999';
      requestedPages.push({ pageIndex, pageSize, startIso, endIso });

      const filtered = newestFirstDays.filter(d => d >= startYmd && d <= endYmd);
      const slice = filtered.slice((pageIndex - 1) * pageSize, pageIndex * pageSize);
      return new Response(
        JSON.stringify({
          TotalCount: filtered.length,
          Data: {
            LSJZList: slice.map((d, idx) => ({
              FSRQ: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`,
              DWJZ: (1.5 + idx * 0.001).toFixed(4),
              LJJZ: (1.5 + idx * 0.001).toFixed(4),
            })),
          },
        }),
        { status: 200 },
      );
    }
    throw new Error(`Unexpected fetch URL: ${u.href}`);
  };

  clearFreeProviderCache();
  // Direct resolveFundNav pagination via fetchFreeDataset('fund_nav', ...)
  const fetched = await fetchFreeDataset(
    'fund_nav',
    { ts_code: '159337.SZ', start_date: days[0], end_date: endDate, limit: 360 },
    ashareDb,
  );
  assert.equal(fetched.length, days.length, `expected all ${days.length} paginated NAV rows, got ${fetched.length}`);
  assert.ok(requestedPages.length >= Math.ceil(days.length / 20), `expected >= ${Math.ceil(days.length / 20)} paginated requests, got ${requestedPages.length}`);
  assert.equal(requestedPages[0].pageSize, 20, 'must cap per-page pageSize at Eastmoney max 20');
  assert.ok(fetched.every(r => r.ann_date === null), 'ann_date must remain null');

  // Verify backfillS5EtfHistory routes >= 450 calendar days of fund_nav through resolveFundNav and persists > 20 rows
  requestedPages.length = 0;
  const postCloseMs = Date.parse(`${endDate.slice(0, 4)}-${endDate.slice(4, 6)}-${endDate.slice(6, 8)}T16:00:00+08:00`);
  const summary = await backfillS5EtfHistory(
    ashareDb,
    async (api, params, db) => {
      if (api === 'fund_nav') {
        return fetchFreeDataset('fund_nav', params, db);
      }
      return [];
    },
    { codes: ['159337.SZ'], endDate, nowMs: postCloseMs },
  );
  assert.equal(summary.errors.length, 0);
  assert.ok(summary.fund_nav_rows['159337.SZ'] > 250, `expected > 250 persisted NAV rows, got ${summary.fund_nav_rows['159337.SZ']}`);
  const dbCount = ashareDb.prepare('SELECT COUNT(*) AS n FROM fund_nav WHERE ts_code = ?').get('159337.SZ').n;
  assert.equal(dbCount, summary.fund_nav_rows['159337.SZ']);
});
