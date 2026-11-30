import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

// V3.4.1 防守蓄水池路由：CASH_EQUIVALENT（东财天天宝/现金）不得生成任何国债 ETF 目标槽、
// 国债买入腿或国债漂移阻断；现金蓄水池勾稽必须逐分恒等。
const RELEASE_V340_PATH = '/home/jcshi/workspace/AShareInvestor/docs/v3-offensive-system/fee-profiles/v3_offensive_policy_release_v3.4.0.json';
const EXPECTED_V340_HASH = 'de6879a2ea178453a7772bd51dbf0e4418380ff7d4f8f4bfd4d4904c9f128ebb';

const dir = mkdtempSync(join(tmpdir(), 'ashare-v341-cash-'));
process.env.ASHARE_DATA_DIR = dir;
process.env.ASHARE_DB_PATH = join(dir, 'ashare.sqlite');
process.env.ASHARE_PORTFOLIO_DB_PATH = join(dir, 'portfolio.sqlite');
delete process.env.ASHARE_V3_ADMISSION_DB;

const RELEASE_AVAILABLE = existsSync(RELEASE_V340_PATH);
if (RELEASE_AVAILABLE) {
  process.env.ASHARE_V3_POLICY_RELEASE_PATH = RELEASE_V340_PATH;
  process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES = EXPECTED_V340_HASH;
} else {
  delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;
  delete process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
}

const { openAshareDb, upsertRows } = await import('../build/ashare/db.js');
const { openPortfolioDb } = await import('../build/portfolio/db.js');
const { loadApprovedV3Policy } = await import('../build/portfolio/v3Policy.js');
const { runActionEngine } = await import('../build/portfolio/actionEngine.js');
const { weekdays } = await import('./ashare-fixture.mjs');

const BOND_CODES = new Set(['159649.SZ', '511260.SH', '511010.SH']);
const START_CASH_CENTS = 10_000_000; // ¥100,000
const BASE_POLICY = RELEASE_AVAILABLE ? loadApprovedV3Policy({ asOf: '20261126' }) : null;

function skipUnlessRelease(t) {
  if (!RELEASE_AVAILABLE) {
    t.skip(`v3.4.0 signed release missing at ${RELEASE_V340_PATH}`);
    return true;
  }
  return false;
}

function cashPolicy(overrides = {}) {
  return {
    ...BASE_POLICY,
    defensive_reservoir_mode: 'CASH_EQUIVALENT',
    treat_wealth_as_cash_equivalent: true,
    ...overrides,
  };
}

let dbSeq = 0;
function freshPortfolioDb() {
  dbSeq += 1;
  const path = join(dir, `v341-${dbSeq}-portfolio.sqlite`);
  return openPortfolioDb(path, { marketPath: join(dir, `v341-${dbSeq}-market.sqlite`) });
}

const tradeDays = weekdays('20261102', 30);
const marketDb = openAshareDb(join(dir, 'v341-market.sqlite'));
upsertRows(marketDb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], tradeDays.map((d, i) => ({
  cal_date: d, is_open: 1, pretrade_date: tradeDays[i - 1] ?? null,
})));
after(() => { try { marketDb.close(); } catch { /* process exit */ } });

function candidateRow({
  code,
  name,
  asOf = '20261126',
  closeMilli,
  category = 'broad_based',
  buyBlocked = false,
  score = 0.5,
}) {
  return {
    rank: 1,
    ts_code: code,
    category,
    category_label: category,
    name,
    name_source: 'fund_basic',
    held: false,
    included: true,
    eligibility: 'eligible',
    status: 'OK',
    status_reasons: [],
    as_of_trade_date: asOf,
    filters: {
      premium_discount: {
        state: buyBlocked ? 'block' : 'pass',
        detail: '',
        value_pct: 0.1,
        premium_bps: 10,
        unit_nav: closeMilli / 1000,
        nav_date: asOf,
        lag_trade_days: 0,
        nav_stale: false,
        buy_blocked: buyBlocked,
      },
    },
    data: {
      bars_used: 60,
      latest_bar_date: asOf,
      latest_close_milli: closeMilli,
      price_basis: 'qfq_adjusted',
      adj_base: null,
      adj_missing_bars: 0,
      share: { fd_share_wan: 100_000, trade_date: asOf },
      size_wan_cny: 10_000_000,
      unit_nav: closeMilli / 1000,
      nav_date: asOf,
      premium_bps: 10,
      nav_stale: false,
      buy_blocked: buyBlocked,
      coverage: {
        fund_basic: true, fund_daily: true, fund_adj: true, fund_share: true, fund_nav: true, latest_trade_date: asOf,
      },
    },
    exclusions: [],
    score,
    score_components: {},
    source: 'server_cache',
    research: {},
  };
}

