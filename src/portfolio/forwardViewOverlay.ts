import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { FundamentalEnvelopeState } from '../ashare/fundamentalRegime.js';
import { portfolioTableExists } from './db.js';
import type { CircuitBreakerStatus } from './circuitBreakerTypes.js';

export type FvoStatus = 'ACTIVE' | 'REVOKED' | 'EXPIRED';

/**
 * 回撤控制口径（与 v3Policy.drawdown_control_mode 同构）。
 *
 * `HARD_STEP_LOCK` 是旧版单锚口径：P0 判定读取全历史真实峰值回撤 `hwmDrawdownBps`。
 * `TWO_STAGE_GRADUAL`（v3.4.1 签发口径）与 `CPPI_F15_M5` 一律以工作高水位回撤
 * `workHwmDrawdownBps` 为准——真实峰值只展示、不参与风控比较，否则历史深亏账户的
 * 正向 FVO 会被永久锁死（RC-4 根因）。
 */
export type DrawdownControlMode = 'HARD_STEP_LOCK' | 'TWO_STAGE_GRADUAL' | 'CPPI_F15_M5';

/** v3.4.1 签发缺省：工作高水位回撤达到 800bps（-8%）即触发 L1 警戒。 */
export const DEFAULT_L1_WARN_DRAWDOWN_BPS = 800;

export interface ForwardViewOverlayRow {
  overlay_id: string;
  account_id: string;
  created_date: string;
  expires_trade_date: string;
  equity_delta_bps: number;
  invalidation_rule_json: string;
  thesis_summary: string;
  status: FvoStatus;
}

export interface SetForwardViewOverlayInput {
  overlayId?: string;
  accountId: string;
  createdDate: string;
  expiresTradeDate: string;
  equityDeltaBps: number;
  invalidationRuleJson: string;
  thesisSummary: string;
}

export interface EvaluatedFvoState {
  active_row: ForwardViewOverlayRow | null;
  raw_delta_bps: number;
  effective_delta_bps: number;
  attribution_60d_bps: number | null;
  band_halved: boolean;
  max_abs_delta_bps: number;
  zeroed_reason: string | null;
  summary_zh: string;
}

function utcDateMs(value: string): number | null {
  if (!/^(?!0000)\d{8}$/.test(value)) return null;
  const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
  const day = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === iso ? day.getTime() : null;
}

function verifyOverlayTtl(marketDb: DatabaseSync | null | undefined, from: string, to: string, span: number): void {
  // At most one exchange session per calendar day. Short spans are safe without
  // a calendar; longer spans need evidence, not an estimate or a partial count.
  if (span <= 20) return;
  if (!marketDb || !portfolioTableExists(marketDb, 'trade_cal')) throw new Error('fvo_trade_calendar_incomplete');
  const rows = marketDb.prepare(`
    SELECT cal_date, is_open, pretrade_date FROM trade_cal
    WHERE cal_date > ? AND cal_date <= ? ORDER BY cal_date
  `).all(from, to) as { cal_date: string; is_open: number; pretrade_date: string | null }[];
  const open = rows.filter(row => row.is_open === 1);
  if (open.length > 20) throw new Error(`fvo_ttl_exceeds_20_trade_days:${open.length}`);
  const complete = rows.length === span && rows.every(row => utcDateMs(row.cal_date) !== null && (row.is_open === 0 || row.is_open === 1));
  // An exchange previous-session chain ending at the expiry also proves the count
  // when the calendar stores open days only.
  const chained = open.length > 0 && open.at(-1)?.cal_date === to && open.every((row, i) => {
    const previous = row.pretrade_date;
    return previous !== null && utcDateMs(previous) !== null && previous < row.cal_date
      && (i === 0 ? previous <= from : previous === open[i - 1].cal_date);
  });
  if (!complete && !chained) throw new Error('fvo_trade_calendar_incomplete');
}

/**
 * 录入纯标量前瞻主观叠加层（FVO）。
 * 硬校验：±1000bps、TTL<=20 交易日、必填 JSON 证伪条件与摘要，严禁任何 style_tilt 字段。
 */
