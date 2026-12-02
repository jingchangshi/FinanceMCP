import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { importSnapshot } from '../build/portfolio/account.js';
import { openPortfolioDb } from '../build/portfolio/db.js';
import { confirmRealAccount, initBaseline, setAccountCompleteness } from '../build/portfolio/ledger.js';
import { evaluateMarketRegime } from '../build/ashare/marketRegime.js';
import { readRiskRestartDate, restartProspectiveRisk } from '../build/portfolio/riskRestart.js';
import { evaluateStrategyRouter, readRiskAnchor } from '../build/portfolio/strategyRouter.js';

const ACCOUNT = 'fixture';
const DATE = '20261202';
const PRIOR = '20261201';
const PRINCIPAL = 10_000_000;
const NAV = 6_900_000;

for (const key of ['ASHARE_V3_POLICY_RELEASE_PATH', 'ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES', 'ASHARE_V3_ADMISSION_DB']) delete process.env[key];

function fixture(t, withHolding = false) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-02T11:30:00Z') });
  const dir = mkdtempSync(join(tmpdir(), 'v341-restart-'));
  const marketPath = join(dir, 'market.sqlite');
  const market = new DatabaseSync(marketPath);
  const db = openPortfolioDb(join(dir, 'portfolio.sqlite'), { marketPath });
  t.after(() => { db.close(); market.close(); rmSync(dir, { recursive: true, force: true }); });
  market.exec(`CREATE TABLE trade_cal(cal_date TEXT, is_open INTEGER);
    INSERT INTO trade_cal VALUES ('20261201',1), ('20261202',1), ('20261203',1);
    CREATE TABLE report(trade_date TEXT);
    INSERT INTO report VALUES ('20261202');`);
  if (withHolding) importSnapshot(db, {
    snapshot_id: 'risk-start-holding', as_of: '2026-12-01', source: 'fixture', note: '', warnings: [], is_current: false,
    positions: [{ ts_code: '159999.SZ', name: 'ETF', quantity: 100, ref_price_milli: 1000, ref_cost_milli: 1000, market_value_cents: 10000 }],
    totals: { total_assets_cents: NAV + 10033, securities_mv_cents: 10000, cash_cents: NAV, wealth_cents: 33, unrealized_pnl_cents: 0 },
  });
  initBaseline(db, ACCOUNT, { asOf: PRIOR, ...(withHolding ? { snapshotId: 'risk-start-holding' } : { cashCents: NAV }) });
  confirmRealAccount(db, ACCOUNT, { confirm: true, note: 'synthetic' });
  const declare = through => setAccountCompleteness(db, ACCOUNT, { as_of: DATE, reported_events_through: through,
    unreported_trade_risk: false }, { confirm: true, recordedBy: 'fixture' });
  declare(DATE);
  db.prepare(`INSERT INTO account_risk_anchor
    (account_id,initial_principal_cents,hwm_nav_cents,hwm_date,circuit_breaker_status,updated_at)
    VALUES (?,?,?,?, 'NORMAL', ?)`).run(ACCOUNT, PRINCIPAL, 8_000_000, PRIOR, PRIOR);
  db.prepare('INSERT INTO account_meta (key,value) VALUES (?,?)').run(`initial_principal_cents:${ACCOUNT}`, String(PRINCIPAL));
  const read = () => db.prepare('SELECT * FROM account_risk_anchor WHERE account_id = ?').get(ACCOUNT);
  const options = { db, market, accountId: ACCOUNT, tradeDate: DATE, expectedPrincipalCents: PRINCIPAL,
    apply: true, now: new Date('2026-12-02T11:45:00Z') };
  return { db, market, declare, read, options };
}

