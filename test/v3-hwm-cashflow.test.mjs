import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SUBMODULE_ROOT = join(REPO_ROOT, 'submodules', 'TactiCore');

const dir = mkdtempSync(join(tmpdir(), 'ashare-v3-hwm-'));
process.env.ASHARE_DATA_DIR = dir;
process.env.ASHARE_DB_PATH = join(dir, 'ashare.sqlite');
process.env.ASHARE_PORTFOLIO_DB_PATH = join(dir, 'portfolio.sqlite');
delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;
delete process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
delete process.env.ASHARE_V3_ADMISSION_DB;

const { openPortfolioDb } = await import('../build/portfolio/db.js');
const { importSnapshot } = await import('../build/portfolio/account.js');
const { initBaseline, recordEvent } = await import('../build/portfolio/ledger.js');
const {
  evaluateStrategyRouter,
  persistRiskAnchor,
  readRiskAnchor,
  resolveIntradayHwm,
} = await import('../build/portfolio/strategyRouter.js');
const { loadApprovedV3Policy } = await import('../build/portfolio/v3Policy.js');

const DAY = { d0: '20260105', d1: '20260106', d2: '20260107', d3: '20260108' };
const ACCOUNT = 'real-main';

const regime = {
  schema: 'ashare-market-regime/1.0',
  as_of_trade_date: DAY.d0,
  available: true,
  regime: 'OFFENSIVE',
  raw_regime: 'OFFENSIVE',
  target_equity_bps: 8500,
  target_equity_pct: 85,
  hysteresis_held: false,
  crash_override: false,
  style: 'GROWTH_LEADING',
  style_spread_20d_pct: null,
  value_anchor: {},
  growth_anchor: {},
  breadth: {},
  history: [],
  regime_label_zh: '进攻',
  style_label_zh: '成长占优',
  summary_zh: '',
  notes: [],
};

let seq = 0;
/**
 * 建一个带基线快照与最小行情表的账户。
 * 行情只需 `daily(ts_code, trade_date, close)`：buildLedgerPriceTable 会读取它。
 * 不给市价变动时，NAV 变化只来自现金流 —— 正是单位净值法的判定场景。
 */
function setupAccount({ name, startDay, positions, cashCents, prices, wealthCents = 0 }) {
  seq += 1;
  const marketPath = join(dir, `${name}-${seq}-market.sqlite`);
  const marketDb = new DatabaseSync(marketPath);
  marketDb.exec('CREATE TABLE daily (ts_code TEXT NOT NULL, trade_date TEXT NOT NULL, close REAL NOT NULL)');
  const insert = marketDb.prepare('INSERT INTO daily (ts_code, trade_date, close) VALUES (?,?,?)');
  for (const [code, series] of Object.entries(prices ?? {})) {
    for (const [day, close] of Object.entries(series)) insert.run(code, day, close);
  }
  const portfolioDb = openPortfolioDb(join(dir, `${name}-${seq}-portfolio.sqlite`), { marketPath });
  const snapshotId = `snap-${name}-${seq}`;
  const securities = positions.reduce((sum, p) => sum + p.market_value_cents, 0);
  importSnapshot(portfolioDb, {
    snapshot_id: snapshotId,
    as_of: startDay,
    source: 'test',
    note: name,
    warnings: [],
    is_current: false,
    positions,
    totals: {
      total_assets_cents: securities + cashCents + wealthCents,
      securities_mv_cents: securities,
      cash_cents: cashCents,
      wealth_cents: wealthCents,
      unrealized_pnl_cents: 0,
    },
  });
  initBaseline(portfolioDb, ACCOUNT, { asOf: startDay, snapshotId });
  portfolioDb.prepare('INSERT OR REPLACE INTO account_meta(key, value) VALUES (?, ?)')
    .run(`initial_principal_cents:${ACCOUNT}`, String(securities + cashCents));
  return { portfolioDb, marketDb };
}

let bareSeq = 0;
function bareDb() {
  bareSeq += 1;
  return openPortfolioDb(join(dir, `bare-${bareSeq}-portfolio.sqlite`), {
    marketPath: join(dir, `bare-${bareSeq}-market.sqlite`),
  });
}

function evaluate(portfolioDb, marketDb, { asOf, nav, deconcentrationActive = false }) {
  return evaluateStrategyRouter({
    portfolioDb,
    marketDb,
    accountId: ACCOUNT,
    asOf,
    currentNavCents: nav,
    fallbackBaselineNavCents: nav,
    marketRegime: regime,
    deconcentrationActive,
  });
}

function recordCash(portfolioDb, { id, type, day, cents }) {
  const result = recordEvent(portfolioDb, {
    event_id: id,
    account_id: ACCOUNT,
    event_type: type,
    occurred_on: day,
    cash_delta_cents: cents,
    source: 'broker_statement',
  });
  assert.equal(result.status, 'RECORDED');
}

function insertCashEvent(portfolioDb, { id, type, day, cents }) {
  portfolioDb.prepare(`
    INSERT INTO account_event
      (event_id, account_id, event_type, occurred_on, cash_delta_cents, source, note, recorded_at)
    VALUES (?,?,?,?,?, 'broker_statement', '', '2026-01-01T00:00:00.000Z')
  `).run(id, ACCOUNT, type, day, cents);
}

function position(code, quantity, priceMilli, name = '测试标的') {
  return {
    ts_code: code,
    name,
    quantity,
    ref_price_milli: priceMilli,
    ref_cost_milli: priceMilli,
    market_value_cents: Math.round(quantity * priceMilli / 10),
  };
}


function withLegacyV320Policy(fn) {
  const savedPath = process.env.ASHARE_V3_POLICY_RELEASE_PATH;
  const savedAllowed = process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
  const legacyPath = join(dir, 'legacy-v320.json');
  writeFileSync(legacyPath, readFileSync(join(SUBMODULE_ROOT, 'research/ashare/releases/v3_offensive_policy_release_v3.2.0.json')));
  process.env.ASHARE_V3_POLICY_RELEASE_PATH = legacyPath;
  process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES = '05346a961e01f746055143e0bb5790caa9d6460aa579bb26c085cca20d77b55f';
  try {
    return fn();
  } finally {
    if (savedPath === undefined) delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;
    else process.env.ASHARE_V3_POLICY_RELEASE_PATH = savedPath;
    if (savedAllowed === undefined) delete process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
    else process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES = savedAllowed;
  }
}

