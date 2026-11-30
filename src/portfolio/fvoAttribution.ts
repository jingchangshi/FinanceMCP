/**
 * FVO 近 60 个开市交易日归因（纯计算、只读、无时钟、无副作用）。
 *
 * 经济含义：逐日回放“前一日生效的前瞻主观标量偏移（effective_delta_bps_{t-1}）”
 * 乘以“双锚基准次日日收益（0.5 × 沪深300 + 0.5 × 中证500）”，把 60 个交易日的
 * 归因超额贡献累加为 bps。结果 <= -150bps 时，forwardViewOverlay 的允许带宽
 * 自动减半至 ±500bps（v3.4.1 法定熔断，不引入任何新参数）。
 *
 * 口径与边界：
 * - 只回放数据库中仍为 ACTIVE、且 created_date <= t-1 <= expires_trade_date 的叠加层；
 *   REVOKED（含被新叠加层替换）与已过期的记录一律不参与回放（状态约束）。
 * - effective_delta_bps 只做创建/过期/状态约束与 ±1000bps 法定边界截断；P0/泡沫
 *   归零依赖账户当日回撤与估值，不参与历史归因（否则会用未来信息污染归因）。
 * - 近 60 日窗口内没有任何生效 FVO => 0；市场指数库不可用（缺库/缺 index_daily/
 *   有效交易日不足 2 天）=> null，绝不臆造 0。
 */

import type { DatabaseSync } from 'node:sqlite';
import { portfolioTableExists } from './db.js';

/** 归因窗口：截至 asOf 的最近 60 个开市交易日（另取 1 个前导日作为 t-1 锚）。 */
export const FVO_ATTRIBUTION_WINDOW_TRADING_DAYS = 60;

/** v3.4.1 法定：近 60 日归因 <= -150bps 时带宽减半至 ±500bps。 */
export const FVO_ATTRIBUTION_BAND_HALVING_BPS = -150;

const FVO_MAX_ABS_DELTA_BPS = 1000;

const ANCHOR_TS_CODES = ['000300.SH', '000905.SH'] as const;

export interface ComputeFvoAttributionInput {
  portfolioDb: DatabaseSync | null | undefined;
  marketDb: DatabaseSync | null | undefined;
  accountId: string;
  asOf: string;
}

interface FvoReplayRow {
  rowid: number;
  created_date: string;
  expires_trade_date: string;
  equity_delta_bps: number;
  status: string;
}

function sqliteTableExists(db: DatabaseSync, name: string): boolean {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  } catch {
    return false;
  }
}

/** 截至 end（含）最近 count 个开市交易日，升序返回；无法确定时返回 null。 */
function openTradeDays(db: DatabaseSync, end: string, count: number): string[] | null {
  try {
    if (sqliteTableExists(db, 'trade_cal')) {
      const rows = db.prepare(
        'SELECT cal_date FROM trade_cal WHERE is_open = 1 AND cal_date <= ? ORDER BY cal_date DESC LIMIT ?',
      ).all(end, count) as { cal_date?: string }[];
      const days = rows.map(r => String(r.cal_date)).filter(d => /^\d{8}$/.test(d)).reverse();
      if (days.length > 0) return days;
    }
    if (sqliteTableExists(db, 'index_daily')) {
      const rows = db.prepare(
        "SELECT DISTINCT trade_date FROM index_daily WHERE ts_code = '000300.SH' AND trade_date <= ? ORDER BY trade_date DESC LIMIT ?",
      ).all(end, count) as { trade_date?: string }[];
      const days = rows.map(r => String(r.trade_date)).filter(d => /^\d{8}$/.test(d)).reverse();
      if (days.length > 0) return days;
    }
  } catch {
    return null;
  }
  return null;
}

/** 取指定指数在 [from..to] 的收盘价序列（按日期升序，缺失日不在返回中）。 */
function loadIndexCloses(
  db: DatabaseSync,
  tsCode: string,
  from: string,
  to: string,
): Map<string, number> {
  const out = new Map<string, number>();
  try {
    const rows = db.prepare(
      'SELECT trade_date, close FROM index_daily WHERE ts_code = ? AND trade_date >= ? AND trade_date <= ? AND close > 0 ORDER BY trade_date ASC',
    ).all(tsCode, from, to) as { trade_date?: string; close?: number }[];
    for (const row of rows) {
      const date = String(row.trade_date ?? '');
      const close = Number(row.close);
      if (/^\d{8}$/.test(date) && Number.isFinite(close) && close > 0) out.set(date, close);
    }
  } catch {
    // 缺表/缺列按不可用处理，由调用方统一给出 null。
  }
  return out;
}

