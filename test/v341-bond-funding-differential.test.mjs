import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

// Run after npm run build. Opt into the read-only standard-library Python reference:
// FINANCE_V341_BOND_REFERENCE=1 node --test test/v341-bond-funding-differential.test.mjs
const TACTICORE = fileURLToPath(new URL('../submodules/TactiCore/', import.meta.url));
const PATH = join(TACTICORE, 'tests/fixtures/conformance/parity_fixtures_v341.json');
const FIXTURE_BYTES = readFileSync(PATH);
const FIXTURE = JSON.parse(FIXTURE_BYTES);
const SOURCE = FIXTURE.scenarios.find(row => row.id === 'S01_ICE10_CASH_EQUIVALENT_RESERVOIR');
const HASH = '58f5b5acca881d95da364caf6c802efa936e005ce239415483283860b4db4bbe';
assert.equal(FIXTURE.policy_content_hash, HASH);
const BOND = '159649.SZ';
const BOND_CODES = new Set([BOND, '511260.SH', '511010.SH']);
const ACCOUNT = 'synthetic-bond-funding';
const CLOSE = SOURCE.as_of;
const EXECUTION_DAY = '20261201';
const SETTLEMENT_DAY = '20261202';
const CASES = {
  sufficient: [70_000, 3000, 3000],
  shortfall: [0, 10_000, 10_000],
  zeroSellable: [0, 10_000, 0],
};

// Both runners get distinct temp SQLite paths and no policy override/admission file.
const scratch = mkdtempSync(join(tmpdir(), 'v341-bond-funding-'));
const testEnv = {
  ASHARE_DATA_DIR: scratch,
  ASHARE_DB_PATH: join(scratch, 'market.sqlite'),
  ASHARE_RESEARCH_DB_PATH: join(scratch, 'research.sqlite'),
  ASHARE_PORTFOLIO_DB_PATH: join(scratch, 'portfolio.sqlite'),
};
const cleared = ['ASHARE_V3_POLICY_RELEASE_PATH', 'ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES', 'ASHARE_V3_ADMISSION_DB'];
const saved = new Map([...Object.keys(testEnv), ...cleared].map(k => [k, process.env[k]]));
Object.assign(process.env, testEnv);
for (const k of cleared) delete process.env[k];
after(() => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(scratch, { recursive: true, force: true });
});
const { openAshareDb } = await import('../build/ashare/db.js');
const { importSnapshot } = await import('../build/portfolio/account.js');
const { resolveAccountState } = await import('../build/portfolio/accounts.js');
const { runActionEngine } = await import('../build/portfolio/actionEngine.js');
const { describeBriefReadiness } = await import('../build/portfolio/briefReadiness.js');
const { writeDailyBrief, DAILY_BRIEF_SCHEMA } = await import('../build/portfolio/dailyBrief.js');
const { openPortfolioDb } = await import('../build/portfolio/db.js');
const { calculateFees, resolveFeeRules } = await import('../build/portfolio/fees.js');
const { initBaseline, recordEvent, setAccountCompleteness, settlementCalendarFromDb } = await import('../build/portfolio/ledger.js');
const { buildIntradayMiddayCheck } = await import('../build/portfolio/middayCheck.js');
const { calculatePlanProjection } = await import('../build/portfolio/planProjection.js');
const { persistRiskAnchor } = await import('../build/portfolio/strategyRouter.js');
const { loadApprovedV3Policy } = await import('../build/portfolio/v3Policy.js');

function commonInput([cash, qty, sellable]) {
  const { expected: _notAnInput, ...base } = structuredClone(SOURCE);
  // In R1 the fresh measured peak equals starting NAV. Give R0 that same risk
  // condition, rather than S01's precomputed 200 bps (which stays below all caps).
  const price = base.market[BOND].price;
  assert.equal(cash + qty * price, base.investable_nav_cny);
  return { ...base, cash_cny: cash, positions: [{ code: BOND, qty, sellable, price }],
    drawdown: { ...base.drawdown, work_dd_bps: 0 } };
}