test('P1-2 单位净值法：入金 90 把 NAV 90 抬到 180，回撤仍为 10%（不是加法的 5.26%）', () => withLegacyV320Policy(() => {
  const { portfolioDb, marketDb } = setupAccount({
    name: 'deposit',
    startDay: DAY.d0,
    positions: [position('600519.SH', 100, 10_000)],
    cashCents: 0,
    prices: { '600519.SH': { [DAY.d0]: 10.0, [DAY.d1]: 9.0 } },
  });
  try {
    const atAnchor = evaluate(portfolioDb, marketDb, { asOf: DAY.d0, nav: 100_000 });
    assert.equal(persistRiskAnchor(portfolioDb, atAnchor), true);
    recordCash(portfolioDb, { id: 'dep-90k', type: 'CASH_DEPOSIT', day: DAY.d1, cents: 90_000 });

    const out = evaluate(portfolioDb, marketDb, { asOf: DAY.d1, nav: 180_000 });
    assert.equal(out.anchor_snapshot.hwm_nav_basis, 'UNIT_NAV');
    assert.ok(Math.abs(out.anchor_snapshot.hwm_unit_nav_ratio - 0.9) < 1e-6);
    assert.equal(out.anchor_snapshot.hwm_nav_cents, 200_000, '单位净值口径的等效高水位 = 180000 / 0.9');
    assert.equal(out.anchor_snapshot.hwm_drawdown_bps, 1000, '入金不得摊薄真实 10% 回撤');
    assert.equal(out.anchor_snapshot.lifeline_nav_cents, 170_000);
    assert.equal(out.circuit_breaker_status, 'L1_WARN');
    assert.equal(out.should_advance_hwm, false);

    // 未创新高：持久锚点保持原值，下一轮重新按单位净值重算，不会叠加。
    assert.equal(persistRiskAnchor(portfolioDb, out), true);
    const anchor = readRiskAnchor(portfolioDb, ACCOUNT);
    assert.equal(anchor.hwm_nav_cents, 100_000);
    assert.equal(anchor.hwm_date, DAY.d0);
  } finally {
    marketDb.close();
    portfolioDb.close();
  }
}));

test('P1-2 单位净值法：出金 45 把 NAV 90 降到 45，回撤仍为 10% 且不误触 L2', () => withLegacyV320Policy(() => {
  const { portfolioDb, marketDb } = setupAccount({
    name: 'withdraw',
    startDay: DAY.d0,
    positions: [position('600519.SH', 1000, 1000)],
    cashCents: 0,
    prices: { '600519.SH': { [DAY.d0]: 1.0, [DAY.d1]: 0.9 } },
  });
  try {
    const atAnchor = evaluate(portfolioDb, marketDb, { asOf: DAY.d0, nav: 100_000 });
    assert.equal(persistRiskAnchor(portfolioDb, atAnchor), true);
    recordCash(portfolioDb, { id: 'wd-45k', type: 'CASH_WITHDRAW', day: DAY.d1, cents: -45_000 });

    const out = evaluate(portfolioDb, marketDb, { asOf: DAY.d1, nav: 45_000 });
    assert.equal(out.anchor_snapshot.hwm_nav_basis, 'UNIT_NAV');
    assert.ok(Math.abs(out.anchor_snapshot.hwm_unit_nav_ratio - 0.9) < 1e-6);
    assert.equal(out.anchor_snapshot.hwm_nav_cents, 50_000, '单位净值口径的等效高水位 = 45000 / 0.9');
    assert.equal(out.anchor_snapshot.hwm_drawdown_bps, 1000);
    assert.equal(out.circuit_breaker_status, 'L1_WARN');
    assert.notEqual(out.circuit_breaker_status, 'L2_LOCKED', '出金不得被误判为 18.2% 回撤触发 L2');
  } finally {
    marketDb.close();
    portfolioDb.close();
  }
}));

test('P1-2 单位净值法：真实单位净值新高必须落库，即使名义 NAV 低于旧高水位（70 -> 63）', () => withLegacyV320Policy(() => {
  const { portfolioDb, marketDb } = setupAccount({
    name: 'unit-high',
    startDay: DAY.d0,
    positions: [position('600519.SH', 1000, 700)],
    cashCents: 0,
    prices: {
      '600519.SH': { [DAY.d0]: 0.70, [DAY.d1]: 0.77, [DAY.d2]: 0.77 },
    },
  });
  try {
    const atAnchor = evaluate(portfolioDb, marketDb, { asOf: DAY.d0, nav: 70_000 });
    assert.equal(persistRiskAnchor(portfolioDb, atAnchor), true);
    // 市值 +10% 后出金 14,000：名义净值 63,000 < 旧高水位 70,000，但单位净值 1.1 是真实新高。
    recordCash(portfolioDb, { id: 'wd-14k', type: 'CASH_WITHDRAW', day: DAY.d2, cents: -14_000 });

    const out = evaluate(portfolioDb, marketDb, { asOf: DAY.d2, nav: 63_000 });
    assert.equal(out.anchor_snapshot.hwm_nav_basis, 'UNIT_NAV');
    assert.ok(Math.abs(out.anchor_snapshot.hwm_unit_nav_ratio - 1.1) < 1e-6);
    assert.equal(out.should_advance_hwm, true);
    assert.equal(out.anchor_snapshot.hwm_nav_cents, 63_000);
    assert.equal(out.anchor_snapshot.hwm_drawdown_bps, 0);

    assert.equal(persistRiskAnchor(portfolioDb, out), true);
    const anchor = readRiskAnchor(portfolioDb, ACCOUNT);
    assert.equal(anchor.hwm_nav_cents, 63_000, '单位净值新高必须写库，不能被名义净值下降挡住');
    assert.equal(anchor.hwm_date, DAY.d2);
  } finally {
    marketDb.close();
    portfolioDb.close();
  }
}));

test('P1-2 单位净值法：连续多日运行不重复计算同一笔流水', () => withLegacyV320Policy(() => {
  const { portfolioDb, marketDb } = setupAccount({
    name: 'repeat',
    startDay: DAY.d0,
    positions: [position('600519.SH', 100, 10_000)],
    cashCents: 0,
    prices: { '600519.SH': { [DAY.d0]: 10.0, [DAY.d1]: 9.0, [DAY.d2]: 9.0, [DAY.d3]: 9.0 } },
  });
  try {
    assert.equal(persistRiskAnchor(portfolioDb, evaluate(portfolioDb, marketDb, { asOf: DAY.d0, nav: 100_000 })), true);
    recordCash(portfolioDb, { id: 'dep-repeat', type: 'CASH_DEPOSIT', day: DAY.d1, cents: 90_000 });

    for (const asOf of [DAY.d1, DAY.d2, DAY.d3]) {
      const out = evaluate(portfolioDb, marketDb, { asOf, nav: 180_000 });
      assert.equal(out.anchor_snapshot.hwm_nav_basis, 'UNIT_NAV');
      assert.ok(Math.abs(out.anchor_snapshot.hwm_unit_nav_ratio - 0.9) < 1e-6, `${asOf} 单位净值比应恒为 0.9`);
      assert.equal(out.anchor_snapshot.hwm_drawdown_bps, 1000, `${asOf} 不得因重复折算把回撤放大`);
      assert.equal(out.circuit_breaker_status, 'L1_WARN');
      persistRiskAnchor(portfolioDb, out);
      const anchor = readRiskAnchor(portfolioDb, ACCOUNT);
      assert.equal(anchor.hwm_nav_cents, 100_000);
      assert.equal(anchor.hwm_date, DAY.d0);
    }
  } finally {
    marketDb.close();
    portfolioDb.close();
  }
}));

