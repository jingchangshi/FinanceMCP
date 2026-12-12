import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { closeAshareDb, openAshareDb, upsertRows } from '../build/ashare/db.js';
import { lastTradingDayOfMonth } from '../build/ashare/calendar.js';
import { S5_DOM_HRP_DEFENSIVE_CODES, S5_DOM_HRP_RISK_CODES } from '../build/ashare/etfDeclarations.js';
import { importSnapshot } from '../build/portfolio/account.js';
import { resolveAccountState } from '../build/portfolio/accounts.js';
import { openPortfolioDb } from '../build/portfolio/db.js';
import { evaluateAccountStatus } from '../build/portfolio/decision.js';
import { writeAtomicPrivateFile } from '../build/portfolio/dailyBrief.js';
import {
  LEDGER_EVENT_TYPES,
  buildNavSeries,
  confirmRealAccount,
  importEvents,
  initBaseline,
  recordEvent,
  replayAccount,
  setAccountCompleteness,
  validateLedger,
} from '../build/portfolio/ledger.js';
import { buildS5DomHrpReport } from '../build/portfolio/s5DomHrpEngine.js';
import { runPortfolioTool } from '../build/portfolio/tools.js';
import { parseTradeCsv } from '../build/portfolio/tradeImport.js';
import { weekdays } from './ashare-fixture.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_ENTRY = join(REPO_ROOT, 'build', 'cli', 'ashareCli.js');

function runCli(args, extraEnv = {}) {
  const out = execFileSync(process.execPath, [CLI_ENTRY, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ASHARE_PORTFOLIO_ENABLED: '1', ...extraEnv },
    encoding: 'utf8',
  });
  return JSON.parse(out);
}

function makeSnapshot({
  snapshotId = 'snap-1',
  asOf = '2026-12-01',
  cashCents = 200_000,
  wealthCents = 500_000,
  positions = [
    {
      ts_code: '510300.SH',
      name: '沪深300ETF',
      quantity: 1000,
      ref_price_milli: 4000,
      ref_cost_milli: 4000,
      market_value_cents: 400_000,
    },
  ],
} = {}) {
  const securitiesMv = positions.reduce((sum, p) => sum + p.market_value_cents, 0);
  return {
    snapshot_id: snapshotId,
    as_of: asOf,
    source: 'test_fixture',
    note: 'unit test baseline',
    warnings: [],
    is_current: true,
    positions,
    totals: {
      total_assets_cents: securitiesMv + cashCents + wealthCents,
      securities_mv_cents: securitiesMv,
      cash_cents: cashCents,
      wealth_cents: wealthCents,
      unrealized_pnl_cents: 0,
    },
  };
}

function seedVerifiedAccount(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 's5-ledger-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'portfolio.sqlite');
  const marketPath = join(dir, 'ashare.sqlite');
  const db = openPortfolioDb(dbPath, { writable: true, marketPath });
  t.after(() => db.close());

  const snapshot = makeSnapshot(opts);
  const accountId = opts.accountId ?? 'real-main';
  const baselineAsOf = snapshot.as_of.replace(/-/g, '');

  importSnapshot(db, snapshot, { confirmCurrent: true, confirmedBy: 'tester' });
  initBaseline(db, accountId, {
    asOf: baselineAsOf,
    snapshotId: snapshot.snapshot_id,
    cashCents: snapshot.totals.cash_cents,
  });
  confirmRealAccount(db, accountId, { confirm: true, note: 'unit test verify' });
  return { dir, dbPath, marketPath, db, snapshot, accountId, baselineAsOf };
}

