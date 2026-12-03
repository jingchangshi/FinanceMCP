import { EASTMONEY_SUPER_ETF_CODES } from './etfDeclarations.js';
import { atr, macd, rsi, sma } from './indicators.js';

export const ETF_TECHNICAL_WINDOW = 130;

export interface EtfTechnicalBar {
  trade_date: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  vol: number | null;
  adj_factor: number | null;
}

export interface EtfQfqBar {
  trade_date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  vol: number;
}

type QfqFailure = 'INVALID_AS_OF' | 'AS_OF_BAR_MISSING' | 'DUPLICATE_TRADE_DATE' | 'INSUFFICIENT_BARS'
  | 'INVALID_TRADE_DATE' | 'INVALID_OHLCV' | 'INCOMPLETE_ADJUSTMENT' | 'INVALID_ADJUSTED_OHLC';

interface WindowEvidence {
  as_of_trade_date: string;
  bars_used: number;
  adj_complete: boolean;
}

type QfqResult = WindowEvidence & (
  | { status: 'READY'; reason: null; bars: EtfQfqBar[] }
  | { status: 'NOT_READY'; reason: QfqFailure; bars: null }
);

const positive = (n: number | null): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
const nonnegative = (n: number | null): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

function validDate(date: string): boolean {
  if (!/^\d{8}$/.test(date) || date.startsWith('0000')) return false;
  const utc = new Date(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T00:00:00Z`);
  return Number.isFinite(utc.getTime()) && utc.toISOString().slice(0, 10).replace(/-/g, '') === date;
}

/**
 * Research only. The caller authenticates that each observation is from a closed
 * trade session. The input is not a calendar: we do not infer or repair missing
 * sessions, accept a stale as-of bar, or replace malformed bars with older ones.
 */
export function buildQfqOhlcv(bars: readonly EtfTechnicalBar[], asOfTradeDate: string): QfqResult {
  const fail = (reason: QfqFailure, barsUsed = 0, adjComplete = false): QfqResult => ({
    as_of_trade_date: asOfTradeDate, bars_used: barsUsed, adj_complete: adjComplete,
    status: 'NOT_READY', reason, bars: null,
  });
  if (!validDate(asOfTradeDate)) return fail('INVALID_AS_OF');
  // Exclude future rows before validating payloads; sort a copy, not caller data.
  const sorted = bars.filter(bar => bar.trade_date <= asOfTradeDate)
    .sort((a, b) => a.trade_date < b.trade_date ? 1 : a.trade_date > b.trade_date ? -1 : 0);
  const window = sorted.slice(0, ETF_TECHNICAL_WINDOW);
  const last = window[0];
  if (last?.trade_date !== asOfTradeDate) return fail('AS_OF_BAR_MISSING', window.length);
  if (window.some((bar, i) => bar.trade_date === sorted[i + 1]?.trade_date)) {
    return fail('DUPLICATE_TRADE_DATE', window.length);
  }
  if (window.length !== ETF_TECHNICAL_WINDOW) return fail('INSUFFICIENT_BARS', window.length);
  if (window.some(bar => !validDate(bar.trade_date))) return fail('INVALID_TRADE_DATE', window.length);
  const base = last.adj_factor;
  if (!positive(base) || window.some(bar => !positive(bar.adj_factor))) {
    return fail('INCOMPLETE_ADJUSTMENT', window.length);
  }

  const adjusted: EtfQfqBar[] = [];
  for (const bar of window.reverse()) {
    const { trade_date, open, high, low, close, vol, adj_factor } = bar;
    if (!positive(open) || !positive(high) || !positive(low) || !positive(close) || !nonnegative(vol)
      || high < Math.max(open, close) || low > Math.min(open, close)) {
      return fail('INVALID_OHLCV', window.length, true);
    }
    const scale = adj_factor! / base;
    const qfq = { trade_date, open: open * scale, high: high * scale, low: low * scale, close: close * scale, vol };
    if (![qfq.open, qfq.high, qfq.low, qfq.close].every(positive)) {
      return fail('INVALID_ADJUSTED_OHLC', window.length, true);
    }
    adjusted.push(qfq);
  }
  return {
    as_of_trade_date: asOfTradeDate, bars_used: adjusted.length, adj_complete: true,
    status: 'READY', reason: null, bars: adjusted,
  };
}

export type EtfMacdPhase = 'BULL_EXPAND' | 'BULL_DECEL' | 'BEAR_RECOVERING' | 'BEAR_ACCELERATING';
export type EtfTechnicalState = 'STABILIZING_REBOUND' | 'FALLING_KNIFE' | 'UPTREND_CONFIRMED' | 'BREAKDOWN_EXIT' | 'NEUTRAL_RANGE';

interface EtfTechnicalMetrics {
  close: number;
  ma5: number;
  ma10: number;
  ma20: number;
  ma60: number;
  ma20_slope_5d_bps: number;
  atr14: number;
  safe_atr: number;
  atr_pct: number;
  dif: number;
  dea: number;
  hist: number;
  norm_hist: number;
  hist_slope_3d: number;
  rsi14: number;
  rsi14_delta_3d: number;
  macd_phase: EtfMacdPhase;
  macd_golden_cross_5d: boolean;
  macd_bull_divergence_10d: boolean;
  technical_regime: EtfTechnicalState;
}

type EmptyMetrics = { [K in keyof EtfTechnicalMetrics]: null };

export type EtfTechnicalSnapshot = WindowEvidence & (
  | ({ status: 'READY'; reason: null; vol_ratio_5_20: number | null } & EtfTechnicalMetrics)
  | ({ status: 'NOT_READY'; reason: QfqFailure | 'NONFINITE_INDICATOR'; vol_ratio_5_20: null } & EmptyMetrics)
);

const EMPTY_METRICS: EmptyMetrics = {
  close: null, ma5: null, ma10: null, ma20: null, ma60: null, ma20_slope_5d_bps: null,
  atr14: null, safe_atr: null, atr_pct: null, dif: null, dea: null, hist: null,
  norm_hist: null, hist_slope_3d: null, rsi14: null, rsi14_delta_3d: null,
  macd_phase: null, macd_golden_cross_5d: null, macd_bull_divergence_10d: null, technical_regime: null,
};

/** Research-only snapshot; all series are seeded afresh from the exact selected window. */
export function buildEtfTechnicalSnapshot(bars: readonly EtfTechnicalBar[], asOfTradeDate: string): EtfTechnicalSnapshot {
  const qfq = buildQfqOhlcv(bars, asOfTradeDate);
  const evidence: WindowEvidence = {
    as_of_trade_date: qfq.as_of_trade_date, bars_used: qfq.bars_used, adj_complete: qfq.adj_complete,
  };
  const fail = (reason: QfqFailure | 'NONFINITE_INDICATOR'): EtfTechnicalSnapshot => ({
    ...evidence, status: 'NOT_READY', reason, ...EMPTY_METRICS, vol_ratio_5_20: null,
  });
  if (qfq.status !== 'READY') return fail(qfq.reason);

  const close = qfq.bars.map(bar => bar.close);
  const vol = qfq.bars.map(bar => bar.vol);
  const t = close.length - 1;
  // An exactly constant adjusted close has constant averages and no MACD
  // movement. Do not let roundoff trigger a regime; nonflat windows use the
  // unchanged indicator kernels and strict comparisons.
  const flatClose = close.every(value => value === close[t]);
  const ma20Series = flatClose ? close : sma(close, 20);
  const ma20 = ma20Series[t];
  const ma20Slope = flatClose ? 0 : (ma20 / ma20Series[t - 5] - 1) * 10_000;
  const flatMacd = flatClose ? close.map(() => 0) : null;
  const { dif, dea, macd: hist } = flatMacd === null
    ? macd(close, 12, 26, 9)
    : { dif: flatMacd, dea: flatMacd, macd: flatMacd };
  const rsi14 = rsi(close, 14);
  const atr14 = atr(qfq.bars.map(bar => bar.high), qfq.bars.map(bar => bar.low), close, 14)[t];
  const safeAtr = Math.max(atr14, 1e-4 * close[t]);
  const histSlope = (hist[t] - hist[t - 3]) / (3 * safeAtr);
  const volMa20 = sma(vol, 20)[t];
  const volRatio = volMa20 > 0 ? sma(vol, 5)[t] / volMa20 : null;
  const metrics = {
    close: close[t], ma5: flatClose ? close[t] : sma(close, 5)[t], ma10: flatClose ? close[t] : sma(close, 10)[t],
    ma20, ma60: flatClose ? close[t] : sma(close, 60)[t],
    ma20_slope_5d_bps: ma20Slope, atr14, safe_atr: safeAtr, atr_pct: atr14 / close[t],
    dif: dif[t], dea: dea[t], hist: hist[t], norm_hist: hist[t] / safeAtr, hist_slope_3d: histSlope,
    rsi14: rsi14[t], rsi14_delta_3d: rsi14[t] - rsi14[t - 3],
  };
  if (!Object.values(metrics).every(Number.isFinite) || !positive(safeAtr) || !Number.isFinite(volMa20)
    || volMa20 < 0 || (volRatio !== null && !nonnegative(volRatio))
    || !dif.every(Number.isFinite) || !dea.every(Number.isFinite) || !hist.every(Number.isFinite)) {
    return fail('NONFINITE_INDICATOR');
  }

  const bull = dif[t] >= dea[t];
  const macdPhase: EtfMacdPhase = bull
    ? (hist[t] >= hist[t - 1] ? 'BULL_EXPAND' : 'BULL_DECEL')
    : (hist[t] > hist[t - 1] && hist[t - 1] > hist[t - 2] && histSlope > 0.04
        ? 'BEAR_RECOVERING' : 'BEAR_ACCELERATING');
  let goldenCross = false;
  if (bull) {
    for (let i = t - 4; i <= t; i++) {
      if (dif[i - 1] <= dea[i - 1] && dif[i] > dea[i]) { goldenCross = true; break; }
    }
  }
  // Prototype interpretation, not empirically approved: a new close low in the
  // last 10 bars vs its prior 60 closes with DIF above its prior 60-bar minimum.
  let bullishDivergence = false;
  for (let i = t - 9; i <= t; i++) {
    if (close[i] < Math.min(...close.slice(i - 60, i)) && dif[i] > Math.min(...dif.slice(i - 60, i))) {
      bullishDivergence = true;
      break;
    }
  }

  let technicalState: EtfTechnicalState = 'NEUTRAL_RANGE';
  if ((macdPhase === 'BEAR_RECOVERING' || goldenCross || bullishDivergence)
    && metrics.close >= metrics.ma5 && metrics.rsi14_delta_3d > 0) {
    technicalState = 'STABILIZING_REBOUND';
  } else if (metrics.close < ma20 && ma20Slope < 0 && macdPhase === 'BEAR_ACCELERATING' && metrics.close < metrics.ma5) {
    technicalState = 'FALLING_KNIFE';
  } else if (metrics.close > ma20 && ma20 >= metrics.ma60 && bull) {
    technicalState = 'UPTREND_CONFIRMED';
  } else if (metrics.close < ma20 && metrics.close < metrics.ma60 && macdPhase === 'BEAR_ACCELERATING') {
    technicalState = 'BREAKDOWN_EXIT';
  }
  return {
    ...evidence, status: 'READY', reason: null, ...metrics, macd_phase: macdPhase,
    macd_golden_cross_5d: goldenCross, macd_bull_divergence_10d: bullishDivergence,
    vol_ratio_5_20: volRatio, technical_regime: technicalState,
  };
}

export interface EtfResearchCommission {
  commission_rate: number;
  commission_min_cents: number;
}

/** Exact-code research assumption, independent of actual account fee profiles. */
export function eastmoneyEtfResearchCommission(tsCode: string): EtfResearchCommission {
  return EASTMONEY_SUPER_ETF_CODES.includes(tsCode)
    ? { commission_rate: 0.00005, commission_min_cents: 0 }
    : { commission_rate: 0.00025, commission_min_cents: 500 };
}

export interface EtfHoldingCostInput extends EtfResearchCommission {
  trade_cents: number;
  /** Effective-dated annual management+custody basis points, if independently known. */
  annual_ter_bps: number | null;
  /** Explicit per-side research estimate, not a quoted fee. */
  slippage_bps: number | null;
  holding_days?: number;
}

type HoldingCostFailure = 'INVALID_COST_INPUT' | 'SLIPPAGE_UNAVAILABLE' | 'TER_UNAVAILABLE';

export interface EtfHoldingCost {
  status: 'READY' | 'NOT_READY';
  reason: HoldingCostFailure | null;
  commission_cents: number | null;
  effective_commission_bps: number | null;
  slippage_bps: number | null;
  holding_ter_bps: number | null;
  thc_bps: number | null;
}

function roundCommissionCents(tradeCents: number, rate: number): number {
  // Use the decimal rate's exact rational value for positive half-up cent ties.
  const [mantissa, exponentText = '0'] = rate.toString().split('e');
  const [whole, fractional = ''] = mantissa.split('.');
  const exponent = Number(exponentText) - fractional.length;
  const numerator = BigInt(whole + fractional) * 10n ** BigInt(Math.max(exponent, 0));
  const denominator = 10n ** BigInt(Math.max(-exponent, 0));
  return Number((BigInt(tradeCents) * numerator * 2n + denominator) / (2n * denominator));
}

/** Forward holding hurdle only; do not deduct TER again from observed returns. */
export function calculateEtfHoldingCost(input: EtfHoldingCostInput): EtfHoldingCost {
  const { trade_cents, commission_rate, commission_min_cents, annual_ter_bps, slippage_bps, holding_days = 180 } = input;
  const noCost: EtfHoldingCost = {
    status: 'NOT_READY', reason: 'INVALID_COST_INPUT', commission_cents: null,
    effective_commission_bps: null, slippage_bps: null, holding_ter_bps: null, thc_bps: null,
  };
  if (!Number.isSafeInteger(trade_cents) || trade_cents <= 0 || !nonnegative(commission_rate) || commission_rate > 1
    || !Number.isSafeInteger(commission_min_cents) || commission_min_cents < 0
    || !Number.isSafeInteger(holding_days) || holding_days < 0
    || (annual_ter_bps !== null && !nonnegative(annual_ter_bps)) || (slippage_bps !== null && !nonnegative(slippage_bps))) {
    return noCost;
  }
  const commission = Math.max(roundCommissionCents(trade_cents, commission_rate), commission_min_cents);
  const effective = commission / trade_cents * 10_000;
  const holdingTer = annual_ter_bps === null ? null : annual_ter_bps * holding_days / 365;
  const total = holdingTer === null || slippage_bps === null ? null : 2 * effective + 2 * slippage_bps + holdingTer;
  if ((holdingTer !== null && !Number.isFinite(holdingTer)) || (total !== null && !Number.isFinite(total))) return noCost;
  return {
    status: total === null ? 'NOT_READY' : 'READY',
    reason: slippage_bps === null ? 'SLIPPAGE_UNAVAILABLE' : annual_ter_bps === null ? 'TER_UNAVAILABLE' : null,
    commission_cents: commission, effective_commission_bps: effective, slippage_bps,
    holding_ter_bps: holdingTer, thc_bps: total,
  };
}
