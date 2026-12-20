import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { lastTradingDayOfMonth } from '../ashare/calendar.js';
import { resolveFundNavPremium, type FundNavPremium } from '../ashare/etf.js';
import { S5_DOM_HRP_RISK_CODES } from '../ashare/etfDeclarations.js';
import { hasStrictS5Volume, loadCausalEtfAdjustedReturns, type CausalEtfReturnPanel } from '../ashare/etfReturns.js';
import {
  S5_EXECUTION_OVERLAY_SHA256,
  S5_EXECUTION_OVERLAY_THRESHOLDS,
  S5_EXECUTION_SUBSTITUTES,
  S5_OVERLAY_EXTRA_CODES,
} from '../contracts/s5ExecutionOverlay.js';
import { valueCents } from './account.js';
import { resolveAccountId, resolveAccountSnapshot } from './accounts.js';
import { evaluateAccountStatus, type AccountStatusEvaluation } from './decision.js';
import { calculateFees, resolveFeeRules, type FeeBreakdown } from './fees.js';
import { computeHrpCap35Allocation } from './hrpAllocator.js';
import { replayAccount, settlementCalendarFromDb } from './ledger.js';
import { loadS5DomHrpPolicy, type S5AdmissionStatus, type S5DefensiveReservoirMode } from './s5Policy.js';
import {
  evaluateActiveS5Transition,
  lookupS5TransitionStartDate,
  type S5TransitionState,
} from './s5TransitionGlide.js';

export type S5ReportStatus = 'OK' | 'DEGRADED' | 'NOT_READY';
export type S5LegAction = 'EXIT_LEGACY' | 'REBALANCE_TRIM' | 'REBALANCE_ADD';
export type S5FundingStatus =
  | 'SELL_PROCEEDS'
  | 'CASH_READY'
  | 'FUNDING_DEPENDENT_ON_REDEMPTION'
  | 'FUNDING_DEPENDENT_ON_SELLS';
export type S5ExecutionWindow =
  | '09:15-09:25_OPEN_OR_CONTINUOUS'
  | '09:30+_LIMIT_AT_OR_BELOW_MAX_BUY'
  | 'AFTER_WEALTH_REDEMPTION_LIMIT'
  | 'AFTER_SELL_PROCEEDS_CONFIRMED_LIMIT';

export interface S5OrderLeg {
  action: S5LegAction;
  side: 'BUY' | 'SELL';
  ts_code: string;
  canonical_signal_code?: string;
  shares: number;
  lots: number;
  ref_price_cny: number;
  ref_price_milli: number;
  gross_cents: number;
  fees: FeeBreakdown;
  net_cash_delta_cents: number;
  funding_status: S5FundingStatus;
  execution_window: S5ExecutionWindow;
  buy_chase_guard_bps: number | null;
  max_buy_price_cny: number | null;
  nav_check: FundNavPremium | null;
  note: string;
}

export interface S5BlockedBuy {
  ts_code: string;
  reason:
    | 'ETF_PREMIUM_ABOVE_250BPS'
    | 'ETF_PREMIUM_ABOVE_LIMIT'
    | 'ETF_NAV_STALE_OR_MISSING'
    | 'ETF_PREMIUM_HYSTERESIS_LOCKED';
  nav_check: FundNavPremium;
}

export interface S5SkippedLeg {
  ts_code: string;
  intended_action: S5LegAction;
  reason:
    | 'SKIPPED_BELOW_MIN_LEG_NOTIONAL'
    | 'SKIPPED_T1_LOCKED'
    | 'SKIPPED_INSUFFICIENT_CASH'
    | 'SKIPPED_TRANCHE_LEG_CAP'
    | 'SKIPPED_SUSPENDED';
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
  is_s5_substitute: boolean;
  canonical_signal_code: string | null;
  is_defensive_treasury: boolean;
  is_legacy: boolean;
  is_unmanaged: boolean;
  is_transition_proxy: boolean;
  is_deferred_legacy: boolean;
  suspended_frozen: boolean;
  price_as_of_date: string | null;
}

export interface S5SubstituteDiagnostic {
  canonical_code: string;
  substitute_code: string;
  eligible_for_buy: boolean;
  selected_buy_code: string;
  checks: {
    super_etf_whitelist: boolean;
    avg_20d_turnover_cny: number | null;
    avg_20d_amount_cny: number | null;
    min_20d_single_day_amount_cny: number | null;
    turnover_ok: boolean;
    nav_guard_ok: boolean;
    hysteresis_ok: boolean;
    te_basis: 'unit_nav' | 'close_5d_fallback';
    tracking_error_annualized: number | null;
    tracking_error_annualized_pct: number | null;
    nav_te_annualized_pct: number | null;
    fallback_5d_close_te_pct: number | null;
    tracking_error_overlap_days: number;
    fallback_5d_periods: number;
    mean_abs_close_nav_dev_bps: number | null;
    close_nav_dev_ok: boolean;
    ipo_days_excluded: number;
    tracking_error_ok: boolean;
  };
  rejection_reasons: string[];
}

export interface S5AccountDeclaration {
  policy: 'implicit_no_new_trades_unless_reported';
  risk_basis: 'undeclared' | 'explicit' | 'expired' | null;
  blocks_execution: boolean;
  implicit_no_new_trades_assumed: boolean;
  reported_events_through: string | null;
  note: string;
}

export type S5PremiumGapAlertLevel = 'ACTIVE_BLOCK' | 'WATCH' | 'PROLONGED_GAP';

export interface S5PremiumGapItem {
  ts_code: string;
  name: string;
  final_target_weight: number;
  tranche_target_weight: number;
  current_weight: number;
  weight_gap: number;
  tranche_weight_gap: number;
  final_weight_gap: number;
  final_gap_notional_cny: number;
  block_reason: S5BlockedBuy['reason'];
  current_premium_bps: number | null;
  hysteresis_locked: boolean;
  consecutive_blocked_trade_days: number;
  first_blocked_date: string;
  missed_month_end_rebalances: number;
  missed_nav_return_pct: number | null;
  missed_price_return_pct: number | null;
  alert_level: S5PremiumGapAlertLevel;
  lookback_truncated: boolean;
}

export interface S5PremiumGapTracking {
  observational_only: true;
  summary: {
    tracked_count: number;
    watch_count: number;
    prolonged_gap_count: number;
    max_consecutive_blocked_trade_days: number;
    max_missed_month_end_rebalances: number;
    total_final_weight_gap: number;
  };
  items: S5PremiumGapItem[];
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
    overlay_sha256: string;
    admission_reason: string;
    release_production_admission: 'NOT_APPROVED' | 'APPROVED_FOR_ACCOUNT';
    live_override: boolean;
    prospective_oos_days: number;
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
    etf_premium_hysteresis_unlock_bps: number;
    etf_premium_hysteresis_consecutive_closes: number;
    etf_nav_max_lag_trade_days: number;
    buy_chase_guard_bps: number;
  };
  cadence: {
    month_end_check: { last: boolean; lastSession?: string } | null;
    is_month_end: boolean;
    has_legacy_holdings: boolean;
    needs_initial_entry: boolean;
    rebalance_decision:
      | 'REBALANCE'
      | 'EXIT_LEGACY_ONLY'
      | 'HOLD_OFF_CADENCE'
      | 'HOLD_DEADBAND'
      | 'FAIL_CLOSED';
  };
  account: {
    total_assets_cents: number | null;
    securities_mv_cents: number | null;
    cash_cents: number | null;
    wealth_cents: number | null;
    settled_cash_cents: number | null;
    unsettled_cash_cents: number | null;
    buying_power_cents: number | null;
    managed_assets_cents: number | null;
    unmanaged_mv_cents: number;
    account_state_hash: string | null;
    account_verified: boolean;
    state_basis: string | null;
    unreported_trade_risk: boolean | null;
    effective_unreported_trade_risk: boolean | null;
    reported_events_through: string | null;
    declaration: S5AccountDeclaration;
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
  substitute_diagnostics: S5SubstituteDiagnostic[];
  transition_state_hash: string;
  transition_glide: S5TransitionGlideOutput | null;
  holdings: S5HoldingValuation[];
  legs: S5OrderLeg[];
  blocked_buys: S5BlockedBuy[];
  skipped_legs: S5SkippedLeg[];
  premium_gap_tracking: S5PremiumGapTracking;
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

/**
 * Execution status of the current glide tranche (derived, never persisted):
 * - `WAITING`: tranche scheduled date not reached yet;
 * - `TRANCHE_DUE`: tranche due and still has executable / blocked legs or pending legacy exits;
 * - `TRANCHE_EXECUTED_PENDING_ADVANCE`: tranche due, zero executable legs, legacy exits done —
 *   operator should run `portfolio-s5-glide advance` (manual; never auto-advanced).
 */
export type S5GlideTrancheStatus = 'WAITING' | 'TRANCHE_DUE' | 'TRANCHE_EXECUTED_PENDING_ADVANCE';

export type S5TransitionGlideOutput = S5TransitionState & {
  tranche_target_weights?: Record<string, number>;
  /** Last open trading day <= tranche scheduled_date (fallback: START event date); null when not due. */
  anchor_date?: string | null;
  /** Managed canonical weights replayed at `anchor_date` (diagnostic only; not hashed). */
  base_weights?: Record<string, number>;
  /** Full HRP target weights frozen at `anchor_date` (diagnostic only; not hashed). */
  anchor_target_weights?: Record<string, number>;
  tranche_status?: S5GlideTrancheStatus;
};

const MAX_GLIDE_LEGS_PER_TRANCHE = 10;
const HYSTERESIS_WINDOW_SESSIONS = 5;
const MAX_PREMIUM_GAP_LOOKBACK = 120;

const S5_ETF_NAME_FALLBACK: Readonly<Record<string, string>> = {
  '510300.SH': '沪深300ETF',
  '510500.SH': '中证500ETF',
  '159915.SZ': '创业板ETF',
  '510880.SH': '红利ETF',
  '512890.SH': '红利低波ETF',
  '518880.SH': '黄金ETF',
  '159980.SZ': '有色ETF',
  '159985.SZ': '豆粕ETF',
  '159330.SZ': '东财沪深300ETF',
  '159337.SZ': '东财中证500ETF',
  '159205.SZ': '东财创业板ETF',
};

function round2(v: number): number {
  const r = Math.round(v * 100) / 100;
  return r === 0 ? 0 : r;
}

function round6(v: number): number {
  const r = Math.round(v * 1_000_000) / 1_000_000;
  return r === 0 ? 0 : r;
}

function emptyPremiumGapTracking(): S5PremiumGapTracking {
  return {
    observational_only: true,
    summary: {
      tracked_count: 0,
      watch_count: 0,
      prolonged_gap_count: 0,
      max_consecutive_blocked_trade_days: 0,
      max_missed_month_end_rebalances: 0,
      total_final_weight_gap: 0,
    },
    items: [],
  };
}

function lookupEtfDisplayName(db: DatabaseSync, tsCode: string): string {
  try {
    const hasFundBasic = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fund_basic'").get();
    if (hasFundBasic) {
      const row = db.prepare('SELECT name FROM fund_basic WHERE ts_code = ?').get(tsCode) as { name?: string | null } | undefined;
      if (row?.name && String(row.name).trim()) return String(row.name).trim();
    }
  } catch {
    /* fall back to static declaration map */
  }
  return S5_ETF_NAME_FALLBACK[tsCode] ?? tsCode;
}

/**
 * Pure, strictly causal (`trade_date <= asOf`) observational tracker for prolonged ETF
 * premium/NAV-guard allocation gaps. Zero side effects; never alters HRP weights or orders.
 */
function computePremiumGapTracking(args: {
  ashareDb: DatabaseSync;
  asOf: string;
  managedAssetsCents: number;
  finalTargetWeights: Readonly<Record<string, number>>;
  effectiveTargetWeights: Readonly<Record<string, number>>;
  currentWeights: Readonly<Record<string, number>>;
  selectedBuyCodeByCanonical: ReadonlyMap<string, string>;
  blockedBuys: readonly S5BlockedBuy[];
  priceMap: ReadonlyMap<string, { close: number; priceDate: string; frozen: boolean }>;
  checkNavAndHysteresis: (
    code: string,
    closeCny: number,
  ) => ReturnType<typeof evaluateEtfBuyNavAndHysteresis>;
  maxPremiumBps: number;
  maxLagTradeDays: number;
  hysteresisUnlockMaxPremiumBps: number;
  hysteresisConsecutiveCloses: number;
}): S5PremiumGapTracking {
  const blockedBuyByCode = new Map<string, S5BlockedBuy>();
  for (const b of args.blockedBuys) {
    if (!blockedBuyByCode.has(b.ts_code)) blockedBuyByCode.set(b.ts_code, b);
  }

  const items: S5PremiumGapItem[] = [];

  for (const canonicalCode of S5_DOM_HRP_RISK_CODES) {
    const buyCode = args.selectedBuyCodeByCanonical.get(canonicalCode) ?? canonicalCode;
    const blockedEntry = blockedBuyByCode.get(buyCode) ?? blockedBuyByCode.get(canonicalCode) ?? null;
    const checkCode = blockedEntry ? blockedEntry.ts_code : buyCode;
    const finalTargetWeight = args.finalTargetWeights[canonicalCode] ?? 0;
    const trancheTargetWeight = args.effectiveTargetWeights[canonicalCode] ?? finalTargetWeight;
    const currentWeight = args.currentWeights[canonicalCode] ?? 0;

    const isBlockedBuy = Boolean(
      blockedEntry
      && (blockedEntry.reason.startsWith('ETF_PREMIUM_') || blockedEntry.reason.startsWith('ETF_NAV_')),
    );
    const isUnderAllocated = finalTargetWeight > 0 && currentWeight < trancheTargetWeight * 0.5;
    if (!isBlockedBuy && !isUnderAllocated) continue;

    const pxInfo = args.priceMap.get(checkCode);
    const asOfClose = pxInfo && !pxInfo.frozen
      ? pxInfo.close
      : lookupAsOfClose(args.ashareDb, checkCode, args.asOf);
    if (asOfClose === null) continue;

    const asOfEval = args.checkNavAndHysteresis(checkCode, asOfClose);
    if (!asOfEval.blocked || !asOfEval.reason) continue;

    const rawSessions = trailingOpenSessions(args.ashareDb, checkCode, args.asOf, MAX_PREMIUM_GAP_LOOKBACK);
    const sessions = rawSessions.length > 0 && rawSessions[rawSessions.length - 1] === args.asOf
      ? rawSessions
      : [...rawSessions.filter(d => d < args.asOf), args.asOf].slice(-MAX_PREMIUM_GAP_LOOKBACK);

    let consecutiveBlockedDays = 1;
    let firstBlockedDate = args.asOf;
    let firstBlockedNav = asOfEval.navCheck.unit_nav;
    let firstBlockedClose = asOfClose;

    for (let i = sessions.length - 2; i >= 0; i--) {
      const d = sessions[i];
      const dayClose = lookupAsOfClose(args.ashareDb, checkCode, d);
      if (dayClose === null) break;
      const dayEval = evaluateEtfBuyNavAndHysteresis(
        args.ashareDb,
        checkCode,
        dayClose,
        d,
        args.maxPremiumBps,
        args.maxLagTradeDays,
        args.hysteresisUnlockMaxPremiumBps,
        args.hysteresisConsecutiveCloses,
      );
      if (!dayEval.blocked) break;
      consecutiveBlockedDays += 1;
      firstBlockedDate = d;
      firstBlockedNav = dayEval.navCheck.unit_nav;
      firstBlockedClose = dayClose;
    }

    const blockedSpan = sessions.slice(sessions.length - consecutiveBlockedDays);
    let missedMonthEndRebalances = 0;
    for (const d of blockedSpan) {
      if (lastTradingDayOfMonth(args.ashareDb, d)?.last === true) {
        missedMonthEndRebalances += 1;
      }
    }

    const asOfNav = asOfEval.navCheck.unit_nav;
    const missedNavReturnPct =
      asOfNav !== null && firstBlockedNav !== null && firstBlockedNav > 0
        ? round2(((asOfNav / firstBlockedNav) - 1) * 100)
        : null;
    const missedPriceReturnPct =
      asOfClose > 0 && firstBlockedClose > 0
        ? round2(((asOfClose / firstBlockedClose) - 1) * 100)
        : null;

    const alertLevel: S5PremiumGapAlertLevel =
      consecutiveBlockedDays >= 20 || missedMonthEndRebalances >= 2
        ? 'PROLONGED_GAP'
        : consecutiveBlockedDays >= 10 || missedMonthEndRebalances >= 1
          ? 'WATCH'
          : 'ACTIVE_BLOCK';

    const lookbackTruncated =
      sessions.length >= MAX_PREMIUM_GAP_LOOKBACK && consecutiveBlockedDays >= MAX_PREMIUM_GAP_LOOKBACK;

    const trancheWeightGap = Math.max(0, trancheTargetWeight - currentWeight);
    const finalWeightGap = Math.max(0, finalTargetWeight - currentWeight);
    const finalGapNotionalCny = round2((finalWeightGap * args.managedAssetsCents) / 100);

    items.push({
      ts_code: checkCode,
      name: lookupEtfDisplayName(args.ashareDb, checkCode),
      final_target_weight: round6(finalTargetWeight),
      tranche_target_weight: round6(trancheTargetWeight),
      current_weight: round6(currentWeight),
      weight_gap: round6(trancheWeightGap),
      tranche_weight_gap: round6(trancheWeightGap),
      final_weight_gap: round6(finalWeightGap),
      final_gap_notional_cny: finalGapNotionalCny,
      block_reason: asOfEval.reason,
      current_premium_bps: asOfEval.navCheck.premium_bps,
      hysteresis_locked: asOfEval.hysteresisLocked,
      consecutive_blocked_trade_days: consecutiveBlockedDays,
      first_blocked_date: firstBlockedDate,
      missed_month_end_rebalances: missedMonthEndRebalances,
      missed_nav_return_pct: missedNavReturnPct,
      missed_price_return_pct: missedPriceReturnPct,
      alert_level: alertLevel,
      lookback_truncated: lookbackTruncated,
    });
  }

  return {
    observational_only: true,
    summary: {
      tracked_count: items.length,
      watch_count: items.filter(i => i.alert_level === 'WATCH').length,
      prolonged_gap_count: items.filter(i => i.alert_level === 'PROLONGED_GAP').length,
      max_consecutive_blocked_trade_days: items.reduce(
        (m, i) => Math.max(m, i.consecutive_blocked_trade_days),
        0,
      ),
      max_missed_month_end_rebalances: items.reduce(
        (m, i) => Math.max(m, i.missed_month_end_rebalances),
        0,
      ),
      total_final_weight_gap: round6(items.reduce((s, i) => s + i.final_weight_gap, 0)),
    },
    items,
  };
}

const NON_ACTIONABLE_BLOCKED_BUY_REASONS = new Set<S5BlockedBuy['reason']>([
  'ETF_PREMIUM_ABOVE_250BPS',
  'ETF_PREMIUM_ABOVE_LIMIT',
  'ETF_NAV_STALE_OR_MISSING',
  'ETF_PREMIUM_HYSTERESIS_LOCKED',
]);

const NON_ACTIONABLE_SKIPPED_LEG_REASONS = new Set<S5SkippedLeg['reason']>([
  'SKIPPED_BELOW_MIN_LEG_NOTIONAL',
  'SKIPPED_T1_LOCKED',
  'SKIPPED_SUSPENDED',
]);

const SUBSTITUTE_TO_CANONICAL: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(S5_EXECUTION_SUBSTITUTES).map(([canonical, sub]) => [sub, canonical]),
);

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

