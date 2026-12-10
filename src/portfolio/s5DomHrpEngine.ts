import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { lastTradingDayOfMonth } from '../ashare/calendar.js';
import { resolveFundNavPremium, type FundNavPremium } from '../ashare/etf.js';
import { S5_DOM_HRP_RISK_CODES } from '../ashare/etfDeclarations.js';
import { loadCausalEtfAdjustedReturns, type CausalEtfReturnPanel } from '../ashare/etfReturns.js';
import { valueCents } from './account.js';
import { resolveAccountId, resolveAccountSnapshot } from './accounts.js';
import { evaluateAccountStatus, type AccountStatusEvaluation } from './decision.js';
import { calculateFees, resolveFeeRules, type FeeBreakdown } from './fees.js';
import { computeHrpCap35Allocation } from './hrpAllocator.js';
import { replayAccount, settlementCalendarFromDb } from './ledger.js';
import { loadS5DomHrpPolicy, type S5AdmissionStatus, type S5DefensiveReservoirMode } from './s5Policy.js';

export type S5ReportStatus = 'OK' | 'DEGRADED' | 'NOT_READY';
export type S5LegAction = 'EXIT_LEGACY' | 'REBALANCE_TRIM' | 'REBALANCE_ADD';
export type S5FundingStatus = 'SELL_PROCEEDS' | 'CASH_READY' | 'FUNDING_DEPENDENT_ON_SELLS';

export interface S5OrderLeg {
  action: S5LegAction;
  side: 'BUY' | 'SELL';
  ts_code: string;
  shares: number;
  lots: number;
  ref_price_cny: number;
  ref_price_milli: number;
  gross_cents: number;
  fees: FeeBreakdown;
  net_cash_delta_cents: number;
  funding_status: S5FundingStatus;
  buy_chase_guard_bps: number | null;
  max_buy_price_cny: number | null;
  nav_check: FundNavPremium | null;
  note: string;
}

export interface S5BlockedBuy {
  ts_code: string;
  reason: 'ETF_PREMIUM_ABOVE_250BPS' | 'ETF_NAV_STALE_OR_MISSING';
  nav_check: FundNavPremium;
}

export interface S5SkippedLeg {
  ts_code: string;
  intended_action: S5LegAction;
  reason: 'SKIPPED_BELOW_MIN_LEG_NOTIONAL' | 'SKIPPED_T1_LOCKED' | 'SKIPPED_INSUFFICIENT_CASH';
  intended_notional_cents: number;
}

export interface S5HoldingValuation {
  ts_code: string;
  quantity: number;
  sellable_quantity: number;
  t1_locked_quantity: number;
  settlement_rule: 'T+0' | 'T+1';
  close_cny: number | null;
  price_milli: number | null;
  market_value_cents: number | null;
  current_weight: number | null;
  target_weight: number;
  is_s5_risk: boolean;
  is_defensive_treasury: boolean;
  is_legacy: boolean;
}

