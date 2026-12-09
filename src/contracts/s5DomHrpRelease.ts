/**
 * Signed strategy release contract for S5 Domestic 8-ETF Ward HRP (cap 35% + defensive overflow).
 *
 * Pure L0 leaf module with zero imports. Mirrors TactiCore signed release
 * `research/ashare/releases/s5_dom_hrp_cap35_release_v1.0.0.json`.
 */

export const S5_DOM_HRP_RELEASE_SHA256 =
  'e1d5f628bc7655d1eb22f1993661effde4c78f2f4482ae1ec60036c2829ebb55';

export const S5_DOM_HRP_CONTENT_HASH =
  '0bf998c73861072fd537b15e5fbeb5e94dfd377e1721cc9e4eeece3603196628';

export const S5_DOM_HRP_IMPLEMENTATION_SHA256 =
  'e72ad8e26d15b3bacc8038f1c86da4858a5ce1cdd9f95577dd08409c2ca6aef7';

export const S5_DOM_HRP_RELEASE = {
  schema_version: 'strategy-release-1' as const,
  research_status: 'FROZEN' as const,
  production_admission: 'NOT_APPROVED' as const,
  strategy: {
    id: 'S5_DOM_HRP_CAP35_CASH',
    version: '1.0.0',
    implementation_sha256: 'e72ad8e26d15b3bacc8038f1c86da4858a5ce1cdd9f95577dd08409c2ca6aef7',
  },
  applicability: {
    market: 'CN_ASHARE_EXCHANGE_ETF_DOMESTIC_ONLY',
    environment: 'EASTMONEY_69K_TO_1M_LOW_FREQ_ACCOUNT',
  },
  execution_assumptions: {
    signal_timing: 'Monthly last trading day close (T) using strictly causal <= T data',
    earliest_execution: 'Next trading session T+1 open auction (open_auction)',
    exit: 'Rebalance on L1 drift >= 500 bps vs target or fallback to defensive reservoir when fewer than 4 domestic ETFs have 60 aligned daily returns',
    fees: 'Eastmoney small-account tier (0.5bp/0 CNY whitelist or 2.5bp/5 CNY normal + 5bp slippage) and institutional 10bp + 5bp benchmark',
    lot_size: '100 shares integer board lots; min_leg_notional_cny=1000',
  },
  inputs: {
    source: 'Retrospective 17-ETF tdx_xdxr total-return survivor sample (zero QDII)',
    snapshot: '862e20800a5ca30a0c3842d85db425618b99551054d796ff9e09d443c41972e7',
    start_date: '2014-01-15',
    end_date: '2026-12-08',
    assets: [
      '510300.SH',
      '510500.SH',
      '159915.SZ',
      '510880.SH',
      '512890.SH',
      '518880.SH',
      '159980.SZ',
      '159985.SZ',
      '511010.SH',
    ],
  },
  rules: [
    'Domestic 8-ETF zero-QDII universe (510300.SH, 510500.SH, 159915.SZ, 510880.SH, 512890.SH, 518880.SH, 159980.SZ, 159985.SZ) with strict NaN preservation and >= 60 aligned daily returns per eligible asset (min 4 assets).',
    'Ward-linkage variance HRP (skfolio==1.0.6 with deterministic SciPy/NumPy optimal_leaf_ordering parity < 1e-12) capped at 35% per single risk asset.',
    'Weight exceeding the 35% cap overflows directly into CASH_EQUIVALENT (default for small accounts; 511880.SH daily proxy in modeling) or 511010.SH (TREASURY_ETF mode).',
    'Monthly last-trading-day signal triggers T+1 open-auction rebalance only when L1 weight distance >= 500 bps, enforcing min_leg_notional_cny=1000, etf_premium_guard_bps=250, etf_nav_max_lag_trade_days=3, and buy_chase_guard_bps=200.',
    'RETROSPECTIVE_RESEARCH_DIAGNOSTIC_NOT_QUALIFIED_PIT_NOT_PROSPECTIVE_OOS: production_admission remains NOT_APPROVED pending 6-12 months prospective shadow observation and PIT delisted-fund verification.',
  ],
  parameters: {
    buy_chase_guard_bps: '200',
    defensive_cash_proxy_etf: '511880.SH',
    defensive_reservoir_mode: 'CASH_EQUIVALENT',
    defensive_treasury_etf: '511010.SH',
    etf_nav_max_lag_trade_days: '3',
    etf_premium_guard_bps: '250',
    linkage_method: 'WARD',
    lookback_trade_days: '60',
    max_single_asset_weight_bps: '3500',
    min_eligible_assets: '4',
    min_leg_notional_cny: '1000',
    optimal_leaf_ordering: 'true',
    rebalance_cadence: 'MONTHLY_LAST_TRADE_DAY',
    rebalance_l1_deadband_bps: '500',
    risk_measure: 'VARIANCE',
  },
  evidence: [
    {
      reference: 'research/ashare/releases/s5_dom_hrp_golden_parity_v1.json',
      sha256: '862e20800a5ca30a0c3842d85db425618b99551054d796ff9e09d443c41972e7',
    },
    {
      reference: 'docs/S5_DOM_HRP_VALIDATION_SUMMARY.md',
      sha256: 'c3b3be1d0687d5421f9a91300d1d0b6f9b1b659ad648a00036d8591369e27464',
    },
    {
      reference: 'research/shadow/s5_dom_hrp_r1/activation.json',
      sha256: '5154e44533e3a2eab59c6ba5a2dc286c72562516e70e3235e0e508203d6ae3da',
    },
    {
      reference: 'tacticore/strategies/domestic_hrp_allocation.py',
      sha256: 'e72ad8e26d15b3bacc8038f1c86da4858a5ce1cdd9f95577dd08409c2ca6aef7',
    },
  ],
  content_hash: S5_DOM_HRP_CONTENT_HASH,
};