export function setForwardViewOverlay(
  portfolioDb: DatabaseSync,
  input: SetForwardViewOverlayInput,
  marketDb?: DatabaseSync | null,
): ForwardViewOverlayRow {
  const accountId = input.accountId.trim();
  if (!accountId) throw new Error('fvo_invalid_account_id');
  const createdMs = utcDateMs(input.createdDate);
  const expiresMs = utcDateMs(input.expiresTradeDate);
  if (createdMs === null) throw new Error('fvo_invalid_created_date');
  if (expiresMs === null || expiresMs < createdMs) throw new Error('fvo_invalid_expires_trade_date');
  if (!Number.isSafeInteger(input.equityDeltaBps) || input.equityDeltaBps < -1000 || input.equityDeltaBps > 1000) {
    throw new Error('fvo_equity_delta_bps_out_of_range');
  }
  verifyOverlayTtl(marketDb, input.createdDate, input.expiresTradeDate, (expiresMs - createdMs) / 86_400_000);
  const thesis = input.thesisSummary.trim();
  if (!thesis) throw new Error('fvo_missing_thesis_summary');
  const invRaw = input.invalidationRuleJson.trim();
  if (!invRaw) throw new Error('fvo_missing_invalidation_rule_json');
  let parsedInv: unknown;
  try {
    parsedInv = JSON.parse(invRaw);
  } catch {
    throw new Error('fvo_invalid_invalidation_rule_json');
  }
  if (!parsedInv || typeof parsedInv !== 'object' || Object.keys(parsedInv as Record<string, unknown>).length === 0) {
    throw new Error('fvo_empty_invalidation_rule_json');
  }

  const overlayId = input.overlayId?.trim() || `fvo-${input.createdDate}-${randomUUID().slice(0, 8)}`;
  const row: ForwardViewOverlayRow = {
    overlay_id: overlayId,
    account_id: accountId,
    created_date: input.createdDate,
    expires_trade_date: input.expiresTradeDate,
    equity_delta_bps: input.equityDeltaBps,
    invalidation_rule_json: JSON.stringify(parsedInv),
    thesis_summary: thesis,
    status: 'ACTIVE',
  };

  portfolioDb.exec('BEGIN IMMEDIATE');
  try {
    portfolioDb.prepare(
      "UPDATE forward_view_overlay SET status = 'REVOKED' WHERE account_id = ? AND status = 'ACTIVE'",
    ).run(accountId);
    portfolioDb.prepare(`
      INSERT INTO forward_view_overlay (
        overlay_id, account_id, created_date, expires_trade_date,
        equity_delta_bps, invalidation_rule_json, thesis_summary, status
      ) VALUES (?,?,?,?,?,?,?,?)
    `).run(
      row.overlay_id,
      row.account_id,
      row.created_date,
      row.expires_trade_date,
      row.equity_delta_bps,
      row.invalidation_rule_json,
      row.thesis_summary,
      row.status,
    );
    portfolioDb.exec('COMMIT');
  } catch (err) {
    portfolioDb.exec('ROLLBACK');
    throw err;
  }
  return row;
}

export function revokeForwardViewOverlay(
  portfolioDb: DatabaseSync,
  options: { accountId: string; overlayId?: string },
): { revoked_count: number; overlay_id: string | null } {
  const accountId = options.accountId.trim();
  if (!accountId) throw new Error('fvo_invalid_account_id');
  const info = options.overlayId?.trim()
    ? portfolioDb.prepare(
        "UPDATE forward_view_overlay SET status = 'REVOKED' WHERE account_id = ? AND overlay_id = ? AND status = 'ACTIVE'",
      ).run(accountId, options.overlayId.trim())
    : portfolioDb.prepare(
        "UPDATE forward_view_overlay SET status = 'REVOKED' WHERE account_id = ? AND status = 'ACTIVE'",
      ).run(accountId);
  return {
    revoked_count: Number(info.changes ?? 0),
    overlay_id: options.overlayId?.trim() ?? null,
  };
}