const cents = cny => Math.round(cny * 100);
const mills = cny => Math.round(cny * 1000);
const CATEGORY = { '159549.SZ': 'industry_theme', '159207.SZ': 'industry_theme', '518880.SH': 'gold',
  '159330.SZ': 'broad_based', '159205.SZ': 'broad_based', '560390.SH': 'industry_theme' };

function candidate([code, row], index) {
  const category = BOND_CODES.has(code) ? 'bond' : CATEGORY[code] ?? 'industry_theme';
  return {
    rank: index + 1, ts_code: code, category, category_label: category, name: code,
    name_source: 'fund_basic', held: false, included: true, eligibility: 'eligible', status: 'OK',
    status_reasons: [], as_of_trade_date: CLOSE, score: 1 / (index + 1), score_components: {},
    data: {
      latest_bar_date: CLOSE, latest_close_milli: mills(row.price), unit_nav: row.price, nav_date: CLOSE,
      premium_bps: 0, nav_stale: false, buy_blocked: row.buy_blocked,
      coverage: { fund_basic: true, fund_daily: true, fund_adj: true, fund_share: true, fund_nav: true, latest_trade_date: CLOSE },
    },
    filters: { premium_discount: { state: row.buy_blocked ? 'block' : 'pass', buy_blocked: row.buy_blocked } },
    exclusions: [], source: 'server_cache', research: {},
  };
}

function runR1(t, source) {
  const dir = mkdtempSync(join(scratch, 'arm-'));
  const marketPath = join(dir, 'market.sqlite');
  const market = openAshareDb(marketPath);
  const db = openPortfolioDb(join(dir, 'portfolio.sqlite'), { marketPath });
  t.after(() => { db.close(); market.close(); });
  const insertDay = market.prepare('INSERT INTO trade_cal (cal_date, is_open, pretrade_date) VALUES (?, 1, ?)');
  insertDay.run(CLOSE, '20261127');
  insertDay.run(EXECUTION_DAY, CLOSE);
  insertDay.run(SETTLEMENT_DAY, EXECUTION_DAY);
  market.prepare('INSERT INTO market_fundamental_daily (trade_date, erp_pct_756, bp_pct_756) VALUES (?, ?, ?)')
    .run(CLOSE, source.fundamental.erp_pct_756, source.fundamental.bp_pct_756);
  const policy = loadApprovedV3Policy({ accountId: ACCOUNT, asOf: CLOSE });
  assert.equal(policy.version, 'v3.4.1');
  assert.equal(policy.content_hash, HASH);
  assert.deepEqual(policy.override_diagnostics, []);
  assert.equal(policy.runtime_can_open, true);
  assert.equal(policy.defensive_reservoir_mode, source.defensive_reservoir_mode);
  assert.equal(policy.treat_wealth_as_cash_equivalent, true);
  const holdings = source.positions.map(({ code, qty, sellable, price }) => ({
    ts_code: code, name: code, quantity: qty, sellable_quantity: sellable,
    price_milli: mills(price), ref_price_milli: mills(price), ref_cost_milli: mills(price),
    market_value_cents: cents(qty * price), latest_bar_date: CLOSE, bar_quality: 'READY',
  }));
  const cashCents = cents(source.cash_cny);
  const openingNav = cents(source.investable_nav_cny);
  importSnapshot(db, {
    snapshot_id: 'bond-funding-synthetic', as_of: CLOSE, source: 'fixture', note: '', warnings: [], is_current: false,
    positions: holdings, totals: { total_assets_cents: openingNav, cash_cents: cashCents,
      securities_mv_cents: openingNav - cashCents, wealth_cents: 0, unrealized_pnl_cents: 0 },
  });
  initBaseline(db, ACCOUNT, { asOf: CLOSE, snapshotId: 'bond-funding-synthetic' });
  const out = runActionEngine({
    portfolioDb: db, marketDb: market, accountId: ACCOUNT, asOf: CLOSE, policy, holdings,
    cashCents, wealthCents: 0, totalAssetsCents: openingNav,
    marketRegime: {
      schema: 'ashare-market-regime/1.0', as_of_trade_date: CLOSE, available: true,
      regime: source.regime, raw_regime: source.regime, target_equity_bps: 2500, target_equity_pct: 25,
      hysteresis_held: false, crash_override: false, style: source.style, style_spread_20d_pct: 0,
      value_anchor: {}, growth_anchor: {}, breadth: { pct_above_ma60: source.pct_above_ma60 }, history: [],
      regime_label_zh: '', style_label_zh: '', summary_zh: '', notes: [],
      ice10_active: source.ice10_remaining_days > 0, ice10_remaining_days: source.ice10_remaining_days,
    },
    regimeOrStyleChanged: source.prev_effective_regime !== 'ICE_10' || source.prev_eff_budget_bps !== 4250,
    candidates: { schema: 'ashare-etf-candidate-screen/1.0', candidates: Object.entries(source.market).map(candidate) },
    stockSwingScreen: { candidates: [] }, sectorPioneerScreen: { candidates: [] },
  });
  return { dir, db, market, out, cashCents, holdings, openingNav, policy };
}

