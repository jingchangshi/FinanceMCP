/**
 * Pure fee/evidence contracts shared by `fees.ts` and `rules.ts`.
 *
 * `rules.ts` attaches a resolved fee model to its static fee rules while
 * `fees.ts` consumes those rules, so the shared shape must live below both.
 * `fees.ts` re-exports these types for callers that import them there.
 */

export type FeeEvidence = 'CONFIRMED' | 'PUBLIC_REFERENCE' | 'ASSUMED' | 'UNKNOWN';
export type FeeClass = 'STOCK' | 'NORMAL_ETF' | 'SUPER_ETF' | 'OTHER_ETF';
export type FeeField = 'commission_rate' | 'commission_min_cents' | 'transfer_fee_rate' | 'stamp_duty_rate' | 'slippage_rate_per_side';
export interface FeeFieldEvidence { level: FeeEvidence; source: string; evidence_id?: string }
export interface FeeProfile {
  id: string;
  account_id?: string;
  broker_id?: string;
  code?: string;
  classification?: FeeClass;
  effective_from: string;
  effective_until?: string;
  values: Partial<Record<FeeField, number | null>>;
  evidence: Partial<Record<FeeField, FeeFieldEvidence>>;
  /** Unobserved billing details remain UNKNOWN, independently of the rate. */
  minimum_billing_unit?: 'UNKNOWN' | 'NONE';
  aggregation?: 'UNKNOWN' | 'ORDER' | 'FILL';
  rounding?: 'UNKNOWN' | 'HALF_UP_CENT';
  regulatory_fees_included?: 'UNKNOWN' | 'YES' | 'NO';
}
export interface FeeContext { accountId?: string; brokerId?: string; asOf: string; profiles: FeeProfile[] }
export interface FeeResolution {
  version: string;
  classification: FeeClass;
  profile_ids: string[];
  evidence: Record<FeeField, FeeFieldEvidence>;
  estimated: boolean;
  aggregation: 'UNKNOWN' | 'ORDER' | 'FILL';
  rounding: 'UNKNOWN' | 'HALF_UP_CENT';
  minimum_billing_unit: 'UNKNOWN' | 'NONE';
  regulatory_fees_included: 'UNKNOWN' | 'YES' | 'NO';
}
export interface FeeBreakdown {
  commission_cents: number;
  transfer_fee_cents: number;
  stamp_duty_cents: number;
  slippage_estimate_cents: number;
  /** Estimated statutory/broker costs; slippage is excluded. */
  actual_fee_estimate_cents?: number;
  total_cents: number;
  assumed: boolean;
  fee_model?: FeeResolution;
}
