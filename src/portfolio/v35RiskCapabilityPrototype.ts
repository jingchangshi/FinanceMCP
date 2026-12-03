import { validateStrategyRelease, type StrategyRelease } from '../ashare/strategyRelease.js';

// Offline conformance only. Not imported by the policy loader, router, reports,
// cache consumers, or execution. Test trust entries are not signed-release admission.
const STRATEGY = 'V3_OFFENSIVE_LOW_FREQ_SYSTEM';
const MARKET = 'CN_ASHARE_MAINBOARD_AND_EXCHANGE_ETF';
const ENVIRONMENT = 'EASTMONEY_100K_LOW_FREQ_ACCOUNT';
const V341_HASH = '58f5b5acca881d95da364caf6c802efa936e005ce239415483283860b4db4bbe';
const CAPABILITY_KEY = 'risk_anchor_evidence';
const V1_BASIS = 'v1-investable-with-wealth';

// This prototype recognizes only the current V3.4.1 valuation/control profile
// as inheritable. Other profiles require an explicit transition, not coercion.
const INHERITED_PARAMETERS = {
  treat_wealth_as_cash_equivalent: 'true',
  drawdown_control_mode: 'TWO_STAGE_GRADUAL',
  drawdown_stage1_bps: '800',
  drawdown_stage1_cap_bps: '5000',
  drawdown_stage2_bps: '1100',
  drawdown_stage2_cap_bps: '2500',
  drawdown_lock_trigger_bps: '1350',
  drawdown_normal_post_lock_cap_bps: '1000',
  drawdown_conc_post_lock_cap_bps: '0',
  l1_warn_drawdown_bps: '800',
  l2_hard_lifeline_drawdown_bps: '1350',
  l2_normal_trigger_drawdown_bps: '1350',
  l2_normal_post_breaker_equity_bps: '1000',
  l2_preemptive_trigger_drawdown_bps: '1200',
  l2_deconcentration_post_breaker_equity_bps: '0',
  l2_lock_trade_days: '10',
  drawdown_unlock_reanchor_enabled: 'true',
  drawdown_unlock_ramp_trade_days: '10',
  deconcentration_plan_enabled: 'false',
} as const;

interface PolicyIdentity {
  readonly strategy_id: string;
  readonly version: string;
  readonly content_hash: string;
}

export type PrototypePolicyInput = PolicyIdentity & { readonly release: StrategyRelease };

/** From reviewed code or test DI, never from a release, environment, or cached report. */
export type PrototypeTrustEntry = PolicyIdentity & {
  readonly binding: 'DECLARED_PROVENANCE_V1' | 'ARCHIVE_LEGACY';
};

type RejectReason = 'INVALID_RELEASE' | 'IDENTITY_MISMATCH' | 'UNKNOWN_IDENTITY' | 'UNKNOWN_RISK_CAPABILITY'
  | 'CAPABILITY_REQUIRED' | 'INCOMPATIBLE_PROTECTION_PROFILE';

export type PrototypeRiskProtection =
  | { readonly status: 'PROVENANCE_V1'; readonly evidence_version: 1; readonly basis: typeof V1_BASIS }
  | { readonly status: 'ARCHIVE_RESEARCH_ONLY' }
  | { readonly status: 'REJECTED'; readonly reason: RejectReason };

const normalizedVersion = (version: string): string => version.replace(/^v/, '');

export function resolveV35RiskProtectionPrototype(
  policy: PrototypePolicyInput,
  trustedAdditional: readonly PrototypeTrustEntry[] = [],
): PrototypeRiskProtection {
  const { release } = policy;
  let hash: string;
  try {
    hash = validateStrategyRelease(release);
  } catch {
    return { status: 'REJECTED', reason: 'INVALID_RELEASE' };
  }
  const version = normalizedVersion(release.strategy.version);
  if (policy.content_hash !== hash || policy.strategy_id !== release.strategy.id
    || normalizedVersion(policy.version) !== version || release.strategy.id !== STRATEGY
    || release.applicability.market !== MARKET || release.applicability.environment !== ENVIRONMENT) {
    return { status: 'REJECTED', reason: 'IDENTITY_MISMATCH' };
  }
  const pinnedV341 = version === '3.4.1' && hash === V341_HASH;
  const matching = trustedAdditional.filter(entry => entry.content_hash === hash
    && normalizedVersion(entry.version) === version && entry.strategy_id === STRATEGY);
  if (!pinnedV341 && matching.length !== 1) return { status: 'REJECTED', reason: 'UNKNOWN_IDENTITY' };
  const params = release.parameters;
  const declared = params[CAPABILITY_KEY];
  const unknownKey = Object.keys(params).some(key => key.startsWith(CAPABILITY_KEY) && key !== CAPABILITY_KEY);
  if (unknownKey || (declared !== undefined && declared !== 'PROVENANCE_V1')) {
    return { status: 'REJECTED', reason: 'UNKNOWN_RISK_CAPABILITY' };
  }
  if (!pinnedV341 && matching[0].binding === 'ARCHIVE_LEGACY') {
    return declared === undefined ? { status: 'ARCHIVE_RESEARCH_ONLY' }
      : { status: 'REJECTED', reason: 'UNKNOWN_RISK_CAPABILITY' };
  }
  if (!pinnedV341 && matching[0].binding !== 'DECLARED_PROVENANCE_V1') {
    return { status: 'REJECTED', reason: 'UNKNOWN_RISK_CAPABILITY' };
  }
  if (!pinnedV341 && declared !== 'PROVENANCE_V1') return { status: 'REJECTED', reason: 'CAPABILITY_REQUIRED' };
  if (Object.entries(INHERITED_PARAMETERS).some(([key, value]) => params[key] !== value)) {
    return { status: 'REJECTED', reason: 'INCOMPATIBLE_PROTECTION_PROFILE' };
  }
  return { status: 'PROVENANCE_V1', evidence_version: 1, basis: V1_BASIS };
}