function normalizedR1({ out }) {
  return out.actions.flatMap(a => a.legs.map(l => ({
    action: a.code, side: l.side, code: l.ts_code, qty: l.quantity, reason: l.reason,
    priceMilli: l.price_milli, grossCents: l.gross_cents, feeCents: l.fees_cents, netCents: l.net_cents,
  })));
}

function runR0(inputs) {
  const code = `import json, sys
sys.path.insert(0, sys.argv[1])
from tacticore.v34.decision import evaluate_v340_decision
print(json.dumps({k: evaluate_v340_decision(v) for k, v in json.load(sys.stdin).items()}))`;
  return JSON.parse(execFileSync('python3', ['-I', '-B', '-c', code, TACTICORE], {
    cwd: scratch, input: JSON.stringify(inputs), encoding: 'utf8',
  }));
}
const inputs = Object.fromEntries(Object.entries(CASES).map(([label, input]) => [label, commonInput(input)]));

// The engines do not share an execution model: the adapter maps T date, NAV,
// cash, holdings/sellable, price, B1 inputs and regime, not fees or settlement.
const EXPECTED = {
  sufficient: { buys: [7500, 7500, 2000, 8700, 8700], bondSell: 0, buyNet: 4_242_784, sellNet: 0,
    ending: 2_757_216, fees: 2784, risk: 4240, bondsRemaining: 3_000_000 },
  shortfall: { buys: [7400, 7400, 1900, 8700, 8700], bondSell: 4200, buyNet: 4_172_747, sellNet: 4_196_850,
    ending: 24_103, fees: 5897, risk: 4170, bondsRemaining: 5_800_000 },
  zeroSellable: { buys: [], bondSell: 0, buyNet: 0, sellNet: 0, ending: 0, fees: 0, risk: 0, bondsRemaining: 10_000_000 },
};
const BUY_ORDER = ['159549.SZ', '159207.SZ', '518880.SH', '159205.SZ', '159330.SZ'];
const TARGET_WEIGHTS = { '159549.SZ': 750, '159207.SZ': 750, '518880.SH': 1000, '159205.SZ': 875, '159330.SZ': 875 };

