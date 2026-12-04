import type { DatabaseSync } from 'node:sqlite';
import {
  buildEtfTechnicalSnapshot,
  buildQfqOhlcv,
  ETF_TECHNICAL_WINDOW,
  type EtfMacdPhase,
  type EtfTechnicalBar,
  type EtfTechnicalState,
} from '../ashare/etfTechnicals.js';
import { atr, rsi, sma } from '../ashare/indicators.js';
import { isExchangeFundCode, parseTsCode, roundTo } from '../ashare/providers/types.js';

export const TECHNICAL_ADVISORY_SCHEMA = 'ashare-technical-advisory/1.0' as const;
export const TECHNICAL_ADVISORY_SUFFIX_ZH = '（仅辅助参考，不改变V3.4.1目标）' as const;

export interface InstrumentTechnicalContext {
  as_of_trade_date: string | null;
  bars_available: number;
  close_cny: number | null;
  ma5_cny: number | null;
  ma20_cny: number | null;
  ma60_cny: number | null;
  above_ma5: boolean | null;
  above_ma20: boolean | null;
  above_ma60: boolean | null;
  dist_ma20_pct: number | null;
  dist_ma60_pct: number | null;
  ret_5d_pct: number | null;
  ret_20d_pct: number | null;
  ret_60d_pct: number | null;
  rel_csi300_20d_pct: number | null;
  vol_ratio_5_20: number | null;
  vol_ratio_1_20: number | null;
  rsi14: number | null;
  atr_pct: number | null;
  macd_phase: EtfMacdPhase | null;
  technical_regime: EtfTechnicalState | null;
  regime_status: 'READY' | 'NOT_READY';
  regime_reason: string | null;
  summary_zh: string;
}

export interface InstrumentTechnicalAdvisory {
  schema: typeof TECHNICAL_ADVISORY_SCHEMA;
  advisory_only: true;
  affects_v341_orders: false;
  as_of_trade_date: string | null;
  benchmark_code: '000300.SH';
  benchmark_ret_20d_pct: number | null;
  by_code: Record<string, InstrumentTechnicalContext>;
}

const REGIME_LABELS_ZH: Readonly<Record<EtfTechnicalState, string>> = {
  UPTREND_CONFIRMED: '多头趋势确认',
  STABILIZING_REBOUND: '止跌企稳反弹',
  NEUTRAL_RANGE: '区间震荡',
  FALLING_KNIFE: '弱势急跌',
  BREAKDOWN_EXIT: '破位下行',
};

function marketTableExists(db: DatabaseSync | null | undefined, name: string): boolean {
  if (!db) return false;
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  } catch {
    return false;
  }
}

const isPositive = (n: number | null | undefined): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n > 0;

const isNonNegative = (n: number | null | undefined): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0;

function pctDiff(current: number | null, ref: number | null): number | null {
  if (!isPositive(current) || !isPositive(ref)) return null;
  return roundTo(((current - ref) / ref) * 100, 2);
}

function fmtSignedPct(value: number): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
}

function loadBenchmarkRet20d(marketDb: DatabaseSync | null | undefined, asOfTradeDate: string | null): number | null {
  if (!marketDb || !asOfTradeDate || !marketTableExists(marketDb, 'index_daily')) return null;
  try {
    const rows = marketDb.prepare(
      "SELECT trade_date, close FROM index_daily WHERE ts_code = '000300.SH' AND trade_date <= ? AND close > 0 ORDER BY trade_date DESC LIMIT 65",
    ).all(asOfTradeDate) as Array<{ trade_date: string; close: number }>;
    if (rows.length < 21 || rows[0]?.trade_date !== asOfTradeDate) return null;
    const c0 = Number(rows[0].close);
    const c20 = Number(rows[20].close);
    if (!isPositive(c0) || !isPositive(c20)) return null;
    return roundTo(((c0 / c20) - 1) * 100, 2);
  } catch {
    return null;
  }
}

