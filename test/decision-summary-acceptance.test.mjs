import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openAshareDb, upsertRows } from '../build/ashare/db.js';
import { importSnapshot, markSnapshotCurrent } from '../build/portfolio/account.js';
import { openPortfolioDb } from '../build/portfolio/db.js';
import { confirmRealAccount, initBaseline, setAccountCompleteness } from '../build/portfolio/ledger.js';
import { seedMarket, weekdays } from './ashare-fixture.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DAYS = weekdays('20260401', 149);
const BASELINE = DAYS.at(-4);
const PREVIOUS = DAYS.at(-3);
const DATE = DAYS.at(-2);
const ACCOUNT = 'synthetic-decision-account';
const SCHEMA = 'ashare-decision-summary/1.0';
const GOLD = '518880.SH'; // Signed core symbol; all prices, positions and names below are synthetic.
const LEGACY = ['512010.SH', '512660.SH', '515700.SH'];
const FUNDS = [
  ['159549.SZ', '合成红利低波ETF', '股票型', 1],
  ['159207.SZ', '合成高股息ETF', '股票型', 1],
  [GOLD, '合成黄金ETF', '商品型', 7.5],
  [LEGACY[0], '合成医药ETF', '股票型', 1],
  [LEGACY[1], '合成军工ETF', '股票型', 1],
  [LEGACY[2], '合成新能源ETF', '股票型', 1],
];
const isoDay = day => `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`;
const declarationTime = `${isoDay(BASELINE)}T13:00:00.000Z`;
const closeTime = day => `${isoDay(day)}T13:00:00.000Z`;

function seedMarketReports(db, dir) {
  for (const day of [BASELINE, PREVIOUS, DATE]) {
    const id = `ASR-${day}-SYNTHETIC-DECISION-ACCEPTANCE`;
    const generatedAt = `${isoDay(day)}T12:00:00.000Z`;
    const rel = join('reports', day, `${id}.json`);
    mkdirSync(join(dir, 'reports', day), { recursive: true });
    writeFileSync(join(dir, rel), JSON.stringify({
      report_id: id, schema: 'ashare-report-1.0.0', as_of_trade_date: day,
      generated_at: generatedAt, status: 'READY', run_mode: 'manual',
      market: {
        regime: 'bull', regime_label: '偏强', tone: 'positive', judgement: ['合成测试行情'],
        indices: [{ ts_code: '000300.SH', name: '沪深300', close: 3200, pct_chg: 0.4,
          ret5: 1.5, ret20: 4.5, amount_yi: 15000, above_ma20: true, above_ma60: true }],
        breadth: { stocks: 60, up: 39, down: 18, flat: 3, limit_up: 1, limit_down: 0,
          up_ratio: 0.65, median_pct_chg: 0.5, amount_yi: 15000, amount_ma20_yi: 12000,
          pct_above_ma20: 70, pct_above_ma60: 65 },
      },
      sectors: { method: 'synthetic', top: [], bottom: [], all: [] },
      disclaimer: '合成测试日报，不是投资建议。',
    }));
    db.prepare('INSERT INTO report (report_id, trade_date, status, generated_at, path, run_mode) VALUES (?,?,?,?,?,?)')
      .run(id, day, 'READY', generatedAt, rel, 'manual');
  }
}

function seedFunds(db) {
  for (const [ts_code, name, fund_type, close] of FUNDS) {
    upsertRows(db, 'fund_basic', ['ts_code', 'name', 'fund_type', 'invest_type', 'benchmark', 'status', 'market'],
      [{ ts_code, name, fund_type, invest_type: '被动指数型', benchmark: name, status: 'L', market: 'E' }]);
    upsertRows(db, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'],
      DAYS.map(trade_date => ({ ts_code, trade_date, open: close, high: close * 1.005,
        low: close * 0.995, close, pre_close: close, pct_chg: 0, vol: 1e6, amount: 1e6 })));
    upsertRows(db, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'],
      DAYS.map(trade_date => ({ ts_code, trade_date, adj_factor: 1 })));
    upsertRows(db, 'fund_share', ['ts_code', 'trade_date', 'fd_share', 'fund_type', 'market'],
      DAYS.map(trade_date => ({ ts_code, trade_date, fd_share: 1e8, fund_type, market: 'E' })));
    upsertRows(db, 'fund_nav', ['ts_code', 'ann_date', 'nav_date', 'unit_nav', 'accum_nav', 'adj_nav'],
      DAYS.map(nav_date => ({ ts_code, ann_date: nav_date, nav_date, unit_nav: close, accum_nav: close, adj_nav: close })));
  }
}