test('P1-2 生命线按当前生效的 L2 触发档位计算（前置 12% / 常态 15%）', () => withLegacyV320Policy(() => {
  const { portfolioDb, marketDb } = setupAccount({
    name: 'lifeline',
    startDay: DAY.d0,
    positions: [position('600519.SH', 100, 10_000)],
    cashCents: 0,
    prices: { '600519.SH': { [DAY.d0]: 10.0, [DAY.d1]: 9.0 } },
  });
  try {
    assert.equal(persistRiskAnchor(portfolioDb, evaluate(portfolioDb, marketDb, { asOf: DAY.d0, nav: 100_000 })), true);
    recordCash(portfolioDb, { id: 'dep-life', type: 'CASH_DEPOSIT', day: DAY.d1, cents: 90_000 });

    const normal = evaluate(portfolioDb, marketDb, { asOf: DAY.d1, nav: 180_000, deconcentrationActive: false });
    assert.equal(normal.l2_trigger_drawdown_bps, 1500);
    assert.equal(normal.anchor_snapshot.lifeline_nav_cents, Math.round(200_000 * 0.85));

    const preemptive = evaluate(portfolioDb, marketDb, { asOf: DAY.d1, nav: 180_000, deconcentrationActive: true });
    assert.equal(preemptive.l2_trigger_drawdown_bps, 1200);
    assert.equal(preemptive.anchor_snapshot.lifeline_nav_cents, Math.round(200_000 * 0.88));
  } finally {
    marketDb.close();
    portfolioDb.close();
  }
}));

test('P1-2 无账本基线时退化为名义净值比较（不适用加法折入）', () => withLegacyV320Policy(() => {
  seq += 1;
  const portfolioDb = openPortfolioDb(join(dir, `no-baseline-${seq}-portfolio.sqlite`), {
    marketPath: join(dir, `no-baseline-${seq}-market.sqlite`),
  });
  try {
    portfolioDb.prepare('INSERT OR REPLACE INTO account_meta(key, value) VALUES (?, ?)').run(`initial_principal_cents:${ACCOUNT}`, '100000');
    portfolioDb.prepare(`
      INSERT INTO account_risk_anchor
        (account_id, initial_principal_cents, hwm_nav_cents, hwm_date, circuit_breaker_status, locked_until_trade_date, updated_at)
      VALUES (?,?,?,?, 'NORMAL', NULL, ?)
    `).run(ACCOUNT, 100_000, 100_000, DAY.d0, DAY.d0);

    const out = evaluateStrategyRouter({
      portfolioDb,
      marketDb: null,
      accountId: ACCOUNT,
      asOf: DAY.d1,
      currentNavCents: 90_000,
      marketRegime: regime,
    });
    assert.equal(out.anchor_snapshot.hwm_nav_basis, 'RAW_NAV');
    assert.equal(out.anchor_snapshot.hwm_unit_nav_ratio, null);
    assert.equal(out.anchor_snapshot.hwm_nav_cents, 100_000);
    assert.equal(out.anchor_snapshot.hwm_drawdown_bps, 1000);

    const noDb = evaluateStrategyRouter({
      portfolioDb: null,
      marketDb: null,
      accountId: ACCOUNT,
      asOf: DAY.d1,
      currentNavCents: 90_000,
      marketRegime: regime,
    });
    assert.equal(noDb.circuit_breaker_status, 'NORMAL');
    assert.equal(noDb.anchor_snapshot.hwm_nav_basis, 'RAW_NAV');
  } finally {
    portfolioDb.close();
  }
}));

test('P1-2 同日流水：锚点日==目标日且无法单位化时，当日出金不得触发假 L2', () => withLegacyV320Policy(() => {
  seq += 1;
  const portfolioDb = openPortfolioDb(join(dir, `same-day-withdraw-${seq}-portfolio.sqlite`), {
    marketPath: join(dir, `same-day-withdraw-${seq}-market.sqlite`),
  });
  try {
    portfolioDb.prepare('INSERT OR REPLACE INTO account_meta(key, value) VALUES (?, ?)').run(`initial_principal_cents:${ACCOUNT}`, '100000');
    const atAnchor = evaluate(portfolioDb, null, { asOf: DAY.d0, nav: 100_000 });
    assert.equal(persistRiskAnchor(portfolioDb, atAnchor), true);
    insertCashEvent(portfolioDb, { id: 'same-day-wd', type: 'CASH_WITHDRAW', day: DAY.d0, cents: -90_000 });

    const out = evaluate(portfolioDb, null, { asOf: DAY.d0, nav: 10_000 });
    assert.equal(out.anchor_snapshot.hwm_nav_basis, 'RAW_NAV');
    assert.equal(out.anchor_snapshot.hwm_drawdown_bps, 0, '同日出金必须按扣流前 NAV 比较');
    assert.equal(out.circuit_breaker_status, 'NORMAL');
    assert.equal(out.should_advance_hwm, false);
    const anchor = readRiskAnchor(portfolioDb, ACCOUNT);
    assert.equal(anchor.hwm_nav_cents, 100_000);
  } finally {
    portfolioDb.close();
  }
}));

test('P1-2 同日流水：锚点日==目标日的当日入金不得被当成新高或回撤', () => withLegacyV320Policy(() => {
  seq += 1;
  const portfolioDb = openPortfolioDb(join(dir, `same-day-deposit-${seq}-portfolio.sqlite`), {
    marketPath: join(dir, `same-day-deposit-${seq}-market.sqlite`),
  });
  try {
    portfolioDb.prepare('INSERT OR REPLACE INTO account_meta(key, value) VALUES (?, ?)').run(`initial_principal_cents:${ACCOUNT}`, '100000');
    const atAnchor = evaluate(portfolioDb, null, { asOf: DAY.d0, nav: 100_000 });
    assert.equal(persistRiskAnchor(portfolioDb, atAnchor), true);
    insertCashEvent(portfolioDb, { id: 'same-day-dep', type: 'CASH_DEPOSIT', day: DAY.d0, cents: 90_000 });

    const out = evaluate(portfolioDb, null, { asOf: DAY.d0, nav: 190_000 });
    assert.equal(out.anchor_snapshot.hwm_drawdown_bps, 0);
    assert.equal(out.circuit_breaker_status, 'NORMAL');
    assert.equal(out.should_advance_hwm, false, '同日入金不是真实单位净值新高');
    assert.equal(readRiskAnchor(portfolioDb, ACCOUNT).hwm_nav_cents, 100_000);
  } finally {
    portfolioDb.close();
  }
}));

