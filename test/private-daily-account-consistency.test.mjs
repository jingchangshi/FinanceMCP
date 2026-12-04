import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { closeAshareDb, openAshareDb } from '../build/ashare/db.js';
import { importDemoSnapshot, importSnapshot, reconcile } from '../build/portfolio/account.js';
import { DAILY_BRIEF_SCHEMA, dailyBriefPath, writeDailyBrief } from '../build/portfolio/dailyBrief.js';
import { openPortfolioDb } from '../build/portfolio/db.js';
import { importEvents, initBaseline, recordEvent, setAccountCompleteness } from '../build/portfolio/ledger.js';
import { runPortfolioResearchTool } from '../build/portfolio/researchTools.js';
import { runPortfolioTool } from '../build/portfolio/tools.js';
import { parseTradeCsv } from '../build/portfolio/tradeImport.js';

const BASELINE = '20261016';
const DATE = '20261019';
const ACCOUNT = 'fixture-account';
const summary = async args => unpack(await runPortfolioTool('ashare_portfolio_summary', args));
const brief = args => unpack(runPortfolioResearchTool('ashare_portfolio_daily_brief', args));
const unpack = result => JSON.parse(result.content[0].text);

function fixture(t, { calendar = true, otherAccount = false } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-19T12:20:00Z') });
  const dir = mkdtempSync(join(tmpdir(), 'private-daily-account-'));
  const marketPath = join(dir, 'market.sqlite');
  const portfolioPath = join(dir, 'portfolio.sqlite');
  const env = { ASHARE_PORTFOLIO_ENABLED: '1', ASHARE_DATA_DIR: dir, ASHARE_DB_PATH: marketPath,
    ASHARE_PORTFOLIO_DB_PATH: portfolioPath, ASHARE_DAILY_BRIEF_DIR: join(dir, 'briefs') };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    closeAshareDb();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  if (calendar) {
    const market = openAshareDb(marketPath);
    try {
      const day = market.prepare('INSERT INTO trade_cal(cal_date,is_open) VALUES (?,1)');
      day.run(BASELINE);
      day.run(DATE);
    } finally { market.close(); }
  }
  const portfolio = openPortfolioDb(portfolioPath, { marketPath });
  try {
    importDemoSnapshot(portfolio);
    const snapshot = {
      snapshot_id: 'fixture-baseline', as_of: '2026-10-16', source: 'fixture', note: 'synthetic',
      warnings: [], is_current: true, positions: [],
      totals: { total_assets_cents: 100005, securities_mv_cents: 0, cash_cents: 100000, wealth_cents: 5, unrealized_pnl_cents: 0 },
    };
    importSnapshot(portfolio, snapshot, { confirmCurrent: true });
    initBaseline(portfolio, ACCOUNT, { snapshotId: snapshot.snapshot_id, asOf: BASELINE });
    if (otherAccount) {
      importSnapshot(portfolio, { ...snapshot, snapshot_id: 'other-baseline', is_current: false });
      initBaseline(portfolio, 'other-account', { snapshotId: 'other-baseline', asOf: BASELINE });
    }
    const csv = '流水号,成交日期,业务名称,证券代码,成交数量,成交价格,成交金额,佣金,印花税,资金发生额\n'
      + 'fill-1,2026-10-19,买入,159999,100,1.250,125.00,0.01,0,-125.01\n';
    const { events } = parseTradeCsv(csv, { accountId: ACCOUNT, brokerId: 'fixture' });
    importEvents(portfolio, ACCOUNT, events);
  } finally { portfolio.close(); }
  writeDailyBrief(dailyBriefPath(DATE), {
    schema: DAILY_BRIEF_SCHEMA, as_of_trade_date: DATE, account_id: ACCOUNT, account_id_source: 'explicit',
    holdings: [{ ts_code: '159999.SZ', quantity: 100 }],
  });
  return { portfolioPath, marketPath };
}