function fixture(t, positionsAndQuantities) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(declarationTime) });
  const dir = mkdtempSync(join(tmpdir(), 'ashare-decision-acceptance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marketPath = join(dir, 'ashare.sqlite');
  const portfolioPath = join(dir, 'portfolio.sqlite');
  const briefs = join(dir, 'daily-briefs');
  // No inherited tokens, policies, databases, dotenv files or real account data.
  const env = {
    HOME: dir, TZ: 'UTC', ASHARE_INVESTOR_ROOT: '/nonexistent-ci-guard',
    ASHARE_DATA_DIR: dir, ASHARE_DB_PATH: marketPath,
    ASHARE_PORTFOLIO_DB_PATH: portfolioPath, ASHARE_DAILY_BRIEF_DIR: briefs,
    ASHARE_RESEARCH_DB_PATH: join(dir, 'research.sqlite'), ASHARE_PORTFOLIO_ENABLED: '1',
  };
  const market = openAshareDb(marketPath);
  try {
    seedMarket(market, DAYS);
    seedFunds(market);
    seedMarketReports(market, dir);
  } finally { market.close(); }
  const db = openPortfolioDb(portfolioPath, { marketPath });
  try {
    const positions = positionsAndQuantities.map(([code, quantity]) => {
      const [ts_code, name, , price] = FUNDS.find(row => row[0] === code);
      const priceMilli = Math.round(price * 1000);
      return { ts_code, name, quantity, ref_price_milli: priceMilli, ref_cost_milli: priceMilli,
        market_value_cents: quantity * priceMilli / 10 };
    });
    const nav = 12_000_000;
    const securities = positions.reduce((sum, row) => sum + row.market_value_cents, 0);
    const snapshotId = 'synthetic-decision-baseline';
    importSnapshot(db, {
      snapshot_id: snapshotId, as_of: BASELINE, source: 'test', note: 'synthetic acceptance fixture',
      is_current: false, warnings: [], positions,
      totals: { securities_mv_cents: securities, cash_cents: nav - securities, wealth_cents: 0,
        total_assets_cents: nav, unrealized_pnl_cents: 0 },
    });
    initBaseline(db, ACCOUNT, { asOf: BASELINE, snapshotId });
    markSnapshotCurrent(db, snapshotId, { confirmedBy: 'test' });
    confirmRealAccount(db, ACCOUNT, { confirm: true, note: 'synthetic acceptance fixture' });
  } finally { db.close(); }

  function declare(day, unreportedTradeRisk = false) {
    t.mock.timers.setTime(new Date(`${isoDay(day)}T12:30:00Z`).getTime());
    const writer = openPortfolioDb(portfolioPath, { marketPath });
    try {
      setAccountCompleteness(writer, ACCOUNT, { as_of: day, reported_events_through: day,
        unreported_trade_risk: unreportedTradeRisk }, { confirm: true, recordedBy: 'test' });
    } finally { writer.close(); }
  }
  const cachePath = day => join(briefs, `${day}.json`);
  function run(day, args, extraEnv = {}) {
    const frozenDate = `import { mock } from 'node:test'; mock.timers.enable({ apis: ['Date'], now: new Date(${JSON.stringify(closeTime(day))}) });`;
    const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(frozenDate)}`, ...args], {
      cwd: dir, env: { ...env, ...extraEnv }, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024, timeout: 60_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  function cli(day, format, ...args) {
    return run(day, [join(ROOT, 'build', 'cli', 'ashareCli.js'), 'portfolio-daily-report',
      '--date', day, '--format', format, ...args]);
  }
  function cache(day) {
    const receipt = JSON.parse(cli(day, 'brief', '--output', cachePath(day)));
    assert.equal(receipt.ok, true);
    assert.equal(receipt.as_of_trade_date, day);
    return JSON.parse(readFileSync(cachePath(day), 'utf8'));
  }
  function privateBrief(day) {
    const expressUrl = pathToFileURL(createRequire(import.meta.url).resolve('express')).href;
    const privateUrl = pathToFileURL(join(ROOT, 'build', 'privateServer.js')).href;
    const program = `
      import assert from 'node:assert/strict';
      import { once } from 'node:events';
      console.log = () => {}; // Do not mix server diagnostics into the MCP response.
      const { default: express } = await import(${JSON.stringify(expressUrl)});
      const { mountPrivateEndpoint } = await import(${JSON.stringify(privateUrl)});
      const app = express();
      app.use(express.json());
      assert.equal(mountPrivateEndpoint(app), true);
      const server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/private/mcp', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.ASHARE_PRIVATE_PORTFOLIO_TOKEN },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
            name: 'ashare_portfolio_daily_brief', arguments: { as_of_trade_date: process.argv[1] },
          } }),
        });
        const text = await response.text();
        assert.equal(response.status, 200, text);
        process.stdout.write(JSON.parse(text).result.content[0].text);
      } finally { server.close(); }
    `;
    const output = run(day, ['--input-type=module', '--eval', program, day],
      { ASHARE_PRIVATE_PORTFOLIO_TOKEN: 'local-synthetic-fixture-token' });
    return JSON.parse(output);
  }
  return { cache, cachePath, cli, declare, dir, marketPath, privateBrief };
}

// Optional capture writes only synthetic app output, not the disposable ledgers.
function capture(name, mcp, markdown) {
  const dir = process.env.ASHARE_DECISION_ACCEPTANCE_OUTPUT_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.mcp.json`), JSON.stringify({ ...mcp, cache_path: `daily-briefs/${DATE}.json` }, null, 2) + '\n');
  writeFileSync(join(dir, `${name}.md`), markdown);
}