test('P1-2 同日重跑不重复扣流水：100→110→入金100 首次存 210，重跑仍 0 回撤', () => withLegacyV320Policy(() => {
  const db = bareDb();
  try {
    db.prepare('INSERT OR REPLACE INTO account_meta(key, value) VALUES (?, ?)').run('initial_principal_cents:real-main', '100000');
    db.prepare(`
      INSERT INTO account_risk_anchor
        (account_id, initial_principal_cents, hwm_nav_cents, hwm_date, hwm_nav_scope, circuit_breaker_status, locked_until_trade_date, updated_at)
      VALUES (?,?,?,?, 'INVESTABLE', 'NORMAL', NULL, ?)
    `).run('real-main', 100_000, 100_000, DAY.d0, DAY.d0);
    insertCashEvent(db, { id: 'in-100k', type: 'CASH_DEPOSIT', day: DAY.d1, cents: 100_000 });

    const first = evaluate(db, null, { asOf: DAY.d1, nav: 210_000 });
    assert.equal(first.anchor_snapshot.hwm_nav_cents, 210_000);
    assert.equal(first.should_advance_hwm, true);
    assert.equal(persistRiskAnchor(db, first), true);
    const row = readRiskAnchor(db, 'real-main');
    assert.equal(row.hwm_nav_cents, 210_000);
    assert.equal(row.hwm_date, DAY.d1);
    assert.equal(row.hwm_flows_applied_through, DAY.d1);
    assert.equal(row.hwm_applied_same_day_flow_cents, 100_000, '锚点必须记录已折入的当日流水');

    const rerun = evaluate(db, null, { asOf: DAY.d1, nav: 210_000 });
    assert.equal(rerun.anchor_snapshot.hwm_drawdown_bps, 0, '同日无变动重跑不得再扣一次流水');
    assert.equal(rerun.circuit_breaker_status, 'NORMAL');

    insertCashEvent(db, { id: 'in-50k', type: 'CASH_DEPOSIT', day: DAY.d1, cents: 50_000 });
    const withNewFlow = evaluate(db, null, { asOf: DAY.d1, nav: 260_000 });
    assert.equal(withNewFlow.anchor_snapshot.hwm_drawdown_bps, 0, '锚点之后的新增同日流水也不得被当成回撤');
    assert.equal(withNewFlow.circuit_breaker_status, 'NORMAL');
  } finally {
    db.close();
  }
}));

test('P1-2 回本展示：风险 NAV 用可投资净值，本金盈亏用含理财总资产', () => withLegacyV320Policy(() => {
  const db = bareDb();
  try {
    db.prepare('INSERT OR REPLACE INTO account_meta(key, value) VALUES (?, ?)').run('initial_principal_cents:real-main', '100000');
    const out = evaluateStrategyRouter({
      portfolioDb: db,
      marketDb: null,
      accountId: 'real-main',
      asOf: DAY.d0,
      currentNavCents: 80_000,
      displayNavCents: 100_000,
      fallbackBaselineNavCents: 80_000,
      marketRegime: regime,
    });
    assert.equal(out.anchor_snapshot.hwm_comparison_nav_cents, 80_000, '风险口径=可投资净值');
    assert.equal(out.anchor_snapshot.hwm_nav_cents, 80_000);
    assert.equal(out.anchor_snapshot.current_nav_cents, 100_000, '展示口径=含理财总资产');
    assert.equal(out.anchor_snapshot.cumulative_pnl_cents, 0, '无损益不得报成亏 2 万');
    assert.equal(out.anchor_snapshot.cumulative_return_pct, 0);
    assert.equal(out.anchor_snapshot.recovery_needed_pct, 0, '无损益不得要求上涨 25%');
  } finally {
    db.close();
  }
}));

test('P1-2 旧库迁移：account_risk_anchor 自动补齐当日流水列', () => withLegacyV320Policy(() => {
  bareSeq += 1;
  const path = join(dir, `legacy-anchor-${bareSeq}-portfolio.sqlite`);
  const raw = new DatabaseSync(path);
  raw.exec(`
    CREATE TABLE account_risk_anchor (
      account_id TEXT PRIMARY KEY,
      initial_principal_cents INTEGER NOT NULL,
      hwm_nav_cents INTEGER NOT NULL,
      hwm_date TEXT NOT NULL,
      circuit_breaker_status TEXT NOT NULL DEFAULT 'NORMAL',
      locked_until_trade_date TEXT,
      updated_at TEXT NOT NULL
    );
  `);
  raw.close();
  const db = openPortfolioDb(path, { marketPath: join(dir, `legacy-anchor-${bareSeq}-market.sqlite`) });
  try {
    const cols = new Set(
      db.prepare('PRAGMA table_info(account_risk_anchor)').all().map(row => row.name),
    );
    assert.ok(cols.has('hwm_flows_applied_through'), '迁移必须补齐 hwm_flows_applied_through');
    assert.ok(cols.has('hwm_applied_same_day_flow_cents'), '迁移必须补齐 hwm_applied_same_day_flow_cents');
    assert.ok(cols.has('hwm_nav_scope'), '迁移必须补齐 hwm_nav_scope');
  } finally {
    db.close();
  }
}));