function queryBarsFromTable(
  marketDb: DatabaseSync,
  table: 'fund_daily' | 'daily',
  adjTable: 'fund_adj' | 'adj_factor',
  tsCode: string,
  asOfTradeDate: string,
): EtfTechnicalBar[] {
  if (!marketTableExists(marketDb, table)) return [];
  const hasAdj = marketTableExists(marketDb, adjTable);
  const sql = hasAdj
    ? `SELECT d.trade_date, d.open, d.high, d.low, d.close, d.vol, a.adj_factor
       FROM ${table} d
       LEFT JOIN ${adjTable} a ON a.ts_code = d.ts_code AND a.trade_date = d.trade_date
       WHERE d.ts_code = ? AND d.trade_date <= ?
       ORDER BY d.trade_date DESC
       LIMIT ?`
    : `SELECT trade_date, open, high, low, close, vol, NULL AS adj_factor
       FROM ${table}
       WHERE ts_code = ? AND trade_date <= ?
       ORDER BY trade_date DESC
       LIMIT ?`;
  const rows = marketDb.prepare(sql).all(tsCode, asOfTradeDate, ETF_TECHNICAL_WINDOW) as Array<Record<string, unknown>>;
  return rows.map(row => ({
    trade_date: String(row.trade_date ?? ''),
    open: row.open === null || row.open === undefined ? null : Number(row.open),
    high: row.high === null || row.high === undefined ? null : Number(row.high),
    low: row.low === null || row.low === undefined ? null : Number(row.low),
    close: row.close === null || row.close === undefined ? null : Number(row.close),
    vol: row.vol === null || row.vol === undefined ? null : Number(row.vol),
    adj_factor: row.adj_factor === null || row.adj_factor === undefined ? null : Number(row.adj_factor),
  }));
}

function loadInstrumentBars(
  marketDb: DatabaseSync | null | undefined,
  tsCode: string,
  asOfTradeDate: string | null,
): EtfTechnicalBar[] {
  if (!marketDb || !asOfTradeDate) return [];
  try {
    const { code, suffix } = parseTsCode(tsCode);
    if (isExchangeFundCode(code, suffix)) {
      const fundBars = queryBarsFromTable(marketDb, 'fund_daily', 'fund_adj', tsCode, asOfTradeDate);
      if (fundBars.length > 0) return fundBars;
    } else if (marketTableExists(marketDb, 'fund_daily')) {
      const stockBars = queryBarsFromTable(marketDb, 'daily', 'adj_factor', tsCode, asOfTradeDate);
      if (stockBars.length > 0) return stockBars;
      return queryBarsFromTable(marketDb, 'fund_daily', 'fund_adj', tsCode, asOfTradeDate);
    }
    return queryBarsFromTable(marketDb, 'daily', 'adj_factor', tsCode, asOfTradeDate);
  } catch {
    return [];
  }
}

function buildSummaryZh(ctx: Omit<InstrumentTechnicalContext, 'summary_zh'>): string {
  if (ctx.close_cny === null) {
    return `暂无可用前复权行情（${ctx.regime_reason ?? 'NOT_READY'}）${TECHNICAL_ADVISORY_SUFFIX_ZH}`;
  }
  const parts: string[] = [];
  if (ctx.technical_regime) {
    parts.push(`${REGIME_LABELS_ZH[ctx.technical_regime]}(${ctx.technical_regime})`);
  } else {
    parts.push(`技术状态待完备(${ctx.regime_reason ?? 'NOT_READY'}, ${ctx.bars_available}/${ETF_TECHNICAL_WINDOW}日)`);
  }
  parts.push(`收 ${ctx.close_cny}`);
  if (ctx.dist_ma20_pct !== null) parts.push(`距MA20 ${fmtSignedPct(ctx.dist_ma20_pct)}`);
  if (ctx.dist_ma60_pct !== null) parts.push(`距MA60 ${fmtSignedPct(ctx.dist_ma60_pct)}`);
  if (ctx.ret_20d_pct !== null) parts.push(`20日 ${fmtSignedPct(ctx.ret_20d_pct)}`);
  if (ctx.rel_csi300_20d_pct !== null) parts.push(`相对沪深300 ${fmtSignedPct(ctx.rel_csi300_20d_pct)}`);
  if (ctx.rsi14 !== null) parts.push(`RSI14 ${ctx.rsi14}`);
  return `${parts.join('，')}${TECHNICAL_ADVISORY_SUFFIX_ZH}`;
}