function actualFeeCents(fees: FeeBreakdown): number {
  return fees.actual_fee_estimate_cents
    ?? (fees.commission_cents + fees.transfer_fee_cents + fees.stamp_duty_cents);
}

function executionCostCents(fees: FeeBreakdown): number {
  return actualFeeCents(fees) + (fees.slippage_estimate_cents ?? 0);
}

function parseEnvCodes(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map(c => c.trim().toUpperCase())
    .filter(Boolean);
}

export function computeS5AccountStateHash(payload: {
  account_id: string;
  reported_events_through: string | null;
  holdings: ReadonlyArray<{ ts_code: string; quantity: number; sellable_quantity: number }>;
  cash_cents: number;
  wealth_cents: number;
}): string {
  const sortedHoldings = payload.holdings
    .filter(h => h.quantity > 0)
    .map(h => [h.ts_code, h.quantity, h.sellable_quantity] as const)
    .sort((a, b) => a[0].localeCompare(b[0]));
  return createHash('sha256')
    .update(
      JSON.stringify({
        account_id: payload.account_id,
        reported_events_through: payload.reported_events_through ?? null,
        holdings: sortedHoldings,
        cash_cents: payload.cash_cents,
        wealth_cents: payload.wealth_cents,
      }),
      'utf8',
    )
    .digest('hex');
}

function canonicalSortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalSortJson);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, canonicalSortJson(v)] as const);
    return Object.fromEntries(entries);
  }
  return value;
}

/**
 * Deterministic glide tranche anchor date: last open trading day `<=` the due tranche's
 * `scheduled_date` (from `trade_cal`), falling back to the START event's recorded date.
 * Returns null when no ACTIVE tranche is due.
 */
export function resolveS5GlideAnchorDate(
  ashareDb: DatabaseSync | null | undefined,
  researchDb: DatabaseSync | null | undefined,
  glideState: S5TransitionState | null,
): string | null {
  if (!glideState || glideState.status !== 'ACTIVE' || !glideState.is_tranche_due || !glideState.scheduled_date) {
    return null;
  }
  const scheduled = glideState.scheduled_date;
  if (ashareDb) {
    try {
      const hasCal = !!ashareDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trade_cal'").get();
      if (hasCal) {
        const row = ashareDb.prepare(
          'SELECT MAX(cal_date) AS d FROM trade_cal WHERE cal_date <= ? AND is_open = 1',
        ).get(scheduled) as { d?: string | null } | undefined;
        if (row?.d) return String(row.d);
      }
    } catch {
      /* fall through to START-date fallback */
    }
  }
  return lookupS5TransitionStartDate(researchDb, glideState.account_id, glideState.transition_id) ?? scheduled;
}

export function computeS5TransitionStateHash(
  glideState: S5TransitionState | null,
  anchorDate: string | null = null,
): string {
  if (!glideState) {
    return createHash('sha256').update(JSON.stringify(null), 'utf8').digest('hex');
  }
  const canonicalPayload = canonicalSortJson({
    ...(anchorDate ? { anchor_date: anchorDate } : {}),
    transition_id: glideState.transition_id,
    status: glideState.status,
    tranche_index: glideState.tranche_index,
    total_tranches: glideState.total_tranches,
    is_tranche_due: glideState.is_tranche_due,
    scheduled_date: glideState.scheduled_date,
    last_action: glideState.last_action,
    dates: glideState.dates,
    proxy_map: glideState.proxy_map,
    legacy_schedule: glideState.legacy_schedule,
  });
  return createHash('sha256').update(JSON.stringify(canonicalPayload), 'utf8').digest('hex');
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
  overlay_sha256: string;
  transition_state_hash: string;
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
    overlay_sha256: payload.overlay_sha256,
    transition_state_hash: payload.transition_state_hash,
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
    legacy_holdings_count: holdings.filter(h => h.is_legacy && !h.is_unmanaged && h.quantity > 0).length,
    s5_risk_holdings_count: holdings.filter(h => (h.is_s5_risk || h.is_s5_substitute) && h.quantity > 0).length,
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
      && hasStrictS5Volume(row.vol)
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
      && hasStrictS5Volume(row.vol)
    ) {
      return row.close;
    }
  }
  return null;
}

function lookupLatestPriorClose(
  db: DatabaseSync,
  tsCode: string,
  asOf: string,
): { close: number; trade_date: string } | null {
  const hasFundDaily = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fund_daily'").get();
  if (hasFundDaily) {
    const row = db.prepare(
      `SELECT trade_date, close, vol FROM fund_daily
       WHERE ts_code = ? AND trade_date < ? AND close > 0 AND vol IS NOT NULL AND vol > 0
       ORDER BY trade_date DESC LIMIT 1`,
    ).get(tsCode, asOf) as { trade_date?: string; close?: number | null } | undefined;
    if (row?.trade_date && row.close != null && Number.isFinite(row.close) && row.close > 0) {
      return { close: Number(row.close), trade_date: String(row.trade_date) };
    }
  }
  const hasDaily = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'daily'").get();
  if (hasDaily) {
    const row = db.prepare(
      `SELECT trade_date, close, vol FROM daily
       WHERE ts_code = ? AND trade_date < ? AND close > 0 AND vol IS NOT NULL AND vol > 0
       ORDER BY trade_date DESC LIMIT 1`,
    ).get(tsCode, asOf) as { trade_date?: string; close?: number | null } | undefined;
    if (row?.trade_date && row.close != null && Number.isFinite(row.close) && row.close > 0) {
      return { close: Number(row.close), trade_date: String(row.trade_date) };
    }
  }
  return null;
}

/**
 * Replay the account at the glide anchor date and value it at anchor-date closes using the
 * same classification as today's valuation (substitutes / non-final-tranche proxies merged
 * onto their canonical signal asset, unmanaged excluded). Pure derivation; nothing persisted.
 */
function computeGlideAnchorBaseWeights(args: {
  portfolioDb: DatabaseSync;
  ashareDb: DatabaseSync;
  accountId: string;
  anchorDate: string;
  calendar: ReturnType<typeof settlementCalendarFromDb>;
  fallbackWealthCents: number;
  unmanagedSet: ReadonlySet<string>;
  proxyMap: Readonly<Record<string, string>>;
  isFinalGlideTranche: boolean;
  defensiveMode: S5DefensiveReservoirMode;
  defensiveKey: string;
}): { weights: Record<string, number> } | { error: string } {
  let replay: ReturnType<typeof replayAccount>;
  try {
    replay = replayAccount(args.portfolioDb, args.accountId, { asOf: args.anchorDate, calendar: args.calendar });
  } catch (err) {
    return { error: `replay_failed:${err instanceof Error ? err.message : String(err)}` };
  }
  const s5RiskSet = new Set<string>(S5_DOM_HRP_RISK_CODES);
  const mvByKey = new Map<string, number>();
  let managedMv = 0;
  for (const pos of replay.positions) {
    if (pos.quantity <= 0 || args.unmanagedSet.has(pos.ts_code)) continue;
    const close = lookupAsOfClose(args.ashareDb, pos.ts_code, args.anchorDate)
      ?? lookupLatestPriorClose(args.ashareDb, pos.ts_code, args.anchorDate)?.close
      ?? null;
    if (close === null) return { error: `missing_anchor_price:${pos.ts_code}` };
    const mv = valueCents(pos.quantity, Math.round(close * 1000));
    let key = pos.ts_code;
    if (s5RiskSet.has(pos.ts_code)) key = pos.ts_code;
    else if (SUBSTITUTE_TO_CANONICAL[pos.ts_code]) key = SUBSTITUTE_TO_CANONICAL[pos.ts_code];
    else if (args.proxyMap[pos.ts_code] && !args.isFinalGlideTranche) key = args.proxyMap[pos.ts_code];
    mvByKey.set(key, (mvByKey.get(key) ?? 0) + mv);
    managedMv += mv;
  }
  const anchorWealthCents = replay.cash.wealth_cents ?? args.fallbackWealthCents;
  const cashEquiv = replay.cash.balance_cents + anchorWealthCents;
  const managed = managedMv + cashEquiv;
  if (!(managed > 0)) return { error: 'non_positive_anchor_managed_assets' };
  const weights: Record<string, number> = {};
  for (const [k, mv] of mvByKey) weights[k] = mv / managed;
  if (args.defensiveMode === 'CASH_EQUIVALENT') {
    weights[args.defensiveKey] = cashEquiv / managed;
  } else if (weights[args.defensiveKey] === undefined) {
    weights[args.defensiveKey] = 0;
  }
  return { weights };
}

function trailingOpenSessions(db: DatabaseSync, tsCode: string, asOf: string, limit: number): string[] {
  const hasCal = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trade_cal'").get();
  if (hasCal) {
    const rows = db.prepare(
      'SELECT cal_date FROM trade_cal WHERE is_open = 1 AND cal_date <= ? ORDER BY cal_date DESC LIMIT ?',
    ).all(asOf, limit) as Array<{ cal_date: string }>;
    if (rows.length > 0) return rows.map(r => r.cal_date).reverse();
  }
  const hasFundDaily = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fund_daily'").get();
  if (hasFundDaily) {
    const rows = db.prepare(
      'SELECT trade_date FROM fund_daily WHERE ts_code = ? AND trade_date <= ? ORDER BY trade_date DESC LIMIT ?',
    ).all(tsCode, asOf, limit) as Array<{ trade_date: string }>;
    if (rows.length > 0) return rows.map(r => r.trade_date).reverse();
  }
  return [asOf];
}