function coreSummary({ evidence, ...core }) { return core; }

function assertSurfaces(f) {
  const report = JSON.parse(f.cli(DATE, 'json'));
  const markdown = f.cli(DATE, 'user');
  const cached = f.cache(DATE);
  const bytes = readFileSync(f.cachePath(DATE));
  const mcp = f.privateBrief(DATE);
  assert.equal(mcp.brief_source, 'cached', JSON.stringify(mcp));
  assert.deepEqual(readFileSync(f.cachePath(DATE)), bytes, 'MCP is a read-only cache consumer');
  assert.equal(report.decision_summary?.schema, SCHEMA);
  assert.deepEqual(cached.decision_summary, report.decision_summary);
  assert.deepEqual(coreSummary(mcp.decision_summary), coreSummary(cached.decision_summary));
  assert.deepEqual(mcp.execution_plan, report.execution_plan);
  assert.equal(mcp.execution_readiness.can_present_as_executable, false);
  assert.equal(mcp.execution_readiness.funding.broker_available_cash_cents, null);
  assert.equal(mcp.decision_summary_availability, 'READY');
  assert.equal(mcp.decision_summary.evidence.broker.state, mcp.execution_readiness.state);
  assert.equal(mcp.decision_summary.evidence.broker.can_present_as_executable, false);
  assert.equal(mcp.decision_summary.evidence.account.broker_verified, false);
  assert.deepEqual(mcp.decision_summary.evidence.account.live, mcp.execution_readiness.account_evidence);
  assert.equal(cached.decision_summary.evidence.broker.state, 'NOT_CHECKED');
  assert.equal(mcp.decision_summary.next_trade_date, DAYS.at(-1));
  assert.ok(markdown.includes(report.decision_summary.conclusion_zh));
  return { report, mcp, markdown };
}

