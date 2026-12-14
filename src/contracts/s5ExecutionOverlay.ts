/**
 * Execution-layer same-index substitute, transition factor-proxy & premium guard overlay for S5.
 *
 * Pure L0 leaf contract (zero imports). HRP signal generation continues to run
 * strictly on the canonical 8 `S5_DOM_HRP_RISK_CODES` with zero signal drift;
 * this overlay governs only execution routing, transition holding mapping, and
 * empirically calibrated execution-layer risk guards.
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
  min_20d_avg_amount_cny: 5_000_000,
  min_20d_single_day_amount_cny: 2_000_000,
  max_nav_tracking_error_annualized_pct: 1.5,
  min_overlap_days: 60,
  max_window_days: 250,
  exclude_ipo_days: 40,
  max_mean_abs_close_nav_dev_bps: 25,
  max_fallback_5d_close_te_pct: 3.5,
  min_fallback_5d_periods: 12,
  premium_guard_buy_max_bps: 400,
  premium_hysteresis_unlock_max_bps: 150,
  premium_hysteresis_consecutive_closes: 2,
  premium_nav_max_lag_trading_days: 3,
} as const;

export const S5_EXECUTION_OVERLAY_PAYLOAD = {
  substitutes: S5_EXECUTION_SUBSTITUTES,
  transition_factor_proxies: S5_TRANSITION_FACTOR_PROXIES,
  overlay_extra_codes: S5_OVERLAY_EXTRA_CODES,
  thresholds: S5_EXECUTION_OVERLAY_THRESHOLDS,
} as const;

export const S5_EXECUTION_OVERLAY = S5_EXECUTION_OVERLAY_PAYLOAD;

/** SHA-256 of JSON.stringify(S5_EXECUTION_OVERLAY_PAYLOAD). */
export const S5_EXECUTION_OVERLAY_SHA256 =
  'c6d32212bcab80a6ad62416e9001b7d450d0f560d53c7a5c7ca2e3c54476a7de';
