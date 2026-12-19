import assert from 'node:assert/strict';
import http from 'node:http';
import { chmodSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  fetchHithinkFundNav,
  fetchHithinkFundSnapshot,
  HithinkApiError,
  isHithinkDailyLimited,
  resetHithinkCircuitBreaker,
  selectHithinkNavRange,
} from '../build/ashare/providers/hithinkClient.js';
import { clearFreeProviderCache, fetchFreeDataset } from '../build/ashare/freeProviderRouter.js';
import { openAshareDb, upsertRows } from '../build/ashare/db.js';
import { openPortfolioDb } from '../build/portfolio/db.js';
import { importSnapshot } from '../build/portfolio/account.js';
import { confirmRealAccount, initBaseline } from '../build/portfolio/ledger.js';
import {
  buildIntradayMiddayCheck,
  fetchQuotesWithHithinkFallback,
} from '../build/portfolio/middayCheck.js';
import {
  normalizeVarietyKey,
  runMarketSentimentAndFuturesTool,
} from '../build/portfolio/hithinkTools.js';
import { dispatchPrivateTool, dispatchTool } from '../build/dispatch.js';
import { weekdays } from './ashare-fixture.mjs';

const TEST_API_KEY = 'ht-test-secret-key-do-not-leak-9f8e7d6c';
const originalFetch = globalThis.fetch;