function makeCandidates(asOf = '20261126') {
  return [
    candidateRow({ code: '159549.SZ', name: '红利低波100ETF', asOf, closeMilli: 1000, category: 'industry_theme', score: 0.30 }),
    candidateRow({ code: '159207.SZ', name: '智选高股息ETF', asOf, closeMilli: 1000, category: 'industry_theme', score: 0.25 }),
    candidateRow({ code: '518880.SH', name: '黄金ETF华安', asOf, closeMilli: 7500, category: 'gold', score: 0.40 }),
    candidateRow({ code: '159649.SZ', name: '国开债ETF', asOf, closeMilli: 10_000, category: 'bond', score: 0.10 }),
    candidateRow({ code: '511260.SH', name: '十年国债ETF', asOf, closeMilli: 12_000, category: 'bond', score: 0.10 }),
    candidateRow({ code: '511010.SH', name: '国债ETF', asOf, closeMilli: 12_500, category: 'bond', score: 0.10 }),
    candidateRow({ code: '159205.SZ', name: '创业板ETF东财', asOf, closeMilli: 1000, category: 'broad_based', score: 0.20 }),
    candidateRow({ code: '159330.SZ', name: '沪深300ETF东财', asOf, closeMilli: 4000, category: 'broad_based', score: 0.10 }),
  ];
}

function makeRegime(asOf, extra = {}) {
  return {
    schema: 'ashare-market-regime/1.0',
    as_of_trade_date: asOf,
    available: true,
    regime: 'DEFENSIVE',
    raw_regime: 'DEFENSIVE',
    target_equity_bps: 2500,
    target_equity_pct: 25,
    hysteresis_held: false,
    crash_override: false,
    style: 'BALANCED',
    style_spread_20d_pct: 0,
    value_anchor: {},
    growth_anchor: {},
    breadth: { pct_above_ma60: 0.3 },
    history: [],
    regime_label_zh: '空头防守档',
    style_label_zh: '大小盘均衡',
    summary_zh: '',
    notes: [],
    ...extra,
  };
}

function holding({
  code,
  name = code,
  qty,
  priceMilli,
  asOf = '20261126',
  sellable = qty,
}) {
  return {
    ts_code: code,
    name,
    quantity: qty,
    sellable_quantity: sellable,
    price_milli: priceMilli,
    market_value_cents: Math.round(qty * (priceMilli / 10)),
    ref_cost_milli: priceMilli,
    latest_bar_date: asOf,
    bar_quality: 'READY',
  };
}

function runEngine({
  db,
  asOf = '20261126',
  policy,
  holdings = [],
  cashCents = START_CASH_CENTS,
  wealthCents,
  totalAssetsCents = START_CASH_CENTS,
  marketRegime,
  alignDue,
}) {
  return runActionEngine({
    portfolioDb: db,
    marketDb,
    accountId: 'real-main',
    asOf,
    policy,
    holdings,
    cashCents,
    totalAssetsCents,
    ...(wealthCents === undefined ? {} : { wealthCents }),
    ...(alignDue === undefined ? {} : { alignDue }),
    marketRegime: marketRegime ?? makeRegime(asOf),
    stockSwingScreen: { candidates: [] },
    candidates: { schema: 'ashare-etf-candidate-screen/1.0', candidates: makeCandidates(asOf) },
  });
}

function allLegs(out) {
  return out.actions.flatMap(action => action.legs);
}

function buyLegs(out) {
  return allLegs(out).filter(leg => leg.side === 'BUY');
}

function legsFor(out, code) {
  return allLegs(out).filter(leg => leg.ts_code === code);
}