test('default and explicitly dated private summary agree with the brief quantities, without claiming close prices', async t => {
  fixture(t);
  const report = brief({});
  assert.equal(report.brief_source, 'cached');
  assert.equal(report.account_id_source, 'default');
  assert.equal(report.as_of_trade_date, DATE);
  for (const args of [{}, { account_id: report.account_id, as_of_trade_date: report.as_of_trade_date }]) {
    const answer = await summary({ ...args, include_checks: true });
    assert.equal(answer.status, 'OK');
    assert.equal(answer.account_id, ACCOUNT);
    assert.equal(answer.as_of_trade_date, DATE);
    assert.equal(answer.baseline_as_of_trade_date, BASELINE);
    assert.equal(answer.baseline_is_current, true);
    assert.equal(answer.account_state_basis, 'ledger_reconstruction');
    assert.equal(answer.reconstruction.as_of, DATE);
    assert.equal(answer.reconstruction.events_applied, 1);
    assert.equal(answer.cash_basis, 'ledger_balance');
    assert.equal(answer.wealth_basis, 'stored_snapshot');
    assert.equal(answer.valuation_basis, 'baseline_reference_prices_or_cost');
    assert.equal(answer.summary.as_of, '2026-10-19');
    assert.equal(answer.summary.is_current, false);
    assert.equal(answer.summary.totals.cash_cents, 87499);
    assert.equal(answer.summary.totals.wealth_cents, 5);
    assert.deepEqual(answer.summary.positions.map(({ ts_code, quantity }) => ({ ts_code, quantity })), report.holdings);
    assert.equal(answer.summary.equity_theme_exposure.weight_of_securities, null);
    assert.doesNotMatch(answer.summary.disclaimer, /演示/);
    assert.equal(answer.reconciliation.ok, true);
  }
  const baseline = await summary({ snapshot_id: 'fixture-baseline' });
  assert.equal(baseline.as_of_trade_date, BASELINE);
  assert.equal(baseline.account_state_basis, 'stored_snapshot');
  assert.equal(baseline.summary.is_current, true);
  assert.equal(baseline.summary.positions.length, 0);
  const demo = await summary({ account_id: 'demo' });
  assert.equal(demo.summary.is_current, false);
  assert.match(demo.summary.disclaimer, /演示/);
});

test('brief refuses a cache file owned by another configured account or with no account identity', t => {
  fixture(t, { otherAccount: true });
  const foreign = brief({ account_id: 'other-account' });
  assert.equal(foreign.account_id, 'other-account');
  assert.equal(foreign.brief_source, 'not_ready');
  assert.equal(foreign.reason, 'daily_brief_account_mismatch');
  assert.equal(foreign.actionable, false);
  assert.equal(foreign.holdings, undefined);
  writeDailyBrief(dailyBriefPath(DATE), { schema: DAILY_BRIEF_SCHEMA, as_of_trade_date: DATE });
  assert.equal(brief({ account_id: ACCOUNT }).reason, 'daily_brief_account_mismatch');
});

test('private brief requires regeneration of a signed v3.4.1 cache without peak provenance', t => {
  fixture(t);
  const cached = {
    schema: DAILY_BRIEF_SCHEMA, as_of_trade_date: DATE, account_id: ACCOUNT, status: 'ACTIONABLE', actionable: true,
    execution_plan: { count: 1, actions: [{ legs: [{ side: 'BUY', executable: true }] }] },
    v3_cockpit: { policy_release: { version: 'v3.4.1' }, router: { hwm_nav_cents: 200000 } },
  };
  for (const risk_anchor_status of [undefined, 'UNVERIFIED']) {
    cached.v3_cockpit.router.risk_anchor_status = risk_anchor_status;
    writeDailyBrief(dailyBriefPath(DATE), cached);
    const result = brief({});
    assert.equal(result.brief_source, 'not_ready');
    assert.equal(result.reason, 'daily_brief_risk_evidence_refresh_required');
    assert.equal(result.actionable, false);
    assert.equal(result.v3_cockpit, undefined);
    assert.equal(result.execution_plan, undefined);
    assert.equal(result.execution_readiness.can_present_as_executable, false);
  }
});

test('before close, both tools default to the previous closed session and refuse explicitly requested unclosed data', async t => {
  fixture(t);
  t.mock.timers.setTime(new Date('2026-10-19T06:59:00Z').getTime());
  assert.equal((await summary({})).as_of_trade_date, BASELINE);
  assert.equal(brief({}).as_of_trade_date, BASELINE);
  const unclosed = await summary({ as_of_trade_date: DATE });
  assert.equal(unclosed.reason, 'session_not_closed');
  assert.equal(unclosed.summary, null);
  assert.equal(brief({ as_of_trade_date: DATE }).brief_source, 'not_ready');
});