function emptyContext(
  asOfTradeDate: string | null,
  barsAvailable: number,
  regimeReason: string | null,
): InstrumentTechnicalContext {
  const base: Omit<InstrumentTechnicalContext, 'summary_zh'> = {
    as_of_trade_date: asOfTradeDate,
    bars_available: barsAvailable,
    close_cny: null,
    ma5_cny: null,
    ma20_cny: null,
    ma60_cny: null,
    above_ma5: null,
    above_ma20: null,
    above_ma60: null,
    dist_ma20_pct: null,
    dist_ma60_pct: null,
    ret_5d_pct: null,
    ret_20d_pct: null,
    ret_60d_pct: null,
    rel_csi300_20d_pct: null,
    vol_ratio_5_20: null,
    vol_ratio_1_20: null,
    rsi14: null,
    atr_pct: null,
    macd_phase: null,
    technical_regime: null,
    regime_status: 'NOT_READY',
    regime_reason: regimeReason,
  };
  return { ...base, summary_zh: buildSummaryZh(base) };
}

function buildPartialContext(
  bars: readonly EtfTechnicalBar[],
  asOfTradeDate: string,
  benchmarkRet20d: number | null,
  reason: string,
): InstrumentTechnicalContext {
  const sorted = bars
    .filter(bar => bar.trade_date <= asOfTradeDate)
    .sort((a, b) => (a.trade_date < b.trade_date ? -1 : a.trade_date > b.trade_date ? 1 : 0));
  const barsAvailable = sorted.length;
  if (barsAvailable === 0 || sorted[barsAvailable - 1]?.trade_date !== asOfTradeDate) {
    return emptyContext(asOfTradeDate, barsAvailable, reason);
  }
  for (let i = 1; i < barsAvailable; i++) {
    if (sorted[i].trade_date === sorted[i - 1].trade_date) {
      return emptyContext(asOfTradeDate, barsAvailable, 'DUPLICATE_TRADE_DATE');
    }
  }
  const baseAdj = sorted[barsAvailable - 1].adj_factor;
  if (!isPositive(baseAdj)) {
    return emptyContext(asOfTradeDate, barsAvailable, reason);
  }

  const qfqCloses: number[] = [];
  const qfqHighs: number[] = [];
  const qfqLows: number[] = [];
  let ohlcValid = true;
  for (const bar of sorted) {
    if (!isPositive(bar.adj_factor) || !isPositive(bar.close)) {
      return emptyContext(asOfTradeDate, barsAvailable, reason);
    }
    const scale = bar.adj_factor / baseAdj;
    const c = bar.close * scale;
    if (!isPositive(c)) return emptyContext(asOfTradeDate, barsAvailable, reason);
    qfqCloses.push(c);
    if (
      isPositive(bar.open)
      && isPositive(bar.high)
      && isPositive(bar.low)
      && bar.high >= Math.max(bar.open, bar.close)
      && bar.low <= Math.min(bar.open, bar.close)
    ) {
      qfqHighs.push(bar.high * scale);
      qfqLows.push(bar.low * scale);
    } else {
      ohlcValid = false;
    }
  }

  const t = qfqCloses.length - 1;
  const closeRaw = qfqCloses[t];
  const ma5Raw = qfqCloses.length >= 5 ? sma(qfqCloses, 5)[t] : null;
  const ma20Raw = qfqCloses.length >= 20 ? sma(qfqCloses, 20)[t] : null;
  const ma60Raw = qfqCloses.length >= 60 ? sma(qfqCloses, 60)[t] : null;

  const ret5 = qfqCloses.length >= 6 ? roundTo(((closeRaw / qfqCloses[t - 5]) - 1) * 100, 2) : null;
  const ret20 = qfqCloses.length >= 21 ? roundTo(((closeRaw / qfqCloses[t - 20]) - 1) * 100, 2) : null;
  const ret60 = qfqCloses.length >= 61 ? roundTo(((closeRaw / qfqCloses[t - 60]) - 1) * 100, 2) : null;
  const rel20 = ret20 !== null && benchmarkRet20d !== null ? roundTo(ret20 - benchmarkRet20d, 2) : null;

  let volRatio5_20: number | null = null;
  let volRatio1_20: number | null = null;
  if (sorted.length >= 20) {
    const last20Vols = sorted.slice(-20).map(b => b.vol);
    if (last20Vols.every(isNonNegative)) {
      const vols = last20Vols as number[];
      const volMa20 = vols.reduce((sum, v) => sum + v, 0) / 20;
      const volMa5 = vols.slice(-5).reduce((sum, v) => sum + v, 0) / 5;
      if (volMa20 > 0) {
        volRatio5_20 = roundTo(volMa5 / volMa20, 2);
        volRatio1_20 = roundTo(vols[19] / volMa20, 2);
      }
    }
  }

  let rsi14Val: number | null = null;
  if (qfqCloses.length >= 15) {
    const r = rsi(qfqCloses, 14)[t];
    if (Number.isFinite(r)) rsi14Val = roundTo(r, 2);
  }

  let atrPctVal: number | null = null;
  if (ohlcValid && qfqCloses.length >= 15) {
    const a = atr(qfqHighs, qfqLows, qfqCloses, 14)[t];
    if (Number.isFinite(a) && a >= 0) atrPctVal = roundTo((a / closeRaw) * 100, 2);
  }

  const base: Omit<InstrumentTechnicalContext, 'summary_zh'> = {
    as_of_trade_date: asOfTradeDate,
    bars_available: barsAvailable,
    close_cny: roundTo(closeRaw, 4),
    ma5_cny: ma5Raw !== null && Number.isFinite(ma5Raw) ? roundTo(ma5Raw, 4) : null,
    ma20_cny: ma20Raw !== null && Number.isFinite(ma20Raw) ? roundTo(ma20Raw, 4) : null,
    ma60_cny: ma60Raw !== null && Number.isFinite(ma60Raw) ? roundTo(ma60Raw, 4) : null,
    above_ma5: ma5Raw !== null && Number.isFinite(ma5Raw) ? closeRaw >= ma5Raw : null,
    above_ma20: ma20Raw !== null && Number.isFinite(ma20Raw) ? closeRaw >= ma20Raw : null,
    above_ma60: ma60Raw !== null && Number.isFinite(ma60Raw) ? closeRaw >= ma60Raw : null,
    dist_ma20_pct: pctDiff(closeRaw, ma20Raw),
    dist_ma60_pct: pctDiff(closeRaw, ma60Raw),
    ret_5d_pct: ret5,
    ret_20d_pct: ret20,
    ret_60d_pct: ret60,
    rel_csi300_20d_pct: rel20,
    vol_ratio_5_20: volRatio5_20,
    vol_ratio_1_20: volRatio1_20,
    rsi14: rsi14Val,
    atr_pct: atrPctVal,
    macd_phase: null,
    technical_regime: null,
    regime_status: 'NOT_READY',
    regime_reason: reason,
  };
  return { ...base, summary_zh: buildSummaryZh(base) };
}