function slotFor(out, code) {
  return (out.align_summary?.target_slots ?? []).find(slot => slot.ts_code === code) ?? null;
}

function assertNoBondBuy(out, label) {
  const legs = allLegs(out);
  for (const code of BOND_CODES) {
    assert.ok(
      !legs.some(leg => leg.ts_code === code && leg.side === 'BUY'),
      `${label}: CASH_EQUIVALENT must not emit a BUY leg for ${code}`,
    );
  }
  assert.ok(
    !legs.some(leg => leg.reason === 'P3_DEFENSIVE_BOND_RESERVOIR'),
    `${label}: CASH_EQUIVALENT must not emit a defensive bond reservoir leg`,
  );
}

function assertNoBondTargetSlot(out, label) {
  const slots = out.align_summary?.target_slots ?? [];
  assert.ok(
    !slots.some(slot => slot.sleeve === 'BOND_RESERVOIR'),
    `${label}: CASH_EQUIVALENT target map must not contain a BOND_RESERVOIR slot`,
  );
  assert.ok(
    !slots.some(slot => BOND_CODES.has(slot.ts_code)),
    `${label}: CASH_EQUIVALENT target map must not contain any bond ETF code`,
  );
}

function assertNoBondReservoirBlocker(out, label) {
  for (const blocker of out.blockers) {
    assert.ok(!blocker.includes('国债'), `${label}: bond-related blocker leaked: ${blocker}`);
    assert.ok(!blocker.includes('159649'), `${label}: 159649 blocker leaked: ${blocker}`);
  }
}

function assertCashReconciliation(out, label) {
  const reservoir = out.align_summary?.cash_reservoir;
  assert.ok(reservoir, `${label}: align_summary.cash_reservoir must exist`);
  let sellNetCents = 0;
  let buyOutflowCents = 0;
  let legFeesCents = 0;
  for (const leg of allLegs(out)) {
    legFeesCents += leg.fees_cents;
    if (leg.side === 'SELL') sellNetCents += leg.net_cents;
    else buyOutflowCents += leg.net_cents;
  }
  // Identity #1: from the reservoir's own components.
  assert.equal(
    reservoir.starting_cash_cents + reservoir.sell_proceeds_net_cents - reservoir.buy_outflow_net_cents,
    reservoir.ending_cash_cents,
    `${label}: starting + sell_proceeds_net - buy_outflow_net must equal ending_cash_cents exactly`,
  );
  assert.equal(reservoir.reconciliation_error_cents, 0, `${label}: reconciliation_error_cents must be 0`);
  // Identity #2: independently re-sum every leg in out.actions.
  assert.equal(reservoir.sell_proceeds_net_cents, sellNetCents, `${label}: sell_proceeds_net_cents must equal summed SELL legs`);
  assert.equal(reservoir.buy_outflow_net_cents, buyOutflowCents, `${label}: buy_outflow_net_cents must equal summed BUY legs`);
  assert.equal(
    reservoir.starting_cash_cents + sellNetCents - buyOutflowCents,
    reservoir.ending_cash_cents,
    `${label}: starting cash + summed leg net flows must equal ending_cash_cents to the cent`,
  );
  assert.equal(reservoir.total_leg_fees_cents, legFeesCents, `${label}: total_leg_fees_cents must equal summed leg fees`);
  assert.equal(reservoir.reservoir_fee_cents, 0, `${label}: cash-equivalent reservoir itself carries zero fee`);
  assert.equal(reservoir.slippage_cents, 0, `${label}: cash-equivalent reservoir itself carries no slippage`);
  return reservoir;
}

function applyAllLegs(out, baseHoldings, startCashCents, asOf) {
  const qty = new Map(baseHoldings.map(h => [h.ts_code, h.quantity]));
  const priceByCode = new Map(makeCandidates(asOf).map(row => [row.ts_code, row.data.latest_close_milli]));
  let cashCents = startCashCents;
  for (const leg of allLegs(out)) {
    const sign = leg.side === 'SELL' ? -1 : 1;
    qty.set(leg.ts_code, (qty.get(leg.ts_code) ?? 0) + sign * leg.quantity);
    cashCents += leg.side === 'SELL' ? leg.net_cents : -leg.net_cents;
  }
  const holdings = [...qty.entries()]
    .filter(([, quantity]) => quantity > 0)
    .map(([code, quantity]) => holding({
      code,
      qty: quantity,
      priceMilli: priceByCode.get(code) ?? 1000,
      asOf,
    }));
  const totalAssetsCents = holdings.reduce((sum, h) => sum + h.market_value_cents, 0) + cashCents;
  return { holdings, cashCents, totalAssetsCents };
}