function assertR1(label, r1) {
  const { out, cashCents, holdings } = r1;
  const expected = EXPECTED[label];
  const { align_summary: align, router } = out;
  assert.equal(router.effective_regime, 'ICE_10');
  assert.equal(out.fundamental_regime.b1_state, 'EXTREME_UNDERVAL');
  assert.equal(router.fvo.effective_delta_bps, 0);
  assert.equal(router.circuit_breaker_status, 'NORMAL');
  assert.equal(router.anchor_snapshot.work_hwm_drawdown_bps, 0);
  assert.equal(align.align_due, true);
  assert.equal(align.target_equity_cap_bps, 4250);
  const bond = align.target_slots.find(row => row.ts_code === BOND);
  assert.equal(bond.target_bps, 0);
  assert.equal(bond.held_cents, expected.bondsRemaining);
  assert.deepEqual(Object.fromEntries(align.target_slots.filter(row => !BOND_CODES.has(row.ts_code))
    .map(row => [row.ts_code, row.target_bps])), TARGET_WEIGHTS);
  const legs = normalizedR1(r1);
  const buys = legs.filter(l => l.side === 'BUY');
  assert.deepEqual(buys.map(l => l.code), BUY_ORDER.slice(0, expected.buys.length));
  assert.deepEqual(buys.map(l => l.qty), expected.buys);
  assert.ok(buys.every(l => !BOND_CODES.has(l.code)), 'cash mode never replenishes the bond');
  if (expected.bondSell) {
    const [sell] = legs;
    assert.deepEqual(sell, { action: 'P3-BOND-RESERVOIR-FUNDING', side: 'SELL', code: BOND,
      qty: expected.bondSell, reason: 'P3_DEFENSIVE_RESERVOIR_FUNDING', priceMilli: 10_000,
      grossCents: 4_200_000, feeCents: 3150, netCents: 4_196_850 });
    assert.ok(sell.qty <= holdings[0].sellable_quantity && sell.qty % 100 === 0);
    assert.ok(out.blockers.some(msg => msg.includes('买入随剩余现金缩量')));
  }
  assert.equal(legs.filter(l => l.side === 'SELL').length, expected.bondSell > 0 ? 1 : 0);
  const { cash_reservoir: cash } = align;
  assert.equal(cash.target_cents, 5_750_000);
  assert.equal(cash.starting_cash_cents, cashCents);
  assert.equal(cash.sell_proceeds_net_cents, expected.sellNet);
  assert.equal(cash.buy_outflow_net_cents, expected.buyNet);
  assert.equal(cash.ending_cash_cents, expected.ending);
  assert.equal(cash.ending_cash_cents, cashCents + expected.sellNet - expected.buyNet);
  assert.equal(cash.total_leg_fees_cents, expected.fees);
  assert.equal(cash.reconciliation_error_cents, 0);
  assert.ok(expected.ending + expected.bondsRemaining >= cash.target_cents);
  assert.equal(align.post_action_risk_equity_bps, expected.risk);
  assert.deepEqual(align.post_action_risk_missing_codes, []);
  return legs;
}

function projection(r1, selectedSellQuantities) {
  return calculatePlanProjection({
    asOfTradeDate: CLOSE, openingNavCents: r1.openingNav, openingCashCents: r1.cashCents,
    equityCapBps: 4250, plans: r1.out.actions,
    holdings: r1.holdings.map(h => ({ ...h, risk_bucket: 'DEFENSIVE' })),
    riskBucketByCode: new Map(BUY_ORDER.map(code => [code, code === '518880.SH' ? 'GOLD' : 'STOCK_ETF'])),
    selectedSellQuantities,
    estimatePartialSellFeesCents: (leg, gross) => calculateFees(gross, 'sell', resolveFeeRules({
      db: r1.db, accountId: ACCOUNT, code: leg.ts_code, kind: 'ETF', asOf: CLOSE,
    })).total_cents,
  });
}

function writeBrief(t, { db, market, dir, out, holdings }) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-30T10:00:00Z') });
  assert.equal(persistRiskAnchor(db, out.router), true);
  setAccountCompleteness(db, ACCOUNT, { as_of: CLOSE, reported_events_through: CLOSE, unreported_trade_risk: false },
    { confirm: true, recordedBy: 'synthetic fixture only' });
  const brief = {
    schema: DAILY_BRIEF_SCHEMA, report_id: 'synthetic-bond-funding', as_of_trade_date: CLOSE,
    expected_next_trade_date: EXECUTION_DAY, account_id: ACCOUNT, account_status: 'REAL_ACCOUNT_VERIFIED',
    status: 'ACTIONABLE', actionable: true, generated_at: '2026-11-30T10:05:00Z', holdings,
    execution_plan: { count: out.actions.length, actions: out.actions },
    v3_cockpit: { align_summary: out.align_summary,
      router: { risk_evidence_version: 1, risk_anchor_status: 'VERIFIED' },
      policy_release: { version: 'v3.4.1', treat_wealth_as_cash_equivalent: true },
    },
  };
  writeDailyBrief(join(dir, `${CLOSE}.json`), brief);
  const readiness = describeBriefReadiness({ db, market, accountId: ACCOUNT, tradeDate: CLOSE, brief });
  assert.equal(readiness.state, 'BROKER_UNVERIFIED');
  assert.equal(readiness.can_present_as_executable, false);
  return readiness;
}

