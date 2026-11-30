/**
 * V3 组合净值、回撤与渐进控撤口径的单一事实源（纯函数，无数据库、无时钟、无副作用）。
 *
 * 盘后路由（strategyRouter）、动作引擎（actionEngine）与午间检查（middayCheck）
 * 过去各自手写同一套口径，v3.4.1 天天宝并入可投资净值后出现三份实现互相漂移：
 * - 可投资净值：`wealth_cents` 仅在策略显式声明 `treat_wealth_as_cash_equivalent`
 *   （东财天天宝 T+1 现金等价物）时并入；未声明时仍按“现金 + 证券”口径剔除理财。
 * - 工作高水位回撤：`work_hwm_nav_cents ?? hwm_nav_cents` 是风控比较基准；
 *   全历史真实峰值 `hwm_nav_cents` 只用于展示，绝不被重锚或覆盖。
 * - TWO_STAGE_GRADUAL 三档缓冲：-8% -> 权益上限 50%、-11% -> 25%、
 *   -13.5% -> 10% 熔断锁（解锁后重锚工作峰值并爬坡；真实峰值永不动）。
 *
 * 本模块不允许引入环境变量、I/O 或可变的全局状态，保证可被四处同时引用而不产生分支分叉。
 */

export interface InvestableNavInput {
  /** 总资产（分），口径 = 现金 + 理财 + 证券市值。 */
  totalAssetsCents: number;
  /** 理财/天天宝余额（分）；缺省 0。 */
  wealthCents?: number | null;
  /** 策略是否把理财视同 T+1 现金等价物（v3.4.1 CASH_EQUIVALENT 必须为 true）。 */
  treatWealthAsCashEquivalent: boolean;
}

/** 可投资净值（分）：理财仅在策略声明现金等价物时并入，否则从总资产中剔除。 */
export function investableNavCents(input: InvestableNavInput): number {
  const total = Math.max(0, Math.round(finiteOr(input.totalAssetsCents, 0)));
  if (input.treatWealthAsCashEquivalent) return total;
  const wealth = Math.max(0, Math.round(finiteOr(input.wealthCents ?? 0, 0)));
  return Math.max(0, total - wealth);
}

export interface HwmDrawdownInput {
  /** 全历史真实峰值（分）；null/<=0 时视为无锚点。 */
  hwmNavCents: number | null | undefined;
  /** 工作高水位（分）；null/<=0 时回退到真实峰值。 */
  workHwmNavCents?: number | null;
  /** 用于比较的当前净值（分）。 */
  comparisonNavCents: number;
}

export interface HwmDrawdownResult {
  /** 展示用真实峰值（分）；null = 无锚点。 */
  true_hwm_nav_cents: number | null;
  /** 风控用工作高水位（分）；无真实峰值时为 null。 */
  work_hwm_nav_cents: number | null;
  /** 风控实际比较基准（工作峰值优先）。 */
  reference_hwm_nav_cents: number | null;
  true_hwm_drawdown_bps: number;
  true_hwm_drawdown_pct: number;
  work_hwm_drawdown_bps: number;
  work_hwm_drawdown_pct: number;
}

/**
 * 同时给出真实峰值回撤（展示）与工作高水位回撤（风控）。
 * 回撤一律截断到 0 以上：净值高于峰值时为 0，不产生“负回撤”。
 */
export function hwmDrawdown(input: HwmDrawdownInput): HwmDrawdownResult {
  const trueHwm = positiveOrNull(input.hwmNavCents);
  const workRaw = positiveOrNull(input.workHwmNavCents);
  const workHwm = trueHwm === null ? null : (workRaw ?? trueHwm);
  const comparison = finiteOr(input.comparisonNavCents, 0);
  const trueBps = drawdownBps(trueHwm, comparison);
  const workBps = drawdownBps(workHwm, comparison);
  return {
    true_hwm_nav_cents: trueHwm,
    work_hwm_nav_cents: workHwm,
    reference_hwm_nav_cents: workHwm,
    true_hwm_drawdown_bps: trueBps,
    true_hwm_drawdown_pct: round2(trueBps / 100),
    work_hwm_drawdown_bps: workBps,
    work_hwm_drawdown_pct: round2(workBps / 100),
  };
}

/** 生命线净值（分）：参考峰值 × (1 - L2 触发回撤)。 */
export function lifelineNavCents(referenceHwmCents: number | null | undefined, l2TriggerBps: number): number | null {
  const hwm = positiveOrNull(referenceHwmCents);
  if (hwm === null) return null;
  const trigger = Math.min(10000, Math.max(0, finiteOr(l2TriggerBps, 0)));
  return Math.round((hwm * (10000 - trigger)) / 10000);
}

export interface GradualDrawdownStageConfig {
  trigger_bps: number;
  cap_bps: number;
}

export interface GradualDrawdownBuffers {
  stage1: GradualDrawdownStageConfig;
  stage2: GradualDrawdownStageConfig;
  lock: GradualDrawdownStageConfig;
}

