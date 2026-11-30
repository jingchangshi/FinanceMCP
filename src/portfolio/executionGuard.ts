/**
 * 盘前计划腿的双向盘中执行护栏（OrderExecutionGuard）——纯函数 SSOT。
 *
 * v3.4.1 的午间检查只做“防追高”（买入方向），对防御性卖出没有反向约束：
 * 当大盘盘中出现放量推力反转、标的收复 20 日线时，机械执行午间的防御性卖单
 * 正好把仓位卖在日内低点（反顺周期踏空）。本模块把双向护栏做成显式声明：
 *
 * - 买入腿：参考价上方最大追价 +2.0%、跨境/场内 ETF 实时溢价上限 +2.5%、
 *   净值滞后上限 3 个交易日；
 * - 防御/收敛卖出腿（回撤压降、目标对齐、均线离场）：`suspend_sell_on_reclaim`
 *   —— 标的盘中收复 20 日线，且大盘双锚盘中涨幅与量能节奏同时达到推力阈值时，
 *   暂停卖出并等待 14:45–15:00 收盘确认，避免午间诱空误操作。
 *
 * 所有阈值都随计划腿持久化到日报（`execution_guard`），午间检查直接消费，
 * 不再在多个文件里各写一套 magic number。缺少护栏字段的 v3.4.1 旧日报由
 * `executionGuardForLeg` 按方向与原因码回退缺省值，保证向后兼容。
 */

export interface BuyExecutionGuard {
  /** 相对昨收参考价的买入追高上限（%）。 */
  max_ref_gap_pct: number;
  /** 场内/跨境 ETF 实时溢价上限（%）；非 ETF 不适用。 */
  max_etf_premium_pct: number;
  /** 基金净值滞后交易日上限；超过即禁买。 */
  max_nav_lag_trade_days: number;
}

export interface SuspendSellOnReclaimGuard {
  enabled: boolean;
  /** 是否要求标的盘中收复 20 日线。 */
  reclaim_ma20: boolean;
  /** 大盘双锚盘中最大涨幅阈值（%）。 */
  anchor_min_gain_pct: number;
  /** 大盘双锚盘中最大量能节奏阈值（预估全天成交额 / 20 日均额，倍）。 */
  anchor_min_vol_pace: number;
}

export interface SellExecutionGuard {
  suspend_sell_on_reclaim: SuspendSellOnReclaimGuard | null;
}

export interface OrderExecutionGuard {
  buy?: BuyExecutionGuard;
  sell?: SellExecutionGuard;
}

/** v3.4.1 签发基线：买入防追高 +2.0%、跨境溢价 +2.5%、净值滞后 3 个交易日。 */
export const DEFAULT_BUY_EXECUTION_GUARD: Readonly<BuyExecutionGuard> = Object.freeze({
  max_ref_gap_pct: 2.0,
  max_etf_premium_pct: 2.5,
  max_nav_lag_trade_days: 3,
});

/** v3.4.1 签发基线：双锚推力反转阈值（涨幅 2.0%、量能节奏 1.30 倍）。 */
export const DEFAULT_SUSPEND_SELL_ON_RECLAIM: Readonly<SuspendSellOnReclaimGuard> = Object.freeze({
  enabled: true,
  reclaim_ma20: true,
  anchor_min_gain_pct: 2.0,
  anchor_min_vol_pace: 1.30,
});

/** 防御性/收敛型卖出原因码：只对这些卖出做“推力反转暂停”，硬止损与熔断清零不豁免。 */
export const DEFENSIVE_CONVERGENCE_SELL_REASON_CODES: readonly string[] = Object.freeze([
  'P0_DRAWDOWN_GRADUAL_CAP',
  'P3_REGIME_ALIGN_TRIM_OVERWEIGHT',
  'P3_REGIME_ALIGN_CLEAR_NON_TARGET',
  'P1_MA20_EXIT',
  'P1_TRAILING_MA20_STOP',
]);

/**
 * 纪律优先卖出原因码：硬止损与 L2 熔断清零永不因盘中反抽暂停。
 * 合并腿只要包含任一此类原因码，整条腿都不得套用暂停护栏。
 */
export function isDisciplineOnlySellReasonCode(reasonCode: string): boolean {
  return reasonCode === 'P1_HARD_STOP_8PCT' || reasonCode.startsWith('P0_CIRCUIT_BREAKER');
}

export function buyExecutionGuard(overrides: Partial<BuyExecutionGuard> = {}): BuyExecutionGuard {
  return { ...DEFAULT_BUY_EXECUTION_GUARD, ...overrides };
}

export function suspendSellOnReclaimGuard(
  overrides: Partial<SuspendSellOnReclaimGuard> = {},
): SuspendSellOnReclaimGuard {
  return { ...DEFAULT_SUSPEND_SELL_ON_RECLAIM, ...overrides };
}