test('DEFENSIVE + zero bond holdings + CASH_EQUIVALENT: no bond slot/leg/blocker, align_due only from real equity drift', t => {
  if (skipUnlessRelease(t)) return;
  assert.equal(BASE_POLICY.version, 'v3.4.0');
  assert.equal(BASE_POLICY.runtime_can_open, true);

  const db = freshPortfolioDb();
  const out = runEngine({ db, policy: cashPolicy() });

  assert.equal(out.align_summary?.defensive_reservoir_mode, 'CASH_EQUIVALENT');
  // align_due is true here because the 10% gold core is unheld (drift 10% >= 400bps gold band),
  // i.e. a real risk-equity drift — never because of a phantom bond target.
  assert.equal(out.align_summary?.align_due, true);
  const gold = slotFor(out, '518880.SH');
  assert.ok(gold, 'CASH_EQUIVALENT still targets the CORE_40 gold core');
  assert.equal(gold.sleeve, 'CHASSIS_GOLD');
  assert.equal(gold.held_cents, 0);
  assert.ok(
    gold.target_cents >= Math.round(START_CASH_CENTS * 0.04),
    'gold drift must exceed the 400bps gold drift band, giving align_due a real equity reason',
  );
  assert.ok(slotFor(out, '159549.SZ'), 'low-vol core target 159549.SZ exists');
  assert.ok(slotFor(out, '159207.SZ'), 'low-vol core target 159207.SZ exists');

  assertNoBondTargetSlot(out, 'DEFENSIVE CASH');
  assertNoBondBuy(out, 'DEFENSIVE CASH');
  assertNoBondReservoirBlocker(out, 'DEFENSIVE CASH');
  assertCashReconciliation(out, 'DEFENSIVE CASH');

  // Force align_due=false: with no target alignment due, CASH_EQUIVALENT must emit zero legs.
  // (TREASURY_ETF emits its reservoir buy even then — see the backward-compat test.)
  const outNoAlign = runEngine({ db, policy: cashPolicy(), alignDue: false });
  assert.equal(outNoAlign.align_summary?.align_due, false);
  assert.equal(outNoAlign.align_summary?.defensive_reservoir_mode, 'CASH_EQUIVALENT');
  assert.deepEqual(outNoAlign.actions, [], 'CASH_EQUIVALENT must not emit a bond reservoir buy when nothing is align-due');
  assertNoBondBuy(outNoAlign, 'DEFENSIVE CASH alignDue=false');
  assertNoBondReservoirBlocker(outNoAlign, 'DEFENSIVE CASH alignDue=false');
  assertCashReconciliation(outNoAlign, 'DEFENSIVE CASH alignDue=false');
  db.close();
});

test('ICE_10 + zero bond holdings + CASH_EQUIVALENT: no bond slot/leg/blocker, core equity buys still occur within cap', t => {
  if (skipUnlessRelease(t)) return;
  const db = freshPortfolioDb();
  const out = runEngine({
    db,
    policy: cashPolicy(),
    marketRegime: makeRegime('20261126', {
      ice10_active: true,
      ice10_remaining_days: 15,
      breadth: { pct_above_ma60: 0.08 },
    }),
  });

  assert.equal(out.router.effective_regime, 'ICE_10');
  assert.equal(out.align_summary?.target_equity_cap_bps, 3500);
  assert.equal(out.align_summary?.defensive_reservoir_mode, 'CASH_EQUIVALENT');

  assertNoBondTargetSlot(out, 'ICE_10 CASH');
  assertNoBondBuy(out, 'ICE_10 CASH');
  assertNoBondReservoirBlocker(out, 'ICE_10 CASH');

  const buys = buyLegs(out);
  for (const code of ['159549.SZ', '159207.SZ', '518880.SH']) {
    assert.ok(buys.some(leg => leg.ts_code === code), `ICE_10 CASH must still buy ${code}`);
  }
  const totalBuyGrossCents = buys.reduce((sum, leg) => sum + leg.gross_cents, 0);
  assert.ok(
    totalBuyGrossCents <= Math.round(START_CASH_CENTS * 0.35),
    `ICE_10 risk-equity buys ${totalBuyGrossCents} must stay within the 3500bps cap`,
  );
  assertCashReconciliation(out, 'ICE_10 CASH');
  db.close();
});