test('prospective restart archives an exact old row, keeps principal and starts at close', t => {
  const { db, market, read, options } = fixture(t);
  const old = read();
  const preview = restartProspectiveRisk({ ...options, apply: false });
  assert.equal(preview.status, 'PREVIEW');
  assert.deepEqual(read(), old);
  assert.equal(readRiskRestartDate(db, ACCOUNT), null);
  const applied = restartProspectiveRisk(options);
  assert.equal(applied.status, 'APPLIED');
  assert.equal(applied.prospective_nav_cents, NAV);
  assert.equal(readRiskRestartDate(db, ACCOUNT), DATE);
  const archive = JSON.parse(db.prepare('SELECT value FROM account_meta WHERE key=?').get(applied.archive_key).value);
  assert.deepEqual(archive.prior_anchor, { ...old });
  const current = readRiskAnchor(db, ACCOUNT);
  assert.equal(current.initial_principal_cents, PRINCIPAL);
  assert.equal(current.work_hwm_nav_cents, NAV);
  assert.equal(current.hwm_nav_cents, NAV);
  assert.equal(current.hwm_date, DATE);
  assert.equal(current.circuit_breaker_status, 'NORMAL');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM account_event').get().n, 0);
  assert.equal(restartProspectiveRisk(options).status, 'ALREADY_APPLIED');
  const historical = evaluateStrategyRouter({ portfolioDb: db, marketDb: market, accountId: ACCOUNT,
    asOf: PRIOR, currentNavCents: NAV, marketRegime: evaluateMarketRegime(market, PRIOR) });
  assert.equal(historical.risk_anchor_unverified, true);
  assert.equal(historical.should_persist_anchor, false);
});

test('restart refuses intraday, historical close, incomplete declarations, missing report, wrong principal and existing lock', t => {
  const { db, market, declare, read, options } = fixture(t);
  const old = read();
  assert.throws(() => restartProspectiveRisk({ ...options, now: new Date('2026-12-02T06:59:00Z') }), /最近已收盘/);
  assert.throws(() => restartProspectiveRisk({ ...options, tradeDate: PRIOR }), /最近已收盘/);
  assert.throws(() => restartProspectiveRisk({ ...options, expectedPrincipalCents: NAV }), /本金记录不一致/);
  declare(PRIOR);
  assert.throws(() => restartProspectiveRisk(options), /账户事件/);
  declare(DATE);
  db.exec("UPDATE account_completeness SET updated_at='2026-12-02T06:59:00Z'");
  assert.throws(() => restartProspectiveRisk(options), /收盘后如实录入/);
  declare(DATE);
  market.exec('DELETE FROM report');
  assert.throws(() => restartProspectiveRisk(options), /正式盘后市场报告/);
  assert.deepEqual(read(), old);
  db.exec("UPDATE account_risk_anchor SET circuit_breaker_status='L2_LOCKED', locked_until_trade_date='20261202'");
  assert.throws(() => restartProspectiveRisk(options), /不覆盖已有风险保护/);
  assert.equal(readRiskAnchor(db, ACCOUNT).circuit_breaker_status, 'L2_LOCKED');
  assert.equal(readRiskRestartDate(db, ACCOUNT), null);
});

test('restart values positions at exact close with the signed wealth convention', t => {
  const { market, read, options } = fixture(t, true);
  const old = read();
  assert.throws(() => restartProspectiveRisk(options), /当日收盘价/);
  assert.deepEqual(read(), old);
  market.exec(`CREATE TABLE fund_basic(ts_code TEXT, name TEXT, status TEXT, market TEXT,
    list_date TEXT, delist_date TEXT, updated_at TEXT);
    INSERT INTO fund_basic VALUES ('159999.SZ','ETF','L','E','20200101',NULL,'20261202');
    CREATE TABLE fund_daily(ts_code TEXT,trade_date TEXT,open REAL,high REAL,low REAL,close REAL,pre_close REAL,vol REAL,amount REAL);
    INSERT INTO fund_daily VALUES ('159999.SZ','20261201',1,1,1,1,1,100,100);`);
  assert.throws(() => restartProspectiveRisk(options), /当日收盘价/);
  market.exec("INSERT INTO fund_daily VALUES ('159999.SZ','20261202',1,1.2,1,1.2,1,100,120)");
  assert.equal(restartProspectiveRisk(options).prospective_nav_cents, NAV + 12033);
});

test('a failed seed rolls back both active row and archive insert', t => {
  const { db, read, options } = fixture(t);
  const old = read();
  db.exec(`CREATE TRIGGER refuse_new_peak BEFORE INSERT ON account_risk_anchor
    BEGIN SELECT RAISE(ABORT, 'fixture refuses write'); END;`);
  assert.throws(() => restartProspectiveRisk(options), /fixture refuses write/);
  assert.deepEqual(read(), old);
  assert.equal(readRiskRestartDate(db, ACCOUNT), null);
});