function evaluateEtfBuyNavAndHysteresis(
  db: DatabaseSync,
  tsCode: string,
  asOfClose: number,
  asOf: string,
  maxPremiumBps: number,
  maxLagTradeDays: number,
  hysteresisUnlockMaxPremiumBps: number = S5_EXECUTION_OVERLAY_THRESHOLDS.premium_hysteresis_unlock_max_bps,
  hysteresisConsecutiveCloses: number = S5_EXECUTION_OVERLAY_THRESHOLDS.premium_hysteresis_consecutive_closes,
): {
  blocked: boolean;
  reason: S5BlockedBuy['reason'] | null;
  navCheck: FundNavPremium;
  hysteresisLocked: boolean;
} {
  const navCheck = resolveFundNavPremium(db, tsCode, asOfClose, asOf, 'domestic_etf', {
    maxPremiumBps,
    maxLagTradeDays,
    sameDateNavClose: true,
  });
  if (navCheck.buy_blocked) {
    const reason: S5BlockedBuy['reason'] =
      navCheck.block_reason === 'domestic_etf_premium_above_limit'
        ? (maxPremiumBps === 250 ? 'ETF_PREMIUM_ABOVE_250BPS' : 'ETF_PREMIUM_ABOVE_LIMIT')
        : 'ETF_NAV_STALE_OR_MISSING';
    return { blocked: true, reason, navCheck, hysteresisLocked: false };
  }

  const sessions = trailingOpenSessions(db, tsCode, asOf, HYSTERESIS_WINDOW_SESSIONS);
  const windowChecks: Array<{ date: string; nav_date: string | null; premium_bps: number | null; nav_stale: boolean }> = [];
  for (const d of sessions) {
    const dayClose = d === asOf ? asOfClose : lookupAsOfClose(db, tsCode, d);
    if (dayClose === null) {
      windowChecks.push({ date: d, nav_date: null, premium_bps: null, nav_stale: true });
      continue;
    }
    const dayNav = resolveFundNavPremium(db, tsCode, dayClose, d, 'domestic_etf', {
      maxPremiumBps,
      maxLagTradeDays,
      sameDateNavClose: true,
    });
    windowChecks.push({
      date: d,
      nav_date: dayNav.nav_date,
      premium_bps: dayNav.premium_bps,
      nav_stale: dayNav.nav_stale,
    });
  }

  const breached = windowChecks.some(c => c.premium_bps !== null && c.premium_bps > maxPremiumBps);
  if (breached) {
    // Deduplicate by distinct nav_date in chronological order so a single lagged NAV date
    // repeated across consecutive sessions can never double-count and unlock hysteresis early.
    const distinctChecks: Array<{ date: string; nav_date: string | null; premium_bps: number | null; nav_stale: boolean }> = [];
    const indexByNavDate = new Map<string, number>();
    for (const c of windowChecks) {
      if (c.nav_date === null) {
        distinctChecks.push(c);
        continue;
      }
      const existingIdx = indexByNavDate.get(c.nav_date);
      if (existingIdx !== undefined) {
        distinctChecks[existingIdx] = {
          ...distinctChecks[existingIdx],
          date: c.date,
          nav_stale: distinctChecks[existingIdx].nav_stale || c.nav_stale,
        };
      } else {
        indexByNavDate.set(c.nav_date, distinctChecks.length);
        distinctChecks.push(c);
      }
    }

    const requiredCloses = Math.max(1, hysteresisConsecutiveCloses);
    const latestRequired = distinctChecks.slice(-requiredCloses);
    const unlocked =
      latestRequired.length === requiredCloses
      && latestRequired[latestRequired.length - 1].date === asOf
      && latestRequired.every(c => c.nav_date !== null)
      && new Set(latestRequired.map(c => c.nav_date)).size === requiredCloses
      && latestRequired.every(
        c => !c.nav_stale && c.premium_bps !== null && c.premium_bps <= hysteresisUnlockMaxPremiumBps,
      );
    if (!unlocked) {
      return {
        blocked: true,
        reason: 'ETF_PREMIUM_HYSTERESIS_LOCKED',
        navCheck,
        hysteresisLocked: true,
      };
    }
  }

  return { blocked: false, reason: null, navCheck, hysteresisLocked: false };
}

function compute20dTurnoverStats(
  db: DatabaseSync,
  tsCode: string,
  asOf: string,
): { avg_20d_amount_cny: number | null; min_20d_single_day_amount_cny: number | null } {
  const hasFundDaily = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fund_daily'").get();
  if (!hasFundDaily) return { avg_20d_amount_cny: null, min_20d_single_day_amount_cny: null };
  const rows = db.prepare(
    `SELECT amount FROM fund_daily
       WHERE ts_code = ? AND trade_date <= ? AND close > 0 AND vol IS NOT NULL AND vol > 0
     ORDER BY trade_date DESC LIMIT 20`,
  ).all(tsCode, asOf) as Array<{ amount: number | null }>;
  if (rows.length < 20) return { avg_20d_amount_cny: null, min_20d_single_day_amount_cny: null };
  let sumCny = 0;
  let minCny = Number.POSITIVE_INFINITY;
  for (const r of rows) {
    if (r.amount === null || !Number.isFinite(r.amount) || r.amount < 0) {
      return { avg_20d_amount_cny: null, min_20d_single_day_amount_cny: null };
    }
    const amtCny = Number(r.amount) * 1000;
    sumCny += amtCny;
    if (amtCny < minCny) minCny = amtCny;
  }
  return {
    avg_20d_amount_cny: Math.round((sumCny / rows.length) * 100) / 100,
    min_20d_single_day_amount_cny: Number.isFinite(minCny) ? Math.round(minCny * 100) / 100 : null,
  };
}

function ymdCalendarDaysDiff(startYmd: string, endYmd: string): number {
  const msA = Date.UTC(+startYmd.slice(0, 4), +startYmd.slice(4, 6) - 1, +startYmd.slice(6, 8));
  const msB = Date.UTC(+endYmd.slice(0, 4), +endYmd.slice(4, 6) - 1, +endYmd.slice(6, 8));
  return Math.round((msB - msA) / 86_400_000);
}

function sampleStd(values: readonly number[]): number | null {
  const n = values.length;
  if (n < 2) return null;
  const mean = values.reduce((s, x) => s + x, 0) / n;
  let sqSum = 0;
  for (const x of values) {
    const dev = x - mean;
    sqSum += dev * dev;
  }
  return Math.sqrt(sqSum / (n - 1));
}

function resolveSubstituteSteadyStateStartDate(
  db: DatabaseSync,
  subCode: string,
  asOf: string,
  excludeIpoDays: number,
): { stillInIpo: boolean; steadyStateStartDate: string | null; excludedDays: number } {
  if (excludeIpoDays <= 0) {
    return { stillInIpo: false, steadyStateStartDate: null, excludedDays: 0 };
  }
  const hasFundBasic = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fund_basic'").get();
  const hasCal = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trade_cal'").get();

  if (hasFundBasic) {
    const basicRow = db.prepare('SELECT list_date FROM fund_basic WHERE ts_code = ?').get(subCode) as
      | { list_date?: string | null }
      | undefined;
    const listDate = basicRow?.list_date ? String(basicRow.list_date).trim() : '';
    if (/^\d{8}$/.test(listDate) && listDate <= asOf) {
      if (hasCal) {
        const minCalRow = db.prepare('SELECT MIN(cal_date) AS d FROM trade_cal WHERE is_open = 1').get() as
          | { d?: string | null }
          | undefined;
        const minCalDate = minCalRow?.d ? String(minCalRow.d) : null;
        if (minCalDate && listDate < minCalDate && ymdCalendarDaysDiff(listDate, minCalDate) >= excludeIpoDays * 2) {
          // Listed well before the start of our local calendar: all local rows are already steady-state.
          return { stillInIpo: false, steadyStateStartDate: null, excludedDays: 0 };
        }
        if (!minCalDate || listDate >= minCalDate) {
          const calRows = db.prepare(
            'SELECT cal_date FROM trade_cal WHERE is_open = 1 AND cal_date >= ? AND cal_date <= ? ORDER BY cal_date ASC LIMIT ?',
          ).all(listDate, asOf, excludeIpoDays + 1) as Array<{ cal_date: string }>;
          if (calRows.length <= excludeIpoDays) {
            return { stillInIpo: true, steadyStateStartDate: null, excludedDays: calRows.length };
          }
          return {
            stillInIpo: false,
            steadyStateStartDate: calRows[excludeIpoDays].cal_date,
            excludedDays: excludeIpoDays,
          };
        }
      }
    }
  }

  // Fallback when list_date is unknown: exclude the substitute's first `excludeIpoDays` observed dates.
  const obsSet = new Set<string>();
  const hasFundDaily = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fund_daily'").get();
  const hasFundNav = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fund_nav'").get();
  if (hasFundDaily) {
    const rows = db.prepare(
      `SELECT trade_date FROM fund_daily
       WHERE ts_code = ? AND trade_date <= ? AND close > 0 AND vol IS NOT NULL AND vol > 0`,
    ).all(subCode, asOf) as Array<{ trade_date: string }>;
    for (const r of rows) obsSet.add(r.trade_date);
  }
  if (hasFundNav) {
    const rows = db.prepare(
      `SELECT nav_date FROM fund_nav
       WHERE ts_code = ? AND nav_date <= ? AND unit_nav > 0`,
    ).all(subCode, asOf) as Array<{ nav_date: string }>;
    for (const r of rows) obsSet.add(r.nav_date);
  }
  const obsDates = [...obsSet].sort();
  if (obsDates.length <= excludeIpoDays) {
    return { stillInIpo: true, steadyStateStartDate: null, excludedDays: obsDates.length };
  }
  return {
    stillInIpo: false,
    steadyStateStartDate: obsDates[excludeIpoDays],
    excludedDays: excludeIpoDays,
  };
}

interface PairTrackingErrorEvaluation {
  te_basis: 'unit_nav' | 'close_5d_fallback';
  tracking_error_annualized: number | null;
  tracking_error_annualized_pct: number | null;
  nav_te_annualized_pct: number | null;
  fallback_5d_close_te_pct: number | null;
  overlap_days: number;
  fallback_5d_periods: number;
  mean_abs_close_nav_dev_bps: number | null;
  close_nav_dev_samples: number;
  ipo_days_excluded: number;
}

