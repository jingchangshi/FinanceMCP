import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

process.env.ASHARE_FETCH_MAX_RETRIES = '0';
process.env.ASHARE_TDX_HOSTS = '127.0.0.1:1';
process.env.ASHARE_DATA_PROVIDER = 'free';

const { openAshareDb, upsertRows } = await import(pathToFileURL(resolve(repoRoot, 'build/ashare/db.js')).href);
const {
  backfillS5EtfHistory,
  syncEtfForDaily,
  ETF_UNIVERSE,
  ETF_DAILY_FALLBACK_CODES,
} = await import(pathToFileURL(resolve(repoRoot, 'build/ashare/etf.js')).href);
const { S5_DOM_HRP_ALL_CODES } = await import(pathToFileURL(resolve(repoRoot, 'build/ashare/etfDeclarations.js')).href);
const { loadCausalEtfAdjustedReturns } = await import(pathToFileURL(resolve(repoRoot, 'build/ashare/etfReturns.js')).href);
const {
  clearFreeProviderCache,
  fetchFreeDataset,
  resolveFundAdj,
  FREE_FUND_FALLBACK_CODES,
} = await import(pathToFileURL(resolve(repoRoot, 'build/ashare/freeProviderRouter.js')).href);

const tempDir = mkdtempSync(join(tmpdir(), 's5-fund-adj-stitch-sync-'));
after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function buildTradingCalendar(startYmd, count) {
  const days = [];
  const calRows = [];
  const cur = new Date(Date.UTC(+startYmd.slice(0, 4), +startYmd.slice(4, 6) - 1, +startYmd.slice(6, 8)));
  let prevOpen = null;
  while (days.length < count) {
    const ymd = cur.toISOString().slice(0, 10).replace(/-/g, '');
    const dow = cur.getUTCDay();
    const isOpen = dow !== 0 && dow !== 6 ? 1 : 0;
    calRows.push({ cal_date: ymd, is_open: isOpen, pretrade_date: prevOpen });
    if (isOpen === 1) {
      days.push(ymd);
      prevOpen = ymd;
    }
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return { days, calRows };
}

function generateTwinSeries(days, { dividendIdx, dividendFactor }) {
  const divBars = [];
  const twinBars = [];
  let divClose = 4.0;
  let twinClose = 4.0;
  let prevDivClose = null;
  let prevTwinClose = null;

  for (let i = 0; i < days.length; i++) {
    const d = days[i];
    const ret = i === 0 ? 0 : Math.sin(i * 0.19) * 0.011 + 0.0003;

    const divPreClose = i === 0
      ? divClose
      : i === dividendIdx
        ? prevDivClose * dividendFactor
        : prevDivClose;
    const twinPreClose = i === 0 ? twinClose : prevTwinClose;

    divClose = i === 0 ? divClose : Number((divPreClose * (1 + ret)).toFixed(6));
    twinClose = i === 0 ? twinClose : Number((twinPreClose * (1 + ret)).toFixed(6));

    divBars.push({
      ts_code: '510300.SH',
      trade_date: d,
      open: divClose,
      high: Number((divClose * 1.005).toFixed(6)),
      low: Number((divClose * 0.995).toFixed(6)),
      close: divClose,
      pre_close: divPreClose,
      change: Number((divClose - divPreClose).toFixed(6)),
      pct_chg: Number((((divClose / divPreClose) - 1) * 100).toFixed(4)),
      vol: 100000,
      amount: 40000,
    });
    twinBars.push({
      ts_code: '159330.SZ',
      trade_date: d,
      open: twinClose,
      high: Number((twinClose * 1.005).toFixed(6)),
      low: Number((twinClose * 0.995).toFixed(6)),
      close: twinClose,
      pre_close: twinPreClose,
      change: Number((twinClose - twinPreClose).toFixed(6)),
      pct_chg: Number((((twinClose / twinPreClose) - 1) * 100).toFixed(4)),
      vol: 100000,
      amount: 40000,
    });

    prevDivClose = divClose;
    prevTwinClose = twinClose;
  }

  return { divBars, twinBars };
}

function maxAdjReturnDiscrepancy(bars, adjMap) {
  let maxErr = 0;
  let worstDate = null;
  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1];
    const cur = bars[i];
    const fPrev = adjMap.get(prev.trade_date);
    const fCur = adjMap.get(cur.trade_date);
    assert.ok(fPrev > 0 && fCur > 0, `missing adj_factor around ${cur.trade_date}`);
    const adjRet = (cur.close * fCur) / (prev.close * fPrev);
    const trueRet = cur.close / cur.pre_close;
    const err = Math.abs(adjRet - trueRet);
    if (err > maxErr) {
      maxErr = err;
      worstDate = cur.trade_date;
    }
  }
  return { maxErr, worstDate };
}