/** 防御/收敛卖出腿的标准护栏；非防御卖出（含硬止损与熔断清零）返回 null。 */
export function sellExecutionGuardForReasonCodes(
  reasonCodes: readonly string[],
): SellExecutionGuard | null {
  const codes = reasonCodes
    .flatMap(code => String(code ?? '').split('+'))
    .map(code => code.trim())
    .filter(Boolean);
  // 纪律优先：合并腿只要含硬止损/熔断清零，就整条腿不暂停。
  if (codes.some(isDisciplineOnlySellReasonCode)) return null;
  const defensive = codes.some(code => DEFENSIVE_CONVERGENCE_SELL_REASON_CODES.includes(code));
  return defensive ? { suspend_sell_on_reclaim: suspendSellOnReclaimGuard() } : null;
}

export function sellExecutionGuardForReasonCode(reasonCode: string | null | undefined): SellExecutionGuard | null {
  return reasonCode ? sellExecutionGuardForReasonCodes([reasonCode]) : null;
}

/**
 * 读取并校验日报腿上的 `execution_guard`（容忍旧 JSON / 非法值）。
 * 返回 null 表示没有可用护栏，调用方再按方向与原因码回退缺省值。
 */
export function normalizeExecutionGuard(raw: unknown): OrderExecutionGuard | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  const out: OrderExecutionGuard = {};
  const buy = candidate.buy;
  if (buy && typeof buy === 'object') {
    const b = buy as Record<string, unknown>;
    const maxRef = numberOrNull(b.max_ref_gap_pct);
    const maxPremium = numberOrNull(b.max_etf_premium_pct);
    const maxLag = numberOrNull(b.max_nav_lag_trade_days);
    if (maxRef !== null || maxPremium !== null || maxLag !== null) {
      out.buy = buyExecutionGuard({
        ...(maxRef !== null ? { max_ref_gap_pct: maxRef } : {}),
        ...(maxPremium !== null ? { max_etf_premium_pct: maxPremium } : {}),
        ...(maxLag !== null ? { max_nav_lag_trade_days: maxLag } : {}),
      });
    }
  }
  const sell = candidate.sell;
  if (sell && typeof sell === 'object') {
    const s = sell as Record<string, unknown>;
    const reclaim = s.suspend_sell_on_reclaim;
    if (reclaim && typeof reclaim === 'object') {
      const r = reclaim as Record<string, unknown>;
      const minGain = numberOrNull(r.anchor_min_gain_pct);
      const minPace = numberOrNull(r.anchor_min_vol_pace);
      out.sell = {
        suspend_sell_on_reclaim: suspendSellOnReclaimGuard({
          enabled: r.enabled !== false,
          reclaim_ma20: r.reclaim_ma20 !== false,
          ...(minGain !== null ? { anchor_min_gain_pct: minGain } : {}),
          ...(minPace !== null ? { anchor_min_vol_pace: minPace } : {}),
        }),
      };
    } else if (reclaim === null) {
      out.sell = { suspend_sell_on_reclaim: null };
    }
  }
  return out.buy || out.sell ? out : null;
}

export interface LegGuardHints {
  side: 'SELL' | 'BUY';
  reason?: string | null;
  execution_guard?: unknown;
}

/**
 * 计划腿生效护栏：
 * 1. 卖出腿若含硬止损/熔断清零原因码，一律不声明暂停护栏（纪律优先，即使旧数据误带）；
 * 2. 优先使用日报持久化的 `execution_guard`；
 * 3. 缺失时，买入腿套用缺省买入护栏；
 * 4. 缺失时，防御/收敛卖出原因码套用缺省“推力反转暂停”护栏；
 * 5. 其余（熔断清零、状态机减仓、国债融资）不暂停。
 */
export function executionGuardForLeg(leg: LegGuardHints): OrderExecutionGuard | null {
  const codes = String(leg.reason ?? '').split('+').map(code => code.trim()).filter(Boolean);
  if (leg.side === 'SELL' && codes.some(isDisciplineOnlySellReasonCode)) return null;
  const normalized = normalizeExecutionGuard(leg.execution_guard);
  if (normalized) return normalized;
  if (leg.side === 'BUY') return { buy: buyExecutionGuard() };
  const sell = sellExecutionGuardForReasonCodes(codes);
  return sell ? { sell } : null;
}

export type BuyExecutionCheckStatus =
  | 'QUOTE_MISSING'
  | 'WITHIN_BUY_ZONE'
  | 'CAUTION_NEAR_2PCT'
  | 'SKIP_CHASE_ABOVE_2PCT'
  | 'BLOCKED_ETF_PREMIUM_OR_STALE_NAV';

export interface BuyExecutionGuardInput {
  livePriceCny: number | null;
  /** 昨夜计划参考价（元）；缺失时不做追高判断。 */
  refPriceCny: number | null;
  isEtf: boolean;
  /** 最新单位净值信息；非 ETF 传 null。 */
  nav?: { unit_nav: number; lag_trade_days: number | null } | null;
  guard?: BuyExecutionGuard | null;
}

export interface BuyExecutionGuardResult {
  status: BuyExecutionCheckStatus;
  guard: BuyExecutionGuard;
  gap_from_ref_pct: number | null;
  live_premium_pct: number | null;
  premium_blocked: boolean;
  nav_lag_trade_days: number | null;
}