test('summary distinguishes recorded positions from dated event coverage and calculates reference risk exposure', async t => {
  const { portfolioPath, marketPath } = fixture(t);
  const undeclared = await summary({ as_of_trade_date: DATE });
  assert.equal(undeclared.event_completeness.coverage, 'NOT_DECLARED');
  assert.equal(undeclared.strategy_risk_exposure.basis, 'reference_values_v3_risk_bucket');
  assert.equal(undeclared.strategy_risk_exposure.market_value_cents, undeclared.summary.positions[0].market_value_cents);
  assert.equal(undeclared.strategy_risk_exposure.weight_of_total_assets,
    undeclared.summary.positions[0].market_value_cents / undeclared.summary.totals.total_assets_cents);
  assert.deepEqual(undeclared.strategy_risk_exposure.unclassified_theme_codes, ['159999.SZ']);
  const portfolio = openPortfolioDb(portfolioPath, { marketPath });
  try {
    const declare = (asOf, through) => setAccountCompleteness(portfolio, ACCOUNT, {
      as_of: asOf, reported_events_through: through, unreported_trade_risk: false,
    }, { confirm: true, recordedBy: 'fixture' });
    declare(DATE, BASELINE);
    const stale = await summary({ as_of_trade_date: DATE });
    assert.equal(stale.as_of_trade_date, DATE);
    assert.equal(stale.reconstruction.last_event_date, DATE);
    assert.equal(stale.event_completeness.reported_events_through, BASELINE);
    assert.equal(stale.event_completeness.coverage, 'NOT_CONFIRMED_THROUGH_REPLAY_DATE');
    assert.equal(stale.event_completeness.broker_verified, false);
    declare(DATE, DATE);
    assert.equal((await summary({ as_of_trade_date: DATE })).event_completeness.coverage, 'CONFIRMED_THROUGH_REPLAY_DATE');
    assert.equal((await summary({ as_of_trade_date: BASELINE })).event_completeness.coverage, 'DECLARATION_AFTER_REPLAY_DATE');
  } finally { portfolio.close(); }
});

test('ledger cost precision discrepancy stays advisory and is not described as a screenshot mismatch', () => {
  const result = reconcile({
    source: 'ledger_reconstruction',
    positions: [{ quantity: 100, ts_code: '159999.SZ', ref_price_milli: 1000, ref_cost_milli: 1000, market_value_cents: 10000 }],
    totals: { securities_mv_cents: 10000, cash_cents: 0, wealth_cents: 0, total_assets_cents: 10000, unrealized_pnl_cents: -8 },
  });
  assert.equal(result.ok, true);
  assert.equal(result.deltas.unrealized_pnl_recomputed_vs_stated_cents, 8);
  assert.equal(result.checks.at(-1).severity, 'advisory');
  assert.match(result.reasons.join(' '), /账本汇总.*单位成本/);
  assert.doesNotMatch(result.reasons.join(' '), /截图/);
});