test('P1-2 跨日延迟流水：D 日重基后 D+1 buildNavSeries 不得把同一笔出金算成假 L2', () => withLegacyV320Policy(() => {
  const { portfolioDb, marketDb } = setupAccount({
    name: 'delayed-flow',
    startDay: DAY.d0,
    positions: [position('600000.SH', 600, 1000)],
    cashCents: 40_000,
    prices: { '600000.SH': { [DAY.d0]: 1.0, [DAY.d1]: 1.0, [DAY.d2]: 1.0 } },
  });
  try {
    // D1 先建峰（尚无流水）。
    const atAnchor = evaluate(portfolioDb, marketDb, { asOf: DAY.d1, nav: 100_000 });
    assert.equal(persistRiskAnchor(portfolioDb, atAnchor), true);
    assert.equal(readRiskAnchor(portfolioDb, 'real-main').hwm_nav_cents, 100_000);

    // 稍后补记 D1 出金 40,000：无价格变化，净值 100,000 -> 60,000。
    recordCash(portfolioDb, { id: 'delayed-wd', type: 'CASH_WITHDRAW', day: DAY.d1, cents: -40_000 });

    const d1Rerun = evaluate(portfolioDb, marketDb, { asOf: DAY.d1, nav: 60_000 });
    assert.equal(d1Rerun.anchor_snapshot.hwm_drawdown_bps, 0, 'D 日重跑不得出现假回撤');
    assert.equal(d1Rerun.should_advance_hwm, false);
    assert.equal(d1Rerun.should_write_hwm, true, '新增同日流水必须重基写库');
    assert.equal(d1Rerun.anchor_snapshot.hwm_nav_cents, 60_000, '持久名义峰按 current/(current-incremental) 重基');
    assert.equal(persistRiskAnchor(portfolioDb, d1Rerun), true);
    const rebased = readRiskAnchor(portfolioDb, 'real-main');
    assert.equal(rebased.hwm_nav_cents, 60_000);
    assert.equal(rebased.hwm_flows_applied_through, DAY.d1);
    assert.equal(rebased.hwm_applied_same_day_flow_cents, -40_000);
    assert.equal(rebased.hwm_nav_scope, 'INVESTABLE');

    const d1Again = evaluate(portfolioDb, marketDb, { asOf: DAY.d1, nav: 60_000 });
    assert.equal(d1Again.anchor_snapshot.hwm_drawdown_bps, 0);

    const d2 = evaluate(portfolioDb, marketDb, { asOf: DAY.d2, nav: 60_000 });
    assert.equal(d2.anchor_snapshot.hwm_nav_basis, 'UNIT_NAV');
    assert.equal(d2.anchor_snapshot.hwm_drawdown_bps, 0, 'D+1 按出金后份额重建也不得出现假 L2');
    assert.equal(d2.circuit_breaker_status, 'NORMAL');
  } finally {
    marketDb.close();
    portfolioDb.close();
  }
}));

test('P1-2 旧 TOTAL 锚迁移：按峰日真实可投资资产迁移，不用今日比例缩放', () => withLegacyV320Policy(() => {
  // 峰日 D1 总资产 100 = 可投资 80 + 理财 20（精确行情）；理财仍 20，可投资跌到 68（总 88）。
  const { portfolioDb, marketDb } = setupAccount({
    name: 'legacy-evidence',
    startDay: DAY.d0,
    positions: [position('600000.SH', 800, 1000)],
    cashCents: 0,
    wealthCents: 20_000,
    prices: { '600000.SH': { [DAY.d0]: 1.0, [DAY.d1]: 1.0, [DAY.d2]: 0.85 } },
  });
  try {
    portfolioDb.prepare('INSERT OR REPLACE INTO account_meta(key, value) VALUES (?, ?)').run('initial_principal_cents:real-main', '100000');
    portfolioDb.prepare(`
      INSERT INTO account_risk_anchor
        (account_id, initial_principal_cents, hwm_nav_cents, hwm_date, hwm_nav_scope, circuit_breaker_status, locked_until_trade_date, updated_at)
      VALUES (?,?,?,?, 'TOTAL', 'NORMAL', NULL, ?)
    `).run('real-main', 100_000, 100_000, DAY.d1, DAY.d1);

    const out = evaluateStrategyRouter({
      portfolioDb,
      marketDb,
      accountId: 'real-main',
      asOf: DAY.d2,
      currentNavCents: 68_000,
      displayNavCents: 88_000,
      marketRegime: regime,
    });
    // 峰日真实可投资 = 80,000；真实 DD = (80-68)/80 = 15%，不是按今日 68/88 缩放的 12%。
    assert.equal(out.anchor_snapshot.hwm_nav_scope, 'INVESTABLE');
    assert.equal(out.anchor_snapshot.hwm_drawdown_bps, 1500);
    assert.equal(out.anchor_snapshot.hwm_original_nav_cents, 80_000, '持久值必须是峰日真实基准');
    assert.equal(out.anchor_snapshot.hwm_nav_cents, 80_000, '无流水时展示等价峰=峰日基准');
    assert.equal(out.should_write_hwm, true);
    assert.equal(persistRiskAnchor(portfolioDb, out), true);
    const row = readRiskAnchor(portfolioDb, 'real-main');
    assert.equal(row.hwm_nav_cents, 80_000, '绝不写入今日比例缩放估计值');
    assert.equal(row.hwm_nav_scope, 'INVESTABLE');

    // 连续第二次评估：已迁移，不得再次缩放。
    const again = evaluateStrategyRouter({
      portfolioDb,
      marketDb,
      accountId: 'real-main',
      asOf: DAY.d2,
      currentNavCents: 68_000,
      displayNavCents: 88_000,
      marketRegime: regime,
    });
    assert.equal(again.anchor_snapshot.hwm_drawdown_bps, 1500);
    assert.equal(again.anchor_snapshot.hwm_original_nav_cents, 80_000);
    assert.equal(again.should_write_hwm, false);
  } finally {
    marketDb.close();
    portfolioDb.close();
  }
}));

test('P1-2 旧 TOTAL 锚无峰日证据：保留 TOTAL 口径按总资产比较，不持久化估计值', () => withLegacyV320Policy(() => {
  const db = bareDb();
  try {
    db.prepare('INSERT OR REPLACE INTO account_meta(key, value) VALUES (?, ?)').run('initial_principal_cents:real-main', '100000');
    db.prepare(`
      INSERT INTO account_risk_anchor
        (account_id, initial_principal_cents, hwm_nav_cents, hwm_date, hwm_nav_scope, circuit_breaker_status, locked_until_trade_date, updated_at)
      VALUES (?,?,?,?, 'TOTAL', 'NORMAL', NULL, ?)
    `).run('real-main', 100_000, 100_000, DAY.d0, DAY.d0);
    const out = evaluateStrategyRouter({
      portfolioDb: db,
      marketDb: null,
      accountId: 'real-main',
      asOf: DAY.d0,
      currentNavCents: 90_000,
      displayNavCents: 100_000,
      marketRegime: regime,
    });
    assert.equal(out.anchor_snapshot.hwm_nav_scope, 'TOTAL', '缺证据时明确保留 TOTAL 口径');
    assert.equal(out.anchor_snapshot.hwm_original_nav_cents, 100_000);
    assert.equal(out.anchor_snapshot.hwm_drawdown_bps, 0, '按总资产（100,000 vs 100,000）比较');
    assert.equal(out.should_write_hwm, false, '缺证据时绝不持久化估计值');
  } finally {
    db.close();
  }
}));