test('ordinary CLI → cache → private MCP and Markdown preserve the same decision', t => {
  const f = fixture(t, [['159549.SZ', 9000], ['159207.SZ', 9000], [GOLD, 1600]]);
  f.declare(PREVIOUS);
  const prior = f.cache(PREVIOUS);
  f.declare(DATE);
  const { report, mcp, markdown } = assertSurfaces(f);
  const decision = report.decision_summary;
  assert.equal(decision.status, 'NO_ACTION', JSON.stringify(report.execution_plan));
  assert.equal(report.execution_plan.count, 0);
  assert.equal(mcp.execution_readiness.state, 'NO_LEGS_MARKED_ACTIONABLE');
  assert.equal(decision.comparison.kind, 'SESSION_DECISION_CHANGED');
  assert.deepEqual(decision.comparison.prior, prior.decision_summary.identity);
  assert.deepEqual(decision.comparison.changes, ['account'], 'fresh evidence does not imply a strategy change');
  capture('ordinary', mcp, markdown);

  const again = f.cache(DATE);
  assert.equal(again.decision_summary.identity.decision_revision, decision.identity.decision_revision);
  assert.equal(again.decision_summary.comparison.kind, 'SAME_SESSION_UNCHANGED');
  assert.deepEqual(again.decision_summary.comparison.prior, decision.identity);
  assert.deepEqual(again.decision_summary.comparison.changes, []);

  const suppressed = JSON.parse(f.cli(DATE, 'json', '--max-actions', '0')).decision_summary;
  assert.equal(suppressed.status, 'PLAN_SUPPRESSED');
  assert.equal(suppressed.evidence.plan_generated, false);
  assert.equal(suppressed.projection, null);
  f.declare(PREVIOUS);
  const assumedAdvisory = f.privateBrief(DATE);
  assert.equal(assumedAdvisory.decision_summary.status, 'NO_ACTION', 'live evidence must not rewrite the prior engine stance');
  assert.equal(assumedAdvisory.decision_summary.evidence.broker.state, 'NO_LEGS_MARKED_ACTIONABLE');
  assert.ok(assumedAdvisory.decision_summary.evidence.broker.reasons.includes('NOT_CONFIRMED_THROUGH_REPLAY_DATE'));
  assert.ok(assumedAdvisory.decision_summary.evidence.broker.reasons.includes('ASSUMED_NO_NEW_TRADES_UNCONFIRMED'));
  assert.equal(assumedAdvisory.decision_summary.evidence.account.live.assumed_no_new_trades, true);
  assert.equal(assumedAdvisory.decision_summary.evidence.account.reported_events_through, DATE);
  assert.equal(assumedAdvisory.decision_summary.evidence.account.live.event_completeness.reported_events_through, PREVIOUS);
  const revised = f.cache(DATE).decision_summary;
  assert.equal(revised.comparison.kind, 'SAME_SESSION_REVISION');
  assert.ok(revised.comparison.changes.includes('account'));
  f.declare(DATE, true);
  const explicitBlocked = f.privateBrief(DATE);
  assert.equal(explicitBlocked.decision_summary.status, 'NO_ACTION');
  assert.equal(explicitBlocked.decision_summary.evidence.broker.state, 'BLOCKED');
  assert.ok(explicitBlocked.decision_summary.evidence.broker.reasons.includes('UNREPORTED_TRADE_RISK'));
  f.declare(DATE);

  // A signed-risk-aware legacy cache is still readable, but it cannot supply
  // an invented decision history (or hide valid history in the prior session).
  const { decision_summary: _ignored, ...legacy } = again;
  writeFileSync(f.cachePath(DATE), JSON.stringify(legacy));
  const fallback = f.privateBrief(DATE);
  assert.equal(fallback.brief_source, 'cached');
  assert.equal(fallback.decision_summary, null);
  assert.equal(fallback.decision_summary_availability, 'LEGACY_OR_INVALID_CACHE');
  assert.equal(fallback.execution_readiness.state, 'NO_LEGS_MARKED_ACTIONABLE');
  assert.deepEqual(f.cache(DATE).decision_summary.comparison.prior, prior.decision_summary.identity);
});

