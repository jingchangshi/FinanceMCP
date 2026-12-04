import type { DatabaseSync } from 'node:sqlite';
import { resolveAccountState } from './accounts.js';
import { describeEventCoverage } from './accountEvidence.js';
import { normalizeInstrumentCode, normalizeSecurityCode } from './instrument.js';
import { readAccountCompleteness, settlementCalendarFromDb } from './ledger.js';
import { readRiskRestartDate } from './riskRestart.js';
import { isKnownV3RiskPolicyVersion, V3_POLICY_V3_4_1_HASH } from './v3Policy.js';

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function integerOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function quantities(rows: unknown): Map<string, number> | null {
  if (!Array.isArray(rows)) return null;
  const result = new Map<string, number>();
  for (const value of rows) {
    const row = record(value);
    const rawCode = row?.ts_code;
    const quantity = integerOrNull(row?.quantity);
    if (typeof rawCode !== 'string' || quantity === null || quantity <= 0) return null;
    const trimmed = rawCode.trim();
    const code = normalizeInstrumentCode(/^\d{6}$/.test(trimmed) ? normalizeSecurityCode(trimmed) : trimmed);
    if (code === null || result.has(code)) return null;
    result.set(code, quantity);
  }
  return result;
}

function countPlan(brief: Record<string, unknown>) {
  const plan = record(brief.execution_plan);
  if (!Array.isArray(plan?.actions) || plan.count !== plan.actions.length) return null;
  let legs = 0;
  let candidates = 0;
  for (const value of plan.actions) {
    const action = record(value);
    if (!Array.isArray(action?.legs) || action.legs.length === 0) return null;
    for (const entry of action.legs) {
      const leg = record(entry);
      if (typeof leg?.executable !== 'boolean') return null;
      legs++;
      if (leg.executable) {
        if ((integerOrNull(leg.quantity) ?? 0) <= 0) return null;
        candidates++;
      }
    }
  }
  return { actions: plan.actions.length, legs, legacy_executable_legs: candidates };
}

function timestampMs(value: unknown): number | null {
  if (typeof value !== 'string' || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

const shanghaiDateFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
});

export const COMPLETENESS_DECLARATION_ADVISORY_REASONS = new Set<string>([
  'NOT_DECLARED',
  'NOT_CONFIRMED_THROUGH_REPLAY_DATE',
  'DECLARATION_AFTER_REPLAY_DATE',
  'DECLARATION_RECORDED_LATE',
  'DECLARATION_RECORD_TIMING_UNVERIFIED',
]);

export interface BriefReadinessAccountEvidence {
  account_id: string;
  risk_measurement_start_trade_date: string | null;
  target_trade_date: string | null;
  replay_as_of_trade_date: string | null;
  last_replayed_event_date: string | null;
  cached_holdings_match_replay: boolean | null;
  event_completeness: ReturnType<typeof describeEventCoverage>;
  declaration_available_at_report_generation: boolean | null;
  declaration_record_timing: 'UNKNOWN' | 'RECORDED_AFTER_REPORT_OR_TARGET_DATE' | 'NOT_RECORDED_AFTER_CUTOFF';
  declaration_recorded_at: string | null;
  assumed_no_new_trades: boolean;
  completeness_warnings: string[];
}

export function briefNeedsRiskEvidenceRefresh(brief: Record<string, unknown>): boolean {
  const cockpit = record(brief.v3_cockpit);
  const router = record(cockpit?.router);
  const release = record(cockpit?.policy_release);
  const releaseVersion = release?.version;
  const routerVersion = router?.policy_version;
  const versions = [releaseVersion, routerVersion].filter(version => version !== undefined);
  // Some older caches have no identity fields at all. Do not turn an explicitly
  // unknown or contradictory release label into that legacy compatibility path.
  if (versions.some(version => typeof version !== 'string' || !isKnownV3RiskPolicyVersion(version))
    || (releaseVersion !== undefined && routerVersion !== undefined && releaseVersion !== routerVersion)) return true;
  const signedV341 = versions.includes('v3.4.1');
  if (!signedV341) return release?.content_hash === V3_POLICY_V3_4_1_HASH || router?.risk_evidence_version !== undefined;
  return (release?.content_hash !== undefined && release.content_hash !== V3_POLICY_V3_4_1_HASH)
    || router?.risk_evidence_version !== 1
    || (router.risk_anchor_status !== 'VERIFIED' && router.risk_anchor_status !== 'UNVERIFIED');
}