/** 前一日 t-1 生效的 FVO 有效偏移（扣除状态与过期）；无生效记录返回 0。 */
function effectiveDeltaOnDay(rows: FvoReplayRow[], day: string): number {
  let chosen: FvoReplayRow | null = null;
  for (const row of rows) {
    if (row.status !== 'ACTIVE') continue;
    if (row.created_date > day || day > row.expires_trade_date) continue;
    // 同日多次生效时以插入序（rowid）判定“后来者覆盖”，避免 created_date 相等时
    // 取到当日已被覆盖的旧行（生产 setForwardViewOverlay 会先 REVOKE 旧 ACTIVE，
    // 此处仅防御绕过该写入路径的脏数据）。
    if (!chosen || row.created_date > chosen.created_date
      || (row.created_date === chosen.created_date && row.rowid > chosen.rowid)) chosen = row;
  }
  if (!chosen) return 0;
  const raw = Math.trunc(Number(chosen.equity_delta_bps) || 0);
  return Math.max(-FVO_MAX_ABS_DELTA_BPS, Math.min(FVO_MAX_ABS_DELTA_BPS, raw));
}

/**
 * 60 日 FVO 归因（bps）。近 60 日无生效 FVO 返回 0；市场指数库不可用返回 null。
 */
export function computeFvoAttribution60dBps(opts: ComputeFvoAttributionInput): number | null {
  const { portfolioDb, marketDb, accountId, asOf } = opts;
  if (!portfolioDb || !accountId || !/^\d{8}$/.test(String(asOf))) return 0;
  if (!portfolioTableExists(portfolioDb, 'forward_view_overlay')) return 0;

  let rows: FvoReplayRow[];
  try {
    rows = portfolioDb.prepare(`
      SELECT rowid AS rowid, created_date, expires_trade_date, equity_delta_bps, status
      FROM forward_view_overlay
      WHERE account_id = ? AND created_date <= ?
      ORDER BY created_date ASC, rowid ASC
    `).all(accountId, asOf) as unknown as FvoReplayRow[];
  } catch {
    return 0;
  }
  const activeRows = rows.filter(row => row.status === 'ACTIVE');
  if (activeRows.length === 0) return 0;

  if (!marketDb || !sqliteTableExists(marketDb, 'index_daily')) return null;

  const days = openTradeDays(marketDb, asOf, FVO_ATTRIBUTION_WINDOW_TRADING_DAYS + 1);
  if (!days || days.length < 2) return null;

  const from = days[0];
  const to = days[days.length - 1];
  const hs300 = loadIndexCloses(marketDb, ANCHOR_TS_CODES[0], from, to);
  const csi500 = loadIndexCloses(marketDb, ANCHOR_TS_CODES[1], from, to);
  if (hs300.size < 2 || csi500.size < 2) return null;

  // days[0] 只作为第一个回放日的 t-1 锚，不计入 60 日窗口。
  let totalBps = 0;
  let anyEffectiveDay = false;
  for (let i = 1; i < days.length; i += 1) {
    const day = days[i];
    const prevDay = days[i - 1];
    const delta = effectiveDeltaOnDay(activeRows, prevDay);
    if (delta === 0) continue;
    const hsPrev = hs300.get(prevDay);
    const hsNow = hs300.get(day);
    const csiPrev = csi500.get(prevDay);
    const csiNow = csi500.get(day);
    if (!hsPrev || !hsNow || !csiPrev || !csiNow) continue;
    const anchorReturn = 0.5 * (hsNow / hsPrev - 1) + 0.5 * (csiNow / csiPrev - 1);
    totalBps += delta * anchorReturn;
    anyEffectiveDay = true;
  }

  return anyEffectiveDay ? Math.round(totalBps) : 0;
}