export interface S5DomHrpReport {
  schema: 's5-dom-hrp-report/1.0';
  provenance_tag: 'RETROSPECTIVE_RESEARCH_DIAGNOSTIC_NOT_QUALIFIED_PIT_NOT_PROSPECTIVE_OOS';
  report_id: string;
  as_of: string;
  expected_next_trade_date: string | null;
  generated_at: string;
  account_id: string | null;
  account_id_source: 'explicit' | 'default' | null;
  status: S5ReportStatus;
  admission_status: S5AdmissionStatus;
  can_present_as_executable: boolean;
  broker_blocked: boolean;
  broker_blockers: Array<{ code: string; detail: string }>;
  strategy: {
    id: string;
    version: string;
    content_hash: string;
    implementation_sha256: string;
    admission_reason: string;
  };
  config: {
    lookback_trade_days: number;
    min_eligible_assets: number;
    max_single_asset_weight_bps: number;
    rebalance_l1_deadband_bps: number;
    min_leg_notional_cny: number;
    defensive_reservoir_mode: S5DefensiveReservoirMode;
    defensive_key: string;
    etf_premium_guard_bps: number;
    etf_nav_max_lag_trade_days: number;
    buy_chase_guard_bps: number;
  };
  cadence: {
    month_end_check: { last: boolean; lastSession?: string } | null;
    is_month_end: boolean;
    has_legacy_holdings: boolean;
    needs_initial_entry: boolean;
    rebalance_decision: 'REBALANCE' | 'HOLD_OFF_CADENCE' | 'HOLD_DEADBAND' | 'FAIL_CLOSED';
  };
  account: {
    total_assets_cents: number | null;
    securities_mv_cents: number | null;
    cash_cents: number | null;
    wealth_cents: number | null;
    settled_cash_cents: number | null;
    unsettled_cash_cents: number | null;
    buying_power_cents: number | null;
    account_verified: boolean;
    state_basis: string | null;
    unreported_trade_risk: boolean | null;
    reported_events_through: string | null;
    projected_cash_after_legs_cents: number | null;
    projected_defensive_weight_after_legs: number | null;
  };
  returns_panel: {
    status: CausalEtfReturnPanel['status'];
    eligible_assets: string[];
    ineligible_assets: CausalEtfReturnPanel['ineligibleAssets'];
    aligned_dates_count: number;
    first_aligned_date: string | null;
    last_aligned_date: string | null;
    reasons: string[];
  };
  allocation: {
    ordered_assets: string[];
    raw_weights: Record<string, number>;
    target_weights: Record<string, number>;
    current_weights: Record<string, number>;
    defensive_overflow_weight: number;
    l1_distance: number | null;
    rebalance_triggered: boolean;
  };
  holdings: S5HoldingValuation[];
  legs: S5OrderLeg[];
  blocked_buys: S5BlockedBuy[];
  skipped_legs: S5SkippedLeg[];
  summary: {
    total_sell_gross_cents: number;
    total_buy_gross_cents: number;
    estimated_fees_total_cents: number;
    projected_securities_mv_cents: number;
    legacy_holdings_count: number;
    s5_risk_holdings_count: number;
  };
  warnings: string[];
  reasons: string[];
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

function actualFeeCents(fees: FeeBreakdown): number {
  return fees.actual_fee_estimate_cents
    ?? (fees.commission_cents + fees.transfer_fee_cents + fees.stamp_duty_cents);
}

function lookupExpectedNextTradeDate(db: DatabaseSync, asOf: string): string | null {
  const hasCal = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trade_cal'").get();
  if (!hasCal) return null;
  const row = db.prepare(
    'SELECT MIN(cal_date) AS d FROM trade_cal WHERE cal_date > ? AND is_open = 1',
  ).get(asOf) as { d?: string | null } | undefined;
  return row?.d ? String(row.d) : null;
}

function computeS5ReportId(payload: {
  as_of: string;
  account_id: string | null;
  content_hash: string;
  rebalance_decision: S5DomHrpReport['cadence']['rebalance_decision'];
  target_weights: Record<string, number>;
  legs: S5OrderLeg[];
}): string {
  const canonicalTargetWeights = Object.fromEntries(
    Object.entries(payload.target_weights).sort(([a], [b]) => a.localeCompare(b)),
  );
  const canonical = JSON.stringify({
    as_of: payload.as_of,
    account_id: payload.account_id,
    content_hash: payload.content_hash,
    rebalance_decision: payload.rebalance_decision,
    target_weights: canonicalTargetWeights,
    legs: payload.legs,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function computeS5Summary(
  holdings: S5HoldingValuation[],
  legs: S5OrderLeg[],
  currentSecuritiesMvCents: number,
): S5DomHrpReport['summary'] {
  let totalSellGrossCents = 0;
  let totalBuyGrossCents = 0;
  let estimatedFeesTotalCents = 0;
  for (const leg of legs) {
    if (leg.side === 'SELL') totalSellGrossCents += leg.gross_cents;
    else totalBuyGrossCents += leg.gross_cents;
    estimatedFeesTotalCents += actualFeeCents(leg.fees);
  }
  return {
    total_sell_gross_cents: totalSellGrossCents,
    total_buy_gross_cents: totalBuyGrossCents,
    estimated_fees_total_cents: estimatedFeesTotalCents,
    projected_securities_mv_cents: currentSecuritiesMvCents + totalBuyGrossCents - totalSellGrossCents,
    legacy_holdings_count: holdings.filter(h => h.is_legacy && h.quantity > 0).length,
    s5_risk_holdings_count: holdings.filter(h => h.is_s5_risk && h.quantity > 0).length,
  };
}

function lookupAsOfClose(db: DatabaseSync, tsCode: string, asOf: string): number | null {
  const hasFundDaily = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fund_daily'").get();
  if (hasFundDaily) {
    const row = db.prepare(
      'SELECT close, vol FROM fund_daily WHERE ts_code = ? AND trade_date = ?',
    ).get(tsCode, asOf) as { close: number | null; vol: number | null } | undefined;
    if (
      row && row.close !== null && Number.isFinite(row.close) && row.close > 0
      && (row.vol === null || (Number.isFinite(row.vol) && row.vol > 0))
    ) {
      return row.close;
    }
  }
  const hasDaily = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'daily'").get();
  if (hasDaily) {
    const row = db.prepare(
      'SELECT close, vol FROM daily WHERE ts_code = ? AND trade_date = ?',
    ).get(tsCode, asOf) as { close: number | null; vol: number | null } | undefined;
    if (
      row && row.close !== null && Number.isFinite(row.close) && row.close > 0
      && (row.vol === null || (Number.isFinite(row.vol) && row.vol > 0))
    ) {
      return row.close;
    }
  }
  return null;
}

function emptyAllocation(): S5DomHrpReport['allocation'] {
  return {
    ordered_assets: [],
    raw_weights: {},
    target_weights: {},
    current_weights: {},
    defensive_overflow_weight: 0,
    l1_distance: null,
    rebalance_triggered: false,
  };
}

export function buildS5DomHrpReport(input: {
  portfolioDb: DatabaseSync;
  ashareDb: DatabaseSync;
  researchDb?: DatabaseSync | null;
  accountId?: string;
  asOf: string;
  admissionDbPath?: string;
  defensiveModeOverride?: S5DefensiveReservoirMode;
}): S5DomHrpReport {
  const asOf = input.asOf.trim();
  if (!/^\d{8}$/.test(asOf)) {
    throw new Error(`s5DomHrpEngine: asOf must be YYYYMMDD, got ${input.asOf}`);
  }

  let accountId: string | null = null;
  let accountSource: 'explicit' | 'default' | null = null;
  const warnings: string[] = [];
  const reasons: string[] = [];

  try {
    const resolved = resolveAccountId(input.portfolioDb, input.accountId);
    accountId = resolved.account_id;
    accountSource = resolved.source;
  } catch (err) {
    reasons.push(err instanceof Error ? err.message : String(err));
  }

  const policy = loadS5DomHrpPolicy({
    accountId: accountId ?? undefined,
    asOf,
    admissionDbPath: input.admissionDbPath,
  });

  const defensiveMode = input.defensiveModeOverride ?? policy.defensiveReservoirMode;
  const defensiveKey = defensiveMode === 'CASH_EQUIVALENT'
    ? 'CASH_EQUIVALENT'
    : policy.defensiveTreasuryEtf;

  const baseConfig: S5DomHrpReport['config'] = {
    lookback_trade_days: policy.lookbackTradeDays,
    min_eligible_assets: policy.minEligibleAssets,
    max_single_asset_weight_bps: policy.maxSingleAssetWeightBps,
    rebalance_l1_deadband_bps: policy.rebalanceL1DeadbandBps,
    min_leg_notional_cny: policy.minLegNotionalCny,
    defensive_reservoir_mode: defensiveMode,
    defensive_key: defensiveKey,
    etf_premium_guard_bps: policy.etfPremiumGuardBps,
    etf_nav_max_lag_trade_days: policy.etfNavMaxLagTradeDays,
    buy_chase_guard_bps: policy.buyChaseGuardBps,
  };

  const strategyBlock: S5DomHrpReport['strategy'] = {
    id: policy.strategyId,
    version: policy.version,
    content_hash: policy.contentHash,
    implementation_sha256: policy.implementationSha256,
    admission_reason: policy.admissionReason,
  };

  const monthCheck = lastTradingDayOfMonth(input.ashareDb, asOf);
  const expectedNextTradeDate = lookupExpectedNextTradeDate(input.ashareDb, asOf);
  const generatedAt = new Date().toISOString();
  const panel = loadCausalEtfAdjustedReturns(input.ashareDb, {
    codes: S5_DOM_HRP_RISK_CODES,
    asOf,
    lookbackTradeDays: policy.lookbackTradeDays,
    minEligibleAssets: policy.minEligibleAssets,
  });

  const panelSummary: S5DomHrpReport['returns_panel'] = {
    status: panel.status,
    eligible_assets: panel.eligibleAssets,
    ineligible_assets: panel.ineligibleAssets,
    aligned_dates_count: panel.dates.length,
    first_aligned_date: panel.dates[0] ?? null,
    last_aligned_date: panel.dates.at(-1) ?? null,
    reasons: panel.reasons,
  };

  const failClosedReport = (
    status: S5ReportStatus,
    extra: Partial<Pick<S5DomHrpReport, 'account' | 'holdings' | 'broker_blocked' | 'broker_blockers'>> = {},
  ): S5DomHrpReport => {
    const failHoldings = extra.holdings ?? [];
    const failAlloc = emptyAllocation();
    const failSecMv = extra.account?.securities_mv_cents
      ?? failHoldings.reduce((s, h) => s + (h.market_value_cents ?? 0), 0);
    return {
      schema: 's5-dom-hrp-report/1.0',
      provenance_tag: 'RETROSPECTIVE_RESEARCH_DIAGNOSTIC_NOT_QUALIFIED_PIT_NOT_PROSPECTIVE_OOS',
      report_id: computeS5ReportId({
        as_of: asOf,
        account_id: accountId,
        content_hash: strategyBlock.content_hash,
        rebalance_decision: 'FAIL_CLOSED',
        target_weights: failAlloc.target_weights,
        legs: [],
      }),
      as_of: asOf,
      expected_next_trade_date: expectedNextTradeDate,
      generated_at: generatedAt,
      account_id: accountId,
      account_id_source: accountSource,
      status,
      admission_status: policy.admissionStatus,
      can_present_as_executable: false,
      broker_blocked: extra.broker_blocked ?? true,
      broker_blockers: extra.broker_blockers ?? [],
      strategy: strategyBlock,
      config: baseConfig,
      cadence: {
        month_end_check: monthCheck,
        is_month_end: monthCheck?.last === true,
        has_legacy_holdings: false,
        needs_initial_entry: false,
        rebalance_decision: 'FAIL_CLOSED',
      },
      account: extra.account ?? {
        total_assets_cents: null,
        securities_mv_cents: null,
        cash_cents: null,
        wealth_cents: null,
        settled_cash_cents: null,
        unsettled_cash_cents: null,
        buying_power_cents: null,
        account_verified: false,
        state_basis: null,
        unreported_trade_risk: null,
        reported_events_through: null,
        projected_cash_after_legs_cents: null,
        projected_defensive_weight_after_legs: null,
      },
      returns_panel: panelSummary,
      allocation: failAlloc,
      holdings: failHoldings,
      legs: [],
      blocked_buys: [],
      skipped_legs: [],
      summary: computeS5Summary(failHoldings, [], failSecMv),
      warnings,
      reasons,
    };
  };

  if (!accountId) {
    return failClosedReport('NOT_READY');
  }

  let replay: ReturnType<typeof replayAccount>;
  let accountEval: AccountStatusEvaluation;
  let wealthCents = 0;

  try {
    const calendar = settlementCalendarFromDb(input.ashareDb);
    const resolvedSnap = resolveAccountSnapshot(input.portfolioDb, accountId);
    wealthCents = resolvedSnap.snapshot.totals.wealth_cents ?? 0;
    replay = replayAccount(input.portfolioDb, accountId, { asOf, calendar });
    accountEval = evaluateAccountStatus(input.portfolioDb, resolvedSnap.snapshot, accountId, asOf, { calendar });
  } catch (err) {
    reasons.push(`account_replay_failed:${err instanceof Error ? err.message : String(err)}`);
    return failClosedReport('NOT_READY');
  }

  for (const w of accountEval.warnings) warnings.push(`${w.code}: ${w.detail}`);
  const brokerBlocked = !accountEval.ok;
  const brokerBlockers = accountEval.reasons.map(r => ({ code: r.code, detail: r.detail }));

  const s5RiskSet = new Set<string>(S5_DOM_HRP_RISK_CODES);
  const priceMap = new Map<string, number>();
  for (const code of S5_DOM_HRP_RISK_CODES) {
    const p = panel.latestPrices[code]?.close ?? lookupAsOfClose(input.ashareDb, code, asOf);
    if (p !== null) priceMap.set(code, p);
  }
  if (defensiveMode === 'TREASURY_ETF') {
    const defPrice = lookupAsOfClose(input.ashareDb, policy.defensiveTreasuryEtf, asOf);
    if (defPrice !== null) priceMap.set(policy.defensiveTreasuryEtf, defPrice);
  }
  for (const pos of replay.positions) {
    if (!priceMap.has(pos.ts_code)) {
      const p = lookupAsOfClose(input.ashareDb, pos.ts_code, asOf);
      if (p !== null) priceMap.set(pos.ts_code, p);
    }
  }

  const missingHeldPrices = replay.positions
    .filter(pos => !priceMap.has(pos.ts_code))
    .map(pos => pos.ts_code);
  const missingTreasuryPrice = defensiveMode === 'TREASURY_ETF' && !priceMap.has(policy.defensiveTreasuryEtf);

  let securitiesMvCents = 0;
  let allHoldingsPriced = missingHeldPrices.length === 0;
  const holdingsRaw: S5HoldingValuation[] = replay.positions.map(pos => {
    const closeCny = priceMap.get(pos.ts_code) ?? null;
    const priceMilli = closeCny !== null ? Math.round(closeCny * 1000) : null;
    const mvCents = priceMilli !== null ? valueCents(pos.quantity, priceMilli) : null;
    if (mvCents !== null) securitiesMvCents += mvCents;
    const isS5Risk = s5RiskSet.has(pos.ts_code);
    const isDefTreasury = defensiveMode === 'TREASURY_ETF' && pos.ts_code === policy.defensiveTreasuryEtf;
    return {
      ts_code: pos.ts_code,
      quantity: pos.quantity,
      sellable_quantity: pos.sellable_quantity,
      t1_locked_quantity: Math.max(0, pos.quantity - pos.sellable_quantity),
      settlement_rule: pos.settlement_rule,
      close_cny: closeCny,
      price_milli: priceMilli,
      market_value_cents: mvCents,
      current_weight: null,
      target_weight: 0,
      is_s5_risk: isS5Risk,
      is_defensive_treasury: isDefTreasury,
      is_legacy: !isS5Risk && !isDefTreasury,
    };
  });

  const cashCents = replay.cash.balance_cents;
  const totalCashEquivCents = cashCents + wealthCents;
  const totalAssetsCents = allHoldingsPriced ? securitiesMvCents + totalCashEquivCents : null;

  const accountSummaryBlock: S5DomHrpReport['account'] = {
    total_assets_cents: totalAssetsCents,
    securities_mv_cents: allHoldingsPriced ? securitiesMvCents : null,
    cash_cents: cashCents,
    wealth_cents: wealthCents,
    settled_cash_cents: replay.cash.settled_cents,
    unsettled_cash_cents: replay.cash.unsettled_cents,
    buying_power_cents: replay.cash.buying_power_cents + wealthCents,
    account_verified: accountEval.account_verified,
    state_basis: accountEval.state_basis,
    unreported_trade_risk: accountEval.unreported_trade_risk,
    reported_events_through: accountEval.reported_events_through,
    projected_cash_after_legs_cents: totalCashEquivCents,
    projected_defensive_weight_after_legs:
      totalAssetsCents && totalAssetsCents > 0 ? totalCashEquivCents / totalAssetsCents : null,
  };

  if (missingHeldPrices.length > 0) {
    reasons.push(`missing_held_prices_on_${asOf}:${missingHeldPrices.join(',')}`);
  }
  if (missingTreasuryPrice) {
    reasons.push(`missing_defensive_treasury_price_on_${asOf}:${policy.defensiveTreasuryEtf}`);
  }
  if (panel.status !== 'OK') {
    for (const r of panel.reasons) reasons.push(`returns_panel:${r}`);
  }
  if (totalAssetsCents !== null && totalAssetsCents <= 0) {
    reasons.push('non_positive_total_assets');
  }

  if (
    panel.status !== 'OK'
    || missingHeldPrices.length > 0
    || missingTreasuryPrice
    || totalAssetsCents === null
    || totalAssetsCents <= 0
  ) {
    const failStatus: S5ReportStatus =
      panel.status === 'NOT_READY' || missingHeldPrices.length > 0 || missingTreasuryPrice || totalAssetsCents === null || totalAssetsCents <= 0
        ? 'NOT_READY'
        : 'DEGRADED';
    return failClosedReport(failStatus, {
      account: accountSummaryBlock,
      holdings: holdingsRaw,
      broker_blocked: brokerBlocked,
      broker_blockers: brokerBlockers,
    });
  }

  const currentWeights: Record<string, number> = {};
  for (const h of holdingsRaw) {
    h.current_weight = h.market_value_cents! / totalAssetsCents;
    currentWeights[h.ts_code] = h.current_weight;
  }
  if (defensiveMode === 'CASH_EQUIVALENT') {
    currentWeights[defensiveKey] = totalCashEquivCents / totalAssetsCents;
  } else if (currentWeights[defensiveKey] === undefined) {
    currentWeights[defensiveKey] = 0;
  }

  const hrp = computeHrpCap35Allocation({
    assets: panel.eligibleAssets,
    returnsMatrix: panel.returnsMatrix,
    maxAssetWeight: policy.maxSingleAssetWeightBps / 10000,
    defensiveKey,
    currentWeights,
    deadband: policy.rebalanceL1DeadbandBps / 10000,
  });

  for (const h of holdingsRaw) {
    h.target_weight = hrp.targetWeights[h.ts_code] ?? 0;
  }

  const legacyHoldings = holdingsRaw.filter(h => h.is_legacy && h.quantity > 0);
  const s5RiskHeldMvCents = holdingsRaw
    .filter(h => h.is_s5_risk)
    .reduce((sum, h) => sum + (h.market_value_cents ?? 0), 0);
  const hasLegacyHoldings = legacyHoldings.length > 0;
  const needsInitialEntry = s5RiskHeldMvCents === 0;
  const isMonthEnd = monthCheck?.last === true;

  if (monthCheck === null) {
    warnings.push(`month_end_unverified: trade_cal 未完整覆盖 ${asOf} 所在月份`);
  }

  let rebalanceDecision: S5DomHrpReport['cadence']['rebalance_decision'];
  if (!isMonthEnd && !hasLegacyHoldings && !needsInitialEntry) {
    rebalanceDecision = 'HOLD_OFF_CADENCE';
  } else if (!hrp.rebalanceTriggered && !hasLegacyHoldings && !needsInitialEntry) {
    rebalanceDecision = 'HOLD_DEADBAND';
  } else {
    rebalanceDecision = 'REBALANCE';
  }

  const legs: S5OrderLeg[] = [];
  const blockedBuys: S5BlockedBuy[] = [];
  const skippedLegs: S5SkippedLeg[] = [];
  const minLegCents = policy.minLegNotionalCny * 100;

  let projectedSellNetCents = 0;
  let immediateBuyingPowerCents = replay.cash.buying_power_cents + wealthCents;

  if (rebalanceDecision === 'REBALANCE') {
    const heldByCode = new Map(holdingsRaw.map(h => [h.ts_code, h]));

    // 1) EXIT_LEGACY: exit non-S5 legacy holdings respecting T+1 sellable shares
    for (const pos of legacyHoldings) {
      if (pos.t1_locked_quantity > 0) {
        warnings.push(`t1_locked_legacy:${pos.ts_code} 有 ${pos.t1_locked_quantity} 份受 T+1 锁仓限制`);
      }
      const lots = Math.floor(pos.sellable_quantity / 100);
      const shares = lots * 100;
      if (shares <= 0) {
        skippedLegs.push({
          ts_code: pos.ts_code,
          intended_action: 'EXIT_LEGACY',
          reason: 'SKIPPED_T1_LOCKED',
          intended_notional_cents: pos.market_value_cents ?? 0,
        });
        continue;
      }
      const priceMilli = pos.price_milli!;
      const closeCny = pos.close_cny!;
      const grossCents = valueCents(shares, priceMilli);
      const feeRules = resolveFeeRules({
        db: input.portfolioDb,
        accountId,
        code: pos.ts_code,
        kind: 'ETF',
        asOf,
      });
      const fees = calculateFees(grossCents, 'sell', feeRules);
      const netProceeds = grossCents - actualFeeCents(fees);
      projectedSellNetCents += netProceeds;
      legs.push({
        action: 'EXIT_LEGACY',
        side: 'SELL',
        ts_code: pos.ts_code,
        shares,
        lots,
        ref_price_cny: closeCny,
        ref_price_milli: priceMilli,
        gross_cents: grossCents,
        fees,
        net_cash_delta_cents: netProceeds,
        funding_status: 'SELL_PROCEEDS',
        buy_chase_guard_bps: null,
        max_buy_price_cny: null,
        nav_check: null,
        note: '清退非 S5 存量持仓以回收至国内 HRP 组合',
      });
    }

    // 2) REBALANCE_TRIM: trim S5 assets (and 511010.SH if TREASURY_ETF mode) above target
    const managedCodes = [
      ...panel.eligibleAssets,
      ...(defensiveMode === 'TREASURY_ETF' ? [policy.defensiveTreasuryEtf] : []),
    ];

    for (const code of managedCodes) {
      const pos = heldByCode.get(code);
      if (!pos || pos.quantity <= 0) continue;
      const targetWeight = hrp.targetWeights[code] ?? 0;
      const targetCents = Math.round(targetWeight * totalAssetsCents);
      const currentCents = pos.market_value_cents ?? 0;
      if (targetCents >= currentCents) continue;

      const closeCny = pos.close_cny!;
      const priceMilli = pos.price_milli!;
      const lotCostCents = 10 * priceMilli;
      const desiredLots = Math.floor((currentCents - targetCents) / lotCostCents);
      const sellableLots = Math.floor(pos.sellable_quantity / 100);
      const lots = Math.min(desiredLots, sellableLots);
      if (desiredLots > 0 && sellableLots === 0) {
        warnings.push(`t1_locked_trim:${code} 需减持但可用份额受 T+1 锁仓限制`);
        skippedLegs.push({
          ts_code: code,
          intended_action: 'REBALANCE_TRIM',
          reason: 'SKIPPED_T1_LOCKED',
          intended_notional_cents: currentCents - targetCents,
        });
        continue;
      }
      if (lots <= 0) continue;
      const shares = lots * 100;
      const grossCents = valueCents(shares, priceMilli);
      if (targetWeight > 0 && grossCents < minLegCents) {
        skippedLegs.push({
          ts_code: code,
          intended_action: 'REBALANCE_TRIM',
          reason: 'SKIPPED_BELOW_MIN_LEG_NOTIONAL',
          intended_notional_cents: grossCents,
        });
        continue;
      }
      const feeRules = resolveFeeRules({
        db: input.portfolioDb,
        accountId,
        code,
        kind: 'ETF',
        asOf,
      });
      const fees = calculateFees(grossCents, 'sell', feeRules);
      const netProceeds = grossCents - actualFeeCents(fees);
      projectedSellNetCents += netProceeds;
      legs.push({
        action: 'REBALANCE_TRIM',
        side: 'SELL',
        ts_code: code,
        shares,
        lots,
        ref_price_cny: closeCny,
        ref_price_milli: priceMilli,
        gross_cents: grossCents,
        fees,
        net_cash_delta_cents: netProceeds,
        funding_status: 'SELL_PROCEEDS',
        buy_chase_guard_bps: null,
        max_buy_price_cny: null,
        nav_check: null,
        note: `减仓至目标权重 ${(targetWeight * 100).toFixed(2)}%`,
      });
    }

    // 3) REBALANCE_ADD: add S5 assets (and 511010.SH if TREASURY_ETF mode) below target
    let remainingImmediateCash = immediateBuyingPowerCents;
    let remainingTotalCash = immediateBuyingPowerCents + projectedSellNetCents;

    const addCandidates = managedCodes
      .map(code => {
        const pos = heldByCode.get(code);
        const currentCents = pos?.market_value_cents ?? 0;
        const targetWeight = hrp.targetWeights[code] ?? 0;
        const targetCents = Math.round(targetWeight * totalAssetsCents);
        return { code, targetWeight, neededCents: targetCents - currentCents };
      })
      .filter(item => item.neededCents > 0)
      .sort((a, b) => b.neededCents - a.neededCents || a.code.localeCompare(b.code));

    for (const item of addCandidates) {
      const closeCny = priceMap.get(item.code)!;
      const priceMilli = Math.round(closeCny * 1000);
      const lotCostCents = 10 * priceMilli;

      // Enforce NAV premium (>250 bps) & staleness (>3 trade days) guard on all S5 buys
      const navCheck = resolveFundNavPremium(input.ashareDb, item.code, closeCny, asOf, 'cross_border');
      if (navCheck.buy_blocked) {
        const blockReason: S5BlockedBuy['reason'] =
          navCheck.block_reason === 'cross_border_premium_above_250bps'
            ? 'ETF_PREMIUM_ABOVE_250BPS'
            : 'ETF_NAV_STALE_OR_MISSING';
        blockedBuys.push({ ts_code: item.code, reason: blockReason, nav_check: navCheck });
        warnings.push(`buy_blocked:${item.code}:${blockReason}`);
        continue;
      }

      const desiredLots = Math.floor(item.neededCents / lotCostCents);
      if (desiredLots <= 0 || desiredLots * lotCostCents < minLegCents) {
        skippedLegs.push({
          ts_code: item.code,
          intended_action: 'REBALANCE_ADD',
          reason: 'SKIPPED_BELOW_MIN_LEG_NOTIONAL',
          intended_notional_cents: Math.max(0, desiredLots * lotCostCents),
        });
        continue;
      }

      const feeRules = resolveFeeRules({
        db: input.portfolioDb,
        accountId,
        code: item.code,
        kind: 'ETF',
        asOf,
      });

      let lots = desiredLots;
      let grossCents = lots * lotCostCents;
      let fees = calculateFees(grossCents, 'buy', feeRules);
      let totalRequired = grossCents + actualFeeCents(fees);
      while (lots > 0 && totalRequired > remainingTotalCash) {
        lots -= 1;
        grossCents = lots * lotCostCents;
        fees = calculateFees(grossCents, 'buy', feeRules);
        totalRequired = grossCents + actualFeeCents(fees);
      }

      if (lots <= 0) {
        skippedLegs.push({
          ts_code: item.code,
          intended_action: 'REBALANCE_ADD',
          reason: 'SKIPPED_INSUFFICIENT_CASH',
          intended_notional_cents: desiredLots * lotCostCents,
        });
        continue;
      }
      if (grossCents < minLegCents) {
        skippedLegs.push({
          ts_code: item.code,
          intended_action: 'REBALANCE_ADD',
          reason: 'SKIPPED_BELOW_MIN_LEG_NOTIONAL',
          intended_notional_cents: grossCents,
        });
        continue;
      }

      const fundingStatus: S5FundingStatus =
        totalRequired <= remainingImmediateCash ? 'CASH_READY' : 'FUNDING_DEPENDENT_ON_SELLS';
      remainingImmediateCash = Math.max(0, remainingImmediateCash - totalRequired);
      remainingTotalCash -= totalRequired;

      legs.push({
        action: 'REBALANCE_ADD',
        side: 'BUY',
        ts_code: item.code,
        shares: lots * 100,
        lots,
        ref_price_cny: closeCny,
        ref_price_milli: priceMilli,
        gross_cents: grossCents,
        fees,
        net_cash_delta_cents: -totalRequired,
        funding_status: fundingStatus,
        buy_chase_guard_bps: policy.buyChaseGuardBps,
        max_buy_price_cny: round4(closeCny * (1 + policy.buyChaseGuardBps / 10000)),
        nav_check: navCheck,
        note: `增持至目标权重 ${(item.targetWeight * 100).toFixed(2)}%`,
      });
    }
  }

  const netLegsCashDeltaCents = legs.reduce((sum, leg) => sum + leg.net_cash_delta_cents, 0);
  const projectedCashAfterLegs = totalCashEquivCents + netLegsCashDeltaCents;
  accountSummaryBlock.projected_cash_after_legs_cents = projectedCashAfterLegs;
  if (defensiveMode === 'CASH_EQUIVALENT') {
    accountSummaryBlock.projected_defensive_weight_after_legs = projectedCashAfterLegs / totalAssetsCents;
  } else {
    const treasuryPos = holdingsRaw.find(h => h.ts_code === policy.defensiveTreasuryEtf);
    const treasuryDelta = legs
      .filter(l => l.ts_code === policy.defensiveTreasuryEtf)
      .reduce((sum, l) => sum + (l.side === 'BUY' ? l.gross_cents : -l.gross_cents), 0);
    accountSummaryBlock.projected_defensive_weight_after_legs =
      ((treasuryPos?.market_value_cents ?? 0) + treasuryDelta) / totalAssetsCents;
  }

  const status: S5ReportStatus = 'OK';
  const canPresentAsExecutable =
    status === 'OK' && policy.admissionStatus === 'APPROVED_LIVE' && !brokerBlocked;
  const summary = computeS5Summary(holdingsRaw, legs, securitiesMvCents);
  const reportId = computeS5ReportId({
    as_of: asOf,
    account_id: accountId,
    content_hash: strategyBlock.content_hash,
    rebalance_decision: rebalanceDecision,
    target_weights: hrp.targetWeights,
    legs,
  });

  return {
    schema: 's5-dom-hrp-report/1.0',
    provenance_tag: 'RETROSPECTIVE_RESEARCH_DIAGNOSTIC_NOT_QUALIFIED_PIT_NOT_PROSPECTIVE_OOS',
    report_id: reportId,
    as_of: asOf,
    expected_next_trade_date: expectedNextTradeDate,
    generated_at: generatedAt,
    account_id: accountId,
    account_id_source: accountSource,
    status,
    admission_status: policy.admissionStatus,
    can_present_as_executable: canPresentAsExecutable,
    broker_blocked: brokerBlocked,
    broker_blockers: brokerBlockers,
    strategy: strategyBlock,
    config: baseConfig,
    cadence: {
      month_end_check: monthCheck,
      is_month_end: isMonthEnd,
      has_legacy_holdings: hasLegacyHoldings,
      needs_initial_entry: needsInitialEntry,
      rebalance_decision: rebalanceDecision,
    },
    account: accountSummaryBlock,
    returns_panel: panelSummary,
    allocation: {
      ordered_assets: hrp.orderedAssets,
      raw_weights: hrp.rawWeights,
      target_weights: hrp.targetWeights,
      current_weights: currentWeights,
      defensive_overflow_weight: hrp.defensiveOverflowWeight,
      l1_distance: hrp.l1Distance,
      rebalance_triggered: hrp.rebalanceTriggered,
    },
    holdings: holdingsRaw,
    legs,
    blocked_buys: blockedBuys,
    skipped_legs: skippedLegs,
    summary,
    warnings,
    reasons,
  };
}

function fmtCny(cents: number | null): string {
  if (cents === null) return 'N/A';
  return `¥${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtPct(w: number | null | undefined): string {
  if (w === null || w === undefined || !Number.isFinite(w)) return 'N/A';
  return `${(w * 100).toFixed(2)}%`;
}

export function renderS5DomHrpMarkdown(report: S5DomHrpReport): string {
  const lines: string[] = [];
  lines.push(`# S5 国内 8-ETF Ward HRP 策略报告 (${report.as_of})`);
  lines.push('');
  lines.push(`- **报告 ID**: \`${report.report_id.slice(0, 12)}\` | **下一交易日**: \`${report.expected_next_trade_date ?? 'N/A'}\` | **生成时间**: \`${report.generated_at}\``);
  lines.push(`- **策略标识**: \`${report.strategy.id}\` \`v${report.strategy.version}\` (\`${report.strategy.content_hash.slice(0, 12)}...\`)`);
  lines.push(`- **账户**: \`${report.account_id ?? 'UNRESOLVED'}\` | **准入状态**: \`${report.admission_status}\` (${report.strategy.admission_reason})`);
  lines.push(`- **数据状态**: \`${report.status}\` | **可执行展示**: \`${report.can_present_as_executable}\` | **调仓判定**: \`${report.cadence.rebalance_decision}\``);
  lines.push(`- **防御模式**: \`${report.config.defensive_reservoir_mode}\` (\`${report.config.defensive_key}\`) | **回溯声明**: \`${report.provenance_tag}\``);
  lines.push('');

  lines.push('## 1. 账户与估值摘要');
  lines.push('');
  lines.push(`- 总资产: **${fmtCny(report.account.total_assets_cents)}** | 证券市值: ${fmtCny(report.account.securities_mv_cents)} | 现金: ${fmtCny(report.account.cash_cents)} | 天天宝/理财: ${fmtCny(report.account.wealth_cents)}`);
  lines.push(`- 组合构成: S5 风险持仓 **${report.summary.s5_risk_holdings_count}** 只 / 存量非 S5 持仓 **${report.summary.legacy_holdings_count}** 只 | 调仓后预计证券市值: ${fmtCny(report.summary.projected_securities_mv_cents)}`);
  lines.push(`- 状态依据: \`${report.account.state_basis ?? 'none'}\` | 账本已核实: \`${report.account.account_verified}\` | 未上报风险: \`${report.account.unreported_trade_risk}\` (申报至 \`${report.account.reported_events_through ?? '未申报'}\`)`);
  if (report.broker_blockers.length > 0) {
    lines.push(`- **账户阻断**: ${report.broker_blockers.map(b => `${b.code}(${b.detail})`).join('；')}`);
  }
  lines.push('');

  lines.push('## 2. HRP 权重与偏离度');
  lines.push('');
  lines.push(`- 样本窗: ${report.returns_panel.aligned_dates_count} 交易日 (${report.returns_panel.first_aligned_date ?? '-'} ~ ${report.returns_panel.last_aligned_date ?? '-'}) | L1 距离: **${fmtPct(report.allocation.l1_distance)}** (死区 ${fmtPct(report.config.rebalance_l1_deadband_bps / 10000)}) | 溢出防御权重: **${fmtPct(report.allocation.defensive_overflow_weight)}**`);
  lines.push('');
  lines.push('| 资产 | 原始 HRP | 35% 上限目标 | 当前权重 | 偏离 |');
  lines.push('|---|---:|---:|---:|---:|');
  const displayCodes = [
    ...new Set([
      ...report.allocation.ordered_assets,
      ...Object.keys(report.allocation.target_weights),
      ...Object.keys(report.allocation.current_weights),
    ]),
  ];
  for (const code of displayCodes) {
    const raw = report.allocation.raw_weights[code];
    const tgt = report.allocation.target_weights[code] ?? 0;
    const cur = report.allocation.current_weights[code] ?? 0;
    const diff = tgt - cur;
    lines.push(`| ${code} | ${raw !== undefined ? fmtPct(raw) : '-'} | ${fmtPct(tgt)} | ${fmtPct(cur)} | ${diff >= 0 ? '+' : ''}${(diff * 100).toFixed(2)}% |`);
  }
  lines.push('');

  lines.push('## 3. 调仓执行清单');
  lines.push('');
  lines.push(`- 卖出总额: **${fmtCny(report.summary.total_sell_gross_cents)}** | 买入总额: **${fmtCny(report.summary.total_buy_gross_cents)}** | 预估总费用: **${fmtCny(report.summary.estimated_fees_total_cents)}**`);
  lines.push('');
  if (report.legs.length === 0) {
    lines.push('- 本日无调仓委托腿。');
  } else {
    lines.push('| 动作 | 方向 | 代码 | 份数 (手) | 参考价 | 限追价(+200bps) | 成交额 | 预估费用 | 资金状态 |');
    lines.push('|---|---|---|---:|---:|---:|---:|---:|---|');
    for (const leg of report.legs) {
      lines.push(
        `| ${leg.action} | ${leg.side} | ${leg.ts_code} | ${leg.shares} (${leg.lots}手) | ${leg.ref_price_cny.toFixed(3)} | ${leg.max_buy_price_cny !== null ? leg.max_buy_price_cny.toFixed(3) : '-'} | ${fmtCny(leg.gross_cents)} | ${fmtCny(actualFeeCents(leg.fees))} | ${leg.funding_status} |`,
      );
    }
  }
  if (report.blocked_buys.length > 0) {
    lines.push('');
    lines.push('### 拦截买入 (NAV / 溢价风控)');
    for (const b of report.blocked_buys) {
      lines.push(`- \`${b.ts_code}\`: ${b.reason} (溢价 ${b.nav_check.premium_bps ?? 'N/A'} bps, 净值滞后 ${b.nav_check.lag_trade_days ?? 'N/A'} 交易日)`);
    }
  }
  if (report.skipped_legs.length > 0) {
    lines.push('');
    lines.push('### 跳过腿 (最小金额 / T+1 / 现金约束)');
    for (const s of report.skipped_legs) {
      lines.push(`- \`${s.ts_code}\` (${s.intended_action}): ${s.reason} (拟金额 ${fmtCny(s.intended_notional_cents)})`);
    }
  }
  if (report.warnings.length > 0 || report.reasons.length > 0) {
    lines.push('');
    lines.push('## 4. 风险与质量提示');
    for (const r of report.reasons) lines.push(`- [原因] ${r}`);
    for (const w of report.warnings) lines.push(`- [提示] ${w}`);
  }
  return lines.join('\n');
}

export type S5ShadowSupersedeReason =
  | 'prior_observation_not_ok'
  | 'admission_status_changed'
  | 'explicit_supersede';

export interface S5ShadowObservationRecord {
  observation_id: string;
  inserted: boolean;
  duplicate: boolean;
  conflict: boolean;
  superseded: boolean;
  parent_observation_id?: string;
  supersede_reason?: S5ShadowSupersedeReason;
  account_id: string;
  as_of: string;
  strategy_id: string;
  strategy_version: string;
  content_hash: string;
  report_sha256: string;
  recorded_at: string;
}

const S5_SHADOW_SCHEMA = `
CREATE TABLE IF NOT EXISTS s5_shadow_observations (
  observation_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  as_of TEXT NOT NULL,
  strategy_id TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  admission_status TEXT NOT NULL,
  rebalance_triggered INTEGER NOT NULL,
  l1_distance REAL,
  total_assets_cents INTEGER,
  defensive_mode TEXT NOT NULL,
  defensive_overflow_weight REAL,
  report_json TEXT NOT NULL,
  report_sha256 TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  UNIQUE (account_id, as_of, strategy_id, strategy_version, content_hash)
);

CREATE TABLE IF NOT EXISTS s5_shadow_observation_revisions (
  revision_id TEXT PRIMARY KEY,
  parent_observation_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  as_of TEXT NOT NULL,
  strategy_id TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  admission_status TEXT NOT NULL,
  status TEXT NOT NULL,
  rebalance_decision TEXT NOT NULL,
  l1_distance REAL,
  nav_cents INTEGER,
  target_weights_json TEXT NOT NULL,
  planned_legs_json TEXT NOT NULL,
  report_json TEXT NOT NULL,
  report_sha256 TEXT NOT NULL,
  supersede_reason TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  UNIQUE (account_id, as_of, strategy_id, strategy_version, content_hash, report_sha256)
);
`;

export function recordS5ShadowObservation(
  researchDb: DatabaseSync,
  report: S5DomHrpReport,
  options?: { allowSupersede?: boolean },
): S5ShadowObservationRecord {
  if (!report.account_id) {
    throw new Error('recordS5ShadowObservation: report.account_id is required');
  }
  researchDb.exec(S5_SHADOW_SCHEMA);
  const { generated_at: _omitGeneratedAt, ...deterministicPayload } = report;
  const reportJson = JSON.stringify(report);
  const reportSha256 = createHash('sha256')
    .update(JSON.stringify(deterministicPayload), 'utf8')
    .digest('hex');

  const existing = researchDb.prepare(
    `SELECT observation_id, report_sha256, status, admission_status, recorded_at
     FROM s5_shadow_observations
     WHERE account_id = ? AND as_of = ? AND strategy_id = ? AND strategy_version = ? AND content_hash = ?`,
  ).get(
    report.account_id,
    report.as_of,
    report.strategy.id,
    report.strategy.version,
    report.strategy.content_hash,
  ) as {
    observation_id: string;
    report_sha256: string;
    status: S5ReportStatus;
    admission_status: S5AdmissionStatus;
    recorded_at: string;
  } | undefined;

  if (existing) {
    if (existing.report_sha256 === reportSha256) {
      return {
        observation_id: existing.observation_id,
        inserted: false,
        duplicate: true,
        conflict: false,
        superseded: false,
        account_id: report.account_id,
        as_of: report.as_of,
        strategy_id: report.strategy.id,
        strategy_version: report.strategy.version,
        content_hash: report.strategy.content_hash,
        report_sha256: reportSha256,
        recorded_at: existing.recorded_at,
      };
    }

    const existingRev = researchDb.prepare(
      `SELECT revision_id, supersede_reason, recorded_at
       FROM s5_shadow_observation_revisions
       WHERE account_id = ? AND as_of = ? AND strategy_id = ? AND strategy_version = ? AND content_hash = ? AND report_sha256 = ?`,
    ).get(
      report.account_id,
      report.as_of,
      report.strategy.id,
      report.strategy.version,
      report.strategy.content_hash,
      reportSha256,
    ) as {
      revision_id: string;
      supersede_reason: S5ShadowSupersedeReason;
      recorded_at: string;
    } | undefined;

    if (existingRev) {
      return {
        observation_id: existingRev.revision_id,
        parent_observation_id: existing.observation_id,
        supersede_reason: existingRev.supersede_reason,
        inserted: false,
        duplicate: true,
        conflict: false,
        superseded: true,
        account_id: report.account_id,
        as_of: report.as_of,
        strategy_id: report.strategy.id,
        strategy_version: report.strategy.version,
        content_hash: report.strategy.content_hash,
        report_sha256: reportSha256,
        recorded_at: existingRev.recorded_at,
      };
    }

    const supersedeReason: S5ShadowSupersedeReason | null =
      existing.status !== 'OK'
        ? 'prior_observation_not_ok'
        : existing.admission_status !== report.admission_status
          ? 'admission_status_changed'
          : options?.allowSupersede === true
            ? 'explicit_supersede'
            : null;

    if (!supersedeReason) {
      throw new Error(
        `s5_shadow_observation_conflict: existing=${existing.report_sha256} new=${reportSha256}`,
      );
    }

    const revisionId = `S5REV-${report.account_id}-${report.as_of}-${reportSha256.slice(0, 12)}`;
    const recordedAt = new Date().toISOString();
    researchDb.prepare(
      `INSERT INTO s5_shadow_observation_revisions (
         revision_id, parent_observation_id, account_id, as_of, strategy_id, strategy_version, content_hash,
         admission_status, status, rebalance_decision, l1_distance, nav_cents,
         target_weights_json, planned_legs_json, report_json, report_sha256, supersede_reason, recorded_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      revisionId,
      existing.observation_id,
      report.account_id,
      report.as_of,
      report.strategy.id,
      report.strategy.version,
      report.strategy.content_hash,
      report.admission_status,
      report.status,
      report.cadence.rebalance_decision,
      report.allocation.l1_distance,
      report.account.total_assets_cents,
      JSON.stringify(report.allocation.target_weights),
      JSON.stringify(report.legs),
      reportJson,
      reportSha256,
      supersedeReason,
      recordedAt,
    );

    return {
      observation_id: revisionId,
      parent_observation_id: existing.observation_id,
      supersede_reason: supersedeReason,
      inserted: true,
      duplicate: false,
      conflict: false,
      superseded: true,
      account_id: report.account_id,
      as_of: report.as_of,
      strategy_id: report.strategy.id,
      strategy_version: report.strategy.version,
      content_hash: report.strategy.content_hash,
      report_sha256: reportSha256,
      recorded_at: recordedAt,
    };
  }

  const observationId = `S5OBS-${report.account_id}-${report.as_of}-${reportSha256.slice(0, 12)}`;
  const recordedAt = new Date().toISOString();
  researchDb.prepare(
    `INSERT INTO s5_shadow_observations (
       observation_id, account_id, as_of, strategy_id, strategy_version, content_hash,
       status, admission_status, rebalance_triggered, l1_distance, total_assets_cents,
       defensive_mode, defensive_overflow_weight, report_json, report_sha256, recorded_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    observationId,
    report.account_id,
    report.as_of,
    report.strategy.id,
    report.strategy.version,
    report.strategy.content_hash,
    report.status,
    report.admission_status,
    report.allocation.rebalance_triggered ? 1 : 0,
    report.allocation.l1_distance,
    report.account.total_assets_cents,
    report.config.defensive_reservoir_mode,
    report.allocation.defensive_overflow_weight,
    reportJson,
    reportSha256,
    recordedAt,
  );

  return {
    observation_id: observationId,
    inserted: true,
    duplicate: false,
    conflict: false,
    superseded: false,
    account_id: report.account_id,
    as_of: report.as_of,
    strategy_id: report.strategy.id,
    strategy_version: report.strategy.version,
    content_hash: report.strategy.content_hash,
    report_sha256: reportSha256,
    recorded_at: recordedAt,
  };
}