function buildContextForCode(
  marketDb: DatabaseSync | null | undefined,
  tsCode: string,
  asOfTradeDate: string | null,
  benchmarkRet20d: number | null,
): InstrumentTechnicalContext {
  if (!marketDb || !asOfTradeDate) {
    return emptyContext(asOfTradeDate, 0, !asOfTradeDate ? 'INVALID_AS_OF' : 'MARKET_DB_UNAVAILABLE');
  }
  const bars = loadInstrumentBars(marketDb, tsCode, asOfTradeDate);
  const snapshot = buildEtfTechnicalSnapshot(bars, asOfTradeDate);
  if (snapshot.status !== 'READY') {
    if (snapshot.reason === 'INSUFFICIENT_BARS') {
      return buildPartialContext(bars, asOfTradeDate, benchmarkRet20d, snapshot.reason);
    }
    return emptyContext(asOfTradeDate, bars.length, snapshot.reason);
  }

  const qfq = buildQfqOhlcv(bars, asOfTradeDate);
  if (qfq.status !== 'READY') {
    return emptyContext(asOfTradeDate, bars.length, qfq.reason);
  }
  const closes = qfq.bars.map(b => b.close);
  const vols = qfq.bars.map(b => b.vol);
  const t = closes.length - 1;
  const volMa20 = sma(vols, 20)[t];
  const volRatio1_20 = Number.isFinite(volMa20) && volMa20 > 0 ? roundTo(vols[t] / volMa20, 2) : null;
  const ret5 = roundTo(((closes[t] / closes[t - 5]) - 1) * 100, 2);
  const ret20 = roundTo(((closes[t] / closes[t - 20]) - 1) * 100, 2);
  const ret60 = roundTo(((closes[t] / closes[t - 60]) - 1) * 100, 2);
  const rel20 = benchmarkRet20d !== null ? roundTo(ret20 - benchmarkRet20d, 2) : null;

  const base: Omit<InstrumentTechnicalContext, 'summary_zh'> = {
    as_of_trade_date: asOfTradeDate,
    bars_available: snapshot.bars_used,
    close_cny: roundTo(snapshot.close, 4),
    ma5_cny: roundTo(snapshot.ma5, 4),
    ma20_cny: roundTo(snapshot.ma20, 4),
    ma60_cny: roundTo(snapshot.ma60, 4),
    above_ma5: snapshot.close >= snapshot.ma5,
    above_ma20: snapshot.close >= snapshot.ma20,
    above_ma60: snapshot.close >= snapshot.ma60,
    dist_ma20_pct: pctDiff(snapshot.close, snapshot.ma20),
    dist_ma60_pct: pctDiff(snapshot.close, snapshot.ma60),
    ret_5d_pct: ret5,
    ret_20d_pct: ret20,
    ret_60d_pct: ret60,
    rel_csi300_20d_pct: rel20,
    vol_ratio_5_20: snapshot.vol_ratio_5_20 !== null ? roundTo(snapshot.vol_ratio_5_20, 2) : null,
    vol_ratio_1_20: volRatio1_20,
    rsi14: roundTo(snapshot.rsi14, 2),
    atr_pct: roundTo(snapshot.atr_pct * 100, 2),
    macd_phase: snapshot.macd_phase,
    technical_regime: snapshot.technical_regime,
    regime_status: 'READY',
    regime_reason: null,
  };
  return { ...base, summary_zh: buildSummaryZh(base) };
}

/**
 * Pure read-only advisory technical context for holdings and candidate legs.
 * Never touches strategy decisions, orders, target weights, or risk anchors.
 */
export function buildInstrumentTechnicalContext(
  marketDb: DatabaseSync | null | undefined,
  tsCodes: readonly string[],
  asOfTradeDate: string | null,
): InstrumentTechnicalAdvisory {
  const uniqueCodes = [...new Set(tsCodes.map(c => String(c ?? '').trim().toUpperCase()).filter(Boolean))].sort();
  const benchmarkRet20d = loadBenchmarkRet20d(marketDb, asOfTradeDate);
  const byCode: Record<string, InstrumentTechnicalContext> = {};
  for (const tsCode of uniqueCodes) {
    byCode[tsCode] = buildContextForCode(marketDb, tsCode, asOfTradeDate, benchmarkRet20d);
  }
  return {
    schema: TECHNICAL_ADVISORY_SCHEMA,
    advisory_only: true,
    affects_v341_orders: false,
    as_of_trade_date: asOfTradeDate,
    benchmark_code: '000300.SH',
    benchmark_ret_20d_pct: benchmarkRet20d,
    by_code: byCode,
  };
}