/** MCP presentation only: do not persist these fields or send them through prospective ingest. */
export function describeBriefReadiness(options: {
  db: DatabaseSync;
  market: DatabaseSync | null;
  accountId: string;
  tradeDate: string | null;
  brief: Record<string, unknown> | null;
}) {
  const { db, market, accountId, tradeDate, brief } = options;
  const reasons = new Set<string>();
  const advisoryReasons = new Set<string>();
  const plan = brief ? countPlan(brief) : null;
  const legacyStatus = typeof brief?.status === 'string' ? brief.status : null;
  const actionable = brief?.actionable === true;
  if (!brief) reasons.add('BRIEF_NOT_READY');
  else if (!plan || typeof brief.actionable !== 'boolean' || !['ACTIONABLE', 'ILLUSTRATIVE', 'NO_ACTION', 'DATA_INSUFFICIENT'].includes(legacyStatus ?? '')
    || actionable !== (legacyStatus === 'ACTIONABLE') || actionable !== (plan.legacy_executable_legs > 0)
    || (legacyStatus === 'NO_ACTION' && plan.actions > 0)) reasons.add('INCONSISTENT_STRATEGY_PLAN');

  let replayDate: string | null = null;
  let lastEventDate: string | null = null;
  let holdingsMatch: boolean | null = null;
  let ledgerCash: number | null = null;
  let wealth: number | null = null;
  let unsettled: number | null = null;
  let modelBuyingPower: number | null = null;
  if (brief && tradeDate) {
    try {
      const state = resolveAccountState(db, accountId, tradeDate, undefined, {
        calendar: market ? settlementCalendarFromDb(market) : undefined,
      });
      if ('cash' in state && state.reconstruction.as_of === tradeDate) {
        replayDate = state.reconstruction.as_of;
        lastEventDate = state.reconstruction.last_event_date;
        const planned = quantities(brief.holdings);
        const replayed = quantities(state.snapshot.positions);
        holdingsMatch = planned && replayed ? planned.size === replayed.size
          && [...replayed].every(([code, quantity]) => planned.get(code) === quantity) : null;
        ledgerCash = state.cash?.balance_cents ?? null;
        wealth = state.snapshot.totals.wealth_cents;
        unsettled = state.cash?.unsettled_cents ?? null;
        modelBuyingPower = state.cash?.buying_power_cents ?? null;
      }
    } catch {
      // Keep the cached strategy evidence readable, but do not infer account state.
    }
    if (!replayDate) reasons.add('TARGET_DATE_REPLAY_UNAVAILABLE');
    else if (holdingsMatch !== true) reasons.add(holdingsMatch === false ? 'HOLDINGS_MISMATCH' : 'HOLDINGS_UNVERIFIABLE');
  }
  const declaration = brief ? readAccountCompleteness(db, accountId) : null;
  const coverage = describeEventCoverage(declaration, replayDate);
  const recordedMs = timestampMs(declaration?.updated_at);
  const generatedMs = timestampMs(brief?.generated_at);
  const recordedDay = recordedMs === null ? null : shanghaiDateFormat.format(recordedMs).replaceAll('-', '');
  const declarationTiming = recordedMs === null || generatedMs === null || recordedDay === null || !tradeDate
    ? 'UNKNOWN'
    : recordedMs > generatedMs || recordedDay > tradeDate ? 'RECORDED_AFTER_REPORT_OR_TARGET_DATE' : 'NOT_RECORDED_AFTER_CUTOFF';
  const availableAtGeneration = recordedMs !== null && generatedMs !== null && recordedMs <= generatedMs;
  const coveredAtGeneration = coverage.retrospectively_declared_through_replay && availableAtGeneration;
  if (brief && !coveredAtGeneration && coverage.coverage !== 'CONFIRMED_THROUGH_REPLAY_DATE') {
    if (COMPLETENESS_DECLARATION_ADVISORY_REASONS.has(coverage.coverage)) {
      advisoryReasons.add(coverage.coverage);
    } else {
      reasons.add(coverage.coverage);
    }
  }
  if (declaration && !availableAtGeneration) {
    advisoryReasons.add(declarationTiming === 'UNKNOWN' ? 'DECLARATION_RECORD_TIMING_UNVERIFIED' : 'DECLARATION_RECORDED_LATE');
  }
  if (advisoryReasons.size > 0) {
    advisoryReasons.add('ASSUMED_NO_NEW_TRADES_UNCONFIRMED');
  }
  if (brief && brief.account_status !== 'REAL_ACCOUNT_VERIFIED') reasons.add('BRIEF_ACCOUNT_NOT_CONFIRMED');
  if (legacyStatus === 'DATA_INSUFFICIENT') reasons.add('STRATEGY_DATA_INSUFFICIENT');
  const decision = record(brief?.decision_summary);
  if (decision?.schema === 'ashare-decision-summary/1.0') {
    if (decision.status === 'DATA_BLOCKED') reasons.add('DECISION_EVIDENCE_INCOMPLETE');
    if (actionable) {
      const fills = record(record(decision.projection)?.all_fills);
      if (integerOrNull(fills?.risk_total_bps) === null) reasons.add('PLAN_RISK_PROJECTION_UNVERIFIED');
      if ((integerOrNull(fills?.equity_cap_excess_cents) ?? 0) > 0) reasons.add('PLAN_RISK_CAP_EXCEEDED');
    }
  }

  const researchStatus = record(brief?.data_quality)?.summary_status;
  const cockpit = record(brief?.v3_cockpit);
  const anchorStatus = record(cockpit?.router)?.risk_anchor_status;
  if (anchorStatus === 'UNVERIFIED') reasons.add('RISK_ANCHOR_UNVERIFIED');
  const align = record(cockpit?.align_summary);
  const reservoir = record(align?.cash_reservoir);
  const start = integerOrNull(reservoir?.starting_cash_cents);
  const projectedSell = integerOrNull(reservoir?.sell_proceeds_net_cents);
  const projectedBuy = integerOrNull(reservoir?.buy_outflow_net_cents);
  const ending = integerOrNull(reservoir?.ending_cash_cents);
  const fees = integerOrNull(reservoir?.total_leg_fees_cents);
  const cashDifference = integerOrNull(reservoir?.reconciliation_error_cents);
  if (cashDifference !== null && cashDifference !== 0) reasons.add('PLAN_CASH_RECONCILIATION_MISMATCH');
  if (start !== null && projectedSell !== null && projectedBuy !== null && ending !== null
    && start + projectedSell - projectedBuy !== ending) reasons.add('PLAN_CASH_RECONCILIATION_MISMATCH');
  if (actionable && [start, projectedSell, projectedBuy, ending, fees, cashDifference].some(value => value === null)) {
    reasons.add('PLAN_CASH_EVIDENCE_INCOMPLETE');
  }
  const wealthAsCash = record(cockpit?.policy_release)?.treat_wealth_as_cash_equivalent;
  // Compare like-for-like model amounts, not modeled cash against a broker balance.
  const replayCashEquivalent = ledgerCash === null ? null
    : wealthAsCash === false ? ledgerCash
    : wealthAsCash === true && wealth !== null ? ledgerCash + Math.max(0, wealth) : null;
  const startCashComparison = start === null || replayCashEquivalent === null ? 'UNVERIFIABLE'
    : start === replayCashEquivalent ? 'MATCH' : 'MISMATCH';
  if (actionable && startCashComparison !== 'MATCH') {
    reasons.add(startCashComparison === 'MISMATCH' ? 'PLAN_START_CASH_MISMATCH' : 'PLAN_START_CASH_UNVERIFIABLE');
  }
  const state = reasons.size ? 'BLOCKED'
    : !actionable ? 'NO_LEGS_MARKED_ACTIONABLE'
    : 'BROKER_UNVERIFIED';
  if (actionable) {
    reasons.add('BROKER_BUYING_POWER_AND_SELLABLE_UNVERIFIED');
    reasons.add('ACTUAL_FILLS_AND_FUNDING_DEPENDENCIES_UNVERIFIED');
  }
  for (const reason of advisoryReasons) reasons.add(reason);

  const accountEvidence: BriefReadinessAccountEvidence = {
    account_id: accountId,
    risk_measurement_start_trade_date: readRiskRestartDate(db, accountId),
    target_trade_date: tradeDate,
    replay_as_of_trade_date: replayDate,
    last_replayed_event_date: lastEventDate,
    cached_holdings_match_replay: holdingsMatch,
    event_completeness: coverage,
    declaration_available_at_report_generation: declaration ? availableAtGeneration : null,
    declaration_record_timing: declarationTiming,
    declaration_recorded_at: declaration?.updated_at ?? null,
    assumed_no_new_trades: advisoryReasons.size > 0,
    completeness_warnings: [...advisoryReasons],
  };

  return {
    schema: 'ashare-execution-readiness/1.0',
    state,
    can_present_as_executable: false,
    reasons: [...reasons],
    strategy_plan: {
      report_id: brief?.report_id ?? null,
      v3_report_status: legacyStatus,
      research_summary_status: typeof researchStatus === 'string' ? researchStatus : null,
      actionable_in_strategy_model: actionable,
      counts: plan,
      effective_risk_budget_bps: integerOrNull(align?.target_equity_cap_bps),
      all_legs_projected_risk_bps: integerOrNull(align?.post_action_risk_equity_bps),
      risk_basis: align === null ? null : 'v3_strategy_risk_bucket_includes_gold',
    },
    account_evidence: accountEvidence,
    funding: {
      ledger_cash_balance_cents: ledgerCash,
      snapshot_wealth_cents: wealth,
      ledger_unsettled_cents: unsettled,
      modeled_ledger_buying_power_cents: modelBuyingPower,
      broker_available_cash_cents: null,
      projected_starting_cash_equivalent_cents: start,
      replay_modeled_cash_equivalent_cents: replayCashEquivalent,
      plan_start_cash_comparison: startCashComparison,
      projected_sell_proceeds_net_cents: projectedSell,
      projected_buy_outflow_net_cents: projectedBuy,
      projected_ending_cash_equivalent_cents: ending,
      projected_leg_fees_cents: fees,
      projected_cash_reconciliation_error_cents: cashDifference,
      confirmed_sell_funds_available_cents: null,
    },
    publication: 'DELIVERY_UNKNOWN',
  } as const;
}