test('P1-2 旧 TOTAL 锚 + 跨日流水连续评估：不把展示等价峰写回旧日期（无二次折算）', () => withLegacyV320Policy(() => {
  // 旧峰 100；D1 跌到 90 后入金 90 → 180，份额翻倍，单位净值仍 0.9（真实 DD 10%）。
  const { portfolioDb, marketDb } = setupAccount({
    name: 'legacy-double-run',
    startDay: DAY.d0,
    positions: [position('600000.SH', 1000, 1000)],
    cashCents: 0,
    prices: { '600000.SH': { [DAY.d0]: 1.0, [DAY.d1]: 0.9 } },
  });
  try {
    portfolioDb.prepare('INSERT OR REPLACE INTO account_meta(key, value) VALUES (?, ?)').run('initial_principal_cents:real-main', '100000');
    portfolioDb.prepare(`
      INSERT INTO account_risk_anchor
        (account_id, initial_principal_cents, hwm_nav_cents, hwm_date, hwm_nav_scope, circuit_breaker_status, locked_until_trade_date, updated_at)
      VALUES (?,?,?,?, 'TOTAL', 'NORMAL', NULL, ?)
    `).run('real-main', 100_000, 100_000, DAY.d0, DAY.d0);
    recordCash(portfolioDb, { id: 'legacy-dep-90', type: 'CASH_DEPOSIT', day: DAY.d1, cents: 90_000 });

    const first = evaluateStrategyRouter({
      portfolioDb, marketDb, accountId: 'real-main', asOf: DAY.d1,
      currentNavCents: 180_000, displayNavCents: 180_000, marketRegime: regime,
    });
    assert.equal(first.anchor_snapshot.hwm_drawdown_bps, 1000);
    assert.equal(first.anchor_snapshot.hwm_nav_cents, 200_000, '展示等价峰 = 180/0.9');
    assert.equal(first.anchor_snapshot.hwm_original_nav_cents, 100_000, '写库值必须是峰日原始基准 100');
    assert.equal(persistRiskAnchor(portfolioDb, first), true);
    const row = readRiskAnchor(portfolioDb, 'real-main');
    assert.equal(row.hwm_nav_cents, 100_000, '绝不把 200,000 写回旧峰日');
    assert.equal(row.hwm_date, DAY.d0);
    assert.equal(row.hwm_nav_scope, 'INVESTABLE');

    const second = evaluateStrategyRouter({
      portfolioDb, marketDb, accountId: 'real-main', asOf: DAY.d1,
      currentNavCents: 180_000, displayNavCents: 180_000, marketRegime: regime,
    });
    assert.equal(second.anchor_snapshot.hwm_drawdown_bps, 1000, '第二次评估不得出现 55% 假回撤');
    assert.notEqual(second.circuit_breaker_status, 'L2_LOCKED');
    assert.equal(second.should_write_hwm, false);
  } finally {
    marketDb.close();
    portfolioDb.close();
  }
}));

test('P1-2 旧 TOTAL 锚：峰日缺行情仅有沿用价时不得迁移为 INVESTABLE', () => withLegacyV320Policy(() => {
  // 峰日 D1 没有行情，buildNavSeries 只能沿用 D0 价（carried_forward）；这是估计值，不能永久标成峰。
  const { portfolioDb, marketDb } = setupAccount({
    name: 'legacy-carried',
    startDay: DAY.d0,
    positions: [position('600000.SH', 800, 1000)],
    cashCents: 0,
    wealthCents: 20_000,
    prices: { '600000.SH': { [DAY.d0]: 1.0, [DAY.d2]: 0.85 } },
  });
  try {
    portfolioDb.prepare('INSERT OR REPLACE INTO account_meta(key, value) VALUES (?, ?)').run('initial_principal_cents:real-main', '100000');
    portfolioDb.prepare(`
      INSERT INTO account_risk_anchor
        (account_id, initial_principal_cents, hwm_nav_cents, hwm_date, hwm_nav_scope, circuit_breaker_status, locked_until_trade_date, updated_at)
      VALUES (?,?,?,?, 'TOTAL', 'NORMAL', NULL, ?)
    `).run('real-main', 100_000, 100_000, DAY.d1, DAY.d1);

    const out = evaluateStrategyRouter({
      portfolioDb,
      marketDb,
      accountId: 'real-main',
      asOf: DAY.d2,
      currentNavCents: 68_000,
      displayNavCents: 88_000,
      marketRegime: regime,
    });
    assert.equal(out.anchor_snapshot.hwm_nav_scope, 'TOTAL', '沿用价不得迁移为 INVESTABLE');
    assert.equal(out.anchor_snapshot.hwm_original_nav_cents, 100_000, '不得写入沿用价估计峰');
    assert.equal(out.anchor_snapshot.hwm_drawdown_bps, 1200, '按总资产原始峰（100,000 vs 88,000）比较');
    assert.equal(out.should_write_hwm, false, '缺精确证据时不得持久化估计值');
    assert.notEqual(out.circuit_breaker_status, 'L2_LOCKED', '报告不得因缺精确峰日证据被阻断');
  } finally {
    marketDb.close();
    portfolioDb.close();
  }
}));

test('signed v3.4.1 persists the work peak origin and keeps its equivalent stable after reopening', () => {
  const { portfolioDb, marketDb } = setupAccount({
    name: 'v341-work-origin', startDay: DAY.d0, cashCents: 0,
    positions: [position('600519.SH', 100, 10_000)],
    prices: { '600519.SH': { [DAY.d0]: 10, [DAY.d1]: 9, [DAY.d2]: 9 } },
  });
  const path = portfolioDb.prepare('PRAGMA database_list').all().find(row => row.name === 'main').file;
  try {
    const peak = evaluate(portfolioDb, marketDb, { asOf: DAY.d0, nav: 100_000 });
    assert.equal(peak.policy_version, 'v3.4.1');
    assert.equal(persistRiskAnchor(portfolioDb, peak), true);
    recordCash(portfolioDb, { id: 'dep-work-origin', type: 'CASH_DEPOSIT', day: DAY.d1, cents: 90_000 });
    const first = evaluate(portfolioDb, marketDb, { asOf: DAY.d1, nav: 180_000 });
    assert.equal(first.anchor_snapshot.work_hwm_nav_cents, 200_000);
    assert.equal(persistRiskAnchor(portfolioDb, first), true);
    assert.equal(readRiskAnchor(portfolioDb, ACCOUNT).work_hwm_nav_cents, 100_000);
  } finally { portfolioDb.close(); }
  const reopened = new DatabaseSync(path);
  try {
    for (const asOf of [DAY.d1, DAY.d2]) {
      const again = evaluate(reopened, marketDb, { asOf, nav: 180_000 });
      assert.equal(again.risk_anchor_unverified, false);
      assert.equal(again.anchor_snapshot.work_hwm_nav_cents, 200_000);
      assert.equal(again.anchor_snapshot.work_hwm_drawdown_bps, 1000);
      assert.equal(again.circuit_breaker_status, 'L1_WARN');
    }
  } finally { reopened.close(); marketDb.close(); }
});