export function evaluateBuyExecutionGuard(input: BuyExecutionGuardInput): BuyExecutionGuardResult {
  const guard = input.guard ?? buyExecutionGuard();
  const gap = pctDiff(input.livePriceCny, input.refPriceCny);
  const premium = input.isEtf && input.nav ? pctDiff(input.livePriceCny, input.nav.unit_nav) : null;
  const lag = input.isEtf ? (input.nav?.lag_trade_days ?? null) : null;
  const premiumBlocked = Boolean(
    (premium !== null && premium > guard.max_etf_premium_pct)
    || (lag !== null && lag > guard.max_nav_lag_trade_days),
  );
  let status: BuyExecutionCheckStatus;
  if (input.livePriceCny === null || !(input.livePriceCny > 0)) {
    status = 'QUOTE_MISSING';
  } else if (premiumBlocked) {
    status = 'BLOCKED_ETF_PREMIUM_OR_STALE_NAV';
  } else if (gap !== null && gap > guard.max_ref_gap_pct) {
    status = 'SKIP_CHASE_ABOVE_2PCT';
  } else if (gap !== null && gap > guard.max_ref_gap_pct / 2) {
    status = 'CAUTION_NEAR_2PCT';
  } else {
    status = 'WITHIN_BUY_ZONE';
  }
  return {
    status,
    guard,
    gap_from_ref_pct: gap,
    live_premium_pct: premium,
    premium_blocked: premiumBlocked,
    nav_lag_trade_days: lag,
  };
}

export type SellExecutionCheckStatus = 'QUOTE_MISSING' | 'SELL_CHECK_ORDER' | 'SUSPEND_SELL_ON_THRUST_REVERSAL';

export interface SuspendSellGuardInput {
  livePriceCny: number | null;
  /** 标的最近收盘口径 20 日均线（元）。 */
  ma20Cny: number | null;
  /** 大盘双锚盘中最大涨幅（%）。 */
  anchorMaxGainPct: number | null;
  /** 大盘双锚盘中最大量能节奏（预估全天成交额 / 20 日均额，倍）。 */
  anchorMaxVolPace: number | null;
  guard?: SellExecutionGuard | null;
}

export interface SuspendSellGuardResult {
  status: SellExecutionCheckStatus;
  suspended: boolean;
  reclaim_ma20: boolean;
  anchor_gain_ok: boolean;
  anchor_volume_pace_ok: boolean;
  anchor_max_gain_pct: number | null;
  anchor_max_vol_pace: number | null;
  /** 中文执行提示；未暂停时为 null。 */
  instruction_zh: string | null;
}

/**
 * 防御/收敛卖出腿的推力反转暂停判定：
 * 标的收复 20 日线 且 双锚涨幅达到阈值 且 双锚量能节奏达到阈值 → 暂停卖出。
 * 量能数据缺失时不做暂停（不臆造盘中推力），直接按原计划核对。
 */
export function evaluateSuspendSellGuard(input: SuspendSellGuardInput): SuspendSellGuardResult {
  const guard = input.guard?.suspend_sell_on_reclaim ?? null;
  const live = input.livePriceCny;
  const ma20 = input.ma20Cny;
  const reclaim = Boolean(
    guard?.enabled
    && guard.reclaim_ma20
    && live !== null && live > 0
    && ma20 !== null && ma20 > 0
    && live >= ma20,
  );
  const gainOk = Boolean(
    guard?.enabled
    && input.anchorMaxGainPct !== null
    && input.anchorMaxGainPct >= guard.anchor_min_gain_pct,
  );
  const paceOk = Boolean(
    guard?.enabled
    && input.anchorMaxVolPace !== null
    && input.anchorMaxVolPace >= guard.anchor_min_vol_pace,
  );
  const suspended = Boolean(guard?.enabled) && reclaim && gainOk && paceOk;
  const instruction = suspended
    ? `盘中价 ${fmtPrice(live)} 元已收复 20 日线（${fmtPrice(ma20)} 元），大盘双锚盘中最大涨幅 ${input.anchorMaxGainPct?.toFixed(2)}%、`
      + `量能节奏 ${input.anchorMaxVolPace?.toFixed(2)} 倍达推力反转阈值：防御性卖出暂缓，请等待 14:45–15:00 收盘确认后再执行，避免午间诱空卖在低点。`
    : null;
  let status: SellExecutionCheckStatus;
  if (live === null || !(live > 0)) status = 'QUOTE_MISSING';
  else if (suspended) status = 'SUSPEND_SELL_ON_THRUST_REVERSAL';
  else status = 'SELL_CHECK_ORDER';
  return {
    status,
    suspended,
    reclaim_ma20: reclaim,
    anchor_gain_ok: gainOk,
    anchor_volume_pace_ok: paceOk,
    anchor_max_gain_pct: input.anchorMaxGainPct,
    anchor_max_vol_pace: input.anchorMaxVolPace,
    instruction_zh: instruction,
  };
}

function pctDiff(current: number | null, ref: number | null): number | null {
  if (current === null || ref === null || !Number.isFinite(current) || !Number.isFinite(ref) || ref <= 0) return null;
  return Math.round(((current - ref) / ref) * 10000) / 100;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function fmtPrice(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toFixed(3);
}