function annualizedTrackingError(seriesA, seriesB) {
  assert.equal(seriesA.length, seriesB.length);
  const diffs = seriesA.map((a, i) => a - seriesB[i]);
  const mean = diffs.reduce((s, x) => s + x, 0) / diffs.length;
  const variance = diffs.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, diffs.length - 1);
  return Math.sqrt(variance) * Math.sqrt(252);
}

test('S5 backfill drops bars with missing volume instead of persisting executable prices', async () => {
  const db = openAshareDb(join(tempDir, 'strict-volume-backfill.sqlite'));
  try {
    const { days, calRows } = buildTradingCalendar('20260102', 3);
    upsertRows(db, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);
    const bars = days.map(d => ({
      ts_code: '510300.SH',
      trade_date: d,
      open: 3,
      high: 3,
      low: 3,
      close: 3,
      pre_close: 3,
      change: 0,
      pct_chg: 0,
      vol: null,
      amount: 100,
    }));
    const summary = await backfillS5EtfHistory(db, async api => api === 'fund_daily' ? bars : [], {
      codes: ['510300.SH'],
      startDate: days[0],
      endDate: days.at(-1),
      nowMs: Date.parse(`${days.at(-1).slice(0, 4)}-${days.at(-1).slice(4, 6)}-${days.at(-1).slice(6, 8)}T16:00:00+08:00`),
    });
    assert.equal(summary.fund_daily_rows['510300.SH'], 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fund_daily WHERE ts_code = ?').get('510300.SH').n, 0);
  } finally {
    db.close();
  }
});

test('P0-4 Test 1: prefix backfill with 4% dividend before existing 100-day fund_adj window stitches with zero discontinuity and < 0.01% annualized TE vs twin', async () => {
  const db = openAshareDb(join(tempDir, 'p04-stitch.sqlite'));
  try {
    const { days, calRows } = buildTradingCalendar('20250102', 400);
    upsertRows(db, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

    const dividendIdx = 120;
    const existingStartIdx = 300;
    const { divBars, twinBars } = generateTwinSeries(days, { dividendIdx, dividendFactor: 0.96 });

    // Pre-populate recent 100 days anchored at adj_factor = 1.0 (simulating daily sync before backfill).
    upsertRows(
      db,
      'fund_daily',
      ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'],
      [...divBars.slice(existingStartIdx), ...twinBars],
    );
    upsertRows(
      db,
      'fund_adj',
      ['ts_code', 'trade_date', 'adj_factor'],
      [
        ...days.slice(existingStartIdx).map(d => ({ ts_code: '510300.SH', trade_date: d, adj_factor: 1.0 })),
        ...days.map(d => ({ ts_code: '159330.SZ', trade_date: d, adj_factor: 1.0 })),
      ],
    );

    // Backfill all 400 days using real fetchFreeDataset('fund_adj') through backfillS5EtfHistory.
    const asOf = days.at(-1);
    const postCloseMs = Date.parse(`${asOf.slice(0, 4)}-${asOf.slice(4, 6)}-${asOf.slice(6, 8)}T16:00:00+08:00`);
    const router = async (api, params, activeDb) => {
      if (api === 'fund_daily') {
        return params.ts_code === '510300.SH' ? divBars : twinBars;
      }
      if (api === 'fund_adj') {
        return fetchFreeDataset('fund_adj', params, activeDb);
      }
      if (api === 'fund_nav') {
        return [];
      }
      return [];
    };

    const summary = await backfillS5EtfHistory(db, router, {
      codes: ['510300.SH'],
      startDate: days[0],
      endDate: asOf,
      nowMs: postCloseMs,
    });
    assert.equal(summary.errors.length, 0, JSON.stringify(summary.errors));
    assert.equal(summary.fund_adj_rows['510300.SH'], 400);

    const storedAdj = new Map(
      db.prepare('SELECT trade_date, adj_factor FROM fund_adj WHERE ts_code = ? ORDER BY trade_date')
        .all('510300.SH')
        .map(r => [r.trade_date, Number(r.adj_factor)]),
    );
    assert.equal(storedAdj.size, 400);
    assert.equal(storedAdj.get(days[0]), 0.96, 'pre-dividend prefix must be rescaled to 0.96');
    assert.equal(storedAdj.get(days[dividendIdx - 1]), 0.96, 'day before dividend must stay 0.96');
    assert.equal(storedAdj.get(days[dividendIdx]), 1.0, 'ex-dividend day must step cleanly to 1.0');
    assert.equal(storedAdj.get(days[existingStartIdx - 1]), 1.0, 'day before stitch boundary must match existing anchor 1.0');
    assert.equal(storedAdj.get(days[existingStartIdx]), 1.0, 'stitch boundary must preserve existing anchor 1.0');

    const { maxErr, worstDate } = maxAdjReturnDiscrepancy(divBars, storedAdj);
    assert.ok(maxErr < 1e-9, `max |adj_ret - close/pre_close| = ${maxErr} on ${worstDate} (expected < 1e-9)`);

    // Annualized tracking error vs identical non-dividend twin over 250 trailing days (crossing stitch boundary).
    const panel = loadCausalEtfAdjustedReturns(db, {
      codes: ['510300.SH', '159330.SZ'],
      asOf,
      lookbackTradeDays: 250,
      minEligibleAssets: 2,
    });
    assert.equal(panel.status, 'OK');
    const idxDiv = panel.eligibleAssets.indexOf('510300.SH');
    const idxTwin = panel.eligibleAssets.indexOf('159330.SZ');
    assert.ok(idxDiv >= 0 && idxTwin >= 0);
    const te = annualizedTrackingError(
      panel.returnsMatrix.map(row => row[idxDiv]),
      panel.returnsMatrix.map(row => row[idxTwin]),
    );
    assert.ok(te < 0.0001, `expected annualized tracking error < 0.01% (0.0001), got ${(te * 100).toFixed(4)}%`);

    // Also verify prefix-only resolveFundAdj (endDate strictly before existing window) stitches seamlessly.
    db.prepare('DELETE FROM fund_adj WHERE ts_code = ? AND trade_date < ?').run('510300.SH', days[existingStartIdx]);
    const prefixOnly = await resolveFundAdj(db, '510300.SH', days[0], days[existingStartIdx - 1]);
    assert.equal(prefixOnly.length, existingStartIdx);
    assert.equal(prefixOnly[0].adj_factor, 0.96);
    assert.equal(prefixOnly.at(-1).adj_factor, 1.0);
  } finally {
    db.close();
  }
});

test('P0-4 Test 2: re-running resolveFundAdj and backfillS5EtfHistory self-heals an already corrupted fund_adj stitch jump', async () => {
  const db = openAshareDb(join(tempDir, 'p04-heal.sqlite'));
  try {
    const { days, calRows } = buildTradingCalendar('20250102', 400);
    upsertRows(db, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

    const dividendIdx = 120;
    const stitchIdx = 300;
    const { divBars } = generateTwinSeries(days, { dividendIdx, dividendFactor: 0.96 });

    upsertRows(
      db,
      'fund_daily',
      ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'],
      divBars,
    );

    // Seed the exact corrupted stitch jump from the pre-fix code:
    // [0..119]=1.0, [120..299]=1.0417 (chained from 1.0), [300..399]=1.0 (hard-snapped to existing!).
    const corruptedAdj = days.map((d, i) => ({
      ts_code: '510300.SH',
      trade_date: d,
      adj_factor: i < dividendIdx ? 1.0 : i < stitchIdx ? 1.0417 : 1.0,
    }));
    upsertRows(db, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], corruptedAdj);

    // Confirm corruption exists before healing (~4% phantom jump at stitchIdx).
    const beforeMap = new Map(corruptedAdj.map(r => [r.trade_date, r.adj_factor]));
    const beforeCheck = maxAdjReturnDiscrepancy(divBars, beforeMap);
    assert.ok(beforeCheck.maxErr > 0.03, `expected pre-heal corruption > 3%, got ${beforeCheck.maxErr}`);
    assert.equal(beforeCheck.worstDate, days[stitchIdx]);

    // First verify resolveFundAdj directly detects & heals the corrupted jump.
    const healedDirect = await resolveFundAdj(db, '510300.SH', days[0], days.at(-1));
    assert.equal(healedDirect.length, 400);
    const directMap = new Map(healedDirect.map(r => [r.trade_date, r.adj_factor]));
    const directCheck = maxAdjReturnDiscrepancy(divBars, directMap);
    assert.ok(directCheck.maxErr < 1e-9, `direct resolveFundAdj heal failed: maxErr=${directCheck.maxErr}`);

    // Now verify backfillS5EtfHistory persists the healed curve into SQLite.
    const asOf = days.at(-1);
    const postCloseMs = Date.parse(`${asOf.slice(0, 4)}-${asOf.slice(4, 6)}-${asOf.slice(6, 8)}T16:00:00+08:00`);
    const summary = await backfillS5EtfHistory(
      db,
      async (api, params, activeDb) => {
        if (api === 'fund_daily') return divBars;
        if (api === 'fund_adj') return fetchFreeDataset('fund_adj', params, activeDb);
        return [];
      },
      { codes: ['510300.SH'], startDate: days[0], endDate: asOf, nowMs: postCloseMs },
    );
    assert.equal(summary.errors.length, 0, JSON.stringify(summary.errors));

    const persistedMap = new Map(
      db.prepare('SELECT trade_date, adj_factor FROM fund_adj WHERE ts_code = ? ORDER BY trade_date')
        .all('510300.SH')
        .map(r => [r.trade_date, Number(r.adj_factor)]),
    );
    const afterCheck = maxAdjReturnDiscrepancy(divBars, persistedMap);
    assert.ok(afterCheck.maxErr < 1e-9, `persisted fund_adj still discontinuous: maxErr=${afterCheck.maxErr} on ${afterCheck.worstDate}`);
    assert.equal(persistedMap.get(days[0]), 0.96);
    assert.equal(persistedMap.get(days[dividendIdx]), 1.0);
    assert.equal(persistedMap.get(days[stitchIdx - 1]), 1.0);
    assert.equal(persistedMap.get(days[stitchIdx]), 1.0);
  } finally {
    db.close();
  }
});

test('P1-5 Test 3: all 15 S5 ETFs (including 6 core non-candidate ETFs) are covered in Stage-1 daily fallback, historical catch-up, s5_coverage, and fund_adj error reporting', async () => {
  const sixCoreMissingFromV3 = ['159915.SZ', '510880.SH', '512890.SH', '159980.SZ', '159985.SZ', '511880.SH'];
  assert.equal(S5_DOM_HRP_ALL_CODES.length, 15, 'S5_DOM_HRP_ALL_CODES must contain all 15 ETFs');

  for (const code of [...ETF_UNIVERSE, ...S5_DOM_HRP_ALL_CODES]) {
    assert.ok(ETF_DAILY_FALLBACK_CODES.includes(code), `${code} must be in ETF_DAILY_FALLBACK_CODES`);
    assert.ok(FREE_FUND_FALLBACK_CODES.includes(code), `${code} must be in FREE_FUND_FALLBACK_CODES`);
  }
  for (const code of sixCoreMissingFromV3) {
    assert.ok(ETF_DAILY_FALLBACK_CODES.includes(code), `core S5 ETF ${code} must be in daily fallback codes`);
    assert.ok(FREE_FUND_FALLBACK_CODES.includes(code), `core S5 ETF ${code} must be in free router catch-up codes`);
  }

  const db = openAshareDb(join(tempDir, 'p15-sync.sqlite'));
  const originalFetch = globalThis.fetch;
  const PREV = '20261116';
  const TARGET = '20261117';
  const klineRequests = [];

  try {
    upsertRows(db, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], [
      { cal_date: '20261113', is_open: 1, pretrade_date: null },
      { cal_date: PREV, is_open: 1, pretrade_date: '20261113' },
      { cal_date: TARGET, is_open: 1, pretrade_date: PREV },
    ]);
    // Pre-mark fund_basic fresh so test focuses cleanly on fund_daily + catch-up + per-code fallback + fund_adj.
    upsertRows(
      db,
      'fund_basic',
      ['ts_code', 'name', 'market', 'status'],
      [...ETF_UNIVERSE, ...S5_DOM_HRP_ALL_CODES].map(ts_code => ({
        ts_code,
        name: `测试ETF${ts_code}`,
        market: 'E',
        status: 'L',
      })),
    );
    db.prepare("INSERT OR REPLACE INTO fund_sync_log(dataset, key, rows, status, message, synced_at) VALUES ('fund_basic','market=E',20,'ok','',?)")
      .run(new Date().toISOString());

    // Deliberately leave PREV with < 1000 rows in fund_daily (0 rows) to trigger getFundDaySnapshot historical catch-up,
    // and omit the 6 core S5 ETFs from the TARGET full-market cross-section to trigger syncFundDailyCodes per-code fallback.
    const omittedSet = new Set(sixCoreMissingFromV3);
    const snapCodes = [...new Set([...ETF_UNIVERSE, ...S5_DOM_HRP_ALL_CODES])].filter(c => !omittedSet.has(c));
    const tsSec = Math.floor(Date.parse('2026-11-17T15:00:00+08:00') / 1000);

    clearFreeProviderCache();
    globalThis.fetch = async url => {
      const u = String(url);
      if (u.startsWith('https://push2.eastmoney.com/api/qt/clist/get')) {
        const pn = Number(new URL(u).searchParams.get('pn') || '1');
        if (pn > 1) return new Response(JSON.stringify({ data: { total: snapCodes.length, diff: [] } }), { status: 200 });
        const diff = snapCodes.map(tsCode => {
          const [code, suffix] = tsCode.split('.');
          return {
            f2: 2.0, f3: 0.5, f4: 0.01, f5: 50000, f6: 100000000,
            f12: code, f13: suffix === 'SH' ? 1 : 0, f14: `测试${tsCode}`,
            f15: 2.02, f16: 1.98, f17: 1.99, f18: 1.99, f124: tsSec,
          };
        });
        return new Response(JSON.stringify({ data: { total: diff.length, diff } }), { status: 200 });
      }
      if (u.startsWith('https://qt.gtimg.cn/q=')) {
        const syms = u.slice('https://qt.gtimg.cn/q='.length).split(',');
        const lines = [];
        for (const sym of syms) {
          const tsCode = `${sym.slice(2)}.${sym.slice(0, 2).toUpperCase()}`;
          if (omittedSet.has(tsCode)) continue;
          if (!snapCodes.includes(tsCode)) continue;
          const f = new Array(55).fill('0');
          f[1] = `测试${tsCode}`; f[2] = tsCode.slice(0, 6);
          f[3] = '2.0'; f[4] = '1.99'; f[5] = '1.99'; f[6] = '50000';
          f[30] = `${TARGET}150000`; f[33] = '2.02'; f[34] = '1.98'; f[44] = '10';
          lines.push(`v_${sym}="${f.join('~')}";`);
        }
        return new Response(lines.join('\n'), { status: 200 });
      }
      if (u.startsWith('https://push2his.eastmoney.com/api/qt/stock/kline/get')) {
        const sp = new URL(u).searchParams;
        const [mkt, code] = (sp.get('secid') || '').split('.');
        const tsCode = mkt === '1' ? `${code}.SH` : `${code}.SZ`;
        const end = sp.get('end') || TARGET;
        klineRequests.push({ tsCode, end });
        const iso = `${end.slice(0, 4)}-${end.slice(4, 6)}-${end.slice(6, 8)}`;
        const line = `${iso},2.00,2.01,2.02,1.99,60000,120000000,1.5,0.5,0.01,0.5`;
        return new Response(JSON.stringify({ data: { klines: [line] } }), { status: 200 });
      }
      if (u.startsWith('https://api.fund.eastmoney.com/f10/lsjz')) {
        return new Response(JSON.stringify({
          Data: { LSJZList: [{ FSRQ: '2026-11-17', DWJZ: '2.01', LJJZ: '2.01' }] },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    };

    const summary = await syncEtfForDaily(db, TARGET, { refreshFrom: TARGET, days: 2 });

    // Legacy `coverage` keeps exact 5-holding contract for V3 compatibility.
    assert.deepEqual(summary.coverage[TARGET].expected.slice().sort(), [...ETF_UNIVERSE].sort());
    assert.deepEqual(summary.coverage[TARGET].ready.slice().sort(), [...ETF_UNIVERSE].sort());
    assert.deepEqual(summary.coverage[TARGET].missing, []);

    // New `s5_coverage` explicitly tracks all 15 S5 ETFs on both PREV and TARGET.
    assert.ok(summary.s5_coverage, 'summary.s5_coverage must be exposed');
    for (const date of [PREV, TARGET]) {
      assert.deepEqual(summary.s5_coverage[date].expected.slice().sort(), [...S5_DOM_HRP_ALL_CODES].sort());
      assert.deepEqual(summary.s5_coverage[date].ready.slice().sort(), [...S5_DOM_HRP_ALL_CODES].sort());
      assert.deepEqual(summary.s5_coverage[date].missing, []);
    }

    // Verify all 6 previously missing core S5 ETFs were fetched via catch-up (PREV) AND per-code fallback (TARGET).
    for (const code of sixCoreMissingFromV3) {
      assert.ok(
        klineRequests.some(r => r.tsCode === code && r.end === PREV),
        `${code} must be fetched during historical catch-up on ${PREV}`,
      );
      assert.ok(
        klineRequests.some(r => r.tsCode === code && r.end === TARGET),
        `${code} must be fetched during daily per-code fallback on ${TARGET}`,
      );
      const prevBar = db.prepare('SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date = ?').get(code, PREV);
      const targetBar = db.prepare('SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date = ?').get(code, TARGET);
      assert.ok(prevBar?.close > 0, `${code} must have fund_daily row on ${PREV}`);
      assert.ok(targetBar?.close > 0, `${code} must have fund_daily row on ${TARGET}`);
    }

    // Verify default backfillS5EtfHistory codes cover all 15 S5 ETFs.
    const defaultBackfill = await backfillS5EtfHistory(
      db,
      async () => [],
      { startDate: PREV, endDate: TARGET, nowMs: Date.parse('2026-11-17T16:00:00+08:00') },
    );
    assert.deepEqual(defaultBackfill.codes.slice().sort(), [...S5_DOM_HRP_ALL_CODES].sort());
  } finally {
    clearFreeProviderCache();
    globalThis.fetch = originalFetch;
    db.close();
  }
});

test('P1-5 Test 4: 120d windowed resolveFundAdj, backfillS5EtfHistory, and syncEtfForDaily heal a 400-day discontinuity at D_350 across ALL 400 rows without shifting cliff to startDate-1', async () => {
  const db = openAshareDb(join(tempDir, 'p15-windowed-heal.sqlite'));
  const originalFetch = globalThis.fetch;
  try {
    const { days, calRows } = buildTradingCalendar('20250102', 400);
    upsertRows(db, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

    const dividendIdx = 120;
    const cliffIdx = 350;
    const windowStartIdx = 315; // ~120 calendar days before days[399]
    const { divBars } = generateTwinSeries(days, { dividendIdx, dividendFactor: 0.96 });
    const allCodes = [...new Set([...ETF_UNIVERSE, ...S5_DOM_HRP_ALL_CODES])];

    upsertRows(
      db,
      'fund_basic',
      ['ts_code', 'name', 'market', 'status'],
      allCodes.map(ts_code => ({ ts_code, name: `测试ETF${ts_code}`, market: 'E', status: 'L' })),
    );
    db.prepare("INSERT OR REPLACE INTO fund_sync_log(dataset, key, rows, status, message, synced_at) VALUES ('fund_basic','market=E',20,'ok','',?)")
      .run(new Date().toISOString());

    upsertRows(
      db,
      'fund_daily',
      ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'],
      divBars,
    );

    const seedCorruptedCliffAt350 = () => {
      const corrupted = days.map((d, i) => ({
        ts_code: '510300.SH',
        trade_date: d,
        adj_factor: i < dividendIdx ? 1.0 : i < cliffIdx ? 1.0417 : 1.0,
      }));
      upsertRows(db, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], corrupted);
    };

    // (1) Historical query strictly before D_350 must NOT be perturbed by the future discontinuity at D_350.
    seedCorruptedCliffAt350();
    const preCliffHistorical = await resolveFundAdj(db, '510300.SH', days[200], days[340]);
    assert.equal(preCliffHistorical.length, 340 - 200 + 1, 'future cliff at D_350 must not trigger discontinuity for endDate=D_340');
    assert.equal(preCliffHistorical[0].trade_date, days[200]);
    assert.equal(preCliffHistorical.at(-1).trade_date, days[340]);

    // (2) Windowed resolveFundAdj(D_315..D_399) detects the cliff at D_350 and returns ALL 400 rows <= endDate.
    const healedWindow = await resolveFundAdj(db, '510300.SH', days[windowStartIdx], days[399]);
    assert.equal(healedWindow.length, 400, 'discontinuity heal must emit all 400 rows <= endDate, not truncate at startDate');
    assert.equal(healedWindow[0].trade_date, days[0]);
    assert.equal(healedWindow.at(-1).trade_date, days[399]);
    const directMap = new Map(healedWindow.map(r => [r.trade_date, r.adj_factor]));
    const directCheck = maxAdjReturnDiscrepancy(divBars, directMap);
    assert.ok(directCheck.maxErr < 1e-6, `windowed resolveFundAdj heal failed: maxErr=${directCheck.maxErr} on ${directCheck.worstDate}`);

    // (3) Windowed backfillS5EtfHistory(startDate=D_315, endDate=D_399) must persist ALL 400 self-healed rows
    // (must NOT filter out r.trade_date < startDate and shift the cliff to D_314 -> D_315).
    seedCorruptedCliffAt350();
    const asOf = days[399];
    const postCloseMs = Date.parse(`${asOf.slice(0, 4)}-${asOf.slice(4, 6)}-${asOf.slice(6, 8)}T16:00:00+08:00`);
    const bfSummary = await backfillS5EtfHistory(
      db,
      async (api, params, activeDb) => {
        if (api === 'fund_daily') return divBars.slice(windowStartIdx);
        if (api === 'fund_adj') return fetchFreeDataset('fund_adj', params, activeDb);
        return [];
      },
      { codes: ['510300.SH'], startDate: days[windowStartIdx], endDate: asOf, nowMs: postCloseMs },
    );
    assert.equal(bfSummary.errors.length, 0, JSON.stringify(bfSummary.errors));
    assert.equal(bfSummary.fund_adj_rows['510300.SH'], 400);
    const bfPersisted = new Map(
      db.prepare('SELECT trade_date, adj_factor FROM fund_adj WHERE ts_code = ? ORDER BY trade_date')
        .all('510300.SH')
        .map(r => [r.trade_date, Number(r.adj_factor)]),
    );
    const bfCheck = maxAdjReturnDiscrepancy(divBars, bfPersisted);
    assert.ok(bfCheck.maxErr < 1e-6, `windowed backfillS5EtfHistory shifted cliff: maxErr=${bfCheck.maxErr} on ${bfCheck.worstDate}`);
    assert.equal(bfPersisted.get(days[windowStartIdx - 1]), 1.0);
    assert.equal(bfPersisted.get(days[windowStartIdx]), 1.0);
    assert.equal(bfPersisted.get(days[0]), 0.96);

    // (4) 120-day syncEtfForDaily on asOf heals ALL 400 rows in SQLite with zero cliff at D_314 -> D_315.
    seedCorruptedCliffAt350();
    const targetBar = divBars[399];
    const tsSec = Math.floor(Date.parse(`${asOf.slice(0, 4)}-${asOf.slice(4, 6)}-${asOf.slice(6, 8)}T15:00:00+08:00`) / 1000);
    clearFreeProviderCache();
    globalThis.fetch = async url => {
      const u = String(url);
      if (u.startsWith('https://push2.eastmoney.com/api/qt/clist/get')) {
        const pn = Number(new URL(u).searchParams.get('pn') || '1');
        if (pn > 1) return new Response(JSON.stringify({ data: { total: allCodes.length, diff: [] } }), { status: 200 });
        const diff = allCodes.map(tsCode => {
          const [code, suffix] = tsCode.split('.');
          const bar = tsCode === '510300.SH' ? targetBar : { close: 2.0, open: 1.99, high: 2.02, low: 1.98, pre_close: 1.99, pct_chg: 0.5, change: 0.01 };
          return {
            f2: bar.close, f3: bar.pct_chg, f4: bar.change, f5: 50000, f6: 100000000,
            f12: code, f13: suffix === 'SH' ? 1 : 0, f14: `测试${tsCode}`,
            f15: bar.high, f16: bar.low, f17: bar.open, f18: bar.pre_close, f124: tsSec,
          };
        });
        return new Response(JSON.stringify({ data: { total: diff.length, diff } }), { status: 200 });
      }
      if (u.startsWith('https://qt.gtimg.cn/q=')) {
        const syms = u.slice('https://qt.gtimg.cn/q='.length).split(',');
        const lines = [];
        for (const sym of syms) {
          const tsCode = `${sym.slice(2)}.${sym.slice(0, 2).toUpperCase()}`;
          if (!allCodes.includes(tsCode)) continue;
          const bar = tsCode === '510300.SH' ? targetBar : { close: 2.0, open: 1.99, high: 2.02, low: 1.98, pre_close: 1.99 };
          const f = new Array(55).fill('0');
          f[1] = `测试${tsCode}`; f[2] = tsCode.slice(0, 6);
          f[3] = String(bar.close); f[4] = String(bar.pre_close); f[5] = String(bar.open); f[6] = '50000';
          f[30] = `${asOf}150000`; f[33] = String(bar.high); f[34] = String(bar.low); f[44] = '10';
          lines.push(`v_${sym}="${f.join('~')}";`);
        }
        return new Response(lines.join('\n'), { status: 200 });
      }
      if (u.startsWith('https://api.fund.eastmoney.com/f10/lsjz')) {
        const iso = `${asOf.slice(0, 4)}-${asOf.slice(4, 6)}-${asOf.slice(6, 8)}`;
        return new Response(JSON.stringify({ Data: { LSJZList: [{ FSRQ: iso, DWJZ: '2.01', LJJZ: '2.01' }] } }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    };

    const dailySummary = await syncEtfForDaily(db, asOf, { refreshFrom: asOf, days: 1 });
    assert.equal(dailySummary.fund_adj['510300.SH'], 400, '120d syncEtfForDaily must write all 400 healed fund_adj rows');
    const syncedMap = new Map(
      db.prepare('SELECT trade_date, adj_factor FROM fund_adj WHERE ts_code = ? ORDER BY trade_date')
        .all('510300.SH')
        .map(r => [r.trade_date, Number(r.adj_factor)]),
    );
    assert.equal(syncedMap.size, 400);
    const syncedCheck = maxAdjReturnDiscrepancy(divBars, syncedMap);
    assert.ok(syncedCheck.maxErr < 1e-6, `syncEtfForDaily left cliff: maxErr=${syncedCheck.maxErr} on ${syncedCheck.worstDate}`);
    assert.equal(syncedMap.get(days[0]), 0.96);
    assert.equal(syncedMap.get(days[windowStartIdx - 1]), 1.0);
    assert.equal(syncedMap.get(days[windowStartIdx]), 1.0);
    assert.equal(syncedMap.get(days[cliffIdx - 1]), 1.0);
    assert.equal(syncedMap.get(days[cliffIdx]), 1.0);
  } finally {
    clearFreeProviderCache();
    globalThis.fetch = originalFetch;
    db.close();
  }
});

test('P1-5 Test 5: adj_factor < 1.0 (e.g. 0.45 and 0.20) with 6-decimal rounding does not falsely re-trigger discontinuity on repeated calls', async () => {
  const db = openAshareDb(join(tempDir, 'p15-sub1-precision.sqlite'));
  try {
    const { days, calRows } = buildTradingCalendar('20250102', 200);
    upsertRows(db, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

    for (const { tsCode, anchor, dividendFactor } of [
      { tsCode: '510300.SH', anchor: 0.45, dividendFactor: 1 / 1.07 },
      { tsCode: '510500.SH', anchor: 0.2, dividendFactor: 1 / 1.037 },
    ]) {
      const dividendIdx = 60;
      const { divBars } = generateTwinSeries(days, { dividendIdx, dividendFactor });
      const codeBars = divBars.map(b => ({ ...b, ts_code: tsCode }));
      upsertRows(
        db,
        'fund_daily',
        ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'],
        codeBars,
      );
      // Seed recent anchor strictly below 1.0.
      upsertRows(
        db,
        'fund_adj',
        ['ts_code', 'trade_date', 'adj_factor'],
        days.slice(180).map(d => ({ ts_code: tsCode, trade_date: d, adj_factor: anchor })),
      );

      // First full-range call computes 6-decimal rounded prefix and persists it.
      const firstRows = await resolveFundAdj(db, tsCode, days[0], days[199]);
      assert.equal(firstRows.length, 200);
      const expectedPrefix = Number((anchor * dividendFactor).toFixed(6));
      assert.equal(firstRows[0].adj_factor, expectedPrefix, `${tsCode} must round to 6 decimals`);
      assert.equal(firstRows[dividendIdx].adj_factor, anchor);
      upsertRows(db, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], firstRows);

      // Repeated windowed call must NOT falsely trigger hasExistingDiscontinuity (must return only the 50-day window).
      const secondRows = await resolveFundAdj(db, tsCode, days[150], days[199]);
      assert.equal(
        secondRows.length,
        50,
        `${tsCode} (anchor=${anchor}) falsely re-triggered discontinuity on repeated call (got ${secondRows.length} rows instead of 50)`,
      );
      assert.equal(secondRows[0].trade_date, days[150]);
      assert.equal(secondRows.at(-1).trade_date, days[199]);
      assert.equal(secondRows[0].adj_factor, anchor);
    }
  } finally {
    db.close();
  }
});
