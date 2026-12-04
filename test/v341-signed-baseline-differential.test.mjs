import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// After npm run build, opt in to the pinned historical comparison:
// FINANCE_V341_DIFF_HISTORY=1 node --test test/v341-signed-baseline-differential.test.mjs
// Needs local git history, tar, and installed dependencies; no checkout/install/fetch.
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REVISIONS = {
  original: 'df82dc328199581315503f7ee257c0921f8df50f',
  riskFixed: '98383869b61ee3b097ca10d6f8f962eed69bb8c8',
  beforeProjectionFix: 'f2b0b7a17130481578161a771aea0c55ed3b1376', // 8f1a416's direct parent
  projectionFixed: '8f1a416bf61a878a1d60bf8c499d0ee07f67f6dc',
};
const V341_HASH = '58f5b5acca881d95da364caf6c802efa936e005ce239415483283860b4db4bbe';
const ACCOUNT = 'synthetic-signed-v341';
// Synthetic December exchange sessions; do not read the real exchange calendar.
const DAYS = [1, 2, 3, 4, 7, 8, 9, 10, 11, 14, 15, 16, 17].map(day => `202612${String(day).padStart(2, '0')}`);
const [PEAK, CLOSE] = DAYS;
const LOCK_END = '20261216';
const START_NAV = 10_000_000;
const STOCK = '600000.SH';
const GOLD = '518880.SH';
const CONTRIVED_PURCHASES = [
  // side, code, quantity, quote in mills, gross cents, fees cents, net cents
  ['BUY', '159549.SZ', 7500, 1000, 750_000, 413, 750_413],
  ['BUY', '159207.SZ', 7500, 1000, 750_000, 413, 750_413],
  ['BUY', GOLD, 1300, 7500, 975_000, 988, 975_988],
  ['BUY', '159205.SZ', 5000, 1000, 500_000, 275, 500_275],
  ['BUY', '159330.SZ', 1200, 4000, 480_000, 264, 480_264],
];