test('P0-3: WEALTH_REDEEM and WEALTH_SUBSCRIBE update replay.cash.wealth_cents cleanly and conserve cash + wealth', t => {
  assert.ok(LEDGER_EVENT_TYPES.includes('WEALTH_REDEEM'));
  assert.ok(LEDGER_EVENT_TYPES.includes('WEALTH_SUBSCRIBE'));

  const { db, dbPath, accountId } = seedVerifiedAccount(t, {
    asOf: '2026-12-01',
    cashCents: 200_000,
    wealthCents: 500_000,
  });

  // Zero wealth events -> replay.cash.wealth_cents equals baseline snapshot wealth_cents (backward compatible).
  const initial = replayAccount(db, accountId, { asOf: '20261201' });
  assert.equal(initial.cash.wealth_cents, 500_000);
  assert.equal(initial.cash.settled_cents, 200_000);
  assert.equal(initial.cash.balance_cents, 200_000);

  // Redeem ¥3,000 (300_000 cents) from wealth into broker cash (T+0 fast redemption).
  const redeemRes = recordEvent(db, {
    event_id: 'w-redeem-1',
    account_id: accountId,
    event_type: 'WEALTH_REDEEM',
    occurred_on: '20261202',
    cash_delta_cents: 300_000,
    note: 'fast redeem Tiantianbao',
  });
  assert.equal(redeemRes.status, 'RECORDED');
  assert.equal(redeemRes.cash_delta_cents, 300_000);

  const afterRedeem = replayAccount(db, accountId, { asOf: '20261202' });
  assert.equal(afterRedeem.cash.wealth_cents, 200_000);
  assert.equal(afterRedeem.cash.settled_cents, 500_000);
  assert.equal(afterRedeem.cash.balance_cents, 500_000);
  assert.equal(afterRedeem.cash.unsettled_cents, 0);
  assert.equal(afterRedeem.cash.balance_cents + afterRedeem.cash.wealth_cents, 700_000, 'cash + wealth conserved (no double-counting)');
  assert.equal(afterRedeem.totals.external_flow_cents, 0, 'internal wealth transfer must not count as external flow');

  // resolveAccountState propagates dynamic wealth_cents and conserves total_assets_cents.
  const state = resolveAccountState(db, accountId, '20261202');
  assert.equal(state.snapshot.totals.wealth_cents, 200_000);
  assert.equal(state.snapshot.totals.cash_cents, 500_000);
  assert.equal(state.snapshot.totals.total_assets_cents, 400_000 + 500_000 + 200_000);

  // buildNavSeries with includeBaselineWealth conserves total value (zero double-counting).
  const nav = buildNavSeries(db, accountId, {
    from: '20261201',
    to: '20261202',
    prices: {
      '20261201': { '510300.SH': 4000 },
      '20261202': { '510300.SH': 4000 },
    },
    includeBaselineWealth: true,
  });
  assert.equal(nav.points.length, 2);
  assert.equal(nav.points[0].total_value_cents, 1_100_000);
  assert.equal(nav.points[1].total_value_cents, 1_100_000);
  assert.equal(nav.points[1].nav_per_unit, 1);

  // Subscribe ¥1,500 (cash_delta_cents = -150_000) via CLI portfolio-ledger-record.
  const cliSub = runCli([
    'portfolio-ledger-record',
    '--account', accountId,
    '--type', 'WEALTH_SUBSCRIBE',
    '--event-id', 'w-sub-1',
    '--date', '20261203',
    '--cash-delta-cents', '-150000',
    '--note', 'subscribe wealth',
    '--db', dbPath,
  ]);
  assert.equal(cliSub.status, 'RECORDED');
  assert.equal(cliSub.event_type, 'WEALTH_SUBSCRIBE');

  const afterSub = replayAccount(db, accountId, { asOf: '20261203' });
  assert.equal(afterSub.cash.wealth_cents, 350_000);
  assert.equal(afterSub.cash.settled_cents, 350_000);
  assert.equal(afterSub.cash.balance_cents + afterSub.cash.wealth_cents, 700_000);

  // Delayed redemption (settled_on > asOf) tracks pending_settlement cleanly.
  const delayedRes = recordEvent(db, {
    event_id: 'w-redeem-delayed',
    account_id: accountId,
    event_type: 'WEALTH_REDEEM',
    occurred_on: '20261204',
    settled_on: '20261207',
    cash_delta_cents: 100_000,
  });
  assert.equal(delayedRes.status, 'RECORDED');
  assert.equal(delayedRes.settled_on, '20261207');

  const onRedeemDay = replayAccount(db, accountId, { asOf: '20261204' });
  assert.equal(onRedeemDay.cash.wealth_cents, 250_000);
  assert.equal(onRedeemDay.cash.settled_cents, 350_000);
  assert.equal(onRedeemDay.cash.unsettled_cents, 100_000);
  assert.equal(onRedeemDay.cash.balance_cents, 450_000);
  assert.equal(onRedeemDay.pending_settlement.length, 1);
  assert.equal(onRedeemDay.pending_settlement[0].settles_on, '20261207');
  assert.equal(onRedeemDay.pending_settlement[0].cents, 100_000);

  const onSettleDay = replayAccount(db, accountId, { asOf: '20261207' });
  assert.equal(onSettleDay.cash.wealth_cents, 250_000);
  assert.equal(onSettleDay.cash.settled_cents, 450_000);
  assert.equal(onSettleDay.cash.unsettled_cents, 0);
  assert.equal(onSettleDay.pending_settlement.length, 0);

  // REVERSE of WEALTH_SUBSCRIBE restores both wealth and cash cleanly.
  const rev = recordEvent(db, {
    event_id: 'w-rev-1',
    account_id: accountId,
    event_type: 'REVERSE',
    occurred_on: '20261208',
    reverses_event_id: 'w-sub-1',
  });
  assert.equal(rev.status, 'RECORDED');
  const afterRev = replayAccount(db, accountId, { asOf: '20261208' });
  assert.equal(afterRev.cash.wealth_cents, 100_000);
  assert.equal(afterRev.cash.settled_cents, 600_000);
  assert.equal(validateLedger(db, accountId).ok, true);

  // Over-redeeming beyond remaining ¥1,000 wealth triggers wealth_negative in validateLedger.
  recordEvent(db, {
    event_id: 'w-over-redeem',
    account_id: accountId,
    event_type: 'WEALTH_REDEEM',
    occurred_on: '20261209',
    cash_delta_cents: 150_000,
  });
  const validation = validateLedger(db, accountId);
  assert.equal(validation.ok, false);
  assert.ok(
    validation.violations.some(v => v.code === 'wealth_negative' && v.event_id === 'w-over-redeem'),
    'over-redeeming wealth must trigger wealth_negative violation',
  );
  const afterOver = replayAccount(db, accountId, { asOf: '20261209' });
  assert.equal(afterOver.cash.wealth_cents, -50_000);
});