test('CASH_EQUIVALENT cash_reservoir: starting + sell net - buy net == ending to the cent across SELL and BUY legs', t => {
  if (skipUnlessRelease(t)) return;
  const db = freshPortfolioDb();
  // ¥30,000 non-target legacy (30%) + ¥70,000 cash: glide sells the legacy, then rebuilds
  // the low-vol/gold chassis, so both sell proceeds and buy outflow are non-zero.
  const out = runEngine({
    db,
    policy: cashPolicy(),
    holdings: [holding({ code: '159558.SZ', name: '半导体设备ETF', qty: 30_000, priceMilli: 1000 })],
    cashCents: 7_000_000,
    totalAssetsCents: 10_000_000,
  });

  assert.equal(out.align_summary?.defensive_reservoir_mode, 'CASH_EQUIVALENT');
  assert.ok(allLegs(out).some(leg => leg.side === 'SELL' && leg.ts_code === '159558.SZ'), 'scenario must exercise a SELL leg');
  assert.ok(buyLegs(out).length > 0, 'scenario must exercise BUY legs');
  assertNoBondBuy(out, 'sell+buy CASH');
  assertNoBondReservoirBlocker(out, 'sell+buy CASH');

  const reservoir = assertCashReconciliation(out, 'sell+buy CASH');
  assert.equal(reservoir.starting_cash_cents, 7_000_000);
  assert.equal(reservoir.target_cents, 7_500_000, 'cash reservoir target = full defensive budget (buffer included)');
  assert.ok(reservoir.sell_proceeds_net_cents > 0, 'sell_proceeds_net_cents must be positive');
  assert.ok(reservoir.buy_outflow_net_cents > 0, 'buy_outflow_net_cents must be positive');
  assert.notEqual(reservoir.ending_cash_cents, reservoir.starting_cash_cents);
  db.close();
});

test('two-day silence: after applying day-1 legs, day 2 CASH_EQUIVALENT has align_due=false and no bond action', t => {
  if (skipUnlessRelease(t)) return;
  const db = freshPortfolioDb();
  const day1 = runEngine({ db, asOf: '20261126', policy: cashPolicy() });
  assert.ok(buyLegs(day1).length > 0, 'day 1 must build the chassis');
  assertNoBondBuy(day1, 'day1 CASH');
  assertCashReconciliation(day1, 'day1 CASH');

  const applied = applyAllLegs(day1, [], START_CASH_CENTS, '20261127');
  const day2 = runEngine({
    db,
    asOf: '20261127',
    policy: cashPolicy(),
    holdings: applied.holdings,
    cashCents: applied.cashCents,
    totalAssetsCents: applied.totalAssetsCents,
    marketRegime: makeRegime('20261127'),
  });

  assert.equal(day2.align_summary?.defensive_reservoir_mode, 'CASH_EQUIVALENT');
  // All slots are within their drift bands after day-1 fills: low-vol drift is a few hundred
  // cents (< 1000bps band) and gold holds silently (2.5% gap < 400bps band), so no bond drift
  // can force a daily realignment.
  assert.equal(day2.align_summary?.align_due, false);
  assert.deepEqual(day2.actions, []);
  assertNoBondTargetSlot(day2, 'day2 CASH');
  assertNoBondBuy(day2, 'day2 CASH');
  assertNoBondReservoirBlocker(day2, 'day2 CASH');
  assertCashReconciliation(day2, 'day2 CASH');
  assert.equal(day2.align_summary.cash_reservoir.starting_cash_cents, applied.cashCents);
  db.close();
});