test('three planned sells and a new gold buy remain distinct from broker readiness', t => {
  const f = fixture(t, [...LEGACY.map(code => [code, 32000]), ['159549.SZ', 9000], ['159207.SZ', 9000]]);
  f.declare(DATE);
  const { report, mcp, markdown } = assertSurfaces(f);
  const { decision_summary: decision } = report;
  const actions = report.execution_plan.actions;
  const [sell1, sell2, sell3, buy] = actions;
  assert.equal(report.first_section.actions.length, 3);
  assert.equal(report.execution_plan.count, 4);
  assert.deepEqual([sell1, sell2, sell3].map(action => action.legs.map(leg => [leg.side, leg.ts_code, leg.quantity])),
    LEGACY.map(code => [['SELL', code, 18000]]));
  assert.deepEqual(buy.legs.map(leg => [leg.side, leg.ts_code, leg.quantity]), [['BUY', GOLD, 1600]]);
  assert.ok(report.holdings.every(holding => holding.ts_code !== GOLD));
  assert.equal(decision.status, 'CANDIDATES');
  assert.equal(decision.comparison.kind, 'NOT_COMPARABLE');
  const soldIds = [sell1, sell2, sell3].map(action => action.code);
  const allIds = decision.groups.flatMap(group => group.action_ids);
  assert.deepEqual(allIds, actions.map(action => action.code));
  assert.deepEqual(decision.groups.find(group => group.action_ids.includes(soldIds[0]))?.action_ids, soldIds,
    'three distinct sell candidates share one clear-out rationale group');
  for (const id of soldIds) {
    const trigger = decision.rationale.find(r => r.classification === 'RULE_TRIGGER' && r.action_ids.includes(id));
    assert.equal(trigger?.threshold.target_bps, 0, id);
  }
  const goldTrigger = decision.rationale.find(r => r.classification === 'RULE_TRIGGER' && r.observed.instrument === GOLD);
  assert.equal(goldTrigger?.observed.opening_quantity, 0);
  assert.equal(goldTrigger.threshold.drift_band_bps, 400);
  assert.equal(goldTrigger.threshold.min_trade_cny, 5000);
  assert.ok(goldTrigger.action_ids.includes(buy.code));

  const readiness = mcp.execution_readiness;
  assert.equal(readiness.state, 'BROKER_UNVERIFIED');
  assert.equal(readiness.funding.confirmed_sell_funds_available_cents, null);
  assert.equal(decision.projection.all_fills.risk_total_bps, 6000);
  assert.equal(decision.projection.all_fills.risk_gold_cents, 1_200_000);
  assert.equal(decision.projection.all_fills.risk_total_bps, readiness.strategy_plan.all_legs_projected_risk_bps);
  assert.equal(decision.projection.all_fills.ending_cash_cents, readiness.funding.projected_ending_cash_equivalent_cents);
  assert.equal(decision.projection.no_sells.risk_total_bps, 10500);
  assert.equal(decision.projection.no_sells.ending_cash_cents, -601100);
  assert.deepEqual(decision.projection.buy_batch_dependencies, { requires_sell_proceeds: true, requires_risk_reduction: true });
  assert.match(markdown, /60\.00%/);
  assert.match(markdown, /105\.00%/);
  assert.match(markdown, /518880\.SH/);
  capture('three-sells-new-gold', mcp, markdown);

  const selection = join(f.dir, 'selected-sell-fills.json');
  writeFileSync(selection, JSON.stringify([{ plan_index: 0, leg_index: 0, quantity: 9000 }]));
  const scenario = JSON.parse(f.cli(DATE, 'json', '--scenario-sell-fills', selection));
  const projection = scenario.decision_summary.projection;
  assert.deepEqual(scenario.execution_plan, report.execution_plan, 'a fill scenario cannot modify the engine plan');
  assert.deepEqual(projection.all_fills, decision.projection.all_fills);
  assert.deepEqual(projection.no_sells, decision.projection.no_sells);
  const partial = projection.selected_partial_sells;
  assert.equal(partial.risk_total_bps, 9750);
  const partialSells = partial.filled_legs.filter(leg => leg.side === 'SELL');
  assert.deepEqual(partialSells.map(({ ts_code, quantity, fee_basis }) => [ts_code, quantity, fee_basis]),
    [[LEGACY[0], 9000, 'PARTIAL_REESTIMATE']]);

  const market = openAshareDb(f.marketPath);
  try { market.exec('DROP TABLE index_daily'); } finally { market.close(); }
  const unverified = f.cache(DATE);
  assert.equal(unverified.decision_summary.status, 'DATA_BLOCKED');
  assert.ok(unverified.decision_summary.evidence.blockers.some(b => b.code === 'MARKET_REGIME_UNAVAILABLE'));
  assert.deepEqual(unverified.decision_summary.groups, []);
  assert.equal(unverified.decision_summary.projection, null);
  assert.equal(f.privateBrief(DATE).execution_readiness.state, 'BLOCKED');
});
