import { ETF_CANDIDATE_DECLARATIONS } from '../ashare/etfDeclarations.js';
import { isRiskEquityHolding } from './actionEngine.js';

export type PlanRiskBucket = 'STOCK_ETF' | 'GOLD' | 'DEFENSIVE' | 'UNCLASSIFIED_RISK';

const declaredEtfCategories = new Map(ETF_CANDIDATE_DECLARATIONS.map(row => [row.ts_code, row.category]));

/** Only policy-exempt codes are defensive; a missing category never excludes an asset from risk. */
export function classifyPlanRiskBucket(tsCode: string, assetClass?: string | null, goldCoreCode?: string): PlanRiskBucket {
  if (!isRiskEquityHolding(tsCode)) return 'DEFENSIVE';
  const category = declaredEtfCategories.get(tsCode);
  // Gold-miner equities (e.g. the declared gold industry ETF) are not bullion.
  if (tsCode === goldCoreCode || category === 'gold') return 'GOLD';
  if (category || assetClass === 'EQUITY' || assetClass === 'CROSS_BORDER') return 'STOCK_ETF';
  if (assetClass === 'GOLD') return 'GOLD';
  return 'UNCLASSIFIED_RISK';
}

export interface PlanProjectionHolding {
  ts_code: string;
  quantity: number;
  /** Same-day close; never substitute a stale bar, cost, or snapshot reference. */
  price_milli: number | null;
  risk_bucket: PlanRiskBucket;
}

export interface PlanProjectionLeg {
  side: 'BUY' | 'SELL';
  ts_code: string;
  quantity: number | null;
  lot_size: number;
  price_milli: number | null;
  /** If an as-of date is supplied, a new-position mark must belong to that date. */
  quote_trade_date?: string | null;
  gross_cents: number | null;
  fees_cents: number | null;
  net_cents: number | null;
}

export interface SelectedSellQuantity {
  /** Zero-based position in the complete published execution list (not the first-page preview). */
  plan_index: number;
  leg_index: number;
  quantity: number;
}

export interface CalculatePlanProjectionInput {
  holdings: readonly PlanProjectionHolding[];
  plans: readonly { code: string; legs: readonly PlanProjectionLeg[] }[];
  /** Report integration supplies the close day to reject stale or undated marks on new buys. */
  asOfTradeDate?: string;
  /** Investable NAV before any of these hypothetical fills. */
  openingNavCents: number | null;
  /** Reference spending capacity on the plan's funding basis; not verified broker buying power. */
  openingCashCents?: number | null;
  equityCapBps?: number | null;
  riskBucketByCode?: ReadonlyMap<string, PlanRiskBucket>;
  /** Only selected sells fill in this scenario; all published buys still hypothetically fill. */
  selectedSellQuantities?: readonly SelectedSellQuantity[];
  /** Partial executions must be re-estimated rather than prorating minimum commissions. */
  estimatePartialSellFeesCents?: (leg: PlanProjectionLeg, grossCents: number, quantity: number) => number | null;
}

export interface PlanProjectionFill extends Omit<SelectedSellQuantity, 'quantity'> {
  ts_code: string;
  side: 'BUY' | 'SELL';
  quantity: number | null;
  gross_cents: number | null;
  fees_cents: number | null;
  net_cents: number | null;
  fee_basis: 'PUBLISHED_REFERENCE' | 'PARTIAL_REESTIMATE' | 'UNAVAILABLE';
}

export interface PlanProjectionPosition {
  ts_code: string;
  quantity: number;
  risk_bucket: PlanRiskBucket;
  price_milli: number | null;
  price_source: 'SAME_DAY_CLOSE' | 'PUBLISHED_BUY_REFERENCE' | 'UNAVAILABLE';
  market_value_cents: number | null;
}