test('P0-3: pre-existing portfolio.sqlite created before WEALTH_REDEEM migrates and replays without data loss', t => {
  const dir = mkdtempSync(join(tmpdir(), 's5-legacy-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const legacyPath = join(dir, 'legacy-portfolio.sqlite');
  const marketPath = join(dir, 'ashare.sqlite');

  // Create a legacy portfolio.sqlite with pre-existing schema and pre-WEALTH_REDEEM rows.
  const raw = new DatabaseSync(legacyPath);
  raw.exec(`
    CREATE TABLE account_snapshot (
      snapshot_id TEXT PRIMARY KEY,
      as_of TEXT NOT NULL,
      source TEXT NOT NULL,
      note TEXT NOT NULL,
      warnings TEXT NOT NULL,
      is_current INTEGER NOT NULL DEFAULT 0,
      is_current_confirmed_by TEXT,
      is_current_confirmed_at TEXT,
      total_assets_cents INTEGER NOT NULL,
      securities_mv_cents INTEGER NOT NULL,
      cash_cents INTEGER NOT NULL,
      wealth_cents INTEGER NOT NULL,
      unrealized_pnl_cents INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE TABLE position (
      snapshot_id TEXT NOT NULL,
      ts_code TEXT NOT NULL,
      name TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      ref_price_milli INTEGER NOT NULL,
      ref_cost_milli INTEGER NOT NULL,
      market_value_cents INTEGER NOT NULL,
      PRIMARY KEY (snapshot_id, ts_code)
    ) WITHOUT ROWID;
    CREATE TABLE flow (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      note TEXT NOT NULL,
      occurred_at TEXT NOT NULL
    );
    CREATE TABLE account_event (
      event_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      occurred_on TEXT NOT NULL,
      settled_on TEXT,
      ts_code TEXT,
      quantity INTEGER,
      price_milli INTEGER,
      gross_cents INTEGER,
      fee_cents INTEGER NOT NULL DEFAULT 0,
      tax_cents INTEGER NOT NULL DEFAULT 0,
      cash_delta_cents INTEGER NOT NULL,
      ratio_num INTEGER,
      ratio_den INTEGER,
      reverses_event_id TEXT,
      reversed_by TEXT,
      note TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
    CREATE TABLE account_event_conflict (
      event_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL DEFAULT '',
      existing_hash TEXT NOT NULL,
      incoming_hash TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT 'content_mismatch',
      recorded_at TEXT NOT NULL
    );
    CREATE TABLE account_baseline (
      account_id TEXT PRIMARY KEY,
      as_of TEXT NOT NULL,
      snapshot_id TEXT NOT NULL,
      cash_cents INTEGER NOT NULL,
      note TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE account_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  raw.prepare(`INSERT INTO account_snapshot VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    'legacy-snap', '2026-11-01', 'legacy_import', 'before wealth events', '[]', 1, 'user', '2026-11-01T00:00:00Z',
    800_000, 0, 300_000, 500_000, 0, '2026-11-01T00:00:00Z',
  );
  raw.prepare(`INSERT INTO account_baseline VALUES (?,?,?,?,?,?)`).run(
    'real-main', '20261101', 'legacy-snap', 300_000, 'legacy baseline', '2026-11-01T00:00:00Z',
  );
  raw.prepare(`INSERT INTO account_event VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    'legacy-dep-1', 'real-main', 'CASH_DEPOSIT', '20261102', null, null, null, null, null, 0, 0,
    100_000, null, null, null, null, 'prior deposit', 'synthetic', '2026-11-02T00:00:00Z',
  );
  raw.close();

  // Reopen with openPortfolioDb, record WEALTH_REDEEM, verify old + new data intact.
  const db = openPortfolioDb(legacyPath, { writable: true, marketPath });
  t.after(() => db.close());

  const before = replayAccount(db, 'real-main', { asOf: '20261102' });
  assert.equal(before.cash.settled_cents, 400_000);
  assert.equal(before.cash.wealth_cents, 500_000);

  const rec = recordEvent(db, {
    event_id: 'new-wealth-redeem-1',
    account_id: 'real-main',
    event_type: 'WEALTH_REDEEM',
    occurred_on: '20261103',
    cash_delta_cents: 250_000,
  });
  assert.equal(rec.status, 'RECORDED');

  const after = replayAccount(db, 'real-main', { asOf: '20261103' });
  assert.equal(after.events_applied, 2);
  assert.equal(after.cash.settled_cents, 650_000);
  assert.equal(after.cash.wealth_cents, 250_000);
  assert.equal(validateLedger(db, 'real-main').ok, true);
});

test('P0-1: evaluateAccountStatus allowEventsThrough permits same-day T fill when evaluating T-1 while blocking T+1', t => {
  const { db, snapshot, accountId } = seedVerifiedAccount(t, {
    asOf: '2026-12-01',
    cashCents: 1_000_000,
    wealthCents: 0,
  });

  setAccountCompleteness(db, accountId, {
    as_of: '20261202',
    reported_events_through: '20261202',
    unreported_trade_risk: false,
    last_user_reconciled_at: '2026-12-02T08:00:00Z',
  }, { confirm: true, recordedBy: 'tester' });

  // Record a same-day T = 20261203 buy fill while we still evaluate T-1 = 20261202.
  recordEvent(db, {
    event_id: 'same-day-buy-T',
    account_id: accountId,
    event_type: 'TRADE_BUY',
    occurred_on: '20261203',
    ts_code: '510300.SH',
    quantity: 100,
    price_milli: 4000,
    fee_cents: 10,
    tax_cents: 0,
  });

  // Default (no allowEventsThrough): future event on T blocks reconstruction of T-1 (V3 behavior unchanged).
  const strict = evaluateAccountStatus(db, snapshot, accountId, '20261202');
  assert.equal(strict.ok, false);
  assert.equal(strict.future_events, true);
  assert.ok(strict.reasons.some(r => r.code === 'account_reconstruction_unavailable'));

  // With allowEventsThrough = T (20261203): same-day T fill does NOT block T-1 evaluation.
  const allowed = evaluateAccountStatus(db, snapshot, accountId, '20261202', {
    allowEventsThrough: '20261203',
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.future_events, false);
  assert.equal(allowed.reasons.length, 0);

  // Add a T+1 (20261204) event: MUST still block even with allowEventsThrough = T (20261203).
  recordEvent(db, {
    event_id: 'future-buy-Tplus1',
    account_id: accountId,
    event_type: 'TRADE_BUY',
    occurred_on: '20261204',
    ts_code: '510300.SH',
    quantity: 100,
    price_milli: 4000,
    fee_cents: 10,
    tax_cents: 0,
  });
  const blockedAgain = evaluateAccountStatus(db, snapshot, accountId, '20261202', {
    allowEventsThrough: '20261203',
  });
  assert.equal(blockedAgain.ok, false);
  assert.equal(blockedAgain.future_events, true);
  assert.ok(blockedAgain.reasons.some(r => r.code === 'account_reconstruction_unavailable'));
});

test('P0-2: evaluateAccountStatus allowPendingSettlementThrough turns T+1 settling proceeds into warning while default still blocks', t => {
  const { db, snapshot, accountId } = seedVerifiedAccount(t, {
    asOf: '2026-12-01',
    cashCents: 200_000,
    wealthCents: 0,
  });

  // Sell T+1 equity ETF 510300.SH on 20261202 -> settles on 20261203.
  const sell = recordEvent(db, {
    event_id: 'sell-t1-etf',
    account_id: accountId,
    event_type: 'TRADE_SELL',
    occurred_on: '20261202',
    settled_on: '20261203',
    ts_code: '510300.SH',
    quantity: 500,
    price_milli: 4000,
    fee_cents: 50,
    tax_cents: 0,
  });
  assert.equal(sell.status, 'RECORDED');
  assert.equal(sell.settled_on, '20261203');

  setAccountCompleteness(db, accountId, {
    as_of: '20261202',
    reported_events_through: '20261202',
    unreported_trade_risk: false,
    last_user_reconciled_at: '2026-12-02T08:00:00Z',
  }, { confirm: true, recordedBy: 'tester' });

  // Default (no option): blocks with account_settlement_pending (V3 backward compatibility).
  const strict = evaluateAccountStatus(db, snapshot, accountId, '20261202');
  assert.equal(strict.ok, false);
  assert.ok(strict.pending_settlement_cents > 0);
  assert.ok(strict.reasons.some(r => r.code === 'account_settlement_pending'));

  // With allowPendingSettlementThrough = 20261203 (T+1): ok stays true and emits warning.
  const allowed = evaluateAccountStatus(db, snapshot, accountId, '20261202', {
    allowPendingSettlementThrough: '20261203',
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.pending_settlement_cents, 199_950);
  assert.ok(!allowed.reasons.some(r => r.code === 'account_settlement_pending'));
  assert.ok(
    allowed.warnings.some(w => w.code === 'pending_settlement_settles_by_next_open'),
    'expected informational warning pending_settlement_settles_by_next_open',
  );

  // If a pending item settles AFTER the cutoff (20261204 > 20261203), it MUST still block.
  recordEvent(db, {
    event_id: 'sell-t2-etf',
    account_id: accountId,
    event_type: 'TRADE_SELL',
    occurred_on: '20261202',
    settled_on: '20261204',
    ts_code: '510300.SH',
    quantity: 100,
    price_milli: 4000,
    fee_cents: 10,
    tax_cents: 0,
  });
  setAccountCompleteness(db, accountId, {
    as_of: '20261202',
    reported_events_through: '20261202',
    unreported_trade_risk: false,
    last_user_reconciled_at: '2026-12-02T08:05:00Z',
  }, { confirm: true, recordedBy: 'tester' });

  const blockedT2 = evaluateAccountStatus(db, snapshot, accountId, '20261202', {
    allowPendingSettlementThrough: '20261203',
  });
  assert.equal(blockedT2.ok, false);
  assert.ok(blockedT2.reasons.some(r => r.code === 'account_settlement_pending'));
});

test('P2-1: portfolio-confirm-no-trades refreshes cached s5-<asOf>.json so account_state_hash stays fresh', t => {
  const dir = mkdtempSync(join(tmpdir(), 's5-confirm-no-trades-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const marketPath = join(dir, 'ashare.sqlite');
  const portfolioPath = join(dir, 'portfolio.sqlite');
  const admissionDir = join(dir, 'admission');
  mkdirSync(admissionDir, { recursive: true, mode: 0o700 });
  chmodSync(admissionDir, 0o700);
  const admissionPath = join(admissionDir, 'strategy-admission.sqlite');

  const market = openAshareDb(marketPath);
  t.after(() => market.close());

  const days = weekdays('20260701', 90);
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
  upsertRows(market, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

  let asOf = null;
  for (let i = 66; i < days.length - 2; i++) {
    if (lastTradingDayOfMonth(market, days[i])?.last) {
      asOf = days[i];
      break;
    }
  }
  assert.ok(asOf);
  const asOfIdx = days.indexOf(asOf);
  const prevDay = days[asOfIdx - 1];

  const allCodes = [...S5_DOM_HRP_RISK_CODES, ...S5_DOM_HRP_DEFENSIVE_CODES];
  const barRows = [];
  const adjRows = [];
  const navRows = [];
  const idxRows = [];
  for (let idx = 0; idx < allCodes.length; idx++) {
    const code = allCodes[idx];
    let px = code === '511010.SH' || code === '511880.SH' ? 100.0 : 1.0 + idx * 0.1;
    for (let tIdx = 0; tIdx <= asOfIdx; tIdx++) {
      const d = days[tIdx];
      const ret = code === '511010.SH' || code === '511880.SH'
        ? 0.0001
        : Math.sin((tIdx + 1) * (idx + 2) * 0.23) * 0.01 + 0.0002;
      px = Number((px * (1 + ret)).toFixed(4));
      barRows.push({
        ts_code: code, trade_date: d, open: px,
        high: Number((px * 1.01).toFixed(4)), low: Number((px * 0.99).toFixed(4)),
        close: px, pre_close: px, change: 0, pct_chg: Number((ret * 100).toFixed(4)),
        vol: 50000, amount: 20000,
      });
      adjRows.push({ ts_code: code, trade_date: d, adj_factor: 1.0 });
      navRows.push({ ts_code: code, ann_date: d, nav_date: d, unit_nav: px, accum_nav: px, adj_nav: px });
    }
  }
  for (let tIdx = 0; tIdx <= asOfIdx; tIdx++) {
    const d = days[tIdx];
    idxRows.push({ ts_code: '000300.SH', trade_date: d, open: 3900, high: 3920, low: 3880, close: 3900, pre_close: 3900, pct_chg: 0, vol: 100000, amount: 50000000 });
    idxRows.push({ ts_code: '000905.SH', trade_date: d, open: 5900, high: 5920, low: 5880, close: 5900, pre_close: 5900, pct_chg: 0, vol: 100000, amount: 40000000 });
    idxRows.push({ ts_code: '399006.SZ', trade_date: d, open: 2200, high: 2220, low: 2180, close: 2200, pre_close: 2200, pct_chg: 0, vol: 100000, amount: 30000000 });
  }
  upsertRows(market, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'], barRows);
  upsertRows(market, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], adjRows);
  upsertRows(market, 'fund_nav', ['ts_code', 'ann_date', 'nav_date', 'unit_nav', 'accum_nav', 'adj_nav'], navRows);
  upsertRows(market, 'index_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'], idxRows);

  const db = openPortfolioDb(portfolioPath, { writable: true, marketPath });
  t.after(() => db.close());
  const baselineDate = days[10];
  const baselineDash = `${baselineDate.slice(0, 4)}-${baselineDate.slice(4, 6)}-${baselineDate.slice(6, 8)}`;
  importSnapshot(db, makeSnapshot({
    snapshotId: 's5-confirm-snap',
    asOf: baselineDash,
    cashCents: 9_600_000,
    wealthCents: 0,
  }), { confirmCurrent: true, confirmedBy: 'tester' });
  initBaseline(db, 'real-main', { asOf: baselineDate, snapshotId: 's5-confirm-snap', cashCents: 9_600_000 });
  confirmRealAccount(db, 'real-main', { confirm: true, note: 'verify' });

  // Initially declare completeness only through prevDay, then cache s5-<asOf>.json.
  setAccountCompleteness(db, 'real-main', {
    as_of: prevDay,
    reported_events_through: prevDay,
    unreported_trade_risk: false,
    last_user_reconciled_at: '2026-09-01T00:00:00Z',
  }, { confirm: true, recordedBy: 'tester' });

  const s5BriefPath = join(dir, 'daily-briefs', `s5-${asOf}.json`);
  const staleReport = buildS5DomHrpReport({
    portfolioDb: db,
    ashareDb: market,
    accountId: 'real-main',
    asOf,
    admissionDbPath: admissionPath,
  });
  writeAtomicPrivateFile(s5BriefPath, `${JSON.stringify(staleReport, null, 2)}\n`);
  assert.equal(existsSync(s5BriefPath), true);
  assert.equal(staleReport.account.reported_events_through, prevDay);

  // Run portfolio-confirm-no-trades -> must refresh s5-<asOf>.json with updated reported_events_through.
  const confirmed = runCli([
    'portfolio-confirm-no-trades',
    '--account', 'real-main',
    '--date', asOf,
    '--recorded-by', 'operator',
    '--confirm',
    '--db', portfolioPath,
    '--market-db', marketPath,
    '--admission-db', admissionPath,
  ], { ASHARE_S5_ADMISSION_DB: admissionPath });

  assert.equal(confirmed.completeness.reported_events_through, asOf);
  assert.equal(confirmed.s5_brief_refresh.refreshed, true);
  assert.equal(confirmed.s5_brief_refresh.date, asOf);
  assert.equal(confirmed.s5_brief_refresh.error, null);

  const refreshed = JSON.parse(readFileSync(s5BriefPath, 'utf8'));
  assert.equal(refreshed.schema, 's5-dom-hrp-report/1.0');
  assert.equal(refreshed.account.reported_events_through, asOf);
  assert.ok(typeof staleReport.account.account_state_hash === 'string' && staleReport.account.account_state_hash.length > 0);
  assert.ok(typeof refreshed.account.account_state_hash === 'string' && refreshed.account.account_state_hash.length > 0);
  assert.notEqual(
    refreshed.account.account_state_hash,
    staleReport.account.account_state_hash,
    'refreshed s5 brief must carry updated account_state_hash after completeness confirmation',
  );
});

test('P1-4: same-day WEALTH_SUBSCRIBE consumes unsettled ETF sell proceeds and REVERSE restores cash/settlements cleanly', t => {
  const baselineWealth = 500_000;
  const { db, accountId } = seedVerifiedAccount(t, {
    asOf: '2026-12-01',
    cashCents: 0,
    wealthCents: baselineWealth,
    positions: [
      {
        ts_code: '510300.SH',
        name: '沪深300ETF',
        quantity: 10_000,
        ref_price_milli: 4000,
        ref_cost_milli: 4000,
        market_value_cents: 4_000_000,
      },
    ],
  });

  // Sell ¥20,000 (2_000_000 cents) of T+1 ETF on day T = 20261202 (settles T+1 = 20261203).
  const sell = recordEvent(db, {
    event_id: 'sell-etf-t',
    account_id: accountId,
    event_type: 'TRADE_SELL',
    occurred_on: '20261202',
    settled_on: '20261203',
    ts_code: '510300.SH',
    quantity: 5000,
    price_milli: 4000,
    fee_cents: 0,
    tax_cents: 0,
  });
  assert.equal(sell.status, 'RECORDED');

  // Same-day WEALTH_SUBSCRIBE of ¥20,000 (-2_000_000 cents) using unsettled ETF sell proceeds.
  const sub = recordEvent(db, {
    event_id: 'wealth-sub-same-day',
    account_id: accountId,
    event_type: 'WEALTH_SUBSCRIBE',
    occurred_on: '20261202',
    cash_delta_cents: -2_000_000,
    note: 'subscribe Tiantianbao with same-day ETF sell proceeds',
  });
  assert.equal(sub.status, 'RECORDED');

  const onDayT = replayAccount(db, accountId, { asOf: '20261202' });
  assert.equal(onDayT.cash.settled_cents, 0);
  assert.equal(onDayT.cash.withdrawable_cents, 0);
  assert.equal(onDayT.cash.unsettled_cents, 0);
  assert.equal(onDayT.cash.balance_cents, 0);
  assert.equal(onDayT.pending_settlement.length, 0);
  assert.equal(onDayT.cash.wealth_cents, baselineWealth + 2_000_000);
  assert.equal(validateLedger(db, accountId).ok, true);

  // Same-day REVERSE restores both wealth_cents and unsettled_cents (pending T+1 settlement).
  const revSameDay = recordEvent(db, {
    event_id: 'rev-wealth-sub-same-day',
    account_id: accountId,
    event_type: 'REVERSE',
    occurred_on: '20261202',
    reverses_event_id: 'wealth-sub-same-day',
  });
  assert.equal(revSameDay.status, 'RECORDED');

  const afterSameDayRev = replayAccount(db, accountId, { asOf: '20261202' });
  assert.equal(afterSameDayRev.cash.wealth_cents, baselineWealth);
  assert.equal(afterSameDayRev.cash.settled_cents, 0);
  assert.equal(afterSameDayRev.cash.withdrawable_cents, 0);
  assert.equal(afterSameDayRev.cash.unsettled_cents, 2_000_000);
  assert.equal(afterSameDayRev.pending_settlement.length, 1);
  assert.equal(afterSameDayRev.pending_settlement[0].settles_on, '20261203');
  assert.equal(afterSameDayRev.pending_settlement[0].cents, 2_000_000);
  assert.equal(validateLedger(db, accountId).ok, true);

  // On T+1 (20261203), restored unsettled proceeds settle cleanly into settled_cents.
  const onDayTPlus1 = replayAccount(db, accountId, { asOf: '20261203' });
  assert.equal(onDayTPlus1.cash.wealth_cents, baselineWealth);
  assert.equal(onDayTPlus1.cash.settled_cents, 2_000_000);
  assert.equal(onDayTPlus1.cash.unsettled_cents, 0);
  assert.equal(onDayTPlus1.pending_settlement.length, 0);

  // Also verify reversing a same-day WEALTH_SUBSCRIBE on T+1 (after settlement date) restores settled_cents.
  const { db: db2, accountId: acc2 } = seedVerifiedAccount(t, {
    asOf: '2026-12-01',
    cashCents: 0,
    wealthCents: baselineWealth,
    positions: [
      {
        ts_code: '510300.SH',
        name: '沪深300ETF',
        quantity: 10_000,
        ref_price_milli: 4000,
        ref_cost_milli: 4000,
        market_value_cents: 4_000_000,
      },
    ],
  });
  recordEvent(db2, {
    event_id: 'sell-etf-t2',
    account_id: acc2,
    event_type: 'TRADE_SELL',
    occurred_on: '20261202',
    settled_on: '20261203',
    ts_code: '510300.SH',
    quantity: 5000,
    price_milli: 4000,
    fee_cents: 0,
    tax_cents: 0,
  });
  recordEvent(db2, {
    event_id: 'wealth-sub-t2',
    account_id: acc2,
    event_type: 'WEALTH_SUBSCRIBE',
    occurred_on: '20261202',
    cash_delta_cents: -2_000_000,
  });
  recordEvent(db2, {
    event_id: 'rev-wealth-sub-tplus1',
    account_id: acc2,
    event_type: 'REVERSE',
    occurred_on: '20261203',
    reverses_event_id: 'wealth-sub-t2',
  });
  const afterNextDayRev = replayAccount(db2, acc2, { asOf: '20261203' });
  assert.equal(afterNextDayRev.cash.wealth_cents, baselineWealth);
  assert.equal(afterNextDayRev.cash.settled_cents, 2_000_000);
  assert.equal(afterNextDayRev.cash.unsettled_cents, 0);
  assert.equal(afterNextDayRev.pending_settlement.length, 0);
  assert.equal(validateLedger(db2, acc2).ok, true);
});

test('P2-1: parseTradeCsv parses WEALTH_REDEEM / WEALTH_SUBSCRIBE and Chinese aliases with exact signs', t => {
  const csv = [
    '流水号,成交日期,业务名称,资金发生额',
    'w-1,2026-12-02,WEALTH_REDEEM,1000.00',
    'w-2,2026-12-02,WEALTH_SUBSCRIBE,500.50',
    'w-3,2026-12-02,天天宝赎回,-2000.00',
    'w-4,2026-12-02,天天宝申购,1500.25',
    'w-5,2026-12-02,理财赎回,300.00',
    'w-6,2026-12-02,理财申购,-200.00',
    'w-7,2026-12-02,货基赎回,100.00',
    'w-8,2026-12-02,货基申购,50.00',
  ].join('\n');

  const { events } = parseTradeCsv(csv, { accountId: 'real-main', brokerId: 'eastmoney' });
  assert.equal(events.length, 8);
  assert.deepEqual(
    events.map(e => ({ type: e.event_type, cash_delta_cents: e.cash_delta_cents })),
    [
      { type: 'WEALTH_REDEEM', cash_delta_cents: 100_000 },
      { type: 'WEALTH_SUBSCRIBE', cash_delta_cents: -50_050 },
      { type: 'WEALTH_REDEEM', cash_delta_cents: 200_000 },
      { type: 'WEALTH_SUBSCRIBE', cash_delta_cents: -150_025 },
      { type: 'WEALTH_REDEEM', cash_delta_cents: 30_000 },
      { type: 'WEALTH_SUBSCRIBE', cash_delta_cents: -20_000 },
      { type: 'WEALTH_REDEEM', cash_delta_cents: 10_000 },
      { type: 'WEALTH_SUBSCRIBE', cash_delta_cents: -5_000 },
    ],
  );

  // Verify parsed CSV wealth events import cleanly into the ledger and conserve cash + wealth.
  const { db, accountId } = seedVerifiedAccount(t, {
    asOf: '2026-12-01',
    cashCents: 100_000,
    wealthCents: 500_000,
  });
  const imported = importEvents(db, accountId, events);
  assert.equal(imported.aborted, false);
  assert.equal(imported.counts.recorded, 8);
  const replayed = replayAccount(db, accountId, { asOf: '20261202' });
  // Net cash delta = (+1000 - 500.50 + 2000 - 1500.25 + 300 - 200 + 100 - 50) = +1149.25 = +114_925 cents.
  assert.equal(replayed.cash.settled_cents, 100_000 + 114_925);
  assert.equal(replayed.cash.wealth_cents, 500_000 - 114_925);
  assert.equal(replayed.cash.balance_cents + replayed.cash.wealth_cents, 600_000);
  assert.equal(validateLedger(db, accountId).ok, true);
});

test('P2-3a: ashare_portfolio_summary reports wealth_basis ledger_replay once wealth ledger events exist', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T12:00:00Z') });
  const { dir, dbPath, marketPath, db, accountId } = seedVerifiedAccount(t, {
    asOf: '2026-12-01',
    cashCents: 200_000,
    wealthCents: 500_000,
  });
  const market = openAshareDb(marketPath);
  try {
    upsertRows(market, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], [
      { cal_date: '20261201', is_open: 1, pretrade_date: null },
      { cal_date: '20261202', is_open: 1, pretrade_date: '20261201' },
      { cal_date: '20261203', is_open: 1, pretrade_date: '20261202' },
    ]);
  } finally {
    market.close();
  }

  const env = {
    ASHARE_PORTFOLIO_ENABLED: '1',
    ASHARE_DATA_DIR: dir,
    ASHARE_DB_PATH: marketPath,
    ASHARE_PORTFOLIO_DB_PATH: dbPath,
  };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    closeAshareDb();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  // Before any WEALTH_REDEEM/WEALTH_SUBSCRIBE event, wealth_basis stays stored_snapshot.
  const before = JSON.parse((await runPortfolioTool('ashare_portfolio_summary', {
    account_id: accountId,
    as_of_trade_date: '20261202',
  })).content[0].text);
  assert.equal(before.status, 'OK');
  assert.equal(before.account_state_basis, 'ledger_reconstruction');
  assert.equal(before.wealth_basis, 'stored_snapshot');
  assert.equal(before.summary.totals.wealth_cents, 500_000);

  // After recording WEALTH_REDEEM on 20261202, wealth_basis switches to ledger_replay.
  recordEvent(db, {
    event_id: 'summary-wealth-redeem',
    account_id: accountId,
    event_type: 'WEALTH_REDEEM',
    occurred_on: '20261202',
    cash_delta_cents: 100_000,
  });
  const after = JSON.parse((await runPortfolioTool('ashare_portfolio_summary', {
    account_id: accountId,
    as_of_trade_date: '20261202',
  })).content[0].text);
  assert.equal(after.status, 'OK');
  assert.equal(after.account_state_basis, 'ledger_reconstruction');
  assert.equal(after.wealth_basis, 'ledger_replay');
  assert.equal(after.summary.totals.wealth_cents, 400_000);
});

test('P2-3b: portfolio-confirm-no-trades skips legacy V3 refresh when s5 primary has no V3 brief', t => {
  const dir = mkdtempSync(join(tmpdir(), 's5-confirm-skip-v3-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const marketPath = join(dir, 'ashare.sqlite');
  const portfolioPath = join(dir, 'portfolio.sqlite');
  const admissionDir = join(dir, 'admission');
  mkdirSync(admissionDir, { recursive: true, mode: 0o700 });
  chmodSync(admissionDir, 0o700);
  const admissionPath = join(admissionDir, 'strategy-admission.sqlite');

  const market = openAshareDb(marketPath);
  t.after(() => market.close());

  const days = weekdays('20260701', 90);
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
  upsertRows(market, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], calRows);

  let asOf = null;
  for (let i = 66; i < days.length - 2; i++) {
    if (lastTradingDayOfMonth(market, days[i])?.last) {
      asOf = days[i];
      break;
    }
  }
  assert.ok(asOf);
  const asOfIdx = days.indexOf(asOf);

  const allCodes = [...S5_DOM_HRP_RISK_CODES, ...S5_DOM_HRP_DEFENSIVE_CODES];
  const barRows = [];
  const adjRows = [];
  const navRows = [];
  const idxRows = [];
  for (let idx = 0; idx < allCodes.length; idx++) {
    const code = allCodes[idx];
    let px = code === '511010.SH' || code === '511880.SH' ? 100.0 : 1.0 + idx * 0.1;
    for (let tIdx = 0; tIdx <= asOfIdx; tIdx++) {
      const d = days[tIdx];
      const ret = code === '511010.SH' || code === '511880.SH'
        ? 0.0001
        : Math.sin((tIdx + 1) * (idx + 2) * 0.23) * 0.01 + 0.0002;
      px = Number((px * (1 + ret)).toFixed(4));
      barRows.push({
        ts_code: code, trade_date: d, open: px,
        high: Number((px * 1.01).toFixed(4)), low: Number((px * 0.99).toFixed(4)),
        close: px, pre_close: px, change: 0, pct_chg: Number((ret * 100).toFixed(4)),
        vol: 50000, amount: 20000,
      });
      adjRows.push({ ts_code: code, trade_date: d, adj_factor: 1.0 });
      navRows.push({ ts_code: code, ann_date: d, nav_date: d, unit_nav: px, accum_nav: px, adj_nav: px });
    }
  }
  for (let tIdx = 0; tIdx <= asOfIdx; tIdx++) {
    const d = days[tIdx];
    idxRows.push({ ts_code: '000300.SH', trade_date: d, open: 3900, high: 3920, low: 3880, close: 3900, pre_close: 3900, pct_chg: 0, vol: 100000, amount: 50000000 });
    idxRows.push({ ts_code: '000905.SH', trade_date: d, open: 5900, high: 5920, low: 5880, close: 5900, pre_close: 5900, pct_chg: 0, vol: 100000, amount: 40000000 });
    idxRows.push({ ts_code: '399006.SZ', trade_date: d, open: 2200, high: 2220, low: 2180, close: 2200, pre_close: 2200, pct_chg: 0, vol: 100000, amount: 30000000 });
  }
  upsertRows(market, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'], barRows);
  upsertRows(market, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], adjRows);
  upsertRows(market, 'fund_nav', ['ts_code', 'ann_date', 'nav_date', 'unit_nav', 'accum_nav', 'adj_nav'], navRows);
  upsertRows(market, 'index_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'], idxRows);

  const db = openPortfolioDb(portfolioPath, { writable: true, marketPath });
  t.after(() => db.close());
  const baselineDate = days[10];
  const baselineDash = `${baselineDate.slice(0, 4)}-${baselineDate.slice(4, 6)}-${baselineDate.slice(6, 8)}`;
  importSnapshot(db, makeSnapshot({
    snapshotId: 's5-skip-v3-snap',
    asOf: baselineDash,
    cashCents: 9_600_000,
    wealthCents: 0,
  }), { confirmCurrent: true, confirmedBy: 'tester' });
  initBaseline(db, 'real-main', { asOf: baselineDate, snapshotId: 's5-skip-v3-snap', cashCents: 9_600_000 });
  confirmRealAccount(db, 'real-main', { confirm: true, note: 'verify' });

  const legacyBriefPath = join(dir, 'daily-briefs', `${asOf}.json`);
  const s5BriefPath = join(dir, 'daily-briefs', `s5-${asOf}.json`);
  assert.equal(existsSync(legacyBriefPath), false);

  const confirmed = runCli([
    'portfolio-confirm-no-trades',
    '--account', 'real-main',
    '--date', asOf,
    '--recorded-by', 'operator',
    '--confirm',
    '--db', portfolioPath,
    '--market-db', marketPath,
    '--admission-db', admissionPath,
  ], {
    ASHARE_PRIMARY_STRATEGY: 's5',
    ASHARE_S5_ADMISSION_DB: admissionPath,
  });

  assert.equal(confirmed.daily_brief_refresh.refreshed, false);
  assert.equal(confirmed.daily_brief_refresh.skipped, true);
  assert.equal(confirmed.daily_brief_refresh.reason, 's5_primary_no_v3_brief');
  assert.equal(confirmed.daily_brief_refresh.error, null);
  assert.equal(existsSync(legacyBriefPath), false, 'legacy V3 brief must not be generated when skipped');
  assert.equal(confirmed.s5_brief_refresh.refreshed, true);
  assert.equal(confirmed.s5_brief_refresh.date, asOf);
  assert.equal(confirmed.s5_brief_refresh.error, null);
  assert.equal(existsSync(s5BriefPath), true);
});