interface ReferenceMetrics {
  readonly true_hwm_nav_cents: number;
  readonly work_hwm_nav_cents: number;
  readonly work_hwm_drawdown_bps: number;
  readonly lifeline_nav_cents: number;
}

interface AnchorEvidence {
  // The future adapter must supply this verdict from the existing close or
  // intraday verifier (events, cursor, freshness, scope); never from a brief.
  readonly verdict: 'VERIFIED' | 'UNVERIFIED';
  readonly basis: string | null;
  readonly comparison: ReferenceMetrics | null;
}

interface RecordedProtection {
  readonly circuit_breaker_status: 'NORMAL' | 'L1_WARN' | 'L2_LOCKED';
  readonly locked_until_trade_date: string | null;
  readonly updated_at: string;
}

interface EvidenceViewInput {
  readonly protection: PrototypeRiskProtection;
  readonly asOf: string;
  readonly anchor: AnchorEvidence | null;
  readonly recorded: RecordedProtection | null;
}

function validDay(value: string): boolean {
  if (!/^\d{8}$/.test(value)) return false;
  const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`;
  const date = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso;
}

function validMetrics(metrics: ReferenceMetrics): boolean {
  return Number.isSafeInteger(metrics.true_hwm_nav_cents) && metrics.true_hwm_nav_cents > 0
    && Number.isSafeInteger(metrics.work_hwm_nav_cents) && metrics.work_hwm_nav_cents > 0
    && Number.isSafeInteger(metrics.work_hwm_drawdown_bps) && metrics.work_hwm_drawdown_bps >= 0
    && metrics.work_hwm_drawdown_bps <= 10_000
    && Number.isSafeInteger(metrics.lifeline_nav_cents) && metrics.lifeline_nav_cents > 0;
}

/** A barrier and public evidence shape, not a lock engine, seed path, or execution approval. */
export function describeV35RiskEvidencePrototype({ protection, asOf, anchor, recorded }: EvidenceViewInput) {
  const validAsOf = validDay(asOf);
  const datedRecord = recorded === null || (validDay(recorded.updated_at) && recorded.updated_at <= asOf);
  const comparison = validAsOf && datedRecord && protection.status === 'PROVENANCE_V1'
    && anchor?.verdict === 'VERIFIED' && anchor.basis === protection.basis
    && anchor.comparison !== null && validMetrics(anchor.comparison) ? anchor.comparison : null;
  const recordedL2 = validAsOf && datedRecord && recorded?.circuit_breaker_status === 'L2_LOCKED';
  return {
    baseline_risk_evaluation_allowed: comparison !== null,
    withhold_anchor_and_strategy_state_writes: comparison === null,
    withhold_risk_based_legs: comparison === null,
    // Recorded L2 is evidence of an existing state, not a new drawdown signal.
    // Keep its date verbatim and never infer unlock merely because it elapsed.
    retained_l2: comparison === null && recordedL2 ? { locked_until_trade_date: recorded!.locked_until_trade_date } : null,
    report: {
      ...(protection.status === 'PROVENANCE_V1' ? { risk_evidence_version: protection.evidence_version } : {}),
      risk_anchor_status: comparison === null ? 'UNVERIFIED' as const : 'VERIFIED' as const,
      true_hwm_nav_cents: comparison?.true_hwm_nav_cents ?? null,
      work_hwm_nav_cents: comparison?.work_hwm_nav_cents ?? null,
      work_hwm_drawdown_bps: comparison?.work_hwm_drawdown_bps ?? null,
      lifeline_nav_cents: comparison?.lifeline_nav_cents ?? null,
    },
  };
}