function computeCausalPairTrackingError(
  db: DatabaseSync,
  canonicalCode: string,
  subCode: string,
  asOf: string,
  opts: {
    maxWindowDays?: number;
    minOverlapDays?: number;
    excludeIpoDays?: number;
    minFallback5dPeriods?: number;
  } = {},
): PairTrackingErrorEvaluation {
  const maxWindowDays = opts.maxWindowDays ?? S5_EXECUTION_OVERLAY_THRESHOLDS.max_window_days;
  const minOverlapDays = opts.minOverlapDays ?? S5_EXECUTION_OVERLAY_THRESHOLDS.min_overlap_days;
  const excludeIpoDays = opts.excludeIpoDays ?? S5_EXECUTION_OVERLAY_THRESHOLDS.exclude_ipo_days;
  const minFallback5dPeriods = opts.minFallback5dPeriods ?? S5_EXECUTION_OVERLAY_THRESHOLDS.min_fallback_5d_periods;

  const ipo = resolveSubstituteSteadyStateStartDate(db, subCode, asOf, excludeIpoDays);
  if (ipo.stillInIpo) {
    return {
      te_basis: 'unit_nav',
      tracking_error_annualized: null,
      tracking_error_annualized_pct: null,
      nav_te_annualized_pct: null,
      fallback_5d_close_te_pct: null,
      overlap_days: 0,
      fallback_5d_periods: 0,
      mean_abs_close_nav_dev_bps: null,
      close_nav_dev_samples: 0,
      ipo_days_excluded: ipo.excludedDays,
    };
  }
  const minSteadyDate = ipo.steadyStateStartDate;

  const hasFundDaily = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fund_daily'").get();
  const hasFundAdj = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fund_adj'").get();
  const hasFundNav = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fund_nav'").get();
  const hasCal = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trade_cal'").get();

  const barsByCode = new Map<string, Map<string, number>>();
  const adjByCode = new Map<string, Map<string, number>>();
  const navByCode = new Map<string, Map<string, number>>();

  if (hasFundDaily) {
    const barRows = db.prepare(
      `SELECT ts_code, trade_date, close, vol FROM fund_daily
       WHERE ts_code IN (?, ?) AND trade_date <= ? ORDER BY trade_date ASC`,
    ).all(canonicalCode, subCode, asOf) as Array<{
      ts_code: string;
      trade_date: string;
      close: number | null;
      vol: number | null;
    }>;
    for (const r of barRows) {
      if (minSteadyDate && r.trade_date < minSteadyDate) continue;
      if (r.close === null || !Number.isFinite(r.close) || !(r.close > 0)) continue;
      if (!hasStrictS5Volume(r.vol)) continue;
      let m = barsByCode.get(r.ts_code);
      if (!m) { m = new Map(); barsByCode.set(r.ts_code, m); }
      m.set(r.trade_date, r.close);
    }
  }

  if (hasFundAdj) {
    const adjRows = db.prepare(
      `SELECT ts_code, trade_date, adj_factor FROM fund_adj
       WHERE ts_code IN (?, ?) AND trade_date <= ? ORDER BY trade_date ASC`,
    ).all(canonicalCode, subCode, asOf) as Array<{
      ts_code: string;
      trade_date: string;
      adj_factor: number | null;
    }>;
    for (const r of adjRows) {
      if (minSteadyDate && r.trade_date < minSteadyDate) continue;
      if (r.adj_factor === null || !Number.isFinite(r.adj_factor) || !(r.adj_factor > 0)) continue;
      let m = adjByCode.get(r.ts_code);
      if (!m) { m = new Map(); adjByCode.set(r.ts_code, m); }
      m.set(r.trade_date, r.adj_factor);
    }
  }

  if (hasFundNav) {
    const navRows = db.prepare(
      `SELECT ts_code, nav_date, unit_nav FROM fund_nav
       WHERE ts_code IN (?, ?) AND nav_date <= ? ORDER BY nav_date ASC`,
    ).all(canonicalCode, subCode, asOf) as Array<{
      ts_code: string;
      nav_date: string;
      unit_nav: number | null;
    }>;
    for (const r of navRows) {
      if (minSteadyDate && r.nav_date < minSteadyDate) continue;
      if (r.unit_nav === null || !Number.isFinite(r.unit_nav) || !(r.unit_nav > 0)) continue;
      let m = navByCode.get(r.ts_code);
      if (!m) { m = new Map(); navByCode.set(r.ts_code, m); }
      m.set(r.nav_date, r.unit_nav);
    }
  }

  // Compute trailing up to `maxWindowDays` steady-state mean |close / unit_nav - 1| in bps for subCode
  const subBars = barsByCode.get(subCode);
  const subNavs = navByCode.get(subCode);
  let meanAbsCloseNavDevBps: number | null = null;
  let closeNavDevSamples = 0;
  if (subBars && subNavs) {
    const devDates: string[] = [];
    for (const d of subNavs.keys()) {
      if (subBars.has(d)) devDates.push(d);
    }
    devDates.sort();
    const recentDevDates = devDates.slice(-maxWindowDays);
    closeNavDevSamples = recentDevDates.length;
    if (closeNavDevSamples > 0) {
      let sumBps = 0;
      for (const d of recentDevDates) {
        const c = subBars.get(d)!;
        const u = subNavs.get(d)!;
        sumBps += Math.abs(c / u - 1) * 10000;
      }
      meanAbsCloseNavDevBps = Math.round((sumBps / closeNavDevSamples) * 100) / 100;
    }
  }

  // 1) Primary metric: steady-state `unit_nav` annualized TE (dividend/split-adjusted via fund_adj when present)
  const navDatesSet = new Set<string>();
  let minNavDate: string | null = null;
  for (const m of navByCode.values()) {
    for (const d of m.keys()) {
      navDatesSet.add(d);
      if (minNavDate === null || d < minNavDate) minNavDate = d;
    }
  }
  if (minNavDate !== null && hasCal) {
    const calRows = db.prepare(
      'SELECT cal_date FROM trade_cal WHERE is_open = 1 AND cal_date >= ? AND cal_date <= ? ORDER BY cal_date ASC',
    ).all(minNavDate, asOf) as Array<{ cal_date: string }>;
    for (const r of calRows) navDatesSet.add(r.cal_date);
  }
  const navSpine = [...navDatesSet].sort();

  const buildNavReturns = (code: string): Map<string, number> => {
    const navs = navByCode.get(code);
    const adjs = adjByCode.get(code);
    const retMap = new Map<string, number>();
    let prevDate: string | null = null;
    let prevNav: number | null = null;
    for (const d of navSpine) {
      const curNav = navs?.get(d) ?? null;
      if (curNav !== null && prevNav !== null && prevDate !== null && prevNav > 0) {
        const curAdj = adjs?.get(d);
        const prevAdj = adjs?.get(prevDate);
        const ret = curAdj !== undefined && prevAdj !== undefined && prevAdj > 0
          ? (curNav * curAdj) / (prevNav * prevAdj) - 1
          : curNav / prevNav - 1;
        if (Number.isFinite(ret)) retMap.set(d, ret);
      }
      prevDate = curNav !== null ? d : null;
      prevNav = curNav;
    }
    return retMap;
  };

  const canNavRets = buildNavReturns(canonicalCode);
  const subNavRets = buildNavReturns(subCode);
  const navDiffs: number[] = [];
  for (const d of navSpine) {
    const rc = canNavRets.get(d);
    const rs = subNavRets.get(d);
    if (rc !== undefined && rs !== undefined) navDiffs.push(rs - rc);
  }
  const navWindowDiffs = navDiffs.slice(-maxWindowDays);
  const navOverlapDays = navWindowDiffs.length;
  const navStd = sampleStd(navWindowDiffs);
  const navTeDec = navStd !== null ? Math.sqrt(252) * navStd : null;
  const navTePct = navTeDec !== null ? Math.round(navTeDec * 100 * 10000) / 10000 : null;

  if (navOverlapDays >= minOverlapDays && navTeDec !== null && navTePct !== null) {
    return {
      te_basis: 'unit_nav',
      tracking_error_annualized: Math.round(navTeDec * 1e6) / 1e6,
      tracking_error_annualized_pct: navTePct,
      nav_te_annualized_pct: navTePct,
      fallback_5d_close_te_pct: null,
      overlap_days: navOverlapDays,
      fallback_5d_periods: 0,
      mean_abs_close_nav_dev_bps: meanAbsCloseNavDevBps,
      close_nav_dev_samples: closeNavDevSamples,
      ipo_days_excluded: ipo.excludedDays,
    };
  }

  // 2) Fallback metric ONLY when steady-state fund_nav overlap < minOverlapDays:
  //    5-day non-overlapping adjusted close TE (anchored to the latest aligned date)
  const canBars = barsByCode.get(canonicalCode);
  const canAdjs = adjByCode.get(canonicalCode);
  const subAdjs = adjByCode.get(subCode);
  const alignedAdjPoints: Array<{ date: string; canAdjClose: number; subAdjClose: number }> = [];
  if (canBars && subBars && canAdjs && subAdjs) {
    const commonDates: string[] = [];
    for (const d of subBars.keys()) {
      if (canBars.has(d) && canAdjs.has(d) && subAdjs.has(d)) commonDates.push(d);
    }
    commonDates.sort();
    const recentDates = commonDates.slice(-(maxWindowDays + 1));
    for (const d of recentDates) {
      alignedAdjPoints.push({
        date: d,
        canAdjClose: canBars.get(d)! * canAdjs.get(d)!,
        subAdjClose: subBars.get(d)! * subAdjs.get(d)!,
      });
    }
  }

  const STEP = 5;
  const sampleIndices: number[] = [];
  for (let i = alignedAdjPoints.length - 1; i >= 0; i -= STEP) {
    sampleIndices.push(i);
  }
  sampleIndices.reverse();

  const diffs5d: number[] = [];
  for (let k = 1; k < sampleIndices.length; k++) {
    const prev = alignedAdjPoints[sampleIndices[k - 1]];
    const cur = alignedAdjPoints[sampleIndices[k]];
    if (prev.canAdjClose > 0 && prev.subAdjClose > 0) {
      const rc = cur.canAdjClose / prev.canAdjClose - 1;
      const rs = cur.subAdjClose / prev.subAdjClose - 1;
      if (Number.isFinite(rc) && Number.isFinite(rs)) diffs5d.push(rs - rc);
    }
  }
  const periods5d = diffs5d.length;
  const std5d = periods5d >= Math.min(2, minFallback5dPeriods) ? sampleStd(diffs5d) : null;
  const fallback5dDec = std5d !== null ? Math.sqrt(252 / STEP) * std5d : null;
  const fallback5dPct = fallback5dDec !== null ? Math.round(fallback5dDec * 100 * 10000) / 10000 : null;

  return {
    te_basis: 'close_5d_fallback',
    tracking_error_annualized: fallback5dDec !== null ? Math.round(fallback5dDec * 1e6) / 1e6 : null,
    tracking_error_annualized_pct: fallback5dPct,
    nav_te_annualized_pct: navTePct,
    fallback_5d_close_te_pct: fallback5dPct,
    overlap_days: alignedAdjPoints.length,
    fallback_5d_periods: periods5d,
    mean_abs_close_nav_dev_bps: meanAbsCloseNavDevBps,
    close_nav_dev_samples: closeNavDevSamples,
    ipo_days_excluded: ipo.excludedDays,
  };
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

export interface BuildS5DomHrpReportOptions {
  portfolioDb: DatabaseSync;
  ashareDb: DatabaseSync;
  researchDb?: DatabaseSync | null;
  accountId?: string;
  asOf: string;
  admissionDbPath?: string;
  defensiveModeOverride?: S5DefensiveReservoirMode;
  unmanagedCodes?: readonly string[];
  allowEventsThrough?: string;
}

export function buildS5DomHrpReport(input: BuildS5DomHrpReportOptions): S5DomHrpReport {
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
    etf_premium_hysteresis_unlock_bps: policy.etfPremiumHysteresisUnlockBps,
    etf_premium_hysteresis_consecutive_closes: policy.etfPremiumHysteresisConsecutiveCloses,
    etf_nav_max_lag_trade_days: policy.etfNavMaxLagTradeDays,
    buy_chase_guard_bps: policy.buyChaseGuardBps,
  };

  let prospectiveOosDays = 0;
  if (input.researchDb && accountId) {
    try {
      const hasObs = !!input.researchDb
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 's5_shadow_observations'")
        .get();
      if (hasObs) {
        const row = input.researchDb.prepare(
          `SELECT COUNT(DISTINCT as_of) AS n
           FROM s5_shadow_observations
           WHERE account_id = ? AND strategy_id = ? AND strategy_version = ? AND content_hash = ? AND as_of <= ?`,
        ).get(accountId, policy.strategyId, policy.version, policy.contentHash, asOf) as { n?: number } | undefined;
        prospectiveOosDays = Number(row?.n ?? 0);
      }
    } catch {
      prospectiveOosDays = 0;
    }
  }

  const strategyBlock: S5DomHrpReport['strategy'] = {
    id: policy.strategyId,
    version: policy.version,
    content_hash: policy.contentHash,
    implementation_sha256: policy.implementationSha256,
    overlay_sha256: S5_EXECUTION_OVERLAY_SHA256,
    admission_reason: policy.admissionReason,
    release_production_admission: policy.releaseProductionAdmission,
    live_override: policy.liveOverride,
    prospective_oos_days: prospectiveOosDays,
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

  const glideState = accountId
    ? evaluateActiveS5Transition(input.researchDb, accountId, asOf)
    : null;
  const glideAnchorDate = resolveS5GlideAnchorDate(input.ashareDb, input.researchDb, glideState);

  const failClosedReport = (
    status: S5ReportStatus,
    extra: Partial<Pick<S5DomHrpReport, 'account' | 'holdings' | 'broker_blocked' | 'broker_blockers'>> = {},
  ): S5DomHrpReport => {
    const failHoldings = extra.holdings ?? [];
    const failAlloc = emptyAllocation();
    const failTransitionStateHash = computeS5TransitionStateHash(null);
    const failSecMv = extra.account?.securities_mv_cents
      ?? failHoldings.reduce((s, h) => s + (h.market_value_cents ?? 0), 0);
    return {
      schema: 's5-dom-hrp-report/1.0',
      provenance_tag: 'RETROSPECTIVE_RESEARCH_DIAGNOSTIC_NOT_QUALIFIED_PIT_NOT_PROSPECTIVE_OOS',
      report_id: computeS5ReportId({
        as_of: asOf,
        account_id: accountId,
        content_hash: strategyBlock.content_hash,
        overlay_sha256: strategyBlock.overlay_sha256,
        transition_state_hash: failTransitionStateHash,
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
        managed_assets_cents: null,
        unmanaged_mv_cents: 0,
        account_state_hash: null,
        account_verified: false,
        state_basis: null,
        unreported_trade_risk: null,
        effective_unreported_trade_risk: null,
        reported_events_through: null,
        declaration: {
          policy: 'implicit_no_new_trades_unless_reported',
          risk_basis: null,
          blocks_execution: true,
          implicit_no_new_trades_assumed: false,
          reported_events_through: null,
          note: '尚未建立初始事件覆盖声明',
        },
        projected_cash_after_legs_cents: null,
        projected_defensive_weight_after_legs: null,
      },
      returns_panel: panelSummary,
      allocation: failAlloc,
      substitute_diagnostics: [],
      transition_state_hash: failTransitionStateHash,
      transition_glide: glideState,
      holdings: failHoldings,
      legs: [],
      blocked_buys: [],
      skipped_legs: [],
      premium_gap_tracking: emptyPremiumGapTracking(),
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
  let calendar: ReturnType<typeof settlementCalendarFromDb>;

  try {
    calendar = settlementCalendarFromDb(input.ashareDb);
    const resolvedSnap = resolveAccountSnapshot(input.portfolioDb, accountId);
    replay = replayAccount(input.portfolioDb, accountId, { asOf, calendar });
    wealthCents = replay.cash.wealth_cents ?? resolvedSnap.snapshot.totals.wealth_cents ?? 0;
    accountEval = evaluateAccountStatus(input.portfolioDb, resolvedSnap.snapshot, accountId, asOf, {
      calendar,
      ...(expectedNextTradeDate ? { allowPendingSettlementThrough: expectedNextTradeDate } : {}),
      ...(input.allowEventsThrough ? { allowEventsThrough: input.allowEventsThrough } : {}),
    });
  } catch (err) {
    reasons.push(`account_replay_failed:${err instanceof Error ? err.message : String(err)}`);
    return failClosedReport('NOT_READY');
  }

  const implicitNoNewTrades =
    accountEval.declaration.risk_basis === 'expired' && !accountEval.declaration.blocks_execution;

  for (const w of accountEval.warnings) {
    if (implicitNoNewTrades && w.code === 'account_snapshot_stale') continue;
    warnings.push(`${w.code}: ${w.detail}`);
  }
  const brokerBlockers = accountEval.reasons.map(r => ({ code: r.code, detail: r.detail }));
  let brokerBlocked = !accountEval.ok;
  if (accountEval.declaration.blocks_execution) {
    brokerBlocked = true;
    if (!brokerBlockers.some(b => b.code === 'unreported_trade_risk')) {
      brokerBlockers.push({
        code: 'unreported_trade_risk',
        detail: accountEval.declaration.reason?.detail
          ?? (accountEval.declaration.risk_basis === 'explicit'
            ? '用户显式声明存在未录入交易风险，需先补录核对'
            : '完整性声明缺失或未覆盖决策日且账户可执行依据不成立'),
      });
    }
  }

  const accountStateHash = computeS5AccountStateHash({
    account_id: accountId,
    reported_events_through: accountEval.reported_events_through,
    holdings: replay.positions,
    cash_cents: replay.cash.balance_cents,
    wealth_cents: wealthCents,
  });

  const s5RiskSet = new Set<string>(S5_DOM_HRP_RISK_CODES);
  const unmanagedSet = new Set(
    (input.unmanagedCodes ?? parseEnvCodes(process.env.ASHARE_S5_UNMANAGED_CODES))
      .map(c => c.trim().toUpperCase())
      .filter(Boolean),
  );
  const activeGlide = glideState?.status === 'ACTIVE' ? glideState : null;
  const glideProxyMap: Record<string, string> = activeGlide ? activeGlide.proxy_map : {};

  // Determine whether degraded panel is strictly suspended/halted assets lacking asOf bar
  const suspendedRiskCodes = new Set<string>();
  let panelFatal = panel.status === 'NOT_READY';
  if (panel.status === 'DEGRADED') {
    const allOnlyMissingAsOf = panel.ineligibleAssets.length > 0
      && panel.ineligibleAssets.every(item => item.reasons.length === 1 && item.reasons[0] === 'MISSING_ASOF_BAR');
    if (!allOnlyMissingAsOf || panel.eligibleAssets.length < policy.minEligibleAssets) {
      panelFatal = true;
    } else {
      for (const item of panel.ineligibleAssets) {
        suspendedRiskCodes.add(item.ts_code);
      }
    }
  }

  // Price map: asOf close first; for held suspended assets, fall back to latest prior close < asOf
  const priceMap = new Map<string, { close: number; priceDate: string; frozen: boolean }>();
  for (const code of S5_DOM_HRP_RISK_CODES) {
    const p = panel.latestPrices[code]?.close ?? lookupAsOfClose(input.ashareDb, code, asOf);
    if (p !== null) priceMap.set(code, { close: p, priceDate: asOf, frozen: false });
  }
  for (const code of S5_OVERLAY_EXTRA_CODES) {
    if (!priceMap.has(code)) {
      const p = lookupAsOfClose(input.ashareDb, code, asOf);
      if (p !== null) priceMap.set(code, { close: p, priceDate: asOf, frozen: false });
    }
  }
  if (defensiveMode === 'TREASURY_ETF') {
    const defPrice = lookupAsOfClose(input.ashareDb, policy.defensiveTreasuryEtf, asOf);
    if (defPrice !== null) {
      priceMap.set(policy.defensiveTreasuryEtf, { close: defPrice, priceDate: asOf, frozen: false });
    }
  }
  for (const pos of replay.positions) {
    if (!priceMap.has(pos.ts_code)) {
      const p = lookupAsOfClose(input.ashareDb, pos.ts_code, asOf);
      if (p !== null) {
        priceMap.set(pos.ts_code, { close: p, priceDate: asOf, frozen: false });
      } else {
        const prior = lookupLatestPriorClose(input.ashareDb, pos.ts_code, asOf);
        if (prior !== null) {
          priceMap.set(pos.ts_code, { close: prior.close, priceDate: prior.trade_date, frozen: true });
          warnings.push(`suspended_asset_frozen:${pos.ts_code}:valued_at_${prior.trade_date}`);
        }
      }
    }
  }

  const missingHeldPrices = replay.positions
    .filter(pos => !priceMap.has(pos.ts_code))
    .map(pos => pos.ts_code);
  const missingTreasuryPrice =
    defensiveMode === 'TREASURY_ETF' && !priceMap.has(policy.defensiveTreasuryEtf);

  let securitiesMvCents = 0;
  let unmanagedMvCents = 0;
  const allHoldingsPriced = missingHeldPrices.length === 0;
  const isFinalGlideTranche = activeGlide ? activeGlide.tranche_index >= activeGlide.total_tranches : false;

  const holdingsRaw: S5HoldingValuation[] = replay.positions.map(pos => {
    const pxInfo = priceMap.get(pos.ts_code) ?? null;
    const closeCny = pxInfo?.close ?? null;
    const priceMilli = closeCny !== null ? Math.round(closeCny * 1000) : null;
    const mvCents = priceMilli !== null ? valueCents(pos.quantity, priceMilli) : null;
    if (mvCents !== null) securitiesMvCents += mvCents;

    const isUnmanaged = unmanagedSet.has(pos.ts_code);
    if (isUnmanaged && mvCents !== null) unmanagedMvCents += mvCents;

    const isS5Risk = !isUnmanaged && s5RiskSet.has(pos.ts_code);
    const subCanonical = !isUnmanaged ? (SUBSTITUTE_TO_CANONICAL[pos.ts_code] ?? null) : null;
    const isS5Substitute = subCanonical !== null;
    const isDefTreasury =
      !isUnmanaged && defensiveMode === 'TREASURY_ETF' && pos.ts_code === policy.defensiveTreasuryEtf;
    const proxyCanonical = !isUnmanaged && activeGlide ? (glideProxyMap[pos.ts_code] ?? null) : null;
    const isTransitionProxy = proxyCanonical !== null;
    const isLegacy = !isUnmanaged && !isS5Risk && !isS5Substitute && !isDefTreasury && !isTransitionProxy;

    let isDeferredLegacy = false;
    if (isLegacy && activeGlide) {
      if (!activeGlide.is_tranche_due) {
        isDeferredLegacy = true;
      } else if (!isFinalGlideTranche && activeGlide.deferred_legacy_codes.includes(pos.ts_code)) {
        isDeferredLegacy = true;
      }
    }

    const canonicalForHolding = isS5Risk
      ? pos.ts_code
      : subCanonical ?? proxyCanonical;
    const suspendedFrozen = Boolean(
      pxInfo?.frozen
      || (canonicalForHolding && suspendedRiskCodes.has(canonicalForHolding)),
    );
    if (pxInfo?.frozen === false && canonicalForHolding && suspendedRiskCodes.has(canonicalForHolding)) {
      warnings.push(`suspended_asset_frozen:${pos.ts_code}:canonical_${canonicalForHolding}_halted`);
    }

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
      is_s5_substitute: isS5Substitute,
      canonical_signal_code: canonicalForHolding,
      is_defensive_treasury: isDefTreasury,
      is_legacy: isLegacy,
      is_unmanaged: isUnmanaged,
      is_transition_proxy: isTransitionProxy,
      is_deferred_legacy: isDeferredLegacy,
      suspended_frozen: suspendedFrozen,
      price_as_of_date: pxInfo?.priceDate ?? null,
    };
  });

  const cashCents = replay.cash.balance_cents;
  const totalCashEquivCents = cashCents + wealthCents;
  const totalAssetsCents = allHoldingsPriced ? securitiesMvCents + totalCashEquivCents : null;
  const managedAssetsCents = totalAssetsCents !== null ? totalAssetsCents - unmanagedMvCents : null;
  const buyingPowerCents = replay.cash.buying_power_cents;

  const accountDeclaration: S5AccountDeclaration = {
    policy: 'implicit_no_new_trades_unless_reported',
    risk_basis: accountEval.declaration.risk_basis,
    blocks_execution: accountEval.declaration.blocks_execution,
    implicit_no_new_trades_assumed: implicitNoNewTrades,
    reported_events_through: accountEval.reported_events_through,
    note: implicitNoNewTrades
      ? `默认自 ${accountEval.reported_events_through} 之后无新增交易（不阻断执行，无需每日重复确认；仅发生新成交/资金变动时补录）`
      : accountEval.declaration.risk_basis === 'explicit'
        ? '用户显式声明存在未录入交易风险，需先补录核对'
        : accountEval.reported_events_through
          ? `事件覆盖已确认至 ${accountEval.reported_events_through}`
          : '尚未建立初始事件覆盖声明',
  };

  const accountSummaryBlock: S5DomHrpReport['account'] = {
    total_assets_cents: totalAssetsCents,
    securities_mv_cents: allHoldingsPriced ? securitiesMvCents : null,
    cash_cents: cashCents,
    wealth_cents: wealthCents,
    settled_cash_cents: replay.cash.settled_cents,
    unsettled_cash_cents: replay.cash.unsettled_cents,
    buying_power_cents: buyingPowerCents,
    managed_assets_cents: managedAssetsCents,
    unmanaged_mv_cents: unmanagedMvCents,
    account_state_hash: accountStateHash,
    account_verified: accountEval.account_verified,
    state_basis: accountEval.state_basis,
    unreported_trade_risk: accountEval.unreported_trade_risk,
    effective_unreported_trade_risk: accountEval.declaration.blocks_execution,
    reported_events_through: accountEval.reported_events_through,
    declaration: accountDeclaration,
    projected_cash_after_legs_cents: totalCashEquivCents,
    projected_defensive_weight_after_legs:
      managedAssetsCents && managedAssetsCents > 0 ? totalCashEquivCents / managedAssetsCents : null,
  };

  if (monthCheck === null) {
    reasons.push('trade_calendar_incomplete_for_month_end');
    warnings.push(`month_end_unverified: trade_cal 未完整覆盖 ${asOf} 所在月份`);
  }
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
  if (managedAssetsCents !== null && managedAssetsCents <= 0) {
    reasons.push('non_positive_managed_assets');
  }

  if (
    monthCheck === null
    || panelFatal
    || missingHeldPrices.length > 0
    || missingTreasuryPrice
    || totalAssetsCents === null
    || totalAssetsCents <= 0
    || managedAssetsCents === null
    || managedAssetsCents <= 0
  ) {
    const failStatus: S5ReportStatus =
      monthCheck === null
      || panel.status === 'NOT_READY'
      || panelFatal
      || missingHeldPrices.length > 0
      || missingTreasuryPrice
      || totalAssetsCents === null
      || totalAssetsCents <= 0
      || managedAssetsCents === null
      || managedAssetsCents <= 0
        ? 'NOT_READY'
        : 'DEGRADED';
    return failClosedReport(failStatus, {
      account: accountSummaryBlock,
      holdings: holdingsRaw,
      broker_blocked: brokerBlocked,
      broker_blockers: brokerBlockers,
    });
  }

  // Build currentWeights over managed assets:
  // Map S5 substitutes (and active glide factor proxies in tranches 1..K-1) onto their canonical signal asset!
  const currentWeights: Record<string, number> = {};
  for (const h of holdingsRaw) {
    if (h.is_unmanaged) {
      h.current_weight = null;
      continue;
    }
    const w = h.market_value_cents! / managedAssetsCents;
    h.current_weight = w;
    if (h.is_s5_risk) {
      currentWeights[h.ts_code] = (currentWeights[h.ts_code] ?? 0) + w;
    } else if (h.is_s5_substitute && h.canonical_signal_code) {
      currentWeights[h.canonical_signal_code] = (currentWeights[h.canonical_signal_code] ?? 0) + w;
    } else if (h.is_transition_proxy && h.canonical_signal_code && !isFinalGlideTranche) {
      currentWeights[h.canonical_signal_code] = (currentWeights[h.canonical_signal_code] ?? 0) + w;
    } else {
      currentWeights[h.ts_code] = (currentWeights[h.ts_code] ?? 0) + w;
    }
  }
  if (defensiveMode === 'CASH_EQUIVALENT') {
    currentWeights[defensiveKey] = totalCashEquivCents / managedAssetsCents;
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

  // B2 Partial Freeze scaling when any suspended S5 asset is frozen at prior close
  let frozenWeightSum = 0;
  const frozenTargetByCode: Record<string, number> = {};
  for (const code of suspendedRiskCodes) {
    const cw = currentWeights[code] ?? 0;
    if (cw > 0) {
      frozenTargetByCode[code] = cw;
      frozenWeightSum += cw;
    }
  }
  const activeScale = Math.max(0, 1 - frozenWeightSum);
  const finalTargetWeights: Record<string, number> = {};
  for (const asset of panel.eligibleAssets) {
    finalTargetWeights[asset] = (hrp.targetWeights[asset] ?? 0) * activeScale;
  }
  finalTargetWeights[defensiveKey] = (hrp.targetWeights[defensiveKey] ?? 0) * activeScale;
  for (const [code, fw] of Object.entries(frozenTargetByCode)) {
    finalTargetWeights[code] = fw;
  }

  const allAllocKeys = new Set([...Object.keys(currentWeights), ...Object.keys(finalTargetWeights)]);
  let l1Distance = 0;
  for (const k of allAllocKeys) {
    l1Distance += Math.abs((finalTargetWeights[k] ?? 0) - (currentWeights[k] ?? 0));
  }
  const deadband = policy.rebalanceL1DeadbandBps / 10000;
  const rebalanceTriggered = l1Distance >= deadband - 1e-12;
  const defensiveOverflowWeight = finalTargetWeights[defensiveKey] ?? 0;

  // Apply transition glide w_k[i] if active glide tranche is due.
  // Both base weights w_base and full HRP target w*_anchor are anchored to the tranche's
  // anchor_date (last open trading day <= scheduled_date) so recorded tranche fills and
  // daily rolling HRP drift do not emit spurious orders before `portfolio-s5-glide advance`.
  let trancheTargetWeights: Record<string, number> | undefined;
  let glideBaseWeights: Record<string, number> | undefined;
  let glideAnchorTargetWeights: Record<string, number> | undefined;
  if (activeGlide && activeGlide.is_tranche_due) {
    const k = activeGlide.tranche_index;
    const K = activeGlide.total_tranches;
    const step = 1 / (K - k + 1);
    let baseWeights: Record<string, number> = currentWeights;
    let anchorTargetWeights: Record<string, number> = finalTargetWeights;
    if (glideAnchorDate && glideAnchorDate < asOf) {
      const anchored = computeGlideAnchorBaseWeights({
        portfolioDb: input.portfolioDb,
        ashareDb: input.ashareDb,
        accountId,
        anchorDate: glideAnchorDate,
        calendar,
        fallbackWealthCents: wealthCents,
        unmanagedSet,
        proxyMap: glideProxyMap,
        isFinalGlideTranche,
        defensiveMode,
        defensiveKey,
      });
      if ('weights' in anchored) {
        baseWeights = anchored.weights;
      } else {
        warnings.push(`glide_anchor_unavailable:${glideAnchorDate}:${anchored.error}: 已回退为当日持仓权重作为分批基准`);
      }

      const anchorPanel = loadCausalEtfAdjustedReturns(input.ashareDb, {
        codes: S5_DOM_HRP_RISK_CODES,
        asOf: glideAnchorDate,
        lookbackTradeDays: policy.lookbackTradeDays,
        minEligibleAssets: policy.minEligibleAssets,
      });
      const anchorSuspendedCodes = new Set<string>();
      let anchorPanelUsable = anchorPanel.status === 'OK';
      if (anchorPanel.status === 'DEGRADED') {
        const allOnlyMissingAnchor = anchorPanel.ineligibleAssets.length > 0
          && anchorPanel.ineligibleAssets.every(item => item.reasons.length === 1 && item.reasons[0] === 'MISSING_ASOF_BAR');
        if (allOnlyMissingAnchor && anchorPanel.eligibleAssets.length >= policy.minEligibleAssets) {
          anchorPanelUsable = true;
          for (const item of anchorPanel.ineligibleAssets) anchorSuspendedCodes.add(item.ts_code);
        }
      }
      if (anchorPanelUsable && anchorPanel.eligibleAssets.length >= policy.minEligibleAssets) {
        const anchorHrp = computeHrpCap35Allocation({
          assets: anchorPanel.eligibleAssets,
          returnsMatrix: anchorPanel.returnsMatrix,
          maxAssetWeight: policy.maxSingleAssetWeightBps / 10000,
          defensiveKey,
          currentWeights: baseWeights,
          deadband: policy.rebalanceL1DeadbandBps / 10000,
        });
        let anchorFrozenSum = 0;
        const anchorFrozenByCode: Record<string, number> = {};
        for (const code of anchorSuspendedCodes) {
          const bw = baseWeights[code] ?? 0;
          if (bw > 0) {
            anchorFrozenByCode[code] = bw;
            anchorFrozenSum += bw;
          }
        }
        const anchorActiveScale = Math.max(0, 1 - anchorFrozenSum);
        const computedAnchorTargets: Record<string, number> = {};
        for (const asset of anchorPanel.eligibleAssets) {
          computedAnchorTargets[asset] = (anchorHrp.targetWeights[asset] ?? 0) * anchorActiveScale;
        }
        computedAnchorTargets[defensiveKey] = (anchorHrp.targetWeights[defensiveKey] ?? 0) * anchorActiveScale;
        for (const [code, fw] of Object.entries(anchorFrozenByCode)) {
          computedAnchorTargets[code] = fw;
        }
        anchorTargetWeights = computedAnchorTargets;
      } else {
        warnings.push(`glide_anchor_target_unavailable:${glideAnchorDate}: 已回退为当日 HRP 目标权重`);
      }
    }
    glideBaseWeights = {};
    glideAnchorTargetWeights = { ...anchorTargetWeights };
    trancheTargetWeights = {};
    let riskSum = 0;
    for (const code of S5_DOM_HRP_RISK_CODES) {
      const wStar = anchorTargetWeights[code] ?? 0;
      const wCur = currentWeights[code] ?? 0;
      const wBase = baseWeights[code] ?? 0;
      glideBaseWeights[code] = wBase;
      const wk = suspendedRiskCodes.has(code) ? wCur : wBase + (wStar - wBase) * step;
      trancheTargetWeights[code] = wk;
      riskSum += wk;
    }
    const deferredLegacyWeightSum = holdingsRaw
      .filter(h => !h.is_unmanaged && h.is_deferred_legacy)
      .reduce((sum, h) => sum + (h.current_weight ?? 0), 0);
    const remainingBudgetForDefensive = Math.max(0, 1 - riskSum - deferredLegacyWeightSum);
    glideBaseWeights[defensiveKey] = baseWeights[defensiveKey] ?? 0;
    if (defensiveMode === 'TREASURY_ETF') {
      const wDefStar = anchorTargetWeights[defensiveKey] ?? 0;
      const wDefBase = baseWeights[defensiveKey] ?? 0;
      trancheTargetWeights[defensiveKey] = Math.max(
        0,
        Math.min(wDefBase + (wDefStar - wDefBase) * step, remainingBudgetForDefensive),
      );
    } else {
      trancheTargetWeights[defensiveKey] = remainingBudgetForDefensive;
    }
  }

  const effectiveTargetWeights = trancheTargetWeights ?? finalTargetWeights;

  for (const h of holdingsRaw) {
    if (h.is_unmanaged) {
      h.target_weight = 0;
    } else if (h.is_transition_proxy && !isFinalGlideTranche) {
      h.target_weight = h.current_weight ?? 0;
    } else if (h.is_transition_proxy && isFinalGlideTranche) {
      h.target_weight = 0;
    } else if (h.is_deferred_legacy) {
      h.target_weight = h.current_weight ?? 0;
    } else if (h.is_s5_substitute && h.canonical_signal_code) {
      h.target_weight = effectiveTargetWeights[h.canonical_signal_code] ?? 0;
    } else {
      h.target_weight = effectiveTargetWeights[h.ts_code] ?? 0;
    }
  }

  // Legacy exits due now: pure legacy not deferred, PLUS transition proxies if final tranche K is due
  const activeLegacyExits = holdingsRaw.filter(
    h =>
      h.quantity > 0
      && !h.is_unmanaged
      && ((h.is_legacy && !h.is_deferred_legacy) || (h.is_transition_proxy && isFinalGlideTranche && Boolean(activeGlide?.is_tranche_due))),
  );
  const hasAnyLegacyHoldings = holdingsRaw.some(
    h => !h.is_unmanaged && (h.is_legacy || h.is_transition_proxy) && h.quantity > 0,
  );
  const s5RiskHeldMvCents = holdingsRaw
    .filter(h => (h.is_s5_risk || h.is_s5_substitute || (h.is_transition_proxy && !isFinalGlideTranche)) && !h.is_unmanaged)
    .reduce((sum, h) => sum + (h.market_value_cents ?? 0), 0);

  const hasActiveLegacyExits = activeLegacyExits.length > 0;
  const needsInitialEntry = s5RiskHeldMvCents === 0;
  const isMonthEnd = monthCheck.last === true;

  let rebalanceDecision: S5DomHrpReport['cadence']['rebalance_decision'];
  if (activeGlide) {
    rebalanceDecision = activeGlide.is_tranche_due ? 'REBALANCE' : 'HOLD_OFF_CADENCE';
  } else if (!isMonthEnd && !needsInitialEntry) {
    rebalanceDecision = s5RiskHeldMvCents > 0 && hasActiveLegacyExits ? 'EXIT_LEGACY_ONLY' : 'HOLD_OFF_CADENCE';
  } else if (!rebalanceTriggered && !hasActiveLegacyExits && !needsInitialEntry) {
    rebalanceDecision = 'HOLD_DEADBAND';
  } else {
    rebalanceDecision = 'REBALANCE';
  }

  // Evaluate P0-1 same-index substitutes diagnostics (always populated for observability)
  const substituteDiagnostics: S5SubstituteDiagnostic[] = [];
  const selectedBuyCodeByCanonical = new Map<string, string>();
  const buyHysteresisCache = new Map<string, ReturnType<typeof evaluateEtfBuyNavAndHysteresis>>();

  const checkNavAndHysteresis = (code: string, closeCny: number) => {
    const cached = buyHysteresisCache.get(code);
    if (cached) return cached;
    const res = evaluateEtfBuyNavAndHysteresis(
      input.ashareDb,
      code,
      closeCny,
      asOf,
      policy.etfPremiumGuardBps,
      policy.etfNavMaxLagTradeDays,
      policy.etfPremiumHysteresisUnlockBps,
      policy.etfPremiumHysteresisConsecutiveCloses,
    );
    buyHysteresisCache.set(code, res);
    return res;
  };

  for (const [canonicalCode, subCode] of Object.entries(S5_EXECUTION_SUBSTITUTES)) {
    const feeRules = resolveFeeRules({
      db: input.portfolioDb,
      accountId,
      code: subCode,
      kind: 'ETF',
      asOf,
    });
    const superEtfWhitelist = feeRules.fee_model?.classification === 'SUPER_ETF';
    const turnover = compute20dTurnoverStats(input.ashareDb, subCode, asOf);
    const avgTurnoverOk =
      turnover.avg_20d_amount_cny !== null
      && turnover.avg_20d_amount_cny >= S5_EXECUTION_OVERLAY_THRESHOLDS.min_20d_avg_amount_cny;
    const minDayTurnoverOk =
      turnover.min_20d_single_day_amount_cny !== null
      && turnover.min_20d_single_day_amount_cny >= S5_EXECUTION_OVERLAY_THRESHOLDS.min_20d_single_day_amount_cny;
    const turnoverOk = avgTurnoverOk && minDayTurnoverOk;

    const subPriceInfo = priceMap.get(subCode);
    let navGuardOk = false;
    let hysteresisOk = false;
    if (subPriceInfo && !subPriceInfo.frozen) {
      const check = checkNavAndHysteresis(subCode, subPriceInfo.close);
      navGuardOk = !check.navCheck.buy_blocked;
      hysteresisOk = !check.hysteresisLocked && navGuardOk;
    }

    const te = computeCausalPairTrackingError(input.ashareDb, canonicalCode, subCode, asOf);
    const teOk = te.te_basis === 'unit_nav'
      ? (
        te.overlap_days >= S5_EXECUTION_OVERLAY_THRESHOLDS.min_overlap_days
        && te.nav_te_annualized_pct !== null
        && te.nav_te_annualized_pct <= S5_EXECUTION_OVERLAY_THRESHOLDS.max_nav_tracking_error_annualized_pct
      )
      : (
        te.fallback_5d_periods >= S5_EXECUTION_OVERLAY_THRESHOLDS.min_fallback_5d_periods
        && te.fallback_5d_close_te_pct !== null
        && te.fallback_5d_close_te_pct <= S5_EXECUTION_OVERLAY_THRESHOLDS.max_fallback_5d_close_te_pct
      );
    const closeNavDevOk = te.te_basis === 'unit_nav'
      ? (
        te.close_nav_dev_samples >= 20
        && te.mean_abs_close_nav_dev_bps !== null
        && te.mean_abs_close_nav_dev_bps <= S5_EXECUTION_OVERLAY_THRESHOLDS.max_mean_abs_close_nav_dev_bps
      )
      : (
        te.close_nav_dev_samples < 5
        || (
          te.mean_abs_close_nav_dev_bps !== null
          && te.mean_abs_close_nav_dev_bps <= S5_EXECUTION_OVERLAY_THRESHOLDS.max_mean_abs_close_nav_dev_bps
        )
      );

    const rejectionReasons: string[] = [];
    if (!superEtfWhitelist) rejectionReasons.push('not_super_etf_whitelist');
    if (turnover.avg_20d_amount_cny === null || turnover.min_20d_single_day_amount_cny === null) {
      rejectionReasons.push('turnover_20d_missing');
    } else {
      if (!avgTurnoverOk) rejectionReasons.push('turnover_20d_avg_below_5m');
      if (!minDayTurnoverOk) rejectionReasons.push('turnover_20d_min_day_below_2m');
    }
    if (!navGuardOk) rejectionReasons.push('nav_or_premium_guard_blocked');
    else if (!hysteresisOk) rejectionReasons.push('premium_hysteresis_locked');
    if (!teOk) rejectionReasons.push('tracking_error_or_overlap_failed');
    if (!closeNavDevOk) rejectionReasons.push('mean_abs_close_nav_dev_above_25bps');

    const eligible = superEtfWhitelist && turnoverOk && navGuardOk && hysteresisOk && teOk && closeNavDevOk;
    const selectedBuyCode = eligible ? subCode : canonicalCode;
    selectedBuyCodeByCanonical.set(canonicalCode, selectedBuyCode);

    substituteDiagnostics.push({
      canonical_code: canonicalCode,
      substitute_code: subCode,
      eligible_for_buy: eligible,
      selected_buy_code: selectedBuyCode,
      checks: {
        super_etf_whitelist: superEtfWhitelist,
        avg_20d_turnover_cny: turnover.avg_20d_amount_cny,
        avg_20d_amount_cny: turnover.avg_20d_amount_cny,
        min_20d_single_day_amount_cny: turnover.min_20d_single_day_amount_cny,
        turnover_ok: turnoverOk,
        nav_guard_ok: navGuardOk,
        hysteresis_ok: hysteresisOk,
        te_basis: te.te_basis,
        tracking_error_annualized: te.tracking_error_annualized,
        tracking_error_annualized_pct: te.tracking_error_annualized_pct,
        nav_te_annualized_pct: te.nav_te_annualized_pct,
        fallback_5d_close_te_pct: te.fallback_5d_close_te_pct,
        tracking_error_overlap_days: te.overlap_days,
        fallback_5d_periods: te.fallback_5d_periods,
        mean_abs_close_nav_dev_bps: te.mean_abs_close_nav_dev_bps,
        close_nav_dev_ok: closeNavDevOk,
        ipo_days_excluded: te.ipo_days_excluded,
        tracking_error_ok: teOk,
      },
      rejection_reasons: rejectionReasons,
    });
  }

  const legs: S5OrderLeg[] = [];
  const blockedBuys: S5BlockedBuy[] = [];
  const skippedLegs: S5SkippedLeg[] = [];
  const minLegCents = policy.minLegNotionalCny * 100;

  let projectedSellNetCents = 0;
  let remainingImmediateCash = buyingPowerCents;
  let remainingRedemptionCash = buyingPowerCents + wealthCents;

  if (rebalanceDecision === 'REBALANCE' || rebalanceDecision === 'EXIT_LEGACY_ONLY') {
    const heldByCode = new Map(holdingsRaw.map(h => [h.ts_code, h]));

    // 1) EXIT_LEGACY: exit due non-S5 legacy holdings (and final-tranche proxies) using FULL sellable_quantity incl. odd lots
    for (const pos of activeLegacyExits) {
      if (pos.suspended_frozen) {
        skippedLegs.push({
          ts_code: pos.ts_code,
          intended_action: 'EXIT_LEGACY',
          reason: 'SKIPPED_SUSPENDED',
          intended_notional_cents: pos.market_value_cents ?? 0,
        });
        continue;
      }
      if (pos.t1_locked_quantity > 0) {
        warnings.push(`t1_locked_legacy:${pos.ts_code} 有 ${pos.t1_locked_quantity} 份受 T+1 锁仓限制`);
      }
      const shares = pos.sellable_quantity;
      if (shares <= 0) {
        skippedLegs.push({
          ts_code: pos.ts_code,
          intended_action: 'EXIT_LEGACY',
          reason: 'SKIPPED_T1_LOCKED',
          intended_notional_cents: pos.market_value_cents ?? 0,
        });
        continue;
      }
      const lots = Math.ceil(shares / 100);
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
      const netProceeds = Math.max(0, grossCents - executionCostCents(fees));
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
        execution_window: '09:15-09:25_OPEN_OR_CONTINUOUS',
        buy_chase_guard_bps: null,
        max_buy_price_cny: null,
        nav_check: null,
        note: pos.is_transition_proxy
          ? '过渡期终批清退因子代理持仓并对齐目标底仓'
          : '清退非 S5 存量持仓以回收至国内 HRP 组合',
      });
    }

    if (rebalanceDecision === 'REBALANCE') {
      const activeManagedCanonical = [
        ...panel.eligibleAssets.filter(c => !suspendedRiskCodes.has(c)),
        ...(defensiveMode === 'TREASURY_ETF' ? [policy.defensiveTreasuryEtf] : []),
      ];

      // 2) REBALANCE_TRIM: trim S5 canonical + substitute holdings above target
      //    (during non-final glide tranches, sell matching transition proxies FIRST,
      //     then non-whitelist canonical, then whitelist substitute)
      for (const canonicalCode of activeManagedCanonical) {
        const subCode = S5_EXECUTION_SUBSTITUTES[canonicalCode as keyof typeof S5_EXECUTION_SUBSTITUTES];
        const canPos = heldByCode.get(canonicalCode);
        const subPos = subCode ? heldByCode.get(subCode) : undefined;
        const proxyHoldings = !isFinalGlideTranche
          ? holdingsRaw.filter(h => h.is_transition_proxy && h.canonical_signal_code === canonicalCode)
          : [];

        const canMv = canPos?.market_value_cents ?? 0;
        const subMv = subPos?.market_value_cents ?? 0;
        const proxyMv = proxyHoldings.reduce((s, h) => s + (h.market_value_cents ?? 0), 0);
        const combinedMv = canMv + subMv + proxyMv;
        if (combinedMv <= 0) continue;

        const targetWeight = effectiveTargetWeights[canonicalCode] ?? 0;
        const targetCents = Math.round(targetWeight * managedAssetsCents);
        if (targetCents >= combinedMv) continue;

        let remainingExcessCents = combinedMv - targetCents;
        // Sell transition proxies first (non-final glide tranches), then non-whitelist canonical, then whitelist substitute
        const trimOrder = [...proxyHoldings, canPos, subPos].filter(
          (p): p is S5HoldingValuation => Boolean(p && p.quantity > 0),
        );

        for (const pos of trimOrder) {
          if (remainingExcessCents <= 0) break;
          const posMvCents = pos.market_value_cents ?? 0;
          if (pos.suspended_frozen) {
            skippedLegs.push({
              ts_code: pos.ts_code,
              intended_action: 'REBALANCE_TRIM',
              reason: 'SKIPPED_SUSPENDED',
              intended_notional_cents: Math.min(remainingExcessCents, posMvCents),
            });
            continue;
          }
          if (pos.is_transition_proxy) {
            const proxyExcessCents = Math.min(posMvCents, remainingExcessCents);
            pos.target_weight = Math.max(0, posMvCents - proxyExcessCents) / managedAssetsCents;
          }

          const closeCny = pos.close_cny!;
          const priceMilli = pos.price_milli!;
          const lotCostCents = 10 * priceMilli;
          const isFullProxyLiquidation = pos.is_transition_proxy && remainingExcessCents >= posMvCents;

          if (targetWeight === 0 || isFullProxyLiquidation) {
            // Full liquidation of target=0 slot or fully-consumed transition proxy uses full sellable_quantity incl. odd lots
            if (pos.sellable_quantity <= 0) {
              warnings.push(`t1_locked_trim:${pos.ts_code} 需减持但可用份额受 T+1 锁仓限制`);
              skippedLegs.push({
                ts_code: pos.ts_code,
                intended_action: 'REBALANCE_TRIM',
                reason: 'SKIPPED_T1_LOCKED',
                intended_notional_cents: Math.min(remainingExcessCents, posMvCents),
              });
              continue;
            }
            const shares = pos.sellable_quantity;
            const lots = Math.ceil(shares / 100);
            const grossCents = valueCents(shares, priceMilli);
            const feeRules = resolveFeeRules({ db: input.portfolioDb, accountId, code: pos.ts_code, kind: 'ETF', asOf });
            const fees = calculateFees(grossCents, 'sell', feeRules);
            const netProceeds = Math.max(0, grossCents - executionCostCents(fees));
            projectedSellNetCents += netProceeds;
            remainingExcessCents = Math.max(0, remainingExcessCents - grossCents);
            legs.push({
              action: 'REBALANCE_TRIM',
              side: 'SELL',
              ts_code: pos.ts_code,
              ...(pos.is_s5_substitute || pos.is_transition_proxy ? { canonical_signal_code: canonicalCode } : {}),
              shares,
              lots,
              ref_price_cny: closeCny,
              ref_price_milli: priceMilli,
              gross_cents: grossCents,
              fees,
              net_cash_delta_cents: netProceeds,
              funding_status: 'SELL_PROCEEDS',
              execution_window: '09:15-09:25_OPEN_OR_CONTINUOUS',
              buy_chase_guard_bps: null,
              max_buy_price_cny: null,
              nav_check: null,
              note: pos.is_transition_proxy
                ? '非末批净减仓优先减持过渡期代理（全额清退含零股），再动规范主品'
                : '目标权重为 0，全额清退（含零股）',
            });
            continue;
          }

          const desiredLots = Math.floor(remainingExcessCents / lotCostCents);
          const sellableLots = Math.floor(pos.sellable_quantity / 100);
          const lots = Math.min(desiredLots, sellableLots);
          if (desiredLots > 0 && valueCents(desiredLots * 100, priceMilli) < minLegCents) {
            // Below the minimum leg notional regardless of T+1 lock: not an executable trim.
            skippedLegs.push({
              ts_code: pos.ts_code,
              intended_action: 'REBALANCE_TRIM',
              reason: 'SKIPPED_BELOW_MIN_LEG_NOTIONAL',
              intended_notional_cents: valueCents(desiredLots * 100, priceMilli),
            });
            continue;
          }
          if (desiredLots > 0 && sellableLots === 0) {
            warnings.push(`t1_locked_trim:${pos.ts_code} 需减持但可用份额受 T+1 锁仓限制`);
            skippedLegs.push({
              ts_code: pos.ts_code,
              intended_action: 'REBALANCE_TRIM',
              reason: 'SKIPPED_T1_LOCKED',
              intended_notional_cents: Math.min(remainingExcessCents, posMvCents),
            });
            continue;
          }
          if (lots <= 0) continue;
          const shares = lots * 100;
          const grossCents = valueCents(shares, priceMilli);
          if (grossCents < minLegCents) {
            skippedLegs.push({
              ts_code: pos.ts_code,
              intended_action: 'REBALANCE_TRIM',
              reason: 'SKIPPED_BELOW_MIN_LEG_NOTIONAL',
              intended_notional_cents: grossCents,
            });
            continue;
          }
          const feeRules = resolveFeeRules({ db: input.portfolioDb, accountId, code: pos.ts_code, kind: 'ETF', asOf });
          const fees = calculateFees(grossCents, 'sell', feeRules);
          const netProceeds = Math.max(0, grossCents - executionCostCents(fees));
          projectedSellNetCents += netProceeds;
          remainingExcessCents = Math.max(0, remainingExcessCents - grossCents);
          legs.push({
            action: 'REBALANCE_TRIM',
            side: 'SELL',
            ts_code: pos.ts_code,
            ...(pos.is_s5_substitute || pos.is_transition_proxy ? { canonical_signal_code: canonicalCode } : {}),
            shares,
            lots,
            ref_price_cny: closeCny,
            ref_price_milli: priceMilli,
            gross_cents: grossCents,
            fees,
            net_cash_delta_cents: netProceeds,
            funding_status: 'SELL_PROCEEDS',
            execution_window: '09:15-09:25_OPEN_OR_CONTINUOUS',
            buy_chase_guard_bps: null,
            max_buy_price_cny: null,
            nav_check: null,
            note: pos.is_transition_proxy
              ? '非末批净减仓优先减持过渡期代理，再动规范主品'
              : `减仓至目标权重 ${(targetWeight * 100).toFixed(2)}%`,
          });
        }
      }

      // Enforce leg cap on SELL legs if active glide (rarely > 10)
      if (activeGlide && legs.length > MAX_GLIDE_LEGS_PER_TRANCHE) {
        const overflowSells = legs.splice(MAX_GLIDE_LEGS_PER_TRANCHE);
        for (const o of overflowSells) {
          projectedSellNetCents -= o.net_cash_delta_cents;
          skippedLegs.push({
            ts_code: o.ts_code,
            intended_action: o.action,
            reason: 'SKIPPED_TRANCHE_LEG_CAP',
            intended_notional_cents: o.gross_cents,
          });
        }
      }

      // 3) REBALANCE_ADD: add S5 canonical (or eligible substitute) below target
      let remainingTotalCash = buyingPowerCents + wealthCents + projectedSellNetCents;
      let remainingTotalLimitCash = buyingPowerCents + wealthCents + projectedSellNetCents;

      const addCandidates = activeManagedCanonical
        .map(canonicalCode => {
          const subCode = S5_EXECUTION_SUBSTITUTES[canonicalCode as keyof typeof S5_EXECUTION_SUBSTITUTES];
          const canMv = heldByCode.get(canonicalCode)?.market_value_cents ?? 0;
          const subMv = subCode ? (heldByCode.get(subCode)?.market_value_cents ?? 0) : 0;
          const proxyMv = !isFinalGlideTranche
            ? holdingsRaw
              .filter(h => h.is_transition_proxy && h.canonical_signal_code === canonicalCode)
              .reduce((s, h) => s + (h.market_value_cents ?? 0), 0)
            : 0;
          const currentCombinedCents = canMv + subMv + proxyMv;
          const targetWeight = effectiveTargetWeights[canonicalCode] ?? 0;
          const targetCents = Math.round(targetWeight * managedAssetsCents);
          const buyCode = selectedBuyCodeByCanonical.get(canonicalCode) ?? canonicalCode;
          return {
            canonicalCode,
            buyCode,
            targetWeight,
            neededCents: targetCents - currentCombinedCents,
          };
        })
        .filter(item => item.neededCents > 0)
        .sort((a, b) => b.neededCents - a.neededCents || a.canonicalCode.localeCompare(b.canonicalCode));

      for (const item of addCandidates) {
        if (activeGlide && legs.length >= MAX_GLIDE_LEGS_PER_TRANCHE) {
          skippedLegs.push({
            ts_code: item.buyCode,
            intended_action: 'REBALANCE_ADD',
            reason: 'SKIPPED_TRANCHE_LEG_CAP',
            intended_notional_cents: item.neededCents,
          });
          continue;
        }

        const pxInfo = priceMap.get(item.buyCode);
        if (!pxInfo || pxInfo.frozen) {
          skippedLegs.push({
            ts_code: item.buyCode,
            intended_action: 'REBALANCE_ADD',
            reason: 'SKIPPED_SUSPENDED',
            intended_notional_cents: item.neededCents,
          });
          continue;
        }
        const closeCny = pxInfo.close;
        const priceMilli = Math.round(closeCny * 1000);
        const lotCostCents = 10 * priceMilli;

        // Enforce policy-wired NAV premium + staleness + 2-close hysteresis guard
        const navEval = checkNavAndHysteresis(item.buyCode, closeCny);
        if (navEval.blocked && navEval.reason) {
          blockedBuys.push({
            ts_code: item.buyCode,
            reason: navEval.reason,
            nav_check: navEval.navCheck,
          });
          warnings.push(`buy_blocked:${item.buyCode}:${navEval.reason}`);
          continue;
        }

        const desiredLots = Math.floor(item.neededCents / lotCostCents);
        if (desiredLots <= 0 || desiredLots * lotCostCents < minLegCents) {
          skippedLegs.push({
            ts_code: item.buyCode,
            intended_action: 'REBALANCE_ADD',
            reason: 'SKIPPED_BELOW_MIN_LEG_NOTIONAL',
            intended_notional_cents: Math.max(0, desiredLots * lotCostCents),
          });
          continue;
        }

        const feeRules = resolveFeeRules({
          db: input.portfolioDb,
          accountId,
          code: item.buyCode,
          kind: 'ETF',
          asOf,
        });

        let lots = desiredLots;
        let grossCents = lots * lotCostCents;
        let fees = calculateFees(grossCents, 'buy', feeRules);
        let totalRequired = grossCents + executionCostCents(fees);
        let requiredCashAtLimitCents =
          Math.ceil(grossCents * (1 + policy.buyChaseGuardBps / 10000)) + actualFeeCents(fees);
        let fundingRequiredCents = Math.max(totalRequired, requiredCashAtLimitCents);
        while (lots > 0 && (totalRequired > remainingTotalCash || fundingRequiredCents > remainingTotalLimitCash)) {
          lots -= 1;
          grossCents = lots * lotCostCents;
          fees = calculateFees(grossCents, 'buy', feeRules);
          totalRequired = grossCents + executionCostCents(fees);
          requiredCashAtLimitCents =
            Math.ceil(grossCents * (1 + policy.buyChaseGuardBps / 10000)) + actualFeeCents(fees);
          fundingRequiredCents = Math.max(totalRequired, requiredCashAtLimitCents);
        }

        if (lots <= 0) {
          skippedLegs.push({
            ts_code: item.buyCode,
            intended_action: 'REBALANCE_ADD',
            reason: 'SKIPPED_INSUFFICIENT_CASH',
            intended_notional_cents: desiredLots * lotCostCents,
          });
          continue;
        }
        if (grossCents < minLegCents) {
          skippedLegs.push({
            ts_code: item.buyCode,
            intended_action: 'REBALANCE_ADD',
            reason: 'SKIPPED_BELOW_MIN_LEG_NOTIONAL',
            intended_notional_cents: grossCents,
          });
          continue;
        }

        let fundingStatus: S5FundingStatus;
        let executionWindow: S5ExecutionWindow;
        if (fundingRequiredCents <= remainingImmediateCash) {
          fundingStatus = 'CASH_READY';
          executionWindow = '09:30+_LIMIT_AT_OR_BELOW_MAX_BUY';
        } else if (fundingRequiredCents <= remainingRedemptionCash) {
          fundingStatus = 'FUNDING_DEPENDENT_ON_REDEMPTION';
          executionWindow = 'AFTER_WEALTH_REDEMPTION_LIMIT';
        } else {
          fundingStatus = 'FUNDING_DEPENDENT_ON_SELLS';
          executionWindow = 'AFTER_SELL_PROCEEDS_CONFIRMED_LIMIT';
        }
        remainingImmediateCash = Math.max(0, remainingImmediateCash - fundingRequiredCents);
        remainingRedemptionCash = Math.max(0, remainingRedemptionCash - fundingRequiredCents);
        remainingTotalLimitCash -= fundingRequiredCents;
        remainingTotalCash -= totalRequired;

        const isSub = item.buyCode !== item.canonicalCode;
        legs.push({
          action: 'REBALANCE_ADD',
          side: 'BUY',
          ts_code: item.buyCode,
          ...(isSub ? { canonical_signal_code: item.canonicalCode } : {}),
          shares: lots * 100,
          lots,
          ref_price_cny: closeCny,
          ref_price_milli: priceMilli,
          gross_cents: grossCents,
          fees,
          net_cash_delta_cents: -totalRequired,
          funding_status: fundingStatus,
          execution_window: executionWindow,
          buy_chase_guard_bps: policy.buyChaseGuardBps,
          max_buy_price_cny: round4(closeCny * (1 + policy.buyChaseGuardBps / 10000)),
          nav_check: navEval.navCheck,
          note: isSub
            ? `增持至目标权重 ${(item.targetWeight * 100).toFixed(2)}%（免五同指数执行替代 ${item.canonicalCode}）`
            : `增持至目标权重 ${(item.targetWeight * 100).toFixed(2)}%`,
        });
      }
    }
  }

  const netLegsCashDeltaCents = legs.reduce((sum, leg) => sum + leg.net_cash_delta_cents, 0);
  const projectedCashAfterLegs = totalCashEquivCents + netLegsCashDeltaCents;
  accountSummaryBlock.projected_cash_after_legs_cents = projectedCashAfterLegs;
  if (defensiveMode === 'CASH_EQUIVALENT') {
    accountSummaryBlock.projected_defensive_weight_after_legs = projectedCashAfterLegs / managedAssetsCents;
  } else {
    const treasuryPos = holdingsRaw.find(h => h.ts_code === policy.defensiveTreasuryEtf);
    const treasuryDelta = legs
      .filter(l => l.ts_code === policy.defensiveTreasuryEtf)
      .reduce((sum, l) => sum + (l.side === 'BUY' ? l.gross_cents : -l.gross_cents), 0);
    accountSummaryBlock.projected_defensive_weight_after_legs =
      ((treasuryPos?.market_value_cents ?? 0) + treasuryDelta) / managedAssetsCents;
  }

  const hasSuspendedFrozen = panel.status === 'DEGRADED' || holdingsRaw.some(h => h.suspended_frozen);
  const status: S5ReportStatus = hasSuspendedFrozen ? 'DEGRADED' : 'OK';
  const canPresentAsExecutable =
    status === 'OK' && policy.admissionStatus === 'APPROVED_LIVE' && !brokerBlocked;
  const summary = computeS5Summary(holdingsRaw, legs, securitiesMvCents);
  const transitionStateHash = computeS5TransitionStateHash(glideState, glideAnchorDate);
  const reportId = computeS5ReportId({
    as_of: asOf,
    account_id: accountId,
    content_hash: strategyBlock.content_hash,
    overlay_sha256: strategyBlock.overlay_sha256,
    transition_state_hash: transitionStateHash,
    rebalance_decision: rebalanceDecision,
    target_weights: effectiveTargetWeights,
    legs,
  });

  let glideTrancheStatus: S5GlideTrancheStatus | undefined;
  if (activeGlide) {
    if (!activeGlide.is_tranche_due) {
      glideTrancheStatus = 'WAITING';
    } else {
      const trancheExitCodes = new Set(activeGlide.legacy_exits_this_tranche);
      const legacyExitsDone = !holdingsRaw.some(
        h => h.quantity > 0
          && !h.is_unmanaged
          && (trancheExitCodes.has(h.ts_code) || (h.is_transition_proxy && isFinalGlideTranche)),
      );
      const allRemainingNonActionable = blockedBuys.every(b => NON_ACTIONABLE_BLOCKED_BUY_REASONS.has(b.reason))
        && skippedLegs.every(s => NON_ACTIONABLE_SKIPPED_LEG_REASONS.has(s.reason));
      glideTrancheStatus = legs.length === 0 && legacyExitsDone && allRemainingNonActionable
        ? 'TRANCHE_EXECUTED_PENDING_ADVANCE'
        : 'TRANCHE_DUE';
    }
    if (glideTrancheStatus === 'TRANCHE_EXECUTED_PENDING_ADVANCE') {
      warnings.push(
        `glide_tranche_executed_pending_advance: 第 ${activeGlide.tranche_index}/${activeGlide.total_tranches} 批已执行完毕（无待执行订单），请人工运行 portfolio-s5-glide advance 推进下一批`,
      );
    }
    if (activeGlide.is_tranche_overdue && activeGlide.next_tranche_date) {
      warnings.push(
        `GLIDE_TRANCHE_OVERDUE: 当前仍停留在第 ${activeGlide.tranche_index}/${activeGlide.total_tranches} 批，第 ${activeGlide.tranche_index + 1} 批计划日 ${activeGlide.next_tranche_date} 已到期，请确认执行后推进批次`,
      );
    }
  }

  const premiumGapTracking = computePremiumGapTracking({
    ashareDb: input.ashareDb,
    asOf,
    managedAssetsCents,
    finalTargetWeights,
    effectiveTargetWeights,
    currentWeights,
    selectedBuyCodeByCanonical,
    blockedBuys,
    priceMap,
    checkNavAndHysteresis,
    maxPremiumBps: policy.etfPremiumGuardBps,
    maxLagTradeDays: policy.etfNavMaxLagTradeDays,
    hysteresisUnlockMaxPremiumBps: policy.etfPremiumHysteresisUnlockBps,
    hysteresisConsecutiveCloses: policy.etfPremiumHysteresisConsecutiveCloses,
  });

  const transitionGlideOut: S5TransitionGlideOutput | null = glideState
    ? {
        ...glideState,
        ...(trancheTargetWeights ? { tranche_target_weights: trancheTargetWeights } : {}),
        ...(activeGlide ? { anchor_date: glideAnchorDate } : {}),
        ...(glideBaseWeights ? { base_weights: glideBaseWeights } : {}),
        ...(glideAnchorTargetWeights ? { anchor_target_weights: glideAnchorTargetWeights } : {}),
        ...(glideTrancheStatus ? { tranche_status: glideTrancheStatus } : {}),
      }
    : null;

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
      has_legacy_holdings: hasAnyLegacyHoldings,
      needs_initial_entry: needsInitialEntry,
      rebalance_decision: rebalanceDecision,
    },
    account: accountSummaryBlock,
    returns_panel: panelSummary,
    allocation: {
      ordered_assets: hrp.orderedAssets,
      raw_weights: hrp.rawWeights,
      target_weights: finalTargetWeights,
      current_weights: currentWeights,
      defensive_overflow_weight: defensiveOverflowWeight,
      l1_distance: l1Distance,
      rebalance_triggered: rebalanceTriggered,
    },
    substitute_diagnostics: substituteDiagnostics,
    transition_state_hash: transitionStateHash,
    transition_glide: transitionGlideOut,
    holdings: holdingsRaw,
    legs,
    blocked_buys: blockedBuys,
    skipped_legs: skippedLegs,
    premium_gap_tracking: premiumGapTracking,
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
  lines.push(`- **策略标识**: \`${report.strategy.id}\` \`v${report.strategy.version}\` (\`${report.strategy.content_hash.slice(0, 12)}...\`) | **前瞻影子观察**: ${report.strategy.prospective_oos_days} 交易日`);
  lines.push(`- **账户**: \`${report.account_id ?? 'UNRESOLVED'}\` | **准入状态**: \`${report.admission_status}\` (${report.strategy.admission_reason}, live_override=${report.strategy.live_override})`);
  lines.push(`- **数据状态**: \`${report.status}\` | **可执行展示**: \`${report.can_present_as_executable}\` | **调仓判定**: \`${report.cadence.rebalance_decision}\``);
  lines.push(`- **防御模式**: \`${report.config.defensive_reservoir_mode}\` (\`${report.config.defensive_key}\`) | **回溯声明**: \`${report.provenance_tag}\``);
  if (report.transition_glide) {
    const g = report.transition_glide;
    lines.push(`- **过渡期分批滑道**: \`${g.status}\` 第 ${g.tranche_index}/${g.total_tranches} 批 (计划日 ${g.scheduled_date ?? 'N/A'}, 到期=${g.is_tranche_due}${g.tranche_status ? `, 批次状态=${g.tranche_status}` : ''}${g.anchor_date ? `, 基准日=${g.anchor_date}` : ''})`);
  }
  lines.push('');

  lines.push('## 1. 账户与估值摘要');
  lines.push('');
  lines.push(`- 总资产: **${fmtCny(report.account.total_assets_cents)}** | 证券市值: ${fmtCny(report.account.securities_mv_cents)} | 现金: ${fmtCny(report.account.cash_cents)}（已交收现金: ${fmtCny(report.account.settled_cash_cents)}） | 天天宝/理财: ${fmtCny(report.account.wealth_cents)} | 可用购买力（含未交收）: ${fmtCny(report.account.buying_power_cents)}`);
  lines.push(`- 组合构成: S5 风险持仓 **${report.summary.s5_risk_holdings_count}** 只 / 存量非 S5 持仓 **${report.summary.legacy_holdings_count}** 只 | 调仓后预计证券市值: ${fmtCny(report.summary.projected_securities_mv_cents)}`);
  const declarationSummary = report.account.declaration?.implicit_no_new_trades_assumed
    ? `事件申报: 默认无新增交易（最近确认至 ${report.account.reported_events_through ?? '未申报'}，不阻断执行）`
    : `未上报风险: \`${report.account.unreported_trade_risk}\` (申报至 \`${report.account.reported_events_through ?? '未申报'}\`)`;
  lines.push(`- 状态依据: \`${report.account.state_basis ?? 'none'}\` | 账本已核实: \`${report.account.account_verified}\` | ${declarationSummary}`);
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
    lines.push('| 动作 | 方向 | 代码 | 份数 (手) | 参考价 | 限追价(+200bps) | 成交额 | 预估费用 | 资金状态 | 执行窗口 |');
    lines.push('|---|---|---|---:|---:|---:|---:|---:|---|---|');
    for (const leg of report.legs) {
      lines.push(
        `| ${leg.action} | ${leg.side} | ${leg.ts_code} | ${leg.shares} (${leg.lots}手) | ${leg.ref_price_cny.toFixed(3)} | ${leg.max_buy_price_cny !== null ? leg.max_buy_price_cny.toFixed(3) : '-'} | ${fmtCny(leg.gross_cents)} | ${fmtCny(actualFeeCents(leg.fees))} | ${leg.funding_status} | ${leg.execution_window} |`,
      );
    }
  }
  if (report.blocked_buys.length > 0) {
    lines.push('');
    lines.push(`### 拦截买入 (NAV / 溢价上限 +${report.config.etf_premium_guard_bps}bps / 迟滞解锁 <=+${report.config.etf_premium_hysteresis_unlock_bps}bps)`);
    for (const b of report.blocked_buys) {
      lines.push(`- \`${b.ts_code}\`: ${b.reason} (溢价 ${b.nav_check.premium_bps ?? 'N/A'} bps, 净值滞后 ${b.nav_check.lag_trade_days ?? 'N/A'} 交易日)`);
    }
  }
  if (report.skipped_legs.length > 0) {
    lines.push('');
    lines.push('### 跳过腿 (最小金额 / T+1 / 现金 / 批数上限约束)');
    for (const s of report.skipped_legs) {
      lines.push(`- \`${s.ts_code}\` (${s.intended_action}): ${s.reason} (拟金额 ${fmtCny(s.intended_notional_cents)})`);
    }
  }
  if (report.premium_gap_tracking && report.premium_gap_tracking.items.length > 0) {
    lines.push('');
    lines.push('### 持续溢价缺口观察（仅观测，不影响 HRP 权重与下单）');
    for (const item of report.premium_gap_tracking.items) {
      const navRet = item.missed_nav_return_pct !== null
        ? `${item.missed_nav_return_pct >= 0 ? '+' : ''}${item.missed_nav_return_pct.toFixed(2)}%`
        : 'N/A';
      const pxRet = item.missed_price_return_pct !== null
        ? `${item.missed_price_return_pct >= 0 ? '+' : ''}${item.missed_price_return_pct.toFixed(2)}%`
        : 'N/A';
      const premTxt = item.current_premium_bps !== null ? `${item.current_premium_bps} bps` : 'N/A';
      const truncTxt = item.lookback_truncated ? '+' : '';
      lines.push(
        `- [${item.alert_level}] \`${item.ts_code}\` (${item.name}): 连续拦截 **${item.consecutive_blocked_trade_days}${truncTxt}** 交易日（自 \`${item.first_blocked_date}\` 起，错过月末调仓 **${item.missed_month_end_rebalances}** 次），目标缺口 ${fmtPct(item.final_weight_gap)}（约 ¥${item.final_gap_notional_cny.toFixed(2)}），当前溢价 ${premTxt}，期间净值/场内涨跌 ${navRet} / ${pxRet}`,
      );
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
  | 'transition_state_changed'
  | 'overlay_contract_upgraded'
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

function safeJsonParse(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function recordS5ShadowObservation(
  researchDb: DatabaseSync,
  report: S5DomHrpReport,
  options?: { allowSupersede?: boolean },
): S5ShadowObservationRecord {
  if (!report.account_id) {
    throw new Error('recordS5ShadowObservation: report.account_id is required');
  }
  researchDb.exec(S5_SHADOW_SCHEMA);
  const { generated_at: _omitGeneratedAt, strategy, ...restReport } = report;
  const { prospective_oos_days: _omitProspectiveOosDays, ...deterministicStrategy } = strategy;
  const deterministicPayload = {
    ...restReport,
    strategy: deterministicStrategy,
  };
  const reportJson = JSON.stringify(report);
  const reportSha256 = createHash('sha256')
    .update(JSON.stringify(deterministicPayload), 'utf8')
    .digest('hex');

  const existing = researchDb.prepare(
    `SELECT observation_id, report_sha256, status, admission_status, report_json, recorded_at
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
    report_json: string;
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

    const latestRev = researchDb.prepare(
      `SELECT report_json
       FROM s5_shadow_observation_revisions
       WHERE account_id = ? AND as_of = ? AND strategy_id = ? AND strategy_version = ? AND content_hash = ?
       ORDER BY rowid DESC
       LIMIT 1`,
    ).get(
      report.account_id,
      report.as_of,
      report.strategy.id,
      report.strategy.version,
      report.strategy.content_hash,
    ) as { report_json: string } | undefined;

    const existingParsed = safeJsonParse(latestRev?.report_json ?? existing.report_json);
    const prevTransitionHash =
      typeof existingParsed?.transition_state_hash === 'string'
        ? existingParsed.transition_state_hash
        : null;
    const prevStrategy =
      existingParsed?.strategy && typeof existingParsed.strategy === 'object'
        ? (existingParsed.strategy as Record<string, unknown>)
        : null;
    const prevOverlaySha =
      typeof prevStrategy?.overlay_sha256 === 'string' ? prevStrategy.overlay_sha256 : null;
    const nextTransitionHash = report.transition_state_hash ?? null;
    const nextOverlaySha = report.strategy.overlay_sha256 ?? null;

    const supersedeReason: S5ShadowSupersedeReason | null =
      existing.status !== 'OK'
        ? 'prior_observation_not_ok'
        : existing.admission_status !== report.admission_status
          ? 'admission_status_changed'
          : prevTransitionHash !== nextTransitionHash
            ? 'transition_state_changed'
            : prevOverlaySha !== nextOverlaySha
              ? 'overlay_contract_upgraded'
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