export function listForwardViewOverlays(
  portfolioDb: DatabaseSync | null | undefined,
  accountId: string,
  options: { activeOnly?: boolean } = {},
): ForwardViewOverlayRow[] {
  if (!portfolioDb || !portfolioTableExists(portfolioDb, 'forward_view_overlay')) return [];
  const sql = options.activeOnly
    ? "SELECT * FROM forward_view_overlay WHERE account_id = ? AND status = 'ACTIVE' ORDER BY created_date DESC, rowid DESC"
    : 'SELECT * FROM forward_view_overlay WHERE account_id = ? ORDER BY created_date DESC, rowid DESC';
  return portfolioDb.prepare(sql).all(accountId) as unknown as ForwardViewOverlayRow[];
}

export interface EvaluateFvoInput {
  portfolioDb?: DatabaseSync | null;
  accountId: string;
  asOf: string;
  circuitBreakerStatus: CircuitBreakerStatus;
  hwmDrawdownBps: number;
  workHwmDrawdownBps: number;
  b1State: FundamentalEnvelopeState;
  attribution60dBps?: number | null;
  /**
   * 当前回撤控制口径；缺省按 v3.4.1 的渐进口径（只在 HARD_STEP_LOCK 下读真实峰值回撤）。
   */
  drawdownControlMode?: DrawdownControlMode;
  /** L1 警戒回撤（bps）；缺省 800（v3.4.1 签发值）。 */
  l1WarnDrawdownBps?: number;
  /** 可选直接注入（用于黄金夹具测试，不写库）。 */
  overrideOverlay?: Partial<ForwardViewOverlayRow> | null;
}

/**
 * P0_L1_OR_LOCK 判定的唯一实现（对齐 v34_reference_engine.py:184）：
 * - 熔断状态非 NORMAL；
 * - 回撤口径为 HARD_STEP_LOCK 时：真实峰值回撤 >= L1 警戒线；
 * - 其余口径（TWO_STAGE_GRADUAL / CPPI_F15_M5 / 未声明）：只用工作高水位回撤 >= L1 警戒线。
 * 真实峰值永不重锚，只展示；绝不能让它单独把正向 FVO 永久锁死。
 */
export function isFvoPositiveZeroedByP0(input: {
  circuitBreakerStatus: CircuitBreakerStatus;
  hwmDrawdownBps: number;
  workHwmDrawdownBps: number;
  drawdownControlMode?: DrawdownControlMode;
  l1WarnDrawdownBps?: number;
}): boolean {
  const l1Warn = Number.isFinite(input.l1WarnDrawdownBps as number)
    ? Math.max(0, Number(input.l1WarnDrawdownBps))
    : DEFAULT_L1_WARN_DRAWDOWN_BPS;
  if (input.circuitBreakerStatus !== 'NORMAL') return true;
  const drawdownBps = input.drawdownControlMode === 'HARD_STEP_LOCK'
    ? input.hwmDrawdownBps
    : input.workHwmDrawdownBps;
  return Number.isFinite(drawdownBps) && drawdownBps >= l1Warn;
}

/**
 * 纯标量 FVO 评估与硬护栏截断：
 * 1) 默认 0；
 * 2) 过期自动归零；
 * 3) P0 >= 8%（含 L1/L2）或 EXTREME_BUBBLE 时正向 FVO 强制归零；
 * 4) 60d 归因 <= -150bps 时带宽减半至 ±500bps。
 */
