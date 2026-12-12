import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import test from 'node:test';
const root = process.env.UPGRADE_BUILD_DIR ?? resolve('build');
process.env.ASHARE_FETCH_MAX_RETRIES = '0';
process.env.ASHARE_TDX_HOSTS = '127.0.0.1:1';
const { discoverEtfUniverse, buildEtfOpportunity, etfIdentity } = await import(pathToFileURL(resolve(root, 'ashare/etfResearch.js')).href);
const { screenEtfCandidates } = await import(pathToFileURL(resolve(root, 'ashare/etfUniverse.js')).href);
const { openAshareDb } = await import(pathToFileURL(resolve(root, 'ashare/db.js')).href);
const { syncEtfForDaily, ETF_PIPELINE_CODES } = await import(pathToFileURL(resolve(root, 'ashare/etf.js')).href);
const { clearFreeProviderCache } = await import(pathToFileURL(resolve(root, 'ashare/freeProviderRouter.js')).href);
function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE fund_basic(ts_code TEXT PRIMARY KEY,name TEXT,fund_type TEXT,invest_type TEXT,type TEXT,benchmark TEXT,status TEXT,list_date TEXT,delist_date TEXT,market TEXT);
    CREATE TABLE fund_daily(ts_code TEXT,trade_date TEXT,close REAL,high REAL,low REAL,vol REAL,amount REAL,PRIMARY KEY(ts_code,trade_date));
    CREATE TABLE fund_adj(ts_code TEXT,trade_date TEXT,adj_factor REAL,PRIMARY KEY(ts_code,trade_date));
    CREATE TABLE fund_share(ts_code TEXT,trade_date TEXT,fd_share REAL);
    CREATE TABLE trade_cal(cal_date TEXT PRIMARY KEY,is_open INTEGER);
    CREATE TABLE index_daily(ts_code TEXT,trade_date TEXT,close REAL);`);
  const rows = [
    ['510777.SH', '测试宽基沪深300ETF', '股票型', 'L', '20200101', null],
    ['511777.SH', '测试国债ETF', '债券型', 'L', '20200101', null],
    ['518777.SH', '测试黄金ETF', '商品型', 'L', '20200101', null],
    ['513777.SH', '测试纳指ETF', 'QDII', 'L', '20200101', null],
    ['512777.SH', '测试机器人ETF', '股票型', 'L', '20200101', null],
    ['510778.SH', '未来ETF', '股票型', 'L', '20270101', null],
    ['510779.SH', '已退市ETF', '股票型', 'D', '20200101', '20261001'],
    ['160777.SZ', '测试LOF', '股票型', 'L', '20200101', null],
    ['500777.SH', '封闭基金', '股票型', 'L', '20200101', null],
  ];
  for (const [code, name, type, status, listed, delisted] of rows) db.prepare('INSERT INTO fund_basic VALUES (?,?,?,NULL,NULL,NULL,?,?,?,?)').run(code, name, type, status, listed, delisted, 'E');
  const dates = [];
  for (let i = 0; i < 70; i++) {
    const d = new Date(Date.UTC(2026, 6, 1 + i));
    const date = d.toISOString().slice(0, 10).replace(/-/g, '');
    dates.push(date);
    db.prepare('INSERT INTO trade_cal VALUES (?,1)').run(date);
    for (const code of rows.map(row => row[0])) {
      const close = 1 + i * 0.01;
      db.prepare('INSERT INTO fund_daily VALUES (?,?,?,?,?,?,?)').run(code, date, close, close + 0.01, close - 0.01, 10000, 50000);
      db.prepare('INSERT INTO fund_adj VALUES (?,?,1)').run(code, date);
    }
  }
  for (const code of rows.map(row => row[0])) {
    db.prepare('INSERT INTO fund_share VALUES (?,?,?)').run(code, dates.at(-1), 100000);
    db.prepare('INSERT INTO fund_share VALUES (?,?,?)').run(code, dates.at(-2), 99000);
  }
  return { db, asOf: dates.at(-1), dates };
}
test('ETF discovery spans real cached asset classes and excludes LOF and unlisted products', () => {
  const { db, asOf } = fixture();
  try {
    const discovery = discoverEtfUniverse(db, asOf);
    // October delisting is after this historical as-of and therefore remains in this universe.
    assert.equal(discovery.meta.discovered_total, 6);
    const map = new Map(discovery.declarations.map(row => [row.ts_code, row]));
    assert.equal(map.get('511777.SH').category, 'bond');
    assert.equal(map.get('518777.SH').category, 'gold');
    assert.equal(map.get('513777.SH').category, 'cross_border');
    assert.equal(map.get('510777.SH').category, 'broad_based');
    assert.equal(map.get('512777.SH').category, 'industry_theme');
    for (const code of ['160777.SZ', '500777.SH', '510778.SH']) assert.equal(map.has(code), false);
    assert.equal(discoverEtfUniverse(db, '20261021').declarations.some(row => row.ts_code === '510779.SH'), false);
    const capped = discoverEtfUniverse(db, asOf, 2);
    assert.equal(capped.meta.dynamic_evaluated, 2);
    assert.equal(capped.meta.omitted_count, 4);
  } finally { db.close(); }
});
test('screen retains actual held instruments and reveals stale prices without mixing future coverage', () => {
  const { db, asOf, dates } = fixture();
  try {
    const screen = screenEtfCandidates(db, { asOf, heldCodes: ['510777.SH'], limit: 1 });
    assert.deepEqual(screen.held, ['510777.SH']);
    assert.equal(screen.universe_version, 'v3-etf-candidates-2.0.0', 'declared seed version remains compatible');
    assert.equal(screen.research_version, 'etf-research-20261021-v2');
    assert.equal(screen.universe_discovery.version, 'etf-discovery-20261021-v1');
    assert.ok(screen.universe_discovery.discovered_total > 0);
    assert.equal(screen.candidates.find(row => row.ts_code === '510777.SH').research.evidence_status, 'UNVERIFIED');
    db.prepare('DELETE FROM fund_daily WHERE ts_code=? AND trade_date=?').run('510777.SH', asOf);
    const stale = screenEtfCandidates(db, { asOf, heldCodes: ['510777.SH'] });
    const row = stale.candidates.find(row => row.ts_code === '510777.SH');
    assert.equal(row.included, true);
    assert.ok(row.status_reasons.includes('fund_daily_stale'));
    assert.equal(row.research.price_quality, 'UNAVAILABLE');
    assert.equal(row.research.trend.return_20d_pct, null);
    assert.equal(stale.data_coverage.status, 'DEGRADED');
    db.prepare('INSERT INTO fund_daily VALUES (?,?,?,?,?,?,?)').run('510777.SH', '20270101', 2, 2, 2, 10, 10);
    assert.ok(screenEtfCandidates(db, { asOf: dates.at(-2) }).data_coverage.latest.fund_daily <= dates.at(-2));
  } finally { db.close(); }
});
test('daily dynamic historical sync is bounded and repeated empty history is cooled down', async () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'upgrade-etf-'));
  const db = openAshareDb(resolve(dir, 'synthetic.sqlite'));
  const original = globalThis.fetch;
  const calls = [];
  try {
    for (const date of ['20261019', '20261020', '20261021']) db.prepare('INSERT INTO trade_cal(cal_date,is_open) VALUES (?,1)').run(date);
    db.prepare("INSERT INTO fund_sync_log VALUES ('fund_basic','market=E',1,'ok','',?)").run(new Date().toISOString());
    const codes = Array.from({ length: 30 }, (_, i) => `59${String(i).padStart(4, '0')}.SH`);
    for (const code of [...ETF_PIPELINE_CODES, ...codes]) {
      db.prepare("INSERT INTO fund_basic(ts_code,name,market,status,list_date) VALUES (?,?,'E','L','20200101')").run(code, `测试ETF${code}`);
      for (const date of ['20261020', '20261021']) db.prepare('INSERT INTO fund_daily(ts_code,trade_date,open,high,low,close,vol,amount) VALUES (?,?,1,1,1,1,10000,50000)').run(code, date);
    }
    db.prepare("INSERT INTO fund_sync_log VALUES ('fund_daily','20261021',1000,'ok','',?)").run(new Date().toISOString());
    clearFreeProviderCache();
    globalThis.fetch = async url => {
      const u = String(url);
      calls.push(u);
      if (u.startsWith('https://push2his.eastmoney.com/api/qt/stock/kline/get')) {
        return new Response(JSON.stringify({ data: { klines: [] } }), { status: 200 });
      }
      if (u.startsWith('https://web.ifzq.gtimg.cn/appstock/app/fqkline/get')) {
        return new Response(JSON.stringify({ data: {} }), { status: 200 });
      }
      if (u.startsWith('https://api.fund.eastmoney.com/f10/lsjz')) {
        return new Response(JSON.stringify({ Data: { LSJZList: [] } }), { status: 200 });
      }
      if (u.startsWith('https://qt.gtimg.cn/q=')) {
        return new Response('', { status: 200 });
      }
      if (u.startsWith('https://push2.eastmoney.com/api/qt/clist/get')) {
        return new Response(JSON.stringify({ data: { total: 0, diff: [] } }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };
    const first = await syncEtfForDaily(db, '20261021', { days: 1 });
    assert.equal(first.research_universe.selected_dynamic.length, 12);
    assert.equal(first.research_universe.history_requested.length, 12);
    assert.equal(calls.filter(u => u.startsWith('https://push2his.eastmoney.com/api/qt/stock/kline/get')).length, 12);
    const second = await syncEtfForDaily(db, '20261021', { days: 1 });
    assert.deepEqual(second.research_universe.history_requested, []);
  } finally { clearFreeProviderCache(); globalThis.fetch = original; db.close(); rmSync(dir, { recursive: true, force: true }); }
});
test('opportunity compares adjusted historical returns and holdings correlation without inventing NAV or advantage', () => {
  const { db, asOf } = fixture();
  try {
    const result = buildEtfOpportunity(db, '510777.SH', asOf, ['511777.SH']);
    assert.equal(result.trend.state, 'UPTREND');
    assert.equal(result.relative_to_holdings[0].correlation.value, 1);
    assert.equal(result.relative_to_holdings[0].return_20d_excess_pct, 0);
    assert.equal(result.shares.status, 'AVAILABLE');
    assert.equal(result.shares.change_wan, 1000);
    assert.equal(result.nav.status, 'UNAVAILABLE');
    assert.equal(result.opportunity.status, 'UNVERIFIED');
    db.prepare('UPDATE fund_adj SET adj_factor=2 WHERE ts_code=? AND trade_date=?').run('510777.SH', asOf);
    assert.equal(buildEtfOpportunity(db, '510777.SH', asOf, []).shares.reason, 'factor_change_unclassified');
    db.prepare('DELETE FROM fund_adj WHERE ts_code=? AND trade_date=?').run('511777.SH', asOf);
    assert.equal(buildEtfOpportunity(db, '511777.SH', asOf, []).trend.return_20d_pct, null);
  } finally { db.close(); }
});
test('etfIdentity verifies free-source abbreviated ETFs via code+metadata while rejecting LOF/closed/REIT/bare-prefix', () => {
  assert.equal(etfIdentity({ ts_code: '159549.SZ', name: '红利100', fund_type: '股票型', invest_type: '被动指数型', benchmark: '中证红利低波动100指数收益率×100%', market: 'E' }), true);
  assert.equal(etfIdentity({ ts_code: '159207.SZ', name: '高股息', fund_type: '股票型', invest_type: '被动指数型', benchmark: '中证智选高股息策略指数收益率×100%', market: 'E' }), true);
  assert.equal(etfIdentity({ ts_code: '510140.SH', name: '上证指', fund_type: '股票型', invest_type: null, benchmark: '上证综合指数收益率×100%', market: 'E' }), true);
  assert.equal(etfIdentity({ ts_code: '159558.SZ', name: '半导体E', fund_type: '股票型', invest_type: '被动指数型', benchmark: '中证半导体材料设备主题指数收益率×100%', market: 'E' }), true);
  assert.equal(etfIdentity({ ts_code: '160777.SZ', name: '测试LOF', fund_type: '股票型', invest_type: '被动指数型', benchmark: '某指数', market: 'E' }), false);
  assert.equal(etfIdentity({ ts_code: '500777.SH', name: '封闭基金', fund_type: '股票型', invest_type: '被动指数型', benchmark: '某指数', market: 'E' }), false);
  assert.equal(etfIdentity({ ts_code: '508000.SH', name: '某基础设施REIT', fund_type: 'REITs', invest_type: null, benchmark: null, market: 'E' }), false);
  assert.equal(etfIdentity({ ts_code: '510300.SH', name: '未知' }), false);
});

test('daily ETF sync refreshes fund_nav for every S5 code over a trailing window without future-dated rows', async () => {
  const { S5_DOM_HRP_ALL_CODES, ETF_UNIVERSE, ETF_CANDIDATE_DECLARATIONS } = await import(pathToFileURL(resolve(root, 'ashare/etfDeclarations.js')).href);
  const dir = mkdtempSync(resolve(tmpdir(), 'upgrade-etf-s5nav-'));
  const db = openAshareDb(resolve(dir, 'synthetic.sqlite'));
  const original = globalThis.fetch;
  const navRequests = [];
  const END = '20261021';
  try {
    for (const date of ['20261012', '20261013', '20261014', '20261015', '20261016', '20261019', '20261020', '20261021']) {
      db.prepare('INSERT INTO trade_cal(cal_date,is_open) VALUES (?,1)').run(date);
    }
    db.prepare("INSERT INTO fund_sync_log VALUES ('fund_basic','market=E',1,'ok','',?)").run(new Date().toISOString());
    for (const code of ETF_UNIVERSE) {
      db.prepare("INSERT INTO fund_basic(ts_code,name,market,status,list_date) VALUES (?,?,'E','L','20200101')").run(code, `测试ETF${code}`);
      for (const date of ['20261020', '20261021']) db.prepare('INSERT INTO fund_daily(ts_code,trade_date,open,high,low,close,vol,amount) VALUES (?,?,1,1,1,1,10000,50000)').run(code, date);
    }
    // Stale NAV (lag 2) already cached for every S5 code, as after `etf-backfill-s5`.
    for (const code of S5_DOM_HRP_ALL_CODES) {
      db.prepare('INSERT INTO fund_nav(ts_code,ann_date,nav_date,unit_nav,accum_nav,adj_nav) VALUES (?,NULL,?,1,1,1)').run(code, '20261016');
    }
    db.prepare("INSERT INTO fund_sync_log VALUES ('fund_daily','20261021',1000,'ok','',?)").run(new Date().toISOString());
    clearFreeProviderCache();
    globalThis.fetch = async url => {
      const u = String(url);
      if (u.startsWith('https://api.fund.eastmoney.com/f10/lsjz')) {
        const fundCode = new URL(u).searchParams.get('fundCode');
        navRequests.push(fundCode);
        // Eastmoney returns newest first; include a future-dated row (> END) that must never be written.
        const list = ['2026-10-22', '2026-10-21', '2026-10-20', '2026-10-19', '2026-10-16']
          .map((d, i) => ({ FSRQ: d, DWJZ: String(1.5 - i * 0.01), LJJZ: String(2.5 - i * 0.01) }));
        return new Response(JSON.stringify({ Data: { LSJZList: list } }), { status: 200 });
      }
      if (u.startsWith('https://push2his.eastmoney.com/api/qt/stock/kline/get')) {
        return new Response(JSON.stringify({ data: { klines: [] } }), { status: 200 });
      }
      if (u.startsWith('https://web.ifzq.gtimg.cn/appstock/app/fqkline/get')) {
        return new Response(JSON.stringify({ data: {} }), { status: 200 });
      }
      if (u.startsWith('https://qt.gtimg.cn/q=')) return new Response('', { status: 200 });
      if (u.startsWith('https://push2.eastmoney.com/api/qt/clist/get')) {
        return new Response(JSON.stringify({ data: { total: 0, diff: [] } }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };
    const summary = await syncEtfForDaily(db, END, { days: 1 });
    const candidateSet = new Set(ETF_CANDIDATE_DECLARATIONS.map(d => d.ts_code));
    const nonCandidateS5 = S5_DOM_HRP_ALL_CODES.filter(c => !candidateSet.has(c) && !ETF_UNIVERSE.includes(c));
    assert.ok(nonCandidateS5.length > 0, 'fixture must cover S5 codes outside the V3 candidate pool');
    const latestStmt = db.prepare('SELECT MAX(nav_date) d FROM fund_nav WHERE ts_code = ?');
    for (const code of S5_DOM_HRP_ALL_CODES) {
      assert.equal(latestStmt.get(code).d, END, `${code} must have fund_nav refreshed to ${END}`);
      const row = db.prepare('SELECT unit_nav FROM fund_nav WHERE ts_code = ? AND nav_date = ?').get(code, END);
      assert.equal(row.unit_nav, 1.49);
    }
    assert.equal(db.prepare('SELECT COUNT(*) n FROM fund_nav WHERE nav_date > ?').get(END).n, 0, 'never write future-dated NAV rows');
    for (const code of nonCandidateS5) assert.ok(navRequests.includes(code.slice(0, 6)), `${code} must be requested per-code`);
    assert.ok(summary.fund_nav, 'fund_nav summary present');
    for (const code of S5_DOM_HRP_ALL_CODES) {
      assert.equal(summary.fund_nav.s5_refresh?.[code]?.latest_nav_date, END, `${code} s5_refresh summary`);
    }
  } finally { clearFreeProviderCache(); globalThis.fetch = original; db.close(); rmSync(dir, { recursive: true, force: true }); }
});