/** v3.4.1 签发参数：-8% -> 50%、-11% -> 25%、-13.5% -> 10% 熔断锁。 */
export const DEFAULT_GRADUAL_DRAWDOWN_BUFFERS: GradualDrawdownBuffers = {
  stage1: { trigger_bps: 800, cap_bps: 5000 },
  stage2: { trigger_bps: 1100, cap_bps: 2500 },
  lock: { trigger_bps: 1350, cap_bps: 1000 },
};

export interface GradualDrawdownPolicyInput {
  drawdown_stage1_bps?: number | null;
  drawdown_stage1_cap_bps?: number | null;
  drawdown_stage2_bps?: number | null;
  drawdown_stage2_cap_bps?: number | null;
  drawdown_lock_trigger_bps?: number | null;
  l2_normal_post_breaker_equity_bps?: number | null;
}

/** 从已加载策略生成三档缓冲；缺失字段回退 v3.4.1 签发基线。 */
export function gradualDrawdownBuffers(policy: GradualDrawdownPolicyInput): GradualDrawdownBuffers {
  return {
    stage1: {
      trigger_bps: nonNegativeOr(policy.drawdown_stage1_bps, DEFAULT_GRADUAL_DRAWDOWN_BUFFERS.stage1.trigger_bps),
      cap_bps: nonNegativeOr(policy.drawdown_stage1_cap_bps, DEFAULT_GRADUAL_DRAWDOWN_BUFFERS.stage1.cap_bps),
    },
    stage2: {
      trigger_bps: nonNegativeOr(policy.drawdown_stage2_bps, DEFAULT_GRADUAL_DRAWDOWN_BUFFERS.stage2.trigger_bps),
      cap_bps: nonNegativeOr(policy.drawdown_stage2_cap_bps, DEFAULT_GRADUAL_DRAWDOWN_BUFFERS.stage2.cap_bps),
    },
    lock: {
      trigger_bps: nonNegativeOr(policy.drawdown_lock_trigger_bps, DEFAULT_GRADUAL_DRAWDOWN_BUFFERS.lock.trigger_bps),
      cap_bps: nonNegativeOr(policy.l2_normal_post_breaker_equity_bps, DEFAULT_GRADUAL_DRAWDOWN_BUFFERS.lock.cap_bps),
    },
  };
}

export type ResolvedGradualStage = 'NORMAL' | 'STAGE1_CAP_50' | 'STAGE2_CAP_25' | 'L2_LOCKED';

export interface ResolvedGradualDrawdown {
  stage: ResolvedGradualStage;
  circuit_breaker_status: 'NORMAL' | 'L1_WARN' | 'L2_LOCKED';
  equity_cap_bps: number | null;
  locked: boolean;
  /** 触发该档位所需回撤（bps），未触发任何档位时为 null。 */
  trigger_bps: number | null;
}

/**
 * 三档渐进控撤解析：按“熔断锁 > 第二档 > 第一档”的优先级取唯一档位。
 * 只做纯映射；锁定期、冷静期与锚点持久化等副作用仍由 strategyRouter 负责。
 */
export function resolveGradualDrawdownStage(
  drawdownBps: number,
  buffers: GradualDrawdownBuffers,
): ResolvedGradualDrawdown {
  const dd = Math.max(0, finiteOr(drawdownBps, 0));
  if (dd >= buffers.lock.trigger_bps) {
    return {
      stage: 'L2_LOCKED',
      circuit_breaker_status: 'L2_LOCKED',
      equity_cap_bps: buffers.lock.cap_bps,
      locked: true,
      trigger_bps: buffers.lock.trigger_bps,
    };
  }
  if (dd >= buffers.stage2.trigger_bps) {
    return {
      stage: 'STAGE2_CAP_25',
      circuit_breaker_status: 'L1_WARN',
      equity_cap_bps: buffers.stage2.cap_bps,
      locked: false,
      trigger_bps: buffers.stage2.trigger_bps,
    };
  }
  if (dd >= buffers.stage1.trigger_bps) {
    return {
      stage: 'STAGE1_CAP_50',
      circuit_breaker_status: 'L1_WARN',
      equity_cap_bps: buffers.stage1.cap_bps,
      locked: false,
      trigger_bps: buffers.stage1.trigger_bps,
    };
  }
  return { stage: 'NORMAL', circuit_breaker_status: 'NORMAL', equity_cap_bps: null, locked: false, trigger_bps: null };
}

function drawdownBps(hwmCents: number | null, comparisonCents: number): number {
  if (hwmCents === null || hwmCents <= 0) return 0;
  return Math.max(0, Math.round(((hwmCents - comparisonCents) / hwmCents) * 10000));
}

function finiteOr(value: number | null | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function nonNegativeOr(value: number | null | undefined, fallback: number): number {
  const n = finiteOr(value, fallback);
  return n >= 0 ? n : fallback;
}

function positiveOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
