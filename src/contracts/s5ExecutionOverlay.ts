/**
 * Execution-layer same-index substitute & transition factor-proxy overlay for S5.
 *
 * Pure L0 leaf contract (zero imports). HRP signal generation continues to run
 * strictly on the canonical 8 `S5_DOM_HRP_RISK_CODES` with zero signal drift;
 * this overlay governs only execution routing and transition holding mapping.
 */

export const S5_EXECUTION_SUBSTITUTES = {
  '510300.SH': '159330.SZ',
  '510500.SH': '159337.SZ',
  '159915.SZ': '159205.SZ',
} as const;

export const S5_TRANSITION_FACTOR_PROXIES = {
  '159549.SZ': '512890.SH',
  '159207.SZ': '510880.SH',
} as const;

export const S5_OVERLAY_EXTRA_CODES = [
  '159330.SZ',
  '159337.SZ',
  '159205.SZ',
  '159549.SZ',
  '159207.SZ',
] as const;

export const S5_EXECUTION_OVERLAY_THRESHOLDS = {
  min20dAvgAmountCny: 20_000_000,
  max250dTrackingErrorAnnualized: 0.02,
  minTrackingErrorOverlapDays: 60,
} as const;

export const S5_EXECUTION_OVERLAY_PAYLOAD = {
  substitutes: S5_EXECUTION_SUBSTITUTES,
  transition_factor_proxies: S5_TRANSITION_FACTOR_PROXIES,
  overlay_extra_codes: S5_OVERLAY_EXTRA_CODES,
  thresholds: S5_EXECUTION_OVERLAY_THRESHOLDS,
} as const;

/** SHA-256 of JSON.stringify(S5_EXECUTION_OVERLAY_PAYLOAD). */
export const S5_EXECUTION_OVERLAY_SHA256 =
  'cc130538d5053b9a232d85d7835afabef7c81dc60dabdf44c68fb84f6af44491';