async function midday(r1) {
  return buildIntradayMiddayCheck({ portfolioDb: r1.db, marketDb: r1.market, accountId: ACCOUNT,
    briefDir: r1.dir, nowMs: Date.parse('2026-12-01T03:45:00Z'), policy: r1.policy,
    fetchQuotes: async codes => new Map(codes.map(ts_code => {
      const price = SOURCE.market[ts_code]?.price ?? 1000;
      return [ts_code, { ts_code, trade_date: EXECUTION_DAY, quote_time: '11:30:00',
        open: price, close: price, pre_close: price, pct_chg: 0, amount: 10_000 }];
    })),
  });
}

function buyingChecks(report) {
  return report.planned_actions_check.flatMap(a => a.legs).filter(l => l.side === 'BUY').map(l => l.execution_check);
}

test('signed R1 held bond: sufficient cash, real model shortfall, and zero sellable', t => {
  for (const [label, source] of Object.entries(inputs)) {
    const r1 = runR1(t, source);
    const legs = assertR1(label, r1);
    if (label === 'sufficient') {
      const selfFunded = projection(r1);
      assert.equal(selfFunded.no_sells.ending_cash_cents, 2_757_216);
      assert.equal(selfFunded.buy_batch_dependencies.requires_sell_proceeds, false);
    }
    t.diagnostic(`${label} ${JSON.stringify({ legs, cash: r1.out.align_summary.cash_reservoir })}`);
  }
});

test('projected bond proceeds are not recorded fills or broker-usable settlement', async t => {
  const r1 = runR1(t, inputs.shortfall);
  const { db, market } = r1;
  const projected = projection(r1, [{ plan_index: 0, leg_index: 0, quantity: 1000 }]);
  assert.equal(projected.all_fills.ending_cash_cents, 24_103);
  assert.equal(projected.no_sells.ending_cash_cents, -4_172_747);
  assert.equal(projected.selected_partial_sells.ending_cash_cents, -3_173_747);
  assert.equal(projected.selected_partial_sells.filled_legs[0].fees_cents, 1000, 'partial ticket re-estimates minimum commission');
  assert.deepEqual(projected.buy_batch_dependencies, { requires_sell_proceeds: true, requires_risk_reduction: false });
  assert.equal(projected.buy_dependencies.length, 5);
  assert.ok(projected.buy_dependencies.every(leg => leg.requires_sell_proceeds));
  const readiness = writeBrief(t, r1);
  assert.equal(readiness.funding.projected_sell_proceeds_net_cents, 4_196_850);
  assert.equal(readiness.funding.confirmed_sell_funds_available_cents, null);
  assert.equal(readiness.funding.broker_available_cash_cents, null);
  const calendar = settlementCalendarFromDb(market);
  const state = date => resolveAccountState(db, ACCOUNT, date, undefined, { calendar });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM account_event').get().n, 0);
  assert.equal(state(EXECUTION_DAY).cash.buying_power_cents, 0);
  const unfilled = await midday(r1);
  assert.deepEqual(buyingChecks(unfilled), Array(5).fill('BROKER_UNVERIFIED'));

  // Explicitly create *one synthetic* partial fill at the reference price, so
  // its ¥5 commission is separate from unrealized price slippage in projections.
  // Override settlement date for this scenario; this is not a claim about what
  // this fund/broker would actually settle on. No other legs are recorded.
  const event = recordEvent(db, { source: 'synthetic', event_id: 'fixture-partial', account_id: ACCOUNT,
    event_type: 'TRADE_SELL', occurred_on: EXECUTION_DAY, settled_on: SETTLEMENT_DAY,
    ts_code: BOND, quantity: 1000, price_milli: 10_000, fee_cents: 500 }, { calendar });
  assert.equal(event.status, 'RECORDED');
  const partial = state(EXECUTION_DAY);
  const settled = state(SETTLEMENT_DAY);
  assert.equal(partial.snapshot.positions[0].quantity, 9000);
  assert.equal(partial.cash.unsettled_cents, 999_500);
  assert.equal(partial.cash.withdrawable_cents, 0);
  // This is the ledger model's convention, NOT evidence the broker advanced proceeds.
  assert.equal(partial.cash.buying_power_cents, 999_500);
  assert.equal(settled.cash.unsettled_cents, 0);
  assert.equal(settled.cash.withdrawable_cents, 999_500);
  assert.equal(settled.cash.buying_power_cents, 999_500);
  assert.ok(settled.cash.buying_power_cents < readiness.funding.projected_buy_outflow_net_cents);
  const staleBrief = await midday(r1);
  assert.equal(staleBrief.execution_readiness.can_present_as_executable, false);
  assert.ok(staleBrief.execution_readiness.reasons.includes('ACCOUNT_EVENTS_AFTER_BRIEF'));
  assert.deepEqual(buyingChecks(staleBrief), Array(5).fill('ACCOUNT_EVIDENCE_BLOCKED'));
  assert.equal(staleBrief.execution_readiness.funding.confirmed_sell_funds_available_cents, null);
  assert.equal(staleBrief.execution_readiness.funding.broker_available_cash_cents, null);
  t.diagnostic(JSON.stringify({ noSellCash: projected.no_sells.ending_cash_cents,
    partialProjectedCash: projected.selected_partial_sells.ending_cash_cents,
    fullProjectedCash: projected.all_fills.ending_cash_cents, partialLedgerCash: partial.cash,
    settledLedgerCash: settled.cash, noFillCheck: buyingChecks(unfilled), partialCheck: buyingChecks(staleBrief) }));
});