test('backward compatibility: absent mode defaults to TREASURY_ETF and still buys 159649.SZ reservoir', t => {
  if (skipUnlessRelease(t)) return;
  assert.equal(BASE_POLICY.defensive_reservoir_mode, 'TREASURY_ETF');
  assert.equal(BASE_POLICY.treat_wealth_as_cash_equivalent, false);

  const db = freshPortfolioDb();
  const out = runEngine({ db, policy: BASE_POLICY });

  assert.equal(out.align_summary?.defensive_reservoir_mode, 'TREASURY_ETF');
  const bondBuys = legsFor(out, '159649.SZ').filter(leg => leg.side === 'BUY');
  assert.equal(bondBuys.length, 1, 'TREASURY_ETF mode must emit exactly one 159649.SZ BUY leg');
  assert.ok(bondBuys[0].quantity >= 100);
  assert.ok(
    (out.align_summary?.target_slots ?? []).some(slot => slot.ts_code === '159649.SZ' && slot.sleeve === 'BOND_RESERVOIR'),
    'TREASURY_ETF mode must keep the BOND_RESERVOIR target slot',
  );
  assert.equal(out.align_summary?.cash_reservoir?.target_cents, 0, 'TREASURY_ETF mode has no cash reservoir target');
  assertCashReconciliation(out, 'TREASURY ETF');
  db.close();
});

test('CASH_EQUIVALENT with an existing 159649.SZ holding: no additional bond BUY, no bond-drift action/blocker', t => {
  if (skipUnlessRelease(t)) return;
  const db = freshPortfolioDb();
  const out = runEngine({
    db,
    policy: cashPolicy(),
    holdings: [holding({ code: '159649.SZ', name: '国开债ETF', qty: 5_000, priceMilli: 10_000 })],
    cashCents: 10_000_000,
    totalAssetsCents: 10_500_000,
  });

  assert.equal(out.align_summary?.defensive_reservoir_mode, 'CASH_EQUIVALENT');
  assertNoBondBuy(out, 'existing bond CASH');
  assertNoBondReservoirBlocker(out, 'existing bond CASH');

  const bondSlot = slotFor(out, '159649.SZ');
  assert.ok(bondSlot, 'existing bond holding must be recorded in the target map');
  assert.equal(bondSlot.sleeve, 'BOND_RESERVOIR');
  assert.equal(bondSlot.target_cents, 0, 'CASH_EQUIVALENT sets no bond target for existing holdings');
  for (const leg of legsFor(out, '159649.SZ')) {
    assert.equal(leg.side, 'SELL', 'any bond leg in CASH_EQUIVALENT may only be a SELL, never a BUY');
  }
  // align_due is driven by the unheld 10% gold core (10.5% gap >= 400bps band), not bond drift.
  const gold = slotFor(out, '518880.SH');
  assert.ok(gold && gold.target_cents - gold.held_cents >= Math.round(10_500_000 * 0.04));
  assertCashReconciliation(out, 'existing bond CASH');
  db.close();
});

test('treat_wealth_as_cash_equivalent adds wealth_cents to starting cash and investable NAV', t => {
  if (skipUnlessRelease(t)) return;
  const db = freshPortfolioDb();
  const withWealthAsCash = runEngine({
    db,
    policy: cashPolicy(),
    cashCents: 8_000_000,
    wealthCents: 2_000_000,
    totalAssetsCents: 10_000_000,
  });
  const onReservoir = assertCashReconciliation(withWealthAsCash, 'wealth-as-cash on');
  assert.equal(onReservoir.starting_cash_cents, 10_000_000, 'cash + wealth must seed the working cash');
  assert.equal(onReservoir.target_cents, 7_500_000, 'defensive target uses wealth-inclusive investable NAV');

  const withWealthExcluded = runEngine({
    db,
    policy: cashPolicy({ treat_wealth_as_cash_equivalent: false }),
    cashCents: 8_000_000,
    wealthCents: 2_000_000,
    totalAssetsCents: 10_000_000,
  });
  const offReservoir = assertCashReconciliation(withWealthExcluded, 'wealth-as-cash off');
  assert.equal(offReservoir.starting_cash_cents, 8_000_000, 'wealth stays outside working cash when the switch is off');
  assert.equal(offReservoir.target_cents, 6_000_000, 'defensive target excludes wealth when the switch is off');
  db.close();
});