for (const amount of [20_000, -20_000]) test(`signed v3.4.1 uses the same wealth range for shares and NAV: ${amount}`, () => {
  const { portfolioDb, marketDb } = setupAccount({
    name: 'v341-same-range', startDay: DAY.d0, positions: [], cashCents: 40_000, wealthCents: 60_000,
  });
  try {
    const initial = evaluate(portfolioDb, marketDb, { asOf: DAY.d0, nav: 100_000 });
    assert.equal(initial.policy_version, 'v3.4.1');
    assert.equal(persistRiskAnchor(portfolioDb, initial), true);
    recordCash(portfolioDb, { id: 'wealth-range-flow', type: amount > 0 ? 'CASH_DEPOSIT' : 'CASH_WITHDRAW', day: DAY.d1, cents: amount });
    const out = evaluate(portfolioDb, marketDb, { asOf: DAY.d1, nav: 100_000 + amount });
    assert.equal(out.risk_anchor_unverified, false);
    assert.equal(out.anchor_snapshot.hwm_nav_cents, 100_000 + amount);
    assert.equal(out.anchor_snapshot.work_hwm_nav_cents, 100_000 + amount);
    assert.equal(out.anchor_snapshot.work_hwm_drawdown_bps, 0);
    assert.equal(out.should_advance_hwm, false);
    assert.equal(out.circuit_breaker_status, 'NORMAL');
  } finally { portfolioDb.close(); marketDb.close(); }
});

test('signed v3.4.1 establishes a prospective peak after a first withdrawal', () => {
  const { portfolioDb, marketDb } = setupAccount({ name: 'v341-first-withdrawal', startDay: DAY.d0, positions: [], cashCents: 100_000 });
  try {
    recordCash(portfolioDb, { id: 'initial-withdrawal', type: 'CASH_WITHDRAW', day: DAY.d1, cents: -20_000 });
    const out = evaluateStrategyRouter({ portfolioDb, marketDb, marketRegime: regime, accountId: ACCOUNT,
      asOf: DAY.d1, currentNavCents: 80_000, fallbackBaselineNavCents: 100_000 });
    assert.equal(out.anchor_snapshot.hwm_date, DAY.d1);
    assert.equal(out.anchor_snapshot.hwm_original_nav_cents, 80_000);
    assert.equal(out.anchor_snapshot.work_hwm_drawdown_bps, 0);
    assert.equal(out.circuit_breaker_status, 'NORMAL');
    assert.equal(persistRiskAnchor(portfolioDb, out), true);
    marketDb.exec(`CREATE TABLE trade_cal (cal_date TEXT, is_open INTEGER);
      INSERT INTO trade_cal VALUES ('20260106', 1), ('20260107', 1);`);
    const policy = loadApprovedV3Policy();
    assert.equal(resolveIntradayHwm(portfolioDb, marketDb, ACCOUNT, DAY.d2, policy).work_hwm_nav_cents, 80_000);
    recordCash(portfolioDb, { id: 'late-peak-withdrawal', type: 'CASH_WITHDRAW', day: DAY.d1, cents: -10_000 });
    assert.equal(resolveIntradayHwm(portfolioDb, marketDb, ACCOUNT, DAY.d2, policy).work_hwm_nav_cents, null);
  } finally { portfolioDb.close(); marketDb.close(); }
});

test('signed v3.4.1 unitises the first funding of an empty baseline', () => {
  const { portfolioDb, marketDb } = setupAccount({ name: 'v341-empty-baseline', startDay: DAY.d0, positions: [], cashCents: 0 });
  try {
    recordCash(portfolioDb, { id: 'first-funding', type: 'CASH_DEPOSIT', day: DAY.d1, cents: 100_000 });
    assert.equal(persistRiskAnchor(portfolioDb, evaluate(portfolioDb, marketDb, { asOf: DAY.d1, nav: 100_000 })), true);
    recordCash(portfolioDb, { id: 'funded-withdrawal', type: 'CASH_WITHDRAW', day: DAY.d2, cents: -20_000 });
    const out = evaluate(portfolioDb, marketDb, { asOf: DAY.d2, nav: 80_000 });
    assert.equal(out.risk_anchor_unverified, false);
    assert.equal(out.anchor_snapshot.work_hwm_nav_cents, 80_000);
    assert.equal(out.anchor_snapshot.work_hwm_drawdown_bps, 0);
  } finally { portfolioDb.close(); marketDb.close(); }
});

test('signed v3.4.1 invalidates both peak bases when a historical withdrawal appears before them', () => {
  const { portfolioDb, marketDb } = setupAccount({ name: 'v341-backdated-flow', startDay: DAY.d0, positions: [], cashCents: 100_000 });
  try {
    assert.equal(persistRiskAnchor(portfolioDb, evaluate(portfolioDb, marketDb, { asOf: DAY.d2, nav: 100_000 })), true);
    const before = readRiskAnchor(portfolioDb, ACCOUNT);
    recordCash(portfolioDb, { id: 'backdated-withdrawal', type: 'CASH_WITHDRAW', day: DAY.d1, cents: -20_000 });
    const out = evaluate(portfolioDb, marketDb, { asOf: DAY.d3, nav: 80_000 });
    assert.equal(out.risk_anchor_unverified, true);
    assert.equal(out.locked_until_trade_date, null);
    assert.equal(persistRiskAnchor(portfolioDb, out), false);
    assert.deepEqual(readRiskAnchor(portfolioDb, ACCOUNT), before);
    assert.equal(resolveIntradayHwm(portfolioDb, marketDb, ACCOUNT, DAY.d3, loadApprovedV3Policy()).work_hwm_nav_cents, null);
  } finally { portfolioDb.close(); marketDb.close(); }
});