test('holdings-matched R0/R1 reference comparison (not fee, ordering, or settlement parity)', {
  skip: process.env.FINANCE_V341_BOND_REFERENCE !== '1' && 'set FINANCE_V341_BOND_REFERENCE=1 to include the Python reference',
}, t => {
  const refs = runR0(inputs);
  t.diagnostic(`fixture_sha256=${createHash('sha256').update(FIXTURE_BYTES).digest('hex')}`);
  for (const [label, r0] of Object.entries(refs)) {
    const r1 = runR1(t, inputs[label]);
    const legs = assertR1(label, r1);
    assert.equal(r0.target_bond_bps, 0);
    assert.deepEqual(r0.target_weights_bps, TARGET_WEIGHTS);
    assert.equal(r0.b1_state, r1.out.fundamental_regime.b1_state);
    assert.equal(r0.effective_regime, r1.out.router.effective_regime);
    assert.equal(r0.fvo_applied_delta_bps, r1.out.router.fvo.effective_delta_bps);
    assert.equal(r0.router_effective_cap_bps, 4250);
    assert.equal(r0.align_due, true);
    assert.ok(r0.orders.every(o => !BOND_CODES.has(o.code) || o.side === 'SELL'));
    if (label === 'zeroSellable') {
      assert.deepEqual(r0.orders, []);
      assert.equal(r0.post_buy_risk_bps, 0);
    } else {
      // Keep order as emitted. In the sufficient-cash case, same quantities
      // are corroborated, but the first buy differs (symbol order vs sleeve order).
      const r0Buys = r0.orders.filter(o => o.side === 'BUY');
      const r1Buys = legs.filter(o => o.side === 'BUY');
      assert.deepEqual(r0Buys.map(o => o.code), ['159205.SZ', '159207.SZ', '159330.SZ', '159549.SZ', '518880.SH']);
      assert.deepEqual(Object.fromEntries(r0Buys.map(o => [o.code, o.qty])),
        Object.fromEntries(BUY_ORDER.map((code, i) => [code, EXPECTED.sufficient.buys[i]])));
      assert.notEqual(r0Buys[0].code, r1Buys[0].code);
      assert.equal(r0.post_buy_risk_bps, 4240);
      if (label === 'shortfall') {
        assert.deepEqual(r0.orders[0], { code: BOND, side: 'SELL', stage: 3, reason: 'BOND_FUNDING', qty: 4300, target_weight_bps: 5700 });
        assert.equal(legs[0].qty, 4200, 'first order differs before the buy sizing/ordering');
      } else {
        assert.ok(r0.orders.every(o => o.side === 'BUY'));
        assert.equal(r0.post_buy_risk_bps, r1.out.align_summary.post_action_risk_equity_bps);
      }
    }
    t.diagnostic(`${label} ${JSON.stringify({ referenceOrders: r0.orders, engineOrders: legs })}`);
  }
});