async function startMockHithinkServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const record = {
      method: req.method,
      pathname: url.pathname,
      searchParams: Object.fromEntries(url.searchParams.entries()),
      apiKeyHeader: req.headers['x-api-key'] ?? null,
    };
    requests.push(record);
    handler(record, req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function saveAndRestoreHithinkEnv(t) {
  const prevKey = process.env.HITHINK_FINANCE_API_KEY;
  const prevBase = process.env.HITHINK_FINANCE_BASE_URL;
  t.after(() => {
    resetHithinkCircuitBreaker();
    clearFreeProviderCache();
    globalThis.fetch = originalFetch;
    if (prevKey === undefined) delete process.env.HITHINK_FINANCE_API_KEY;
    else process.env.HITHINK_FINANCE_API_KEY = prevKey;
    if (prevBase === undefined) delete process.env.HITHINK_FINANCE_BASE_URL;
    else process.env.HITHINK_FINANCE_BASE_URL = prevBase;
  });
}

// ---------------------------------------------------------------------------
// 1. fetchHithinkFundNav: Asia/Shanghai ms -> YYYYMMDD, filtering, range, breaker
// ---------------------------------------------------------------------------

test('1a. fetchHithinkFundNav converts Asia/Shanghai ms timestamps, selects range, and filters date/limit', async t => {
  saveAndRestoreHithinkEnv(t);
  resetHithinkCircuitBreaker();

  // Verify range selection helper directly
  assert.equal(selectHithinkNavRange({ limit: 1, todayYmd: '20261218' }), undefined);
  assert.equal(selectHithinkNavRange({ limit: 4, todayYmd: '20261218' }), 'week');
  assert.equal(selectHithinkNavRange({ limit: 15, todayYmd: '20261218' }), 'month');
  assert.equal(selectHithinkNavRange({ limit: 20, startDate: '20261001', endDate: '20261218', todayYmd: '20261218' }), 'tmonth');
  assert.equal(selectHithinkNavRange({ limit: 20, startDate: '20260105', endDate: '20261218', todayYmd: '20261218' }), 'year');

  const server = await startMockHithinkServer((rec, _req, res) => {
    assert.equal(rec.apiKeyHeader, TEST_API_KEY);
    if (rec.pathname === '/api/fund/performance/nav') {
      // 2026-12-17T16:00:00Z === 2026-12-18 00:00:00 +08:00 (Asia/Shanghai date boundary!)
      return sendJson(res, 200, {
        code: 0,
        message: 'ok',
        request_id: 'req-nav-1',
        data: {
          item: [
            { nav_date: Date.UTC(2026, 11, 15, 16, 0, 0), unit_nav: 4.1012, adj_nav: 5.2012 }, // 20261216
            { nav_date: Date.UTC(2026, 11, 16, 16, 0, 0), unit_nav: 4.1234, adj_nav: 5.2234 }, // 20261217
            { nav_date: Date.UTC(2026, 11, 17, 16, 0, 0), unit_nav: 4.1567, adj_nav: 5.2567 }, // 20261218
          ],
        },
      });
    }
    return sendJson(res, 404, { code: 404, message: 'not found' });
  });
  t.after(() => server.close());

  process.env.HITHINK_FINANCE_API_KEY = TEST_API_KEY;
  process.env.HITHINK_FINANCE_BASE_URL = server.baseUrl;

  // limit === 1 without startDate must omit `range`
  const latest = await fetchHithinkFundNav('510300.SH', 1, { nowMs: Date.UTC(2026, 11, 18, 4, 0, 0) });
  assert.equal(latest.length, 1);
  assert.equal(latest[0].ts_code, '510300.SH');
  assert.equal(latest[0].ann_date, null);
  assert.equal(latest[0].nav_date, '20261218');
  assert.equal(latest[0].unit_nav, 4.1567);
  assert.equal(latest[0].adj_nav, 5.2567);
  assert.equal(server.requests[0].searchParams.thscode, '510300.SH');
  assert.equal(server.requests[0].searchParams.nav_type, 'unit,adj');
  assert.equal(server.requests[0].searchParams.range, undefined);

  // startDate + endDate + limit filtering
  const ranged = await fetchHithinkFundNav('510300.SH', 10, {
    startDate: '20261216',
    endDate: '20261217',
    nowMs: Date.UTC(2026, 11, 18, 4, 0, 0),
  });
  assert.deepEqual(ranged.map(r => r.nav_date), ['20261217', '20261216']);
  assert.equal(server.requests[1].searchParams.range, 'month');
});

test('1b. rate_limited retries once with brief backoff; daily_limited trips same-day circuit breaker', async t => {
  saveAndRestoreHithinkEnv(t);
  resetHithinkCircuitBreaker();

  let mode = 'rate_limit_once';
  let hits = 0;
  const server = await startMockHithinkServer((_rec, _req, res) => {
    hits += 1;
    if (mode === 'rate_limit_once' && hits === 1) {
      return sendJson(res, 429, { code: 4001, message: 'rate_limited: too many requests per second' });
    }
    if (mode === 'daily_limit') {
      return sendJson(res, 429, { code: 4001, message: 'daily_limited: daily quota exhausted' });
    }
    return sendJson(res, 200, {
      code: 0,
      message: 'ok',
      request_id: 'req-ok',
      data: {
        item: [{ nav_date: Date.UTC(2026, 11, 17, 16, 0, 0), unit_nav: 3.9, adj_nav: 4.9 }],
      },
    });
  });
  t.after(() => server.close());

  process.env.HITHINK_FINANCE_API_KEY = TEST_API_KEY;
  process.env.HITHINK_FINANCE_BASE_URL = server.baseUrl;

  const fixedNow = Date.UTC(2026, 11, 18, 4, 0, 0);
  // First request hits rate_limited, backs off briefly and retries -> succeeds on hit #2
  const rows = await fetchHithinkFundNav('510300.SH', 1, { nowMs: fixedNow });
  assert.equal(rows.length, 1);
  assert.equal(hits, 2);
  assert.equal(isHithinkDailyLimited(fixedNow), false);

  // Now simulate daily_limited -> trips same-day circuit breaker
  mode = 'daily_limit';
  const hitsBeforeDaily = hits;
  await assert.rejects(
    () => fetchHithinkFundNav('510300.SH', 1, { nowMs: fixedNow }),
    err => err instanceof HithinkApiError && err.kind === 'daily_limited',
  );
  assert.equal(hits, hitsBeforeDaily + 1);
  assert.equal(isHithinkDailyLimited(fixedNow), true);

  // Subsequent call on the SAME Shanghai day must short-circuit with 0 HTTP calls!
  await assert.rejects(
    () => fetchHithinkFundNav('159980.SZ', 1, { nowMs: fixedNow }),
    err => err instanceof HithinkApiError && err.kind === 'daily_limited',
  );
  assert.equal(hits, hitsBeforeDaily + 1, 'daily_limited circuit breaker must block extra HTTP calls');

  // Next Shanghai day clears breaker automatically
  const nextDayNow = fixedNow + 24 * 3600_000;
  mode = 'ok';
  assert.equal(isHithinkDailyLimited(nextDayNow), false);
  const nextDayRows = await fetchHithinkFundNav('510300.SH', 1, { nowMs: nextDayNow });
  assert.equal(nextDayRows.length, 1);
  assert.equal(hits, hitsBeforeDaily + 2);
});

// ---------------------------------------------------------------------------
// 2. resolveFundNav: Eastmoney primary (0 HiThink calls on hit) + HiThink fallback
// ---------------------------------------------------------------------------

test('2. resolveFundNav uses Eastmoney first (0 HiThink calls on hit) and falls back on Eastmoney error/empty', async t => {
  saveAndRestoreHithinkEnv(t);
  resetHithinkCircuitBreaker();
  clearFreeProviderCache();

  const server = await startMockHithinkServer((_rec, _req, res) => {
    return sendJson(res, 200, {
      code: 0,
      message: 'ok',
      request_id: 'req-fallback-nav',
      data: {
        item: [
          { nav_date: Date.UTC(2026, 11, 17, 16, 0, 0), unit_nav: 1.8888, adj_nav: 2.3333 }, // 20261218
        ],
      },
    });
  });
  t.after(() => server.close());

  process.env.HITHINK_FINANCE_API_KEY = TEST_API_KEY;
  process.env.HITHINK_FINANCE_BASE_URL = server.baseUrl;

  let eastmoneyMode = 'hit';
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.startsWith(server.baseUrl)) {
      return originalFetch(input, init);
    }
    if (url.includes('api.fund.eastmoney.com/f10/lsjz')) {
      if (eastmoneyMode === 'hit') {
        return new Response(JSON.stringify({
          TotalCount: 1,
          Data: { LSJZList: [{ FSRQ: '2026-12-18', DWJZ: '4.2500', LJJZ: '5.1000' }] },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (eastmoneyMode === 'empty') {
        return new Response(JSON.stringify({
          TotalCount: 0,
          Data: { LSJZList: [] },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error('eastmoney simulated network failure');
    }
    throw new Error(`Unexpected external fetch in offline test: ${url}`);
  };

  // 2a. Eastmoney hit -> 0 HiThink calls!
  const hitRows = await fetchFreeDataset('fund_nav', {
    ts_code: '510300.SH',
    start_date: '20261215',
    end_date: '20261218',
    limit: 5,
  }, null);
  assert.equal(hitRows.length, 1);
  assert.equal(hitRows[0].unit_nav, 4.25);
  assert.equal(server.requests.length, 0, 'HiThink must NOT be called when Eastmoney succeeds');

  // 2b. Eastmoney returns empty -> falls back to HiThink
  eastmoneyMode = 'empty';
  const emptyFallback = await fetchFreeDataset('fund_nav', {
    ts_code: '510300.SH',
    start_date: '20261215',
    end_date: '20261218',
    limit: 5,
  }, null);
  assert.equal(emptyFallback.length, 1);
  assert.equal(emptyFallback[0].nav_date, '20261218');
  assert.equal(emptyFallback[0].unit_nav, 1.8888);
  assert.equal(emptyFallback[0].adj_nav, 2.3333);
  assert.equal(server.requests.length, 1);

  // 2c. Eastmoney throws -> falls back to HiThink
  eastmoneyMode = 'throw';
  const errFallback = await fetchFreeDataset('fund_nav', {
    ts_code: '159980.SZ',
    end_date: '20261218',
    limit: 5,
  }, null);
  assert.equal(errFallback.length, 1);
  assert.equal(errFallback[0].unit_nav, 1.8888);
  assert.equal(server.requests.length, 2);

  // 2d. When HiThink key is unset and Eastmoney fails -> 0 extra HiThink calls, rethrows Eastmoney error
  delete process.env.HITHINK_FINANCE_API_KEY;
  await assert.rejects(
    () => fetchFreeDataset('fund_nav', { ts_code: '159980.SZ', end_date: '20261218', limit: 5 }, null),
    /eastmoney simulated network failure/,
  );
  assert.equal(server.requests.length, 2);
});

// ---------------------------------------------------------------------------
// 3. fetchHithinkFundSnapshot unit adaptation, non-ETF skip, middayCheck fallback
// ---------------------------------------------------------------------------

test('3. fetchHithinkFundSnapshot adapts units/timezone, skips non-ETF codes, and fills missing ETF quotes in middayCheck', async t => {
  saveAndRestoreHithinkEnv(t);
  resetHithinkCircuitBreaker();

  // 2026-12-18 11:29:45 +08:00 === 2026-12-18T03:29:45.000Z
  const snapTsMs = Date.UTC(2026, 11, 18, 3, 29, 45);
  const server = await startMockHithinkServer((rec, _req, res) => {
    assert.equal(rec.apiKeyHeader, TEST_API_KEY);
    if (rec.pathname === '/api/fund/market/snapshot') {
      const requested = (rec.searchParams.thscode ?? '').split(',').filter(Boolean);
      const item = requested.map(code => ({
        thscode: code,
        ticker: code.split('.')[0],
        name: code === '159980.SZ' ? '有色ETF' : '沪深300ETF',
        last_price: code === '159980.SZ' ? 1.652 : 4.215,
        open_price: code === '159980.SZ' ? 1.640 : 4.200,
        high_price: code === '159980.SZ' ? 1.660 : 4.230,
        low_price: code === '159980.SZ' ? 1.635 : 4.190,
        prev_price: code === '159980.SZ' ? 1.630 : 4.180,
        price_change: code === '159980.SZ' ? 0.022 : 0.035,
        price_change_ratio_pct: code === '159980.SZ' ? 1.35 : 0.84,
        volume: 1_234_500, // shares -> 12345 手
        turnover: 2_039_400, // yuan -> 2039.4 千元
        turnover_ratio_pct: 3.21,
      }));
      return sendJson(res, 200, {
        code: 0,
        message: 'ok',
        request_id: 'req-snap-1',
        data: { timestamp: snapTsMs, item },
      });
    }
    return sendJson(res, 404, { code: 404, message: 'not found' });
  });
  t.after(() => server.close());

  process.env.HITHINK_FINANCE_API_KEY = TEST_API_KEY;
  process.env.HITHINK_FINANCE_BASE_URL = server.baseUrl;

  // 3a. Direct fetchHithinkFundSnapshot: skips index/stock codes & adapts units
  const snapMap = await fetchHithinkFundSnapshot(['000300.SH', '399006.SZ', '600519.SH', '510300.SH', '159980.SZ']);
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0].searchParams.thscode, '510300.SH,159980.SZ');
  assert.equal(snapMap.has('000300.SH'), false);
  assert.equal(snapMap.has('600519.SH'), false);

  const etf = snapMap.get('159980.SZ');
  assert.ok(etf);
  assert.equal(etf.trade_date, '20261218');
  assert.equal(etf.quote_time, '11:29:45');
  assert.equal(etf.close, 1.652);
  assert.equal(etf.open, 1.640);
  assert.equal(etf.pre_close, 1.630);
  assert.equal(etf.pct_chg, 1.35);
  assert.equal(etf.vol, 12345, 'volume (shares) / 100 -> 手');
  assert.equal(etf.amount, 2039.4, 'turnover (yuan) / 1000 -> 千元');
  assert.equal(etf.turnover_rate, 3.21);

  // 3b. fetchQuotesWithHithinkFallback: keeps primary Tencent quotes, fills ONLY missing ETF
  const primaryOnlyPartial = async () => new Map([
    ['510300.SH', {
      ts_code: '510300.SH', symbol: '510300', name: '沪深300ETF', trade_date: '20261218',
      quote_time: '11:30:00', open: 4.2, high: 4.22, low: 4.19, close: 4.21, pre_close: 4.18,
      change: 0.03, pct_chg: 0.72, vol: 50000, amount: 210500, turnover_rate: 1.1,
      pe_ttm: null, pb: null, volume_ratio: null, circ_mv: null, total_mv: null, up_limit: null, down_limit: null,
    }],
  ]);
  const merged = await fetchQuotesWithHithinkFallback(
    ['000300.SH', '510300.SH', '159980.SZ'],
    '20261218',
    primaryOnlyPartial,
  );
  assert.equal(server.requests.length, 2);
  assert.equal(server.requests[1].searchParams.thscode, '159980.SZ', 'must query ONLY missing ETF, not 510300.SH or 000300.SH');
  assert.equal(merged.get('510300.SH')?.close, 4.21, 'primary Tencent quote preserved');
  assert.equal(merged.get('159980.SZ')?.close, 1.652, 'missing ETF filled by HiThink');
  assert.equal(merged.has('000300.SH'), false, 'index not fabricated by HiThink');

  // 3c. End-to-end middayCheck (S5) default quote path fills missing ETF from HiThink
  const dir = mkdtempSync(join(tmpdir(), 'ashare-hithink-midday-'));
  const prevAdmission = process.env.ASHARE_S5_ADMISSION_DB;
  t.after(() => {
    if (prevAdmission === undefined) delete process.env.ASHARE_S5_ADMISSION_DB;
    else process.env.ASHARE_S5_ADMISSION_DB = prevAdmission;
    rmSync(dir, { recursive: true, force: true });
  });
  const marketDbPath = join(dir, 'ashare.sqlite');
  const portfolioDbPath = join(dir, 'portfolio.sqlite');
  const admissionDir = join(dir, 'admission');
  mkdirSync(admissionDir, { recursive: true, mode: 0o700 });
  chmodSync(admissionDir, 0o700);
  process.env.ASHARE_S5_ADMISSION_DB = join(admissionDir, 'strategy-admission.sqlite');

  const marketDb = openAshareDb(marketDbPath);
  t.after(() => marketDb.close());
  const portfolioDb = openPortfolioDb(portfolioDbPath, { writable: true, marketPath: marketDbPath });
  t.after(() => portfolioDb.close());

  const calDays = weekdays('20261201', 15);
  const targetDay = '20261218';
  if (!calDays.includes(targetDay)) calDays.push(targetDay);
  upsertRows(marketDb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calDays.map((d, i) => ({
    cal_date: d, is_open: 1, pretrade_date: i > 0 ? calDays[i - 1] : null,
  })));
  importSnapshot(portfolioDb, {
    snapshot_id: 'hithink-midday-snap-1',
    as_of: '2026-12-17',
    source: 'test_fixture',
    note: 'HiThink midday fallback test',
    warnings: [],
    is_current: true,
    positions: [{
      ts_code: '159980.SZ',
      name: '有色ETF',
      quantity: 1000,
      ref_price_milli: 1630,
      ref_cost_milli: 1600,
      market_value_cents: 163_000,
    }],
    totals: {
      total_assets_cents: 1_163_000,
      securities_mv_cents: 163_000,
      cash_cents: 1_000_000,
      wealth_cents: 0,
      unrealized_pnl_cents: 3_000,
    },
  }, { confirmCurrent: true, confirmedBy: 'test-user' });
  initBaseline(portfolioDb, 'hithink-midday-acct', {
    asOf: '20261217',
    snapshotId: 'hithink-midday-snap-1',
    cashCents: 1_000_000,
  });
  confirmRealAccount(portfolioDb, 'hithink-midday-acct', { confirm: true, note: 'test confirm' });

  // Intercept Tencent qt.gtimg.cn: return anchors ONLY, omit 159980.SZ
  const makeTencentLine = (sym, code, name, close, preClose) => {
    const f = new Array(50).fill('0');
    f[1] = name; f[2] = code; f[3] = String(close); f[4] = String(preClose); f[5] = String(preClose);
    f[6] = '100000'; f[30] = '20261218113000'; f[31] = '0'; f[32] = '0.5';
    f[33] = String(close); f[34] = String(preClose); f[35] = `${close}/100000/500000000`;
    return `v_${sym}="${f.join('~')}";`;
  };
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.startsWith(server.baseUrl)) return originalFetch(input, init);
    if (url.startsWith('https://qt.gtimg.cn/q=')) {
      const body = [
        makeTencentLine('sh000300', '000300', '沪深300', 4000, 3980),
        makeTencentLine('sh000905', '000905', '中证500', 5800, 5770),
        makeTencentLine('sz399006', '399006', '创业板指', 2200, 2190),
        'v_sz159980="pv_none_match";',
      ].join('\n');
      return new Response(body, { status: 200 });
    }
    throw new Error(`Unexpected fetch in offline test: ${url}`);
  };

  const report = await buildIntradayMiddayCheck({
    portfolioDb,
    marketDb,
    researchDb: null,
    accountId: 'hithink-midday-acct',
    strategy: 's5',
    nowMs: Date.UTC(2026, 11, 18, 3, 30, 0), // 11:30 Shanghai
    briefDir: join(dir, 'empty-briefs'),
  });
  assert.deepEqual(report.quote_coverage.holdings.missing_codes, []);
  assert.equal(report.quote_coverage.holdings.valid_count, 1);
  assert.equal(report.holdings_live[0].ts_code, '159980.SZ');
  assert.equal(report.holdings_live[0].live_price_cny, 1.652);
});

// ---------------------------------------------------------------------------
// 4. ashare_market_sentiment_and_futures MCP tool + secret redaction + isolation
// ---------------------------------------------------------------------------

test('4a. ashare_market_sentiment_and_futures returns available=false when key unset and is blocked on public /mcp', async t => {
  saveAndRestoreHithinkEnv(t);
  delete process.env.HITHINK_FINANCE_API_KEY;

  const res = await runMarketSentimentAndFuturesTool({});
  const parsed = JSON.parse(res.content[0].text);
  assert.equal(parsed.available, false);
  assert.equal(parsed.reason, 'hithink_api_key_not_configured');
  assert.equal(parsed.read_only, true);
  assert.equal(parsed.sentiment, null);
  assert.equal(parsed.commodity_futures, null);

  // Private dispatch routes cleanly
  const viaPrivate = await dispatchPrivateTool('ashare_market_sentiment_and_futures', {});
  assert.equal(JSON.parse(viaPrivate.content[0].text).reason, 'hithink_api_key_not_configured');

  // Public dispatch MUST hard-reject with private_endpoint_required
  await assert.rejects(
    () => dispatchTool('ashare_market_sentiment_and_futures', {}),
    /private_endpoint_required/,
  );
});

test('4b. ashare_market_sentiment_and_futures returns structured sentiment + commodity futures and NEVER leaks API key', async t => {
  saveAndRestoreHithinkEnv(t);
  resetHithinkCircuitBreaker();

  let failBreakPoolWithSecretEcho = false;
  const server = await startMockHithinkServer((rec, _req, res) => {
    assert.equal(rec.apiKeyHeader, TEST_API_KEY);
    switch (rec.pathname) {
      case '/api/a-share/special-data/limit-up-statistics':
        return sendJson(res, 200, {
          code: 0,
          message: 'ok',
          request_id: 'r-stat',
          data: {
            trade_date: '2026-12-18',
            seal_rate: 76.5,
            open_stock_count: 14,
            limit_up_stock_count: 68,
            touched_limit_up_stock_count: 89,
            page_boards: { '2': 12, '3': 5, '5': 1 },
            exact_boards: { '1': 50, '2': 12, '3': 5, '5': 1 },
          },
        });
      case '/api/a-share/special-data/limit-up-ladder':
        return sendJson(res, 200, {
          code: 0,
          message: 'ok',
          request_id: 'r-ladder',
          data: {
            item: [{
              date: '20261218',
              boards: {
                five_board: [{ thscode: '600001.SH', name: '示例五板', boards: 5, industry: '有色金属' }],
                three_board: [{ thscode: '000002.SZ', name: '示例三板', boards: 3, industry: '半导体' }],
                two_board: [{ thscode: '300003.SZ', name: '示例二板', boards: 2, industry: '算力' }],
              },
            }],
          },
        });
      case '/api/a-share/special-data/limit-down-pool':
        return sendJson(res, 200, {
          code: 0,
          message: 'ok',
          request_id: 'r-down',
          data: {
            pagination: { total: 7, page: 1, size: 10 },
            item: [{ thscode: '002001.SZ', name: '示例跌停' }],
          },
        });
      case '/api/a-share/special-data/limit-break-pool':
        if (failBreakPoolWithSecretEcho) {
          return sendJson(res, 500, {
            code: 5000,
            message: `upstream failure echoing ${TEST_API_KEY} unexpectedly`,
          });
        }
        return sendJson(res, 200, {
          code: 0,
          message: 'ok',
          request_id: 'r-break',
          data: {
            pagination: { total: 21, page: 1, size: 10 },
            item: [{ thscode: '601001.SH', name: '示例炸板' }],
          },
        });
      case '/api/futures/basis/main-continuous-latest':
        return sendJson(res, 200, {
          code: 0,
          message: 'ok',
          request_id: 'r-basis',
          data: {
            item: [
              // Real live format: "N" precedes "Y" -> must strictly pick "Y"!
              { thscode: 'AUZL.SHF', ticker: 'au9999', name: '沪金主连(非默认)', variety_name: '黄金', default_value: 'N', spot_price: 999.9, converted_spot_price: 999.9, close_price: 998.0, settle_price: 997.0, close_basis: 1.9, settle_basis: 2.9, close_basis_rate: 0.19, settle_basis_rate: 0.29, spot_publish_date: '2026-12-17' },
              { thscode: 'AUZL.SHF', ticker: 'au9999', name: '沪金主连', variety_name: '黄金', default_value: 'Y', spot_price: 625.5, converted_spot_price: 625.5, close_price: 628.0, settle_price: 627.4, close_basis: -2.5, settle_basis: -1.9, close_basis_rate: -0.4, settle_basis_rate: -0.3, spot_publish_date: '2026-12-18' },
              // Doc format: CU.L8 / CU without default_value
              { thscode: 'CU.L8', ticker: 'CU', name: '沪铜主连', variety_name: '铜', spot_price: 75100, converted_spot_price: 75100, close_price: 74900, settle_price: 74950, close_basis: 200, settle_basis: 150, close_basis_rate: 0.27, settle_basis_rate: 0.2, spot_publish_date: '2026-12-18' },
              // Real live format: "Y" precedes "N" -> must keep "Y"!
              { thscode: 'ALZL.SHF', ticker: 'al9999', name: '沪铝主连', variety_name: '铝', default_value: 'Y', spot_price: 20450, converted_spot_price: 20450, close_price: 20380, settle_price: 20400, close_basis: 70, settle_basis: 50, close_basis_rate: 0.34, settle_basis_rate: 0.24, spot_publish_date: '2026-12-18' },
              { thscode: 'ALZL.SHF', ticker: 'al9999', name: '沪铝主连(非默认)', variety_name: '铝', default_value: 'N', spot_price: 19000, converted_spot_price: 19000, close_price: 19100, settle_price: 19100, close_basis: -100, settle_basis: -100, close_basis_rate: -0.5, settle_basis_rate: -0.5, spot_publish_date: '2026-12-18' },
              // Real live format: m9999 / MZL.DCE with "N" before "Y"
              { thscode: 'MZL.DCE', ticker: 'm9999', name: '豆粕主连(非默认)', variety_name: '豆粕', default_value: 'N', spot_price: 2800, converted_spot_price: 2800, close_price: 2810, settle_price: 2815, close_basis: -10, settle_basis: -15, close_basis_rate: -0.35, settle_basis_rate: -0.53, spot_publish_date: '2026-12-18' },
              { thscode: 'MZL.DCE', ticker: 'm9999', name: '豆粕主连', variety_name: '豆粕', default_value: 'Y', spot_price: 3020, converted_spot_price: 3020, close_price: 2950, settle_price: 2960, close_basis: 70, settle_basis: 60, close_basis_rate: 2.32, settle_basis_rate: 1.99, spot_publish_date: '2026-12-18' },
              // Edge case ticker: pp9999F
              { thscode: 'PPZL.DCE', ticker: 'pp9999F', name: '聚丙烯主连', variety_name: '聚丙烯', default_value: 'Y', spot_price: 7600, converted_spot_price: 7600, close_price: 7520, settle_price: 7530, close_basis: 80, settle_basis: 70, close_basis_rate: 1.05, settle_basis_rate: 0.92, spot_publish_date: '2026-12-18' },
            ],
          },
        });
      case '/api/futures/varieties/list':
        return sendJson(res, 200, {
          code: 0,
          message: 'ok',
          request_id: 'r-var',
          data: {
            item: [
              { variety_code: 'AU', name: '黄金', exchange_code: 'SHFE', main_contract_thscode: 'AU2702.SHF', trade_amount: 1000, capital_flow: 5200000, long_short_ratio: 1.24 },
              { variety_code: 'CU', name: '沪铜', exchange_code: 'SHFE', main_contract_thscode: 'CU2702.SHF', trade_amount: 5, capital_flow: 3100000, long_short_ratio: 1.08 },
              { variety_code: 'AL', name: '沪铝', exchange_code: 'SHFE', main_contract_thscode: 'AL2702.SHF', trade_amount: 5, capital_flow: -800000, long_short_ratio: 0.96 },
              { variety_code: 'M', name: '豆粕', exchange_code: 'DCE', main_contract_thscode: 'M2705.DCE', trade_amount: 10, capital_flow: 1900000, long_short_ratio: 1.15 },
            ],
          },
        });
      case '/api/futures/positions/variety-daily':
        return sendJson(res, 200, {
          code: 0,
          message: 'ok',
          request_id: 'r-daily',
          data: {
            item: [
              { date: '2026-12-18', variety_code: 'AU', variety_name: '黄金', volume: 220000, main_close_price: 628.0, main_settle_price: 627.4, main_change_ratio: 0.85, capital_flow: 5250000, net_position: 18500 },
              { date: '2026-12-18', variety_code: 'CU', variety_name: '沪铜', volume: 185000, main_close_price: 74900, main_settle_price: 74950, main_change_ratio: 0.42, capital_flow: 3150000, net_position: 9200 },
              { date: '2026-12-18', variety_code: 'AL', variety_name: '沪铝', volume: 140000, main_close_price: 20380, main_settle_price: 20400, main_change_ratio: -0.25, capital_flow: -850000, net_position: -2400 },
              { date: '2026-12-18', variety_code: 'M', variety_name: '豆粕', volume: 910000, main_close_price: 2950, main_settle_price: 2960, main_change_ratio: 1.12, capital_flow: 1950000, net_position: 24000 },
            ],
          },
        });
      default:
        return sendJson(res, 404, { code: 404, message: 'not found' });
    }
  });
  t.after(() => server.close());

  process.env.HITHINK_FINANCE_API_KEY = TEST_API_KEY;
  process.env.HITHINK_FINANCE_BASE_URL = server.baseUrl;

  const res = await runMarketSentimentAndFuturesTool({ date: '20261218' });
  const text = res.content[0].text;
  assert.equal(text.includes(TEST_API_KEY), false, 'API key must NEVER appear in tool output');

  const body = JSON.parse(text);
  assert.equal(body.available, true);
  assert.equal(body.source, 'hithink_fuyao_readonly');
  assert.equal(body.read_only, true);
  assert.ok(typeof body.fetched_at === 'string' && body.fetched_at.endsWith('+08:00'));
  assert.deepEqual(body.partial_errors, []);

  // Sentiment assertions
  assert.equal(body.sentiment.trade_date, '20261218');
  assert.equal(body.sentiment.seal_rate, 76.5);
  assert.equal(body.sentiment.limit_up_stock_count, 68);
  assert.equal(body.sentiment.limit_down_total, 7);
  assert.equal(body.sentiment.limit_break_total, 21);
  assert.equal(body.sentiment.max_board_num, 5);
  assert.equal(body.sentiment.top_ladder[0].tier, 'five_board');
  assert.equal(body.sentiment.top_ladder[0].stocks[0].thscode, '600001.SH');

  // Commodity futures assertions (AU, CU, AL, M)
  assert.deepEqual(body.commodity_futures.requested_varieties, ['AU', 'CU', 'AL', 'M']);
  const byCode = Object.fromEntries(body.commodity_futures.items.map(it => [it.variety_code, it]));
  assert.equal(byCode.AU.main_contract_thscode, 'AU2702.SHF');
  assert.equal(byCode.AU.continuous_thscode, 'AUZL.SHF');
  assert.equal(byCode.AU.close_price, 628);
  assert.equal(byCode.AU.settle_price, 627.4);
  assert.equal(byCode.AU.spot_price, 625.5, 'must select default_value=Y row even when N precedes Y');
  assert.equal(byCode.AU.close_basis_rate, -0.4);
  assert.equal(byCode.AU.main_change_ratio, 0.85);
  assert.equal(byCode.AU.volume, 220000);
  assert.equal(byCode.AU.contract_multiplier, 1000);
  assert.equal('trade_amount' in byCode.AU, false, 'must expose contract_multiplier instead of misleading trade_amount');
  assert.equal(byCode.AU.capital_flow, 5250000);
  assert.equal(byCode.AU.long_short_ratio, 1.24);
  assert.equal(byCode.CU.main_contract_thscode, 'CU2702.SHF');
  assert.equal(byCode.CU.continuous_thscode, 'CU.L8');
  assert.equal(byCode.CU.spot_price, 75100);
  assert.equal(byCode.CU.contract_multiplier, 5);
  assert.equal(byCode.AL.main_contract_thscode, 'AL2702.SHF');
  assert.equal(byCode.AL.spot_price, 20450, 'must preserve default_value=Y row when Y precedes N');
  assert.equal(byCode.AL.contract_multiplier, 5);
  assert.equal(byCode.M.main_contract_thscode, 'M2705.DCE');
  assert.equal(byCode.M.continuous_thscode, 'MZL.DCE');
  assert.equal(byCode.M.spot_price, 3020, 'must select default_value=Y row for m9999/MZL.DCE');
  assert.equal(byCode.M.close_basis_rate, 2.32);
  assert.equal(byCode.M.contract_multiplier, 10);

  // Partial error with upstream secret echo MUST redact API key!
  failBreakPoolWithSecretEcho = true;
  const partialRes = await runMarketSentimentAndFuturesTool({ date: '20261218' });
  const partialText = partialRes.content[0].text;
  assert.equal(partialText.includes(TEST_API_KEY), false, 'API key must be redacted even if echoed by upstream');
  const partialBody = JSON.parse(partialText);
  assert.equal(partialBody.available, true);
  assert.equal(partialBody.partial_errors.length, 1);
  assert.equal(partialBody.partial_errors[0].endpoint, '/api/a-share/special-data/limit-break-pool');
  assert.match(partialBody.partial_errors[0].message, /\[REDACTED\]/);
  assert.equal(partialBody.sentiment.limit_up_stock_count, 68, 'other sentiment endpoints still succeed');
});

test('4c. normalizeVarietyKey handles live + doc formats and variety-daily resolves weekend 5003 cleanly', async t => {
  saveAndRestoreHithinkEnv(t);
  resetHithinkCircuitBreaker();

  // Direct unit checks on normalizeVarietyKey
  assert.equal(normalizeVarietyKey('au9999'), 'AU');
  assert.equal(normalizeVarietyKey('cu9999'), 'CU');
  assert.equal(normalizeVarietyKey('al9999'), 'AL');
  assert.equal(normalizeVarietyKey('m9999'), 'M');
  assert.equal(normalizeVarietyKey('pp9999F'), 'PP');
  assert.equal(normalizeVarietyKey('AUZL.SHF'), 'AU');
  assert.equal(normalizeVarietyKey('CUZL.SHF'), 'CU');
  assert.equal(normalizeVarietyKey('ALZL.SHF'), 'AL');
  assert.equal(normalizeVarietyKey('MZL.DCE'), 'M');
  assert.equal(normalizeVarietyKey('CU.L8'), 'CU');
  assert.equal(normalizeVarietyKey('CU2601.SHF'), 'CU');
  assert.equal(normalizeVarietyKey('AU'), 'AU');
  assert.equal(normalizeVarietyKey('M'), 'M');
  assert.equal(normalizeVarietyKey(''), null);
  assert.equal(normalizeVarietyKey(null), null);

  let statsTradeDate = '2026-12-18';
  const dailyRequestedDates = [];
  const server = await startMockHithinkServer((rec, _req, res) => {
    switch (rec.pathname) {
      case '/api/a-share/special-data/limit-up-statistics':
        return sendJson(res, 200, {
          code: 0,
          message: 'ok',
          data: { trade_date: statsTradeDate, seal_rate: 72.0, limit_up_stock_count: 55 },
        });
      case '/api/a-share/special-data/limit-up-ladder':
        return sendJson(res, 200, { code: 0, message: 'ok', data: { item: [] } });
      case '/api/a-share/special-data/limit-down-pool':
        return sendJson(res, 200, { code: 0, message: 'ok', data: { pagination: { total: 3 }, item: [] } });
      case '/api/a-share/special-data/limit-break-pool':
        return sendJson(res, 200, { code: 0, message: 'ok', data: { pagination: { total: 10 }, item: [] } });
      case '/api/futures/basis/main-continuous-latest':
        return sendJson(res, 200, {
          code: 0,
          message: 'ok',
          data: {
            item: [
              { thscode: 'AUZL.SHF', ticker: 'au9999', variety_name: '黄金', default_value: 'Y', spot_price: 625.5, close_price: 628.0, close_basis: -2.5, spot_publish_date: '2026-12-18' },
              { thscode: 'PPZL.DCE', ticker: 'pp9999F', variety_name: '聚丙烯', default_value: 'Y', spot_price: 7600, close_price: 7520, close_basis: 80, spot_publish_date: '2026-12-17' },
            ],
          },
        });
      case '/api/futures/varieties/list':
        return sendJson(res, 200, {
          code: 0,
          message: 'ok',
          data: {
            item: [
              { variety_code: 'AU', name: '黄金', exchange_code: 'SHFE', main_contract_thscode: 'AU2702.SHF', trade_amount: 1000 },
              { variety_code: 'PP', name: '聚丙烯', exchange_code: 'DCE', main_contract_thscode: 'PP2705.DCE', trade_amount: 5 },
            ],
          },
        });
      case '/api/futures/positions/variety-daily': {
        const d = rec.searchParams.date;
        dailyRequestedDates.push(d);
        if (d !== '2026-12-18') {
          return sendJson(res, 200, { code: 5003, message: `no data for non-trading date ${d}` });
        }
        return sendJson(res, 200, {
          code: 0,
          message: 'ok',
          data: {
            item: [
              { date: '2026-12-18', variety_code: 'AU', variety_name: '黄金', volume: 220000, main_close_price: 628.0, main_change_ratio: 0.85, capital_flow: 5250000, net_position: 18500 },
              { date: '2026-12-18', variety_code: 'PP', variety_name: '聚丙烯', volume: 310000, main_close_price: 7520, main_change_ratio: -0.4, capital_flow: -420000, net_position: -3200 },
            ],
          },
        });
      }
      default:
        return sendJson(res, 404, { code: 404, message: 'not found' });
    }
  });
  t.after(() => server.close());

  process.env.HITHINK_FINANCE_API_KEY = TEST_API_KEY;
  process.env.HITHINK_FINANCE_BASE_URL = server.baseUrl;

  // Case 1: No explicit date -> uses sentiment.trade_date ('2026-12-18') directly, 0 errors
  const r1 = JSON.parse((await runMarketSentimentAndFuturesTool({ varieties: ['AU', 'PP'] })).content[0].text);
  assert.deepEqual(r1.partial_errors, []);
  assert.deepEqual(dailyRequestedDates, ['2026-12-18']);
  const byCode1 = Object.fromEntries(r1.commodity_futures.items.map(it => [it.variety_code, it]));
  assert.equal(byCode1.AU.volume, 220000);
  assert.equal(byCode1.AU.contract_multiplier, 1000);
  assert.equal(byCode1.PP.spot_price, 7600);
  assert.equal(byCode1.PP.close_price, 7520);

  // Case 2: include_sentiment=false & no explicit date -> derives max(basis.spot_publish_date) ('2026-12-18')
  dailyRequestedDates.length = 0;
  const r2 = JSON.parse((await runMarketSentimentAndFuturesTool({ include_sentiment: false, varieties: ['AU'] })).content[0].text);
  assert.deepEqual(r2.partial_errors, []);
  assert.deepEqual(dailyRequestedDates, ['2026-12-18']);
  assert.equal(r2.commodity_futures.items[0].volume, 220000);

  // Case 3: sentiment.trade_date returns a weekend/unsettled date ('2026-12-19') -> variety-daily 5003 falls back cleanly to max(basis.spot_publish_date) ('2026-12-18')!
  statsTradeDate = '2026-12-19';
  dailyRequestedDates.length = 0;
  const r3 = JSON.parse((await runMarketSentimentAndFuturesTool({ varieties: ['AU'] })).content[0].text);
  assert.deepEqual(r3.partial_errors, [], '5003 fallback to max(spot_publish_date) must succeed with empty partial_errors');
  assert.deepEqual(dailyRequestedDates, ['2026-12-19', '2026-12-18']);
  assert.equal(r3.commodity_futures.items[0].volume, 220000);
  assert.equal(r3.commodity_futures.items[0].trade_date, '20261218');
});