export function evaluateForwardViewOverlay(input: EvaluateFvoInput): EvaluatedFvoState {
  let row: ForwardViewOverlayRow | null = null;
  if (input.overrideOverlay !== undefined) {
    if (input.overrideOverlay && input.overrideOverlay.status !== 'REVOKED') {
      row = {
        overlay_id: input.overrideOverlay.overlay_id ?? 'fvo-override',
        account_id: input.overrideOverlay.account_id ?? input.accountId,
        created_date: input.overrideOverlay.created_date ?? input.asOf,
        expires_trade_date: input.overrideOverlay.expires_trade_date ?? input.asOf,
        equity_delta_bps: Number(input.overrideOverlay.equity_delta_bps ?? 0),
        invalidation_rule_json: input.overrideOverlay.invalidation_rule_json ?? '{}',
        thesis_summary: input.overrideOverlay.thesis_summary ?? '测试注入叠加层',
        status: (input.overrideOverlay.status ?? 'ACTIVE') as FvoStatus,
      };
    }
  } else if (input.portfolioDb && portfolioTableExists(input.portfolioDb, 'forward_view_overlay')) {
    const active = input.portfolioDb.prepare(`
      SELECT * FROM forward_view_overlay
      WHERE account_id = ? AND status = 'ACTIVE' AND created_date <= ?
      ORDER BY created_date DESC, rowid DESC
      LIMIT 1
    `).get(input.accountId, input.asOf) as ForwardViewOverlayRow | undefined;
    if (active) row = active;
  }

  const attr60 = input.attribution60dBps ?? null;
  const bandHalved = attr60 !== null && Number.isFinite(attr60) && attr60 <= -150;
  const maxAbs = bandHalved ? 500 : 1000;

  if (!row || row.status !== 'ACTIVE' || row.equity_delta_bps === 0) {
    return {
      active_row: row,
      raw_delta_bps: 0,
      effective_delta_bps: 0,
      attribution_60d_bps: attr60,
      band_halved: bandHalved,
      max_abs_delta_bps: maxAbs,
      zeroed_reason: null,
      summary_zh: '0 主观偏移，纯系统运行',
    };
  }

  const raw = Math.trunc(row.equity_delta_bps);
  if (input.asOf > row.expires_trade_date || input.asOf < row.created_date) {
    return {
      active_row: row,
      raw_delta_bps: raw,
      effective_delta_bps: 0,
      attribution_60d_bps: attr60,
      band_halved: bandHalved,
      max_abs_delta_bps: maxAbs,
      zeroed_reason: 'EXPIRED',
      summary_zh: '0 主观偏移，纯系统运行（前瞻主观偏移已到期自动归零）',
    };
  }

  let eff = Math.max(-maxAbs, Math.min(maxAbs, raw));
  let zeroedReason: string | null = null;
  const p0Hit = isFvoPositiveZeroedByP0({
    circuitBreakerStatus: input.circuitBreakerStatus,
    hwmDrawdownBps: input.hwmDrawdownBps,
    workHwmDrawdownBps: input.workHwmDrawdownBps,
    drawdownControlMode: input.drawdownControlMode,
    l1WarnDrawdownBps: input.l1WarnDrawdownBps,
  });

  if (eff > 0 && p0Hit) {
    eff = 0;
    zeroedReason = 'P0_L1_OR_LOCK';
  } else if (eff > 0 && input.b1State === 'EXTREME_BUBBLE') {
    eff = 0;
    zeroedReason = 'EXTREME_BUBBLE';
  }

  const sign = eff >= 0 ? '+' : '';
  const summaryZh = eff === 0
    ? (zeroedReason === 'P0_L1_OR_LOCK'
        ? '0 主观偏移，纯系统运行（账户回撤达警戒线，正向偏移已强制归零）'
        : zeroedReason === 'EXTREME_BUBBLE'
          ? '0 主观偏移，纯系统运行（估值处于历史极端泡沫，正向偏移已强制归零）'
          : '0 主观偏移，纯系统运行')
    : `前瞻主观标量偏移 ${sign}${(eff / 100).toFixed(1)}%（有效至 ${row.expires_trade_date}${bandHalved ? '；近60日归因触发带宽减半至±5%' : ''}）`;

  return {
    active_row: row,
    raw_delta_bps: raw,
    effective_delta_bps: eff,
    attribution_60d_bps: attr60,
    band_halved: bandHalved,
    max_abs_delta_bps: maxAbs,
    zeroed_reason: zeroedReason,
    summary_zh: summaryZh,
  };
}