const scratch = mkdtempSync(join(tmpdir(), 'v341-signed-diff-'));
const envPaths = {
  ASHARE_DATA_DIR: scratch,
  ASHARE_DB_PATH: join(scratch, 'default-market.sqlite'),
  ASHARE_RESEARCH_DB_PATH: join(scratch, 'default-research.sqlite'),
  ASHARE_PORTFOLIO_DB_PATH: join(scratch, 'default-portfolio.sqlite'),
};
const policyOverrides = ['ASHARE_V3_POLICY_RELEASE_PATH', 'ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES', 'ASHARE_V3_ADMISSION_DB'];
const savedEnv = new Map([...Object.keys(envPaths), ...policyOverrides].map(key => [key, process.env[key]]));
Object.assign(process.env, envPaths);
for (const key of policyOverrides) delete process.env[key];
after(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

async function loadBuild(root) {
  const load = file => import(pathToFileURL(join(root, 'build', 'portfolio', `${file}.js`)).href);
  return Object.assign({}, ...await Promise.all([
    'account', 'actionEngine', 'db', 'executionGuard', 'ledger', 'strategyRouter', 'v3Policy',
  ].map(load)));
}

async function buildRevision(revision) {
  const root = join(scratch, revision);
  const tarball = `${root}.tar`;
  mkdirSync(root);
  const run = (file, args, cwd) => execFileSync(file, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  run('git', ['archive', '--format=tar', '--output', tarball, revision, 'src', 'package.json', 'tsconfig.json'], REPO_ROOT);
  run('tar', ['-xf', tarball], root);
  symlinkSync(join(REPO_ROOT, 'node_modules'), join(root, 'node_modules'), 'dir');
  // The tracked generated contract already embeds the signed release. Do not read or change a submodule checkout.
  run(process.execPath, [join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '--project', 'tsconfig.json'], root);
  return loadBuild(root);
}

function policyAt(build, asOf) {
  const policy = build.loadApprovedV3Policy({ accountId: ACCOUNT, asOf });
  assert.equal(policy.version, 'v3.4.1');
  assert.equal(policy.content_hash, V341_HASH);
  assert.deepEqual(policy.override_diagnostics, []);
  assert.equal(policy.approved, true);
  assert.equal(policy.runtime_can_open, true);
  assert.equal(policy.defensive_reservoir_mode, 'CASH_EQUIVALENT');
  assert.equal(policy.treat_wealth_as_cash_equivalent, true);
  return policy;
}

function iceRegime(asOf) {
  return {
    schema: 'ashare-market-regime/1.0', as_of_trade_date: asOf, available: true,
    regime: 'DEFENSIVE', raw_regime: 'DEFENSIVE', target_equity_bps: 2500, target_equity_pct: 25,
    hysteresis_held: false, crash_override: false, style: 'BALANCED', style_spread_20d_pct: 0,
    value_anchor: {}, growth_anchor: {}, breadth: { pct_above_ma60: 0.08 }, history: [],
    regime_label_zh: '', style_label_zh: '', summary_zh: '', notes: [],
    ice10_active: true, ice10_remaining_days: 15,
  };
}

function candidates(asOf) {
  return [
    ['159549.SZ', 'industry_theme', 1000, 0.30],
    ['159207.SZ', 'industry_theme', 1000, 0.25],
    [GOLD, 'gold', 7500, 0.40],
    ['159205.SZ', 'broad_based', 1000, 0.20],
    ['159330.SZ', 'broad_based', 4000, 0.10],
  ].map(([code, category, priceMilli, score], i) => ({
    rank: i + 1, ts_code: code, category, category_label: category, name: code, name_source: 'fund_basic',
    held: false, included: true, eligibility: 'eligible', status: 'OK', status_reasons: [], as_of_trade_date: asOf,
    filters: { premium_discount: { state: 'pass', value_pct: 0, premium_bps: 0, buy_blocked: false } },
    data: {
      bars_used: 60, latest_bar_date: asOf, latest_close_milli: priceMilli,
      price_basis: 'qfq_adjusted', adj_base: null, adj_missing_bars: 0,
      share: { fd_share_wan: 100_000, trade_date: asOf }, size_wan_cny: 10_000_000,
      unit_nav: priceMilli / 1000, nav_date: asOf, premium_bps: 0, nav_stale: false, buy_blocked: false,
      coverage: { fund_basic: true, fund_daily: true, fund_adj: true, fund_share: true, fund_nav: true, latest_trade_date: asOf },
    },
    exclusions: [], score, score_components: {}, source: 'server_cache', research: {},
  }));
}

function withFixture(build, fn) {
  const dir = mkdtempSync(join(scratch, 'fixture-'));
  const marketPath = join(dir, 'market.sqlite');
  const portfolioPath = join(dir, 'portfolio.sqlite');
  const market = new DatabaseSync(marketPath);
  let db;
  try {
    market.exec('CREATE TABLE trade_cal(cal_date TEXT PRIMARY KEY, is_open INTEGER, pretrade_date TEXT)');
    const tradeDay = market.prepare('INSERT INTO trade_cal VALUES (?, 1, ?)');
    DAYS.forEach((day, i) => tradeDay.run(day, DAYS[i - 1] ?? null));
    market.exec('CREATE TABLE daily(ts_code TEXT, trade_date TEXT, close REAL)');
    const open = () => build.openPortfolioDb(portfolioPath, { marketPath });
    db = open();
    const reopen = () => { db.close(); db = open(); return db; };
    return fn(db, market, reopen);
  } finally {
    db?.close();
    market.close();
  }
}

function holding(asOf, priceMilli, refCostMilli = 10_000) {
  return {
    ts_code: STOCK, name: 'Synthetic holding', quantity: 10_000, sellable_quantity: 10_000,
    price_milli: priceMilli, ref_price_milli: priceMilli, ref_cost_milli: refCostMilli,
    market_value_cents: 1000 * priceMilli, latest_bar_date: asOf, bar_quality: 'READY',
  };
}

function runEngine(build, db, marketDb, asOf, { holdings = [], cashCents, wealthCents = 0 }) {
  return build.runActionEngine({
    portfolioDb: db, marketDb, asOf, accountId: ACCOUNT, policy: policyAt(build, asOf),
    holdings, cashCents, wealthCents,
    totalAssetsCents: holdings.reduce((sum, h) => sum + h.market_value_cents, cashCents + wealthCents),
    marketRegime: iceRegime(asOf),
    candidates: { schema: 'ashare-etf-candidate-screen/1.0', candidates: candidates(asOf) },
    stockSwingScreen: { candidates: [] }, sectorPioneerScreen: { candidates: [] },
  });
}

function risk(output) {
  const { router } = output;
  return {
    truePeakCents: router.anchor_snapshot.hwm_nav_cents,
    workPeakCents: router.anchor_snapshot.work_hwm_nav_cents,
    trueDrawdownBps: router.anchor_snapshot.hwm_drawdown_bps,
    workDrawdownBps: router.anchor_snapshot.work_hwm_drawdown_bps,
    status: router.circuit_breaker_status,
    stage: router.drawdown_control_stage,
    lockUntil: router.locked_until_trade_date,
    targetCapBps: router.targets.target_equity_bps,
  };
}

function legAmounts(output) {
  return output.actions.flatMap(action => action.legs).map(leg => [
    leg.side, leg.ts_code, leg.quantity, leg.price_milli, leg.gross_cents, leg.fees_cents, leg.net_cents,
  ]);
}

// Only persist the engine's risk anchor, not a plan/fill. The next pass gets the exact same inputs.
function riskReplay(build, scenario, { includeSellLegs = false } = {}) {
  return withFixture(build, (db, market, reopen) => {
    const { closeMilli, deposit, wealthCents = 0, refCostMilli } = scenario;
    const positions = closeMilli === undefined ? [] : [holding(PEAK, 10_000, refCostMilli)];
    const securities = positions.reduce((sum, h) => sum + h.market_value_cents, 0);
    const cashCents = START_NAV - securities - wealthCents;
    const insertClose = market.prepare('INSERT INTO daily VALUES (?, ?, ?)');
    if (positions.length) {
      insertClose.run(STOCK, PEAK, 10);
      insertClose.run(STOCK, CLOSE, closeMilli / 1000);
    }
    build.importSnapshot(db, {
      snapshot_id: 'synthetic-signed-v341-baseline', as_of: PEAK, source: 'fixture', note: '', warnings: [],
      is_current: false, positions,
      totals: { securities_mv_cents: securities, cash_cents: cashCents, wealth_cents: wealthCents,
        total_assets_cents: START_NAV, unrealized_pnl_cents: 0 },
    });
    build.initBaseline(db, ACCOUNT, { asOf: PEAK, snapshotId: 'synthetic-signed-v341-baseline' });
    const peak = runEngine(build, db, market, PEAK, { holdings: positions, cashCents, wealthCents });
    assert.equal(peak.router.circuit_breaker_status, 'NORMAL');
    assert.equal(build.persistRiskAnchor(db, peak.router), true);
    if (deposit) assert.equal(build.recordEvent(db, {
      event_id: 'synthetic-deposit', account_id: ACCOUNT, event_type: 'CASH_DEPOSIT', occurred_on: CLOSE,
      cash_delta_cents: deposit, source: 'broker_statement', note: 'Synthetic fixture only',
    }).status, 'RECORDED');
    const close = { holdings: positions.length ? [holding(CLOSE, closeMilli, refCostMilli)] : [], cashCents: cashCents + deposit, wealthCents };
    const first = runEngine(build, db, market, CLOSE, close);
    assert.equal(build.persistRiskAnchor(db, first.router), true);
    const reopened = reopen();
    const stored = build.readRiskAnchor(reopened, ACCOUNT);
    const repeat = runEngine(build, reopened, market, CLOSE, close);
    assert.equal(build.persistRiskAnchor(reopened, repeat.router), true);
    const final = build.readRiskAnchor(reopened, ACCOUNT);
    assert.equal(reopened.prepare('SELECT COUNT(*) AS n FROM account_event').get().n, deposit ? 1 : 0);
    const sellLeg = output => output.actions.flatMap(action => action.legs).find(leg => leg.side === 'SELL');
    return {
      first: risk(first), repeat: risk(repeat), firstLegs: legAmounts(first), repeatLegs: legAmounts(repeat),
      ...(includeSellLegs ? { firstSell: sellLeg(first) ?? null, repeatSell: sellLeg(repeat) ?? null } : {}),
      storedWorkPeakCents: stored.work_hwm_nav_cents, storedWorkPeakDate: stored.work_hwm_date,
      persistedStatus: final.circuit_breaker_status, persistedLock: final.locked_until_trade_date,
    };
  });
}

function goldProjection(build) {
  return withFixture(build, (db, market) => {
    const output = runEngine(build, db, market, PEAK, { cashCents: 8_000_000, wealthCents: 2_000_000 });
    const { align_summary: alignment } = output;
    assert.deepEqual(legAmounts(output), CONTRIVED_PURCHASES);
    assert.equal(alignment.align_due, true);
    assert.equal(alignment.target_equity_cap_bps, 3500);
    assert.equal(output.router.effective_regime, 'ICE_10');
    assert.equal(output.fundamental_regime.b1_state, 'NEUTRAL');
    assert.equal(output.router.fvo.effective_delta_bps, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM account_event').get().n, 0);
    const gold = alignment.target_slots.find(slot => slot.ts_code === GOLD);
    assert.equal(gold.target_cents, 1_000_000);
    assert.deepEqual(alignment.cash_reservoir, {
      target_cents: 6_500_000, starting_cash_cents: START_NAV, sell_proceeds_net_cents: 0,
      buy_outflow_net_cents: 3_457_353, ending_cash_cents: 6_542_647,
      reconciliation_error_cents: 0, total_leg_fees_cents: 2353, reservoir_fee_cents: 0, slippage_cents: 0,
    });
    return { output, risk: risk(output), postRiskBps: alignment.post_action_risk_equity_bps, goldCents: gold.held_cents };
  });
}

// C-02 and C-04 from docs/audits/v341-account-execution/root_cause_matrix.md,
// plus a real price-loss control (real within this synthetic fixture).
const SCENARIOS = {
  redepositedLoss: { closeMilli: 9000, deposit: 9_000_000 },
  wealthOnlyFlow: { deposit: 2_000_000, wealthCents: 6_000_000 },
  priceLossControl: { closeMilli: 8000, deposit: 0 },
};

function expectedRisk(truePeakCents, workPeakCents, trueDrawdownBps, workDrawdownBps, status, stage) {
  const locked = status === 'L2_LOCKED';
  return {
    truePeakCents, workPeakCents, trueDrawdownBps, workDrawdownBps, status, stage,
    lockUntil: locked ? LOCK_END : null, targetCapBps: locked ? 1000 : 3500,
  };
}

function assertStableReplay(result, state, expectedSides) {
  assert.deepEqual(result.first, state);
  assert.deepEqual(result.repeat, state);
  assert.deepEqual(result.firstLegs.map(leg => leg[0]), expectedSides);
  assert.deepEqual(result.repeatLegs, result.firstLegs);
  assert.equal(result.storedWorkPeakCents, START_NAV);
  assert.equal(result.storedWorkPeakDate, PEAK);
  assert.equal(result.persistedStatus, state.status);
  assert.equal(result.persistedLock, state.lockUntil);
}

function receipts(build) {
  return {
    riskCases: Object.fromEntries(Object.entries(SCENARIOS).map(([label, input]) => [label, riskReplay(build, input)])),
    gold: goldProjection(build),
  };
}

function assertFixedRisk({ redepositedLoss, wealthOnlyFlow, priceLossControl }) {
  assertStableReplay(redepositedLoss,
    expectedRisk(20_000_000, 20_000_000, 1000, 1000, 'L1_WARN', 'STAGE1_CAP_50'),
    ['SELL', 'BUY', 'BUY', 'BUY', 'BUY', 'BUY']);
  assertStableReplay(wealthOnlyFlow,
    expectedRisk(12_000_000, 12_000_000, 0, 0, 'NORMAL', 'NORMAL'),
    ['BUY', 'BUY', 'BUY', 'BUY', 'BUY']);
  assertStableReplay(priceLossControl,
    expectedRisk(START_NAV, START_NAV, 2000, 2000, 'L2_LOCKED', 'L2_LOCKED'), ['SELL']);
  assert.deepEqual(priceLossControl.firstLegs, [['SELL', STOCK, 10_000, 8000, 8_000_000, 10_080, 7_989_920]]);
}

function assertFixedProjection(gold) {
  assert.deepEqual(gold.risk, expectedRisk(START_NAV, START_NAV, 0, 0, 'NORMAL', 'NORMAL'));
  assert.equal(gold.postRiskBps, 3455);
  assert.equal(gold.goldCents, 975_000);
  assert.deepEqual(gold.output.align_summary.post_action_risk_missing_codes, []);
}

const currentReceipts = async () => receipts(await loadBuild(REPO_ROOT));

test('current signed V3.4.1 baseline: synthetic HWM and projection receipts', async () => {
  const { riskCases, gold } = await currentReceipts();
  assertFixedRisk(riskCases);
  assertFixedProjection(gold);
});

test('current intraday guard: neither gradual P0 sell nor hard L2 may pause intraday', async t => {
  const build = await loadBuild(REPO_ROOT);
  // The price is below its prior peak but above cost, so the gradual leg is not
  // masked by a simultaneous hard stop. The anchors/quotes below are synthetic.
  const gradual = riskReplay(build, { closeMilli: 9000, deposit: 0, refCostMilli: 8000 }, { includeSellLegs: true }).firstSell;
  const breaker = riskReplay(build, { ...SCENARIOS.priceLossControl, refCostMilli: 7500 }, { includeSellLegs: true }).firstSell;
  assert.match(gradual.reason, /P0_DRAWDOWN_GRADUAL_CAP/);
  assert.match(breaker.reason, /P0_CIRCUIT_BREAKER_LOCK/);
  assert.equal(build.executionGuardForLeg(gradual), null);
  assert.equal(build.executionGuardForLeg(breaker), null);
  const strong = [{ ts_code: '000300.SH', pct_chg: 2.2, midday_volume_pace_ratio: 1.4 }];
  const weak = [{ ...strong[0], pct_chg: 0.5 }];
  const check = (leg, anchors) => build.evaluateSuspendSellGuard({
    livePriceCny: 10.50, ma20Cny: 10, openCny: 10.05, preCloseCny: 10, instrumentPctChg: 5,
    anchors, guard: build.executionGuardForLeg(leg)?.sell ?? null,
  });
  assert.equal(check(gradual, strong).status, 'SELL_CHECK_ORDER');
  assert.equal(check(gradual, weak).status, 'SELL_CHECK_ORDER');
  assert.equal(check(breaker, strong).status, 'SELL_CHECK_ORDER');
  t.diagnostic('The same coherent thrust does not pause either a generated gradual-P0 leg or a hard-L2 leg.');
});

test('current close and intraday withhold HWM for masked or unsupported releases', async () => {
  const build = await loadBuild(REPO_ROOT);
  const { briefNeedsRiskEvidenceRefresh } = await import('../build/portfolio/briefReadiness.js');
  const brief = (version, hash = V341_HASH, routerVersion = version) => ({ v3_cockpit: {
    policy_release: { version, content_hash: hash },
    router: { policy_version: routerVersion, risk_evidence_version: 1, risk_anchor_status: 'VERIFIED' },
  } });
  assert.equal(briefNeedsRiskEvidenceRefresh(brief('v3.4.1')), false);
  assert.equal(briefNeedsRiskEvidenceRefresh(brief('v3.5.0')), true);
  assert.equal(briefNeedsRiskEvidenceRefresh(brief('v3.4.0', V341_HASH, 'v3.4.1')), true);
  assert.equal(briefNeedsRiskEvidenceRefresh(brief('v3.4.0')), true);
  assert.equal(briefNeedsRiskEvidenceRefresh(brief('v3.4.1', 'f'.repeat(64))), true);
  withFixture(build, (db, market) => {
    // A legacy 20M peak, without supporting baseline evidence, once produced
    // 5000 bps and L2 when only the policy wrapper's version label changed.
    db.prepare(`INSERT INTO account_risk_anchor
      (account_id, initial_principal_cents, hwm_nav_cents, hwm_date, hwm_nav_scope, updated_at)
      VALUES (?, 20000000, 20000000, ?, 'INVESTABLE', ?)`).run(ACCOUNT, PEAK, PEAK);
    const signed = policyAt(build, CLOSE);
    const masked = { ...signed, version: 'v3.5.0' };
    const maskedArchive = { ...signed, version: 'v3.4.0' };
    const unknown = structuredClone(signed.release);
    unknown.strategy.version = '3.5.0';
    const canonical = value => typeof value === 'string' ? JSON.stringify(value)
      : Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
      : `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
    const { content_hash: _, ...payload } = unknown;
    unknown.content_hash = createHash('sha256').update(canonical(payload)).digest('hex');
    const path = join(scratch, 'self-consistent-unknown-release.json');
    writeFileSync(path, JSON.stringify(unknown));
    process.env.ASHARE_V3_POLICY_RELEASE_PATH = path;
    process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES = unknown.content_hash;
    let unsupported;
    try {
      unsupported = build.loadApprovedV3Policy({ accountId: ACCOUNT, asOf: CLOSE });
    } finally {
      delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;
      delete process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
    }
    assert.equal(unsupported.runtime_can_open, false, 'allowlisting a digest does not enable an unknown risk policy');
    const evaluate = (policy, asOf = CLOSE) => build.evaluateStrategyRouter({ portfolioDb: db, marketDb: market,
      asOf, accountId: ACCOUNT, currentNavCents: START_NAV, marketRegime: iceRegime(asOf), policy });
    const before = build.readRiskAnchor(db, ACCOUNT);
    const gated = evaluate(signed);
    assert.equal(gated.risk_anchor_unverified, true);
    assert.equal(gated.should_persist_anchor, false);
    assert.equal(gated.locked_until_trade_date, null);
    assert.equal(build.resolveIntradayHwm(db, market, ACCOUNT, CLOSE, signed).work_hwm_nav_cents, null);
    for (const policy of [masked, maskedArchive, unsupported, { ...signed, content_hash: unknown.content_hash }]) {
      const out = evaluate(policy);
      assert.equal(out.risk_anchor_unverified, true);
      assert.equal(out.should_persist_anchor, false);
      assert.equal(out.should_advance_hwm, false);
      assert.equal(out.should_write_hwm, false);
      assert.equal(out.just_unlocked, false);
      assert.notEqual(out.circuit_breaker_status, 'L2_LOCKED');
      assert.equal(out.locked_until_trade_date, null);
      assert.equal(JSON.stringify(out.anchor_snapshot.work_hwm_drawdown_bps), 'null');
      assert.equal(JSON.stringify(out.anchor_snapshot.lifeline_nav_cents), 'null');
      assert.equal(build.persistRiskAnchor(db, out), false);
      assert.deepEqual(build.resolveIntradayHwm(db, market, ACCOUNT, CLOSE, policy),
        { true_hwm_nav_cents: null, work_hwm_nav_cents: null });
      const engine = build.runActionEngine({
        portfolioDb: db, marketDb: market, accountId: ACCOUNT, asOf: CLOSE, policy,
        cashCents: START_NAV, totalAssetsCents: START_NAV, holdings: [], marketRegime: iceRegime(CLOSE),
        candidates: { candidates: candidates(CLOSE) }, stockSwingScreen: { candidates: [] }, sectorPioneerScreen: { candidates: [] },
      });
      assert.deepEqual(engine.actions, []);
      build.syncAccountV3State(db, engine);
    }
    assert.deepEqual(build.readRiskAnchor(db, ACCOUNT), before);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM account_meta').get().n, 0);

    db.prepare(`UPDATE account_risk_anchor SET circuit_breaker_status = 'L2_LOCKED', locked_until_trade_date = ?`).run(PEAK);
    const storedLock = build.readRiskAnchor(db, ACCOUNT);
    for (const policy of [signed, masked, unsupported]) {
      const retained = evaluate(policy);
      assert.equal(retained.circuit_breaker_status, 'L2_LOCKED');
      assert.equal(retained.locked_until_trade_date, PEAK);
      assert.equal(retained.just_unlocked, false);
      assert.equal(build.persistRiskAnchor(db, retained), false);
    }
    assert.deepEqual(build.readRiskAnchor(db, ACCOUNT), storedLock);
  });
});

test('current midday cannot clear a cached buy on an unsupported risk policy', async t => {
  const build = await loadBuild(REPO_ROOT);
  const { openAshareDb } = await import('../build/ashare/db.js');
  const { DAILY_BRIEF_SCHEMA, writeDailyBrief } = await import('../build/portfolio/dailyBrief.js');
  const { buildIntradayMiddayCheck } = await import('../build/portfolio/middayCheck.js');
  const dir = mkdtempSync(join(scratch, 'masked-midday-'));
  const marketPath = join(dir, 'market.sqlite');
  const market = openAshareDb(marketPath);
  const db = build.openPortfolioDb(join(dir, 'portfolio.sqlite'), { marketPath });
  t.after(() => { db.close(); market.close(); });
  const day = market.prepare('INSERT INTO trade_cal(cal_date, is_open, pretrade_date) VALUES (?, 1, ?)');
  day.run(PEAK, '20261130'); day.run(CLOSE, PEAK);
  build.importSnapshot(db, { snapshot_id: 'masked-midday-seed', as_of: PEAK, source: 'fixture',
    note: '', warnings: [], is_current: false, positions: [], totals: {
      total_assets_cents: START_NAV, cash_cents: START_NAV, securities_mv_cents: 0, wealth_cents: 0, unrealized_pnl_cents: 0,
    } });
  build.initBaseline(db, ACCOUNT, { asOf: PEAK, snapshotId: 'masked-midday-seed' });
  const signed = policyAt(build, PEAK);
  const seed = runEngine(build, db, market, PEAK, { cashCents: START_NAV });
  assert.equal(build.persistRiskAnchor(db, seed.router), true);
  const action = seed.actions[0];
  assert.ok(action.legs.some(leg => leg.side === 'BUY' && leg.executable));
  writeDailyBrief(join(dir, `${PEAK}.json`), {
    schema: DAILY_BRIEF_SCHEMA, as_of_trade_date: PEAK, expected_next_trade_date: CLOSE,
    account_id: ACCOUNT, report_id: 'synthetic-prior', status: 'ACTIONABLE', actionable: true,
    holdings: [], first_section: { actions: [action] },
  });
  const output = await buildIntradayMiddayCheck({ portfolioDb: db, marketDb: market,
    accountId: ACCOUNT, briefDir: dir, nowMs: Date.parse('2026-12-02T03:45:00Z'),
    policy: { ...signed, version: 'v3.5.0' },
    fetchQuotes: async codes => new Map(codes.map(ts_code => [ts_code, { ts_code, close: 1,
      open: 1, pre_close: 1, pct_chg: 0, trade_date: CLOSE, quote_time: '11:30:00' }])),
  });
  assert.equal(output.live_account.risk_anchor_status, 'UNVERIFIED');
  assert.equal(output.live_account.work_hwm_nav_cents, null);
  assert.equal(output.live_account.live_reference_drawdown_pct, null);
  assert.equal(output.execution_readiness.state, 'BLOCKED');
  assert.ok(output.execution_readiness.reasons.includes('RISK_ANCHOR_UNVERIFIED'));
  assert.equal(output.planned_actions_check.length, 1);
  assert.ok(output.planned_actions_check[0].legs.every(leg => leg.execution_check === 'RISK_ANCHOR_UNVERIFIED'));
});

test('pinned signed V3.4.1 baseline differential (synthetic, never historical fills)', {
  skip: process.env.FINANCE_V341_DIFF_HISTORY !== '1' && 'set FINANCE_V341_DIFF_HISTORY=1 to run the pinned Git builds',
}, async t => {
  const current = await currentReceipts();
  const currentBuild = await loadBuild(REPO_ROOT);
  const historical = {};
  for (const [label, revision] of Object.entries(REVISIONS)) {
    const build = await buildRevision(revision);
    assert.deepEqual(policyAt(build, CLOSE), policyAt(currentBuild, CLOSE), `${label}: no policy or runtime parameter change`);
    historical[label] = receipts(build);
  }
  const { original, riskFixed, beforeProjectionFix, projectionFixed } = historical;
  const oldLoss = original.riskCases.redepositedLoss;
  const fixedLoss = riskFixed.riskCases.redepositedLoss;
  assert.deepEqual(oldLoss.first, fixedLoss.first);
  assert.deepEqual(oldLoss.firstLegs, fixedLoss.firstLegs);
  assert.equal(oldLoss.storedWorkPeakCents, 20_000_000, 'old stores the converted work peak under its original date');
  assert.equal(oldLoss.storedWorkPeakDate, PEAK);
  assert.deepEqual(oldLoss.repeat, expectedRisk(20_000_000, 40_000_000, 1000, 5500, 'L2_LOCKED', 'L2_LOCKED'));
  assert.deepEqual(oldLoss.repeatLegs, [fixedLoss.repeatLegs[0]], 'the false lock suppresses all five planned buys');
  assert.equal(oldLoss.persistedStatus, 'L2_LOCKED');
  assert.equal(oldLoss.persistedLock, LOCK_END);

  const oldWealth = original.riskCases.wealthOnlyFlow;
  assert.deepEqual(oldWealth.first, expectedRisk(15_000_000, 15_000_000, 2000, 2000, 'L2_LOCKED', 'L2_LOCKED'));
  assert.deepEqual(oldWealth.repeat, expectedRisk(15_000_000, 22_500_000, 2000, 4667, 'L2_LOCKED', 'L2_LOCKED'));
  assert.deepEqual(oldWealth.firstLegs, []);
  assert.deepEqual(oldWealth.repeatLegs, []);
  assert.equal(oldWealth.persistedStatus, 'L2_LOCKED');
  assert.equal(oldWealth.persistedLock, LOCK_END);
  assert.deepEqual(original.riskCases.priceLossControl, riskFixed.riskCases.priceLossControl);
  assertFixedRisk(riskFixed.riskCases);
  assert.deepEqual(beforeProjectionFix.riskCases, riskFixed.riskCases);
  assert.deepEqual(projectionFixed.riskCases, beforeProjectionFix.riskCases);
  assert.deepEqual(current.riskCases, riskFixed.riskCases);

  // Gold reference was on the BUY leg all along. 8f1a416 corrects the total;
  // the current baseline also corrects the slot's display. Neither changes the plan.
  for (const [label, result, exposureBps, goldCents] of [
    ['original', original, 2480, 0],
    ['riskFixed', riskFixed, 2480, 0],
    ['beforeProjectionFix', beforeProjectionFix, 2480, 0],
    ['projectionFixed', projectionFixed, 3455, 0],
    ['current', current, 3455, 975_000],
  ]) {
    const { gold } = result;
    assert.deepEqual(gold.risk, current.gold.risk, `${label}: normal drawdown/lock state unchanged`);
    assert.deepEqual(gold.output.actions, current.gold.output.actions, `${label}: identical actions, quotes, fees and guards`);
    assert.deepEqual(gold.output.blockers, current.gold.output.blockers);
    assert.equal(gold.postRiskBps, exposureBps);
    assert.equal(gold.goldCents, goldCents);
    t.diagnostic(`${label} ${REVISIONS[label] ?? 'worktree'} ${JSON.stringify({
      policy: V341_HASH, ...result.riskCases,
      gold: { risk: gold.risk, exposureBps, goldCents, legs: legAmounts(gold.output), cash: gold.output.align_summary.cash_reservoir },
    })}`);
  }
});