export interface PlanProjectionScenario {
  status: 'READY' | 'DEGRADED' | 'NOT_READY';
  filled_legs: PlanProjectionFill[];
  positions: PlanProjectionPosition[];
  /** Held codes marked at a verified close that differs from a published buy reference. */
  reference_mark_mismatch_codes: string[];
  opening_nav_cents: number | null;
  risk_stock_etf_cents: number | null;
  risk_gold_cents: number | null;
  /** All policy-risk exposure including gold and priced but unclassified risk. */
  risk_total_cents: number | null;
  risk_stock_etf_bps: number | null;
  risk_gold_bps: number | null;
  risk_total_bps: number | null;
  total_fees_cents: number | null;
  /** Same marks; only the denominator changes by estimated fees/slippage. Not a projected NAV mark. */
  after_fees: {
    nav_cents: number | null;
    risk_stock_etf_bps: number | null;
    risk_gold_bps: number | null;
    risk_total_bps: number | null;
  };
  unknown_risk_codes: string[];
  unclassified_risk_codes: string[];
  ending_cash_cents: number | null;
  equity_cap_excess_cents: number | null;
  issues: string[];
}

interface SellDependency {
  /** False means the dependency was not demonstrated; it is not proof of independence. */
  requires_sell_proceeds: boolean;
  /** False means the dependency was not demonstrated; it is not proof of independence. */
  requires_risk_reduction: boolean;
}

export interface PlanProjection {
  opening_nav_basis: 'INVESTABLE_NAV_BEFORE_REFERENCE_FILLS';
  opening_cash_cents: number | null;
  equity_cap_bps: number | null;
  all_fills: PlanProjectionScenario;
  no_sells: PlanProjectionScenario;
  selected_partial_sells: PlanProjectionScenario | null;
  /** A true flag proves reliance on sells for the entire batch, not on any specific sell leg. */
  buy_batch_dependencies: SellDependency;
  /** A buy is listed only if it fails on its own without sells but the batch fits with sells. */
  buy_dependencies: (Omit<SelectedSellQuantity, 'quantity'> & SellDependency & { ts_code: string })[];
}

interface IndexedLeg {
  planIndex: number;
  legIndex: number;
  leg: PlanProjectionLeg;
}

interface Fill extends PlanProjectionFill {
  leg: PlanProjectionLeg;
}