test('MCP adds dated execution evidence without editing cached candidates or treating model funds as broker-available', t => {
  const { portfolioPath, marketPath } = fixture(t);
  const p = openPortfolioDb(portfolioPath, { marketPath });
  const leg = { side: 'BUY', ts_code: '159999.SZ', executable: true, quantity: 100, price_milli: 1250, fees_cents: 1 };
  const cached = {
    schema: DAILY_BRIEF_SCHEMA, as_of_trade_date: DATE, account_id: ACCOUNT,
    report_id: 'synthetic-four-actions', account_status: 'REAL_ACCOUNT_VERIFIED',
    generated_at: '2026-10-19T12:20:00Z',
    status: 'ACTIONABLE', actionable: true, data_quality: { summary_status: 'NO_ACTION' },
    holdings: [{ ts_code: '159999', quantity: 100 }],
    execution_plan: { count: 4, actions: [0, 1, 2, 3].map(rank => ({ rank, legs: [leg] })) },
    v3_cockpit: {
      policy_release: { treat_wealth_as_cash_equivalent: true },
      align_summary: { target_equity_cap_bps: 3500, post_action_risk_equity_bps: 1213,
        cash_reservoir: { starting_cash_cents: 87504, sell_proceeds_net_cents: 0, reconciliation_error_cents: 0 } },
    },
  };
  try {
    const declare = (asOf, through, unreportedTradeRisk = false) => setAccountCompleteness(p, ACCOUNT, {
      as_of: asOf, reported_events_through: through, unreported_trade_risk: unreportedTradeRisk,
    }, { confirm: true, recordedBy: 'fixture' });
    const path = dailyBriefPath(DATE);
    writeDailyBrief(path, cached);
    const originalBytes = readFileSync(path);
    declare(DATE, BASELINE);
    const report = brief({});
    assert.equal(report.status, 'ACTIONABLE');
    assert.equal(report.actionable, true);
    assert.deepEqual(report.execution_plan, cached.execution_plan);
    assert.equal(report.session.as_of_trade_date, DATE);
    const check = report.execution_readiness;
    assert.equal(check.state, 'BLOCKED');
    assert.equal(check.can_present_as_executable, false);
    assert.equal(check.account_evidence.cached_holdings_match_replay, true);
    assert.equal(check.account_evidence.replay_as_of_trade_date, DATE);
    assert.equal(check.account_evidence.last_replayed_event_date, DATE);
    assert.equal(check.account_evidence.event_completeness.reported_events_through, BASELINE);
    assert.ok(check.reasons.includes('NOT_CONFIRMED_THROUGH_REPLAY_DATE'));
    assert.ok(check.reasons.includes('PLAN_CASH_EVIDENCE_INCOMPLETE'));
    assert.equal(check.funding.plan_start_cash_comparison, 'MATCH');
    assert.equal(check.strategy_plan.v3_report_status, 'ACTIONABLE');
    assert.equal(check.strategy_plan.research_summary_status, 'NO_ACTION');
    assert.deepEqual(check.strategy_plan.counts, { actions: 4, legs: 4, legacy_executable_legs: 4 });
    assert.equal(check.strategy_plan.effective_risk_budget_bps, 3500);
    assert.equal(check.strategy_plan.all_legs_projected_risk_bps, 1213);
    assert.equal(check.funding.ledger_cash_balance_cents, 87499);
    assert.equal(check.funding.snapshot_wealth_cents, 5);
    assert.equal(check.funding.projected_sell_proceeds_net_cents, 0);
    assert.equal(check.funding.projected_buy_outflow_net_cents, null);
    assert.equal(check.funding.broker_available_cash_cents, null);
    assert.equal(check.funding.confirmed_sell_funds_available_cents, null);
    assert.equal(check.publication, 'DELIVERY_UNKNOWN');
    assert.deepEqual(readFileSync(path), originalBytes);

    // With complete modeled cash and coverage, the only conclusion is broker-unverified.
    const complete = structuredClone(cached);
    Object.assign(complete.v3_cockpit.align_summary.cash_reservoir, {
      buy_outflow_net_cents: 50004, ending_cash_cents: 37500, total_leg_fees_cents: 4,
    });
    writeDailyBrief(path, complete);
    declare(DATE, DATE);
    const current = brief({}).execution_readiness;
    assert.equal(current.state, 'BROKER_UNVERIFIED');
    assert.equal(current.account_evidence.event_completeness.broker_verified, false);
    assert.equal(current.can_present_as_executable, false);

    // A valid business date can be backdated, but the physical write time cannot prove availability for the report.
    t.mock.timers.setTime(new Date('2026-10-20T12:20:00Z').getTime());
    declare(DATE, DATE);
    const late = brief({ as_of_trade_date: DATE }).execution_readiness;
    assert.equal(late.state, 'BROKER_UNVERIFIED');
    assert.equal(late.account_evidence.event_completeness.coverage, 'CONFIRMED_THROUGH_REPLAY_DATE');
    assert.equal(late.account_evidence.declaration_record_timing, 'RECORDED_AFTER_REPORT_OR_TARGET_DATE');
    assert.ok(late.reasons.includes('DECLARATION_RECORDED_LATE'));
    assert.ok(late.reasons.includes('ASSUMED_NO_NEW_TRADES_UNCONFIRMED'));
    assert.equal(late.account_evidence.assumed_no_new_trades, true);
    declare('20261020', DATE);
    const afterReplay = brief({ as_of_trade_date: DATE }).execution_readiness;
    assert.equal(afterReplay.state, 'BROKER_UNVERIFIED');
    assert.ok(afterReplay.reasons.includes('DECLARATION_AFTER_REPLAY_DATE'));
    assert.ok(afterReplay.reasons.includes('ASSUMED_NO_NEW_TRADES_UNCONFIRMED'));
    assert.equal(afterReplay.account_evidence.assumed_no_new_trades, true);
    writeDailyBrief(path, { ...complete, generated_at: '2026-10-20T12:20:01Z' });
    const regenerated = brief({ as_of_trade_date: DATE }).execution_readiness;
    assert.equal(regenerated.state, 'BROKER_UNVERIFIED');
    assert.equal(regenerated.account_evidence.declaration_record_timing, 'RECORDED_AFTER_REPORT_OR_TARGET_DATE');
    assert.equal(regenerated.account_evidence.declaration_available_at_report_generation, true);
    assert.equal(regenerated.account_evidence.event_completeness.retrospectively_declared_through_replay, true);
    assert.equal(regenerated.account_evidence.assumed_no_new_trades, false);
    assert.equal(regenerated.can_present_as_executable, false);
    writeDailyBrief(path, complete);
    t.mock.timers.setTime(new Date('2026-10-19T12:20:00Z').getTime());
    declare(DATE, DATE, true);
    const unreported = brief({ as_of_trade_date: DATE }).execution_readiness;
    assert.equal(unreported.state, 'BLOCKED');
    assert.ok(unreported.reasons.includes('UNREPORTED_TRADE_RISK'));
    declare(DATE, DATE);

    const withdrawal = recordEvent(p, {
      event_id: 'late-cash-fixture', account_id: ACCOUNT, event_type: 'CASH_WITHDRAW',
      occurred_on: DATE, cash_delta_cents: -87498, source: 'broker_statement',
    });
    assert.equal(withdrawal.status, 'RECORDED');
    const drift = brief({}).execution_readiness;
    assert.equal(drift.account_evidence.cached_holdings_match_replay, true);
    assert.equal(drift.funding.plan_start_cash_comparison, 'MISMATCH');
    assert.equal(drift.funding.ledger_cash_balance_cents, 1);
    assert.ok(drift.reasons.includes('PLAN_START_CASH_MISMATCH'));

    writeDailyBrief(path, { ...cached, holdings: [{ ts_code: '159999', quantity: 100 }, { ts_code: '159999.SZ', quantity: 100 }] });
    assert.ok(brief({}).execution_readiness.reasons.includes('HOLDINGS_UNVERIFIABLE'));
    writeDailyBrief(path, { ...cached, holdings: [{ ts_code: '159999.SZ', quantity: 200 }] });
    assert.ok(brief({}).execution_readiness.reasons.includes('HOLDINGS_MISMATCH'));
    writeDailyBrief(path, { ...cached, status: 'NO_ACTION', actionable: false });
    assert.ok(brief({}).execution_readiness.reasons.includes('INCONSISTENT_STRATEGY_PLAN'));
    writeDailyBrief(path, { ...cached, status: 'DATA_INSUFFICIENT', actionable: false, execution_plan: { count: 0, actions: [] } });
    assert.ok(brief({}).execution_readiness.reasons.includes('STRATEGY_DATA_INSUFFICIENT'));
  } finally { p.close(); }
});

test('missing calendar never presents a baseline as the requested trading day', async t => {
  fixture(t, { calendar: false });
  const answer = await summary({});
  assert.equal(answer.status, 'DATA_INSUFFICIENT');
  assert.equal(answer.as_of_trade_date, null);
  assert.equal(answer.baseline_as_of_trade_date, BASELINE);
  assert.equal(answer.account_state_basis, 'stored_snapshot');
  assert.equal((await summary({ as_of_trade_date: DATE })).summary, null);
  assert.equal(brief({ as_of_trade_date: DATE }).brief_source, 'not_ready');
});
