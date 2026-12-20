import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

import { openAshareDb, upsertRows } from '../build/ashare/db.js';
import { loadCausalEtfAdjustedReturns } from '../build/ashare/etfReturns.js';
import { chainAdjFactor, xdxrReferencePreClose } from '../build/ashare/freeProviderRouter.js';
import { weekdays } from './ashare-fixture.mjs';

const tempDir = mkdtempSync(join(tmpdir(), 'ashare-s5-data-parity-'));
after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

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

test('S5 data parity: production xdxrReferencePreClose + chainAdjFactor + loadCausalEtfAdjustedReturns match true total returns <= 1e-4 across split, reverse-split, and dividend', () => {
  const db = openAshareDb(join(tempDir, 'parity.sqlite'));
  try {
    const { days, calRows } = buildCalendar('20260701', 75);
    upsertRows(db, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

    const codes = ['510300.SH', '510500.SH', '510880.SH', '518880.SH'];
    const barRows = [];
    const adjRows = [];
    const expectedReturns = new Map(codes.map(c => [c, new Map()]));

    // Audited corporate-action schedule across the window:
    // - 510300.SH day 25: category 1 cash dividend 0.65 / 10 shares (0.065/share)
    // - 510500.SH day 35: category 11 2-for-1 ETF split (suogu=2.0)
    // - 510880.SH day 45: category 1 dividend 0.80 / 10 shares + category 12 reverse split (suogu=0.5)
    // - 518880.SH day 55: category 1 dividend 0.40 / 10 shares
    const eventsByCodeDay = new Map([
      ['510300.SH:25', [{ date: days[25], category: 1, fenhong: 0.65, peigujia: 0, songzhuangu: 0, peigu: 0, suogu: null }]],
      ['510500.SH:35', [{ date: days[35], category: 11, fenhong: null, peigujia: null, songzhuangu: null, peigu: null, suogu: 2.0 }]],
      [
        '510880.SH:45',
        [
          { date: days[45], category: 1, fenhong: 0.80, peigujia: 0, songzhuangu: 0, peigu: 0, suogu: null },
          { date: days[45], category: 12, fenhong: null, peigujia: null, songzhuangu: null, peigu: null, suogu: 0.5 },
        ],
      ],
      ['518880.SH:55', [{ date: days[55], category: 1, fenhong: 0.40, peigujia: 0, songzhuangu: 0, peigu: 0, suogu: null }]],
    ]);

    for (let idx = 0; idx < codes.length; idx++) {
      const code = codes[idx];
      let rawClose = 3.2 + idx * 0.6;
      let prevClose;
      let factor = 1.0;

      for (let t = 0; t < days.length; t++) {
        const d = days[t];
        const trueRet = Math.sin((t + 1) * (idx + 1) * 0.23) * 0.013 + 0.0005;
        let refPreClose = prevClose ?? null;
        const dayEvents = eventsByCodeDay.get(`${code}:${t}`);
        if (prevClose !== undefined && dayEvents) {
          let running = prevClose;
          for (const ev of dayEvents) {
            running = xdxrReferencePreClose(ev, running) ?? running;
          }
          refPreClose = running;
        }

        if (t === 0) {
          barRows.push({
            ts_code: code,
            trade_date: d,
            open: rawClose,
            high: Number((rawClose * 1.01).toFixed(4)),
            low: Number((rawClose * 0.99).toFixed(4)),
            close: rawClose,
            pre_close: rawClose,
            change: 0,
            pct_chg: 0,
            vol: 40000,
            amount: 20000,
          });
          adjRows.push({ ts_code: code, trade_date: d, adj_factor: factor });
          prevClose = rawClose;
          continue;
        }

        const baseForDay = refPreClose ?? prevClose;
        rawClose = Number((baseForDay * (1 + trueRet)).toFixed(4));
        const actualDailyTotalReturn = rawClose / baseForDay - 1;
        expectedReturns.get(code).set(d, actualDailyTotalReturn);

        factor = chainAdjFactor(factor, prevClose, refPreClose, 0.001);
        barRows.push({
          ts_code: code,
          trade_date: d,
          open: rawClose,
          high: Number((rawClose * 1.01).toFixed(4)),
          low: Number((rawClose * 0.99).toFixed(4)),
          close: rawClose,
          pre_close: refPreClose,
          change: Number((rawClose - baseForDay).toFixed(4)),
          pct_chg: Number((actualDailyTotalReturn * 100).toFixed(4)),
          vol: 40000,
          amount: 20000,
        });
        adjRows.push({ ts_code: code, trade_date: d, adj_factor: factor });
        prevClose = rawClose;
      }
    }

    upsertRows(db, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'], barRows);
    upsertRows(db, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], adjRows);

    const asOf = days.at(-1);
    const panel = loadCausalEtfAdjustedReturns(db, {
      codes,
      asOf,
      lookbackTradeDays: 60,
      minEligibleAssets: 4,
    });
    assert.equal(panel.status, 'OK');
    assert.equal(panel.dates.length, 60);

    let maxDailyDiff = 0;
    for (let t = 0; t < panel.dates.length; t++) {
      const d = panel.dates[t];
      for (let j = 0; j < panel.eligibleAssets.length; j++) {
        const code = panel.eligibleAssets[j];
        const actual = panel.returnsMatrix[t][j];
        const expected = expectedReturns.get(code).get(d);
        const diff = Math.abs(actual - expected);
        if (diff > maxDailyDiff) maxDailyDiff = diff;
        assert.ok(diff <= 1e-4, `${code} ${d}: adj return diff ${diff} > 1e-4 (got ${actual}, expected ${expected})`);
      }
    }
    assert.ok(maxDailyDiff <= 1e-4, `expected maxDailyDiff <= 1e-4, got ${maxDailyDiff}`);
  } finally {
    db.close();
  }
});

test('S5 data parity: missing or zero volume bars are strictly excluded (never forward-filled or zero-filled) in loadCausalEtfAdjustedReturns', () => {
  const db = openAshareDb(join(tempDir, 'vol-zero.sqlite'));
  try {
    const { days, calRows } = buildCalendar('20260701', 75);
    upsertRows(db, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

    const codes = ['510300.SH', '510500.SH', '510880.SH', '518880.SH'];
    const asOf = days.at(-1);
    const midHaltedDay = days[40];
    const barRows = [];
    const adjRows = [];

    for (let idx = 0; idx < codes.length; idx++) {
      const code = codes[idx];
      let px = 2.0 + idx * 0.5;
      for (let t = 0; t < days.length; t++) {
        const d = days[t];
        px = Number((px * (1 + Math.sin((t + 1) * (idx + 1) * 0.19) * 0.01)).toFixed(4));
        // Set vol=0 on midHaltedDay for 510300.SH (should skip that day and the next consecutive gap return)
        // Set vol=0 mid-window and vol=null on asOf. Both must be treated as missing S5 bars.
        const vol = code === '510300.SH' && d === midHaltedDay
          ? 0
          : code === '518880.SH' && d === asOf
            ? null
            : 25000;
        barRows.push({
          ts_code: code,
          trade_date: d,
          open: px,
          high: px,
          low: px,
          close: px,
          pre_close: px,
          change: 0,
          pct_chg: 0,
          vol,
          amount: vol === 0 ? 0 : 12000,
        });
        adjRows.push({ ts_code: code, trade_date: d, adj_factor: 1.0 });
      }
    }

    upsertRows(db, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'], barRows);
    upsertRows(db, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], adjRows);

    const panel = loadCausalEtfAdjustedReturns(db, {
      codes,
      asOf,
      lookbackTradeDays: 60,
      minEligibleAssets: 3,
    });
    assert.equal(panel.status, 'DEGRADED');
    assert.deepEqual(panel.eligibleAssets, ['510300.SH', '510500.SH', '510880.SH']);
    assert.equal(panel.ineligibleAssets.find(a => a.ts_code === '518880.SH')?.reason, 'MISSING_ASOF_BAR');
    assert.equal(panel.latestPrices['518880.SH'], null, 'vol=0 on asOf must not populate latestPrices');
    assert.equal(panel.dates.includes(midHaltedDay), false, 'vol=0 day must never enter aligned return dates');
    assert.equal(panel.dates.includes(days[41]), false, 'day after vol=0 must not bridge across halted gap');
  } finally {
    db.close();
  }
});