function nonNegativeInteger(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function positiveInteger(value: number | null | undefined): value is number {
  return nonNegativeInteger(value) && value > 0;
}

function valueCents(quantity: number, priceMilli: number): number | null {
  const value = Number((BigInt(quantity) * BigInt(priceMilli) + 5n) / 10n);
  return nonNegativeInteger(value) ? value : null;
}

function addCents(a: number | null, b: number | null): number | null {
  if (a === null || b === null) return null;
  const total = a + b;
  return Number.isSafeInteger(total) ? total : null;
}

function normalizedCapBps(cap: number | null | undefined): number | null {
  return nonNegativeInteger(cap) && cap <= 10_000 ? cap : null;
}

function ratioBps(value: number | null, nav: number | null): number | null {
  if (value === null || nav === null) return null;
  const bps = Math.round((value / nav) * 10_000);
  return nonNegativeInteger(bps) ? bps : null;
}

function makeFill(row: IndexedLeg, input: CalculatePlanProjectionInput, selected?: number): Fill {
  const { leg } = row;
  const base = { leg, plan_index: row.planIndex, leg_index: row.legIndex, ts_code: leg.ts_code, side: leg.side };
  if (!positiveInteger(leg.quantity)) {
    return { ...base, quantity: null, gross_cents: null, fees_cents: null, net_cents: null, fee_basis: 'UNAVAILABLE' };
  }
  const quantity = selected ?? leg.quantity;
  if (input.asOfTradeDate !== undefined && leg.quote_trade_date !== input.asOfTradeDate) {
    return { ...base, quantity, gross_cents: null, fees_cents: null, net_cents: null, fee_basis: 'UNAVAILABLE' };
  }
  const partial = quantity !== leg.quantity;
  const grossCents = partial
    ? positiveInteger(leg.price_milli) ? valueCents(quantity, leg.price_milli) : null
    : nonNegativeInteger(leg.gross_cents) ? leg.gross_cents : null;
  const fees = !partial ? leg.fees_cents : grossCents === null
    ? null : input.estimatePartialSellFeesCents?.(leg, grossCents, quantity);
  const feesCents = nonNegativeInteger(fees) ? fees : null;
  // The signed sell net may be negative for a small fill with a minimum fee.
  const expectedNet = feesCents === null ? null : addCents(grossCents, leg.side === 'SELL' ? -feesCents : feesCents);
  const rawNet = partial ? expectedNet : leg.net_cents ?? expectedNet;
  const netCents = rawNet !== null && Number.isSafeInteger(rawNet) && (leg.side === 'SELL' || rawNet >= 0)
    && (expectedNet === null || rawNet === expectedNet) ? rawNet : null;
  return {
    ...base, quantity, gross_cents: grossCents, fees_cents: feesCents, net_cents: netCents,
    fee_basis: feesCents === null ? 'UNAVAILABLE' : partial ? 'PARTIAL_REESTIMATE' : 'PUBLISHED_REFERENCE',
  };
}

function sellSelection(
  legs: readonly IndexedLeg[],
  selected: readonly SelectedSellQuantity[],
  input: CalculatePlanProjectionInput,
): { fills: Fill[]; issues: string[] } {
  const selectedByLeg = new Map<string, number>();
  const sells = new Map(legs.filter(({ leg }) => leg.side === 'SELL')
    .map(row => [`${row.planIndex}:${row.legIndex}`, row]));
  const issues: string[] = [];
  for (const row of selected) {
    const key = `${row.plan_index}:${row.leg_index}`;
    const leg = sells.get(key)?.leg;
    if (!leg || selectedByLeg.has(key) || !nonNegativeInteger(row.quantity)
      || !positiveInteger(leg.quantity) || row.quantity > leg.quantity
      || (row.quantity > 0 && row.quantity < leg.quantity
        && (!positiveInteger(leg.lot_size) || row.quantity % leg.lot_size !== 0))) {
      issues.push(`invalid_sell_selection:${key}`);
      continue;
    }
    selectedByLeg.set(key, row.quantity);
  }
  const fills = [...selectedByLeg].flatMap(([key, quantity]) => quantity === 0 ? [] : [makeFill(sells.get(key)!, input, quantity)]);
  return { fills, issues };
}

interface Position {
  bucket: PlanRiskBucket;
  openingQuantity: number;
  closingPrice: number | null;
  boughtQuantity: number;
  buyMarks: Set<number | null>;
}

function evaluate(
  input: CalculatePlanProjectionInput,
  fills: readonly Fill[],
  selectionIssues: readonly string[] = [],
): PlanProjectionScenario {
  const positions = new Map<string, Position>();
  const issues = [...selectionIssues];
  for (const holding of input.holdings) {
    if (!nonNegativeInteger(holding.quantity) || positions.has(holding.ts_code)) {
      issues.push(`invalid_close_holding:${holding.ts_code}`);
      continue;
    }
    positions.set(holding.ts_code, {
      bucket: holding.risk_bucket,
      openingQuantity: holding.quantity,
      closingPrice: positiveInteger(holding.price_milli) ? holding.price_milli : null,
      boughtQuantity: 0, buyMarks: new Set(),
    });
  }

  let totalFees: number | null = 0;
  let cashDelta: number | null = 0;
  for (const { leg, quantity, fees_cents: feesCents, net_cents: netCents } of fills) {
    if (quantity === null) {
      issues.push(`missing_leg_quantity:${leg.side}:${leg.ts_code}`);
      continue;
    }
    totalFees = addCents(totalFees, feesCents);
    cashDelta = addCents(cashDelta, netCents === null ? null : leg.side === 'SELL' ? netCents : -netCents);
    const code = leg.ts_code;
    let position = positions.get(code);
    if (leg.side === 'SELL') {
      // Sell legs come out of opening lots. Do not assume a planned buy can cure an over-sell.
      if (!position || quantity > position.openingQuantity) issues.push(`sell_exceeds_close_quantity:${code}`);
      else position.openingQuantity -= quantity;
      continue;
    }
    if (!position) {
      position = {
        bucket: input.riskBucketByCode?.get(code) ?? classifyPlanRiskBucket(code),
        openingQuantity: 0, closingPrice: null, boughtQuantity: 0, buyMarks: new Set(),
      };
      positions.set(code, position);
    }
    const freshReference = input.asOfTradeDate === undefined || leg.quote_trade_date === input.asOfTradeDate;
    const price = freshReference && positiveInteger(leg.price_milli) ? leg.price_milli : null;
    const purchased = position.boughtQuantity + quantity;
    if (!positiveInteger(purchased)) issues.push(`invalid_buy_quantity:${code}`);
    else {
      position.boughtQuantity = purchased;
      position.buyMarks.add(price);
    }
  }

  const unknownRiskCodes: string[] = [];
  const unclassifiedRiskCodes: string[] = [];
  const mismatchCodes: string[] = [];
  const projectedPositions: PlanProjectionPosition[] = [];
  let stock: number | null = 0;
  let gold: number | null = 0;
  let unclassified: number | null = 0;
  for (const [code, position] of positions) {
    const quantity = position.openingQuantity + position.boughtQuantity;
    if (quantity === 0) continue;
    if (!positiveInteger(quantity)) {
      issues.push(`invalid_projected_quantity:${code}`);
      continue;
    }
    // A verified close always wins. Use a single agreed buy mark only if no unpriced opening shares remain.
    const mark = position.closingPrice ?? (position.openingQuantity === 0 && position.buyMarks.size === 1
      ? [...position.buyMarks][0] : null);
    if (position.closingPrice !== null && [...position.buyMarks].some(price => price !== null && price !== position.closingPrice)) {
      mismatchCodes.push(code);
    }
    const value = mark === null ? null : valueCents(quantity, mark);
    projectedPositions.push({
      ts_code: code, quantity, risk_bucket: position.bucket, price_milli: mark, market_value_cents: value,
      price_source: mark === null ? 'UNAVAILABLE' : position.closingPrice !== null ? 'SAME_DAY_CLOSE' : 'PUBLISHED_BUY_REFERENCE',
    });
    if (position.bucket === 'DEFENSIVE') continue;
    if (value === null) unknownRiskCodes.push(code);
    if (position.bucket === 'STOCK_ETF') stock = addCents(stock, value);
    else if (position.bucket === 'GOLD') gold = addCents(gold, value);
    else {
      unclassifiedRiskCodes.push(code);
      unclassified = addCents(unclassified, value);
    }
  }
  const invalid = issues.length > 0;
  const openingCash = nonNegativeInteger(input.openingCashCents) ? input.openingCashCents : null;
  const endingCash = !invalid ? addCents(openingCash, cashDelta) : null;
  const total = invalid ? null : addCents(addCents(stock, gold), unclassified);
  const splitUnknown = invalid || unclassifiedRiskCodes.length > 0;
  const stockEtf = splitUnknown ? null : stock;
  const goldRisk = splitUnknown ? null : gold;
  const nav = positiveInteger(input.openingNavCents) ? input.openingNavCents : null;
  const navLessFees = !invalid && totalFees !== null ? addCents(nav, -totalFees) : null;
  const netNav = positiveInteger(navLessFees) ? navLessFees : null;
  const capBps = normalizedCapBps(input.equityCapBps);
  const cap = nav !== null && capBps !== null ? Math.round((capBps / 10_000) * nav) : null;
  return {
    status: invalid ? 'NOT_READY' : total === null || stockEtf === null || goldRisk === null || netNav === null
      || mismatchCodes.length > 0 || projectedPositions.some(row => row.market_value_cents === null)
      || (openingCash !== null && endingCash === null) ? 'DEGRADED' : 'READY',
    positions: projectedPositions.sort((a, b) => a.ts_code.localeCompare(b.ts_code)),
    reference_mark_mismatch_codes: mismatchCodes.sort(),
    filled_legs: fills.map(({ leg: _leg, ...fill }) => fill).sort((a, b) => a.plan_index - b.plan_index || a.leg_index - b.leg_index),
    opening_nav_cents: nav,
    risk_stock_etf_cents: stockEtf,
    risk_gold_cents: goldRisk,
    risk_total_cents: total,
    risk_stock_etf_bps: ratioBps(stockEtf, nav),
    risk_gold_bps: ratioBps(goldRisk, nav),
    risk_total_bps: ratioBps(total, nav),
    total_fees_cents: invalid ? null : totalFees,
    after_fees: {
      nav_cents: netNav,
      risk_stock_etf_bps: ratioBps(stockEtf, netNav),
      risk_gold_bps: ratioBps(goldRisk, netNav),
      risk_total_bps: ratioBps(total, netNav),
    },
    unknown_risk_codes: unknownRiskCodes.sort(),
    unclassified_risk_codes: unclassifiedRiskCodes.sort(),
    ending_cash_cents: endingCash,
    equity_cap_excess_cents: cap === null || total === null ? null : Math.max(0, total - cap),
    issues,
  };
}

function provenDependency(withSales: PlanProjectionScenario, withoutSales: PlanProjectionScenario): SellDependency {
  return {
    requires_sell_proceeds: withSales.ending_cash_cents !== null && withSales.ending_cash_cents >= 0
      && withoutSales.ending_cash_cents !== null && withoutSales.ending_cash_cents < 0,
    requires_risk_reduction: withSales.equity_cap_excess_cents === 0
      && withoutSales.equity_cap_excess_cents !== null && withoutSales.equity_cap_excess_cents > 0,
  };
}

/** Replay hypothetical fills only; never use the result to authorize an order or infer execution. */
export function calculatePlanProjection(input: CalculatePlanProjectionInput): PlanProjection {
  const legs = input.plans.flatMap((plan, planIndex) => plan.legs.map((leg, legIndex) => ({ planIndex, legIndex, leg })));
  const fills = legs.map(row => ({ ...row, fill: makeFill(row, input) }));
  const buys = fills.filter(({ leg }) => leg.side === 'BUY');
  const buyFills = buys.map(row => row.fill);
  const allFills = evaluate(input, fills.map(row => row.fill));
  const noSells = evaluate(input, buyFills);
  const partial = input.selectedSellQuantities === undefined ? null : sellSelection(legs, input.selectedSellQuantities, input);
  const batch = buys.length > 0 ? provenDependency(allFills, noSells) : { requires_sell_proceeds: false, requires_risk_reduction: false };
  // If opening holdings already exceeded the cap, only added risk can make a buy depend on risk-reducing sells.
  const opening = batch.requires_risk_reduction ? evaluate(input, []) : null;
  batch.requires_risk_reduction = batch.requires_risk_reduction && opening?.risk_total_cents != null
    && noSells.risk_total_cents !== null && noSells.risk_total_cents > opening.risk_total_cents;
  const buyDependencies: PlanProjection['buy_dependencies'] = [];
  if (batch.requires_sell_proceeds || batch.requires_risk_reduction) {
    for (const { planIndex, legIndex, leg, fill } of buys) {
      const withoutSales = evaluate(input, [fill]);
      const dependency = provenDependency(allFills, withoutSales);
      const requiresRiskReduction = batch.requires_risk_reduction && dependency.requires_risk_reduction
        && opening?.risk_total_cents != null && withoutSales.risk_total_cents !== null
        && withoutSales.risk_total_cents > opening.risk_total_cents;
      const requiresSellProceeds = batch.requires_sell_proceeds && dependency.requires_sell_proceeds;
      if (requiresRiskReduction || requiresSellProceeds) {
        buyDependencies.push({
          plan_index: planIndex, leg_index: legIndex, ts_code: leg.ts_code,
          requires_sell_proceeds: requiresSellProceeds, requires_risk_reduction: requiresRiskReduction,
        });
      }
    }
  }
  return {
    opening_nav_basis: 'INVESTABLE_NAV_BEFORE_REFERENCE_FILLS',
    opening_cash_cents: nonNegativeInteger(input.openingCashCents) ? input.openingCashCents : null,
    equity_cap_bps: normalizedCapBps(input.equityCapBps),
    all_fills: allFills,
    no_sells: noSells,
    selected_partial_sells: partial === null ? null : evaluate(input, [...partial.fills, ...buyFills], partial.issues),
    buy_batch_dependencies: batch,
    buy_dependencies: buyDependencies,
  };
}