test('signed v3.4.1 leaves an unversioned anchor without a baseline or work peak untouched', () => {
  const db = bareDb();
  try {
    db.prepare(`INSERT INTO account_risk_anchor
      (account_id, initial_principal_cents, hwm_nav_cents, hwm_date, hwm_nav_scope, updated_at)
      VALUES (?, 200000, 200000, ?, 'INVESTABLE', ?)`).run(ACCOUNT, DAY.d0, DAY.d0);
    const before = readRiskAnchor(db, ACCOUNT);
    const out = evaluate(db, null, { asOf: DAY.d1, nav: 100_000 });
    assert.equal(out.risk_anchor_unverified, true);
    assert.equal(out.should_persist_anchor, false);
    assert.equal(out.locked_until_trade_date, null);
    assert.equal(persistRiskAnchor(db, out), false);
    assert.deepEqual(readRiskAnchor(db, ACCOUNT), before);
  } finally { db.close(); }
});

test('signed v3.4.1 keeps a cash-only silent peak and accounts for dated reversals at close and midday', () => {
  const { portfolioDb, marketDb } = setupAccount({ name: 'v341-silent-peak', startDay: DAY.d0, positions: [], cashCents: 100_000 });
  const policy = loadApprovedV3Policy();
  try {
    marketDb.exec('CREATE TABLE trade_cal (cal_date TEXT, is_open INTEGER)');
    const addDay = marketDb.prepare('INSERT INTO trade_cal VALUES (?, 1)');
    for (const day of Object.values(DAY)) addDay.run(day);
    assert.equal(persistRiskAnchor(portfolioDb, evaluate(portfolioDb, marketDb, { asOf: DAY.d1, nav: 100_000 })), true);
    recordCash(portfolioDb, { id: 'silent-peak-deposit', type: 'CASH_DEPOSIT', day: DAY.d2, cents: 100_000 });
    const deposit = evaluate(portfolioDb, marketDb, { asOf: DAY.d2, nav: 200_000 });
    assert.equal(deposit.risk_anchor_unverified, false);
    assert.equal(deposit.anchor_snapshot.work_hwm_nav_cents, 200_000);
    assert.equal(deposit.anchor_snapshot.work_hwm_date, DAY.d1);
    assert.equal(recordEvent(portfolioDb, { event_id: 'silent-peak-reverse', account_id: ACCOUNT, event_type: 'REVERSE',
      occurred_on: DAY.d3, reverses_event_id: 'silent-peak-deposit', source: 'broker_statement' }).status, 'RECORDED');
    const intraday = (date) => resolveIntradayHwm(portfolioDb, marketDb, ACCOUNT, date, policy);
    assert.deepEqual(intraday(DAY.d3), { true_hwm_nav_cents: null, work_hwm_nav_cents: null });
    const final = evaluate(portfolioDb, marketDb, { asOf: DAY.d3, nav: 100_000 });
    assert.equal(final.anchor_snapshot.work_hwm_nav_cents, 100_000);
    assert.equal(final.anchor_snapshot.work_hwm_drawdown_bps, 0);
    assert.deepEqual(intraday('20260109'), { true_hwm_nav_cents: 100_000, work_hwm_nav_cents: 100_000 });
  } finally { portfolioDb.close(); marketDb.close(); }
});

test('signed v3.4.1 applies a same-day withdrawal to an independently reset work peak', () => {
  const { portfolioDb, marketDb } = setupAccount({ name: 'v341-independent-work', startDay: DAY.d0,
    positions: [position('600519.SH', 100, 10_000)], cashCents: 20_000,
    prices: { '600519.SH': { [DAY.d0]: 10, [DAY.d1]: 6, [DAY.d2]: 6, [DAY.d3]: 6 } } });
  try {
    assert.equal(persistRiskAnchor(portfolioDb, evaluate(portfolioDb, marketDb, { asOf: DAY.d0, nav: 120_000 })), true);
    // Model the signed cooldown expiring before D2 using a local recorded lock.
    portfolioDb.prepare(`UPDATE account_risk_anchor SET circuit_breaker_status = 'L2_LOCKED',
      locked_until_trade_date = ?, updated_at = ? WHERE account_id = ?`).run(DAY.d1, DAY.d1, ACCOUNT);
    const unlocked = evaluate(portfolioDb, marketDb, { asOf: DAY.d2, nav: 80_000 });
    assert.equal(unlocked.just_unlocked, true);
    assert.equal(unlocked.anchor_snapshot.hwm_date, DAY.d0);
    assert.equal(unlocked.anchor_snapshot.work_hwm_date, DAY.d2);
    assert.equal(persistRiskAnchor(portfolioDb, unlocked), true);
    recordCash(portfolioDb, { id: 'work-withdrawal', type: 'CASH_WITHDRAW', day: DAY.d2, cents: -20_000 });
    for (const asOf of [DAY.d2, DAY.d2, DAY.d3]) {
      const after = evaluate(portfolioDb, marketDb, { asOf, nav: 60_000 });
      assert.equal(after.risk_anchor_unverified, false);
      assert.equal(after.anchor_snapshot.hwm_nav_cents, 90_000);
      assert.equal(after.anchor_snapshot.work_hwm_nav_cents, 60_000);
      assert.equal(after.anchor_snapshot.work_hwm_drawdown_bps, 0);
      assert.equal(after.circuit_breaker_status, 'NORMAL');
      persistRiskAnchor(portfolioDb, after);
    }
    assert.equal(readRiskAnchor(portfolioDb, ACCOUNT).work_hwm_applied_same_day_flow_cents, -20_000);
  } finally { portfolioDb.close(); marketDb.close(); }
});

test('signed v3.4.1 does not rewrite or auto-unlock a legacy peak of ambiguous scope', () => {
  const { portfolioDb, marketDb } = setupAccount({
    name: 'v341-legacy-scope', startDay: DAY.d0, positions: [], cashCents: 40_000, wealthCents: 60_000,
  });
  try {
    portfolioDb.prepare(`INSERT INTO account_risk_anchor
      (account_id, initial_principal_cents, hwm_nav_cents, hwm_date, hwm_nav_scope, work_hwm_nav_cents,
       work_hwm_date, circuit_breaker_status, locked_until_trade_date, updated_at)
      VALUES (?, 40000, 40000, ?, 'INVESTABLE', 40000, ?, 'L2_LOCKED', ?, ?)`).run(ACCOUNT, DAY.d0, DAY.d0, DAY.d1, DAY.d0);
    const stored = readRiskAnchor(portfolioDb, ACCOUNT);
    const next = evaluate(portfolioDb, marketDb, { asOf: DAY.d2, nav: 100_000 });
    assert.equal(next.risk_anchor_unverified, true);
    assert.equal(next.circuit_breaker_status, 'L2_LOCKED');
    assert.equal(next.just_unlocked, false);
    assert.equal(persistRiskAnchor(portfolioDb, next), false);
    assert.deepEqual(readRiskAnchor(portfolioDb, ACCOUNT), stored);
  } finally { portfolioDb.close(); marketDb.close(); }
});
