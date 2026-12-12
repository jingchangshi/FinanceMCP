/**
 * 盘前计划腿的双向盘中执行护栏（OrderExecutionGuard）——纯函数 SSOT。
 *
 * v3.4.1 的午间检查只做“防追高”（买入方向），对防御性卖出没有反向约束：
 * 当大盘盘中出现放量推力反转、标的收复 20 日线时，机械执行午间的防御性卖单
 * 正好把仓位卖在日内低点（反顺周期踏空）。本模块把双向护栏做成显式声明：
 *
 * - 买入腿：参考价上方最大追价 +2.0%、跨境/场内 ETF 实时溢价上限 +2.5%、
 *   净值滞后上限 3 个交易日；
 * - 卖出腿按原因码的经济语义正交拆分（不再一刀切要求收复 MA20）：
 *   1. `DISCIPLINE_HARD_LINE`（P1_HARD_STOP_8PCT / P0_CIRCUIT_BREAKER*）：
 *      永不暂停，返回 `null`；
 *   2. `INSTRUMENT_TREND_EXIT`（P1_MA20_EXIT / P1_TRAILING_MA20_STOP）：
 *      标的自身趋势破位离场，仅当同锚相干放量突刺且标的盘中收复 MA20
 *      （`live >= ma20`）时才暂缓；
 *   3. `PORTFOLIO_THRUST_HOLD_UNTIL_CLOSE`（P0_DRAWDOWN_GRADUAL_CAP /
 *      P3_REGIME_ALIGN_TRIM_OVERWEIGHT / P3_REGIME_ALIGN_CLEAR_NON_TARGET）：
 *      组合预算上限或非目标清退，非标的自身破位；当同锚相干放量突刺成立且
 *      标的确认日内真反攻（收复 MA20 或“涨幅 >= 2.5% 且现价 >= 开盘且高于昨收”）
 *      时暂缓 13:00 卖出，留待 14:45–15:00 尾盘与盘后 M2_BREADTH_THRUST
 *      状态机重算确认。
 *
 * 推力判定必须是“同锚相干”：同一个指数锚点的涨幅与量能节奏必须成对达标，
 * 绝不把 A 指数的缩量上涨与 B 指数的放量下跌拼成“放量上攻”。
 *
 * 所有阈值都随计划腿持久化到日报（`execution_guard`），午间检查直接消费，
 * 不再在多个文件里各写一套 magic number。缺少护栏字段的旧日报由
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

export type SellSuspendMode =
  | 'INSTRUMENT_RECLAIM_MA20'
  | 'PORTFOLIO_THRUST_HOLD_UNTIL_CLOSE';

export interface SuspendSellOnReclaimGuard {
  enabled: boolean;
  /** 暂停语义（正交）：标的趋势破位 vs 组合预算/非目标收敛。 */
  mode: SellSuspendMode;
  /** 旧版兼容字段：显式 false 时整条暂停护栏视为未启用（保持旧行为）。 */
  reclaim_ma20: boolean;
  /** PORTFOLIO 模式下未收复 MA20 时，要求标的日内真阳线反攻的最小涨幅（%）。 */
  min_intraday_rebound_pct: number;
  /** 同锚相干放量突刺的涨幅阈值（%）。 */
  anchor_min_gain_pct: number;
  /** 同锚相干放量突刺的量能节奏阈值（预估全天成交额 / 20 日均额，倍）。 */
  anchor_min_vol_pace: number;
}

export interface SellExecutionGuard {
  suspend_sell_on_reclaim: SuspendSellOnReclaimGuard | null;
}

export interface OrderExecutionGuard {
  buy?: BuyExecutionGuard;
  sell?: SellExecutionGuard;
}

/** 同锚相干突刺的原始观测：涨幅与量能节奏必须来自同一个锚点。 */
export interface AnchorIntradaySample {
  ts_code: string;
  name?: string;
  pct_chg: number | null;
  midday_volume_pace_ratio: number | null;
}

export interface CoherentAnchorThrustSummary {
  triggered: boolean;
  /** 同时满足涨幅与量能节奏阈值的领涨锚点代码；未触发时为 null。 */
  qualifying_anchor_code: string | null;
  qualifying_anchor_gain_pct: number | null;
  qualifying_anchor_vol_pace: number | null;
  /** 诊断展示保留：各锚点中具有完整涨跌+量能的最大单锚观测。 */
  strongest_coherent_pair: {
    ts_code: string;
    pct_chg: number;
    midday_volume_pace_ratio: number;
  } | null;
}

export interface CoherentAnchorThrustThresholds {
  minGainPct: number;
  minVolPace: number;
}

/** v3.4.1 签发基线：买入防追高 +2.0%、跨境溢价 +2.5%、净值滞后 3 个交易日。 */
export const DEFAULT_BUY_EXECUTION_GUARD: Readonly<BuyExecutionGuard> = Object.freeze({
  max_ref_gap_pct: 2.0,
  max_etf_premium_pct: 2.5,
  max_nav_lag_trade_days: 3,
});

/** v3.4.1 签发基线：同锚推力反转阈值（涨幅 2.0%、量能节奏 1.30 倍、真阳线 2.5%）。 */
export const DEFAULT_SUSPEND_SELL_ON_RECLAIM: Readonly<SuspendSellOnReclaimGuard> = Object.freeze({
  enabled: true,
  mode: 'PORTFOLIO_THRUST_HOLD_UNTIL_CLOSE',
  reclaim_ma20: true,
  min_intraday_rebound_pct: 2.5,
  anchor_min_gain_pct: 2.0,
  anchor_min_vol_pace: 1.30,
});

/** 纪律红线类：硬止损与 L2 熔断清零永不因盘中反抽暂停。 */
export const DISCIPLINE_HARD_LINE_SELL_REASON_CODES: readonly string[] = Object.freeze([
  'P1_HARD_STOP_8PCT',
]);

/** 标的趋势破位类：昨收跌破 MA20 / 移动止损，只在标的盘中真正收复 MA20 时暂缓。 */
export const INSTRUMENT_TREND_EXIT_SELL_REASON_CODES: readonly string[] = Object.freeze([
  'P1_MA20_EXIT',
  'P1_TRAILING_MA20_STOP',
]);

/** 组合预算/非目标收敛类：源于静态仓位上限或非目标清退，而非标的自身破位。 */
export const PORTFOLIO_THRUST_HOLD_SELL_REASON_CODES: readonly string[] = Object.freeze([
  'P3_REGIME_ALIGN_TRIM_OVERWEIGHT',
  'P3_REGIME_ALIGN_CLEAR_NON_TARGET',
]);

/**
 * 纪律优先卖出原因码：任何 P0 回撤/熔断压降与硬止损永不因盘中反抽暂停。
 * 合并腿只要包含任一此类原因码，整条腿都不得套用暂停护栏。
 */
export function isDisciplineOnlySellReasonCode(reasonCode: string): boolean {
  return DISCIPLINE_HARD_LINE_SELL_REASON_CODES.includes(reasonCode)
    || reasonCode.startsWith('P0_');
}

/**
 * 同锚相干放量突刺评估：必须存在同一个锚点同时满足涨幅与量能节奏阈值。
 * 数据缺失（任一字段为 null/非有限数）的锚点不参与判定；绝不跨锚拼凑。
 */
export function evaluateCoherentAnchorThrust(
  anchors: readonly AnchorIntradaySample[],
  thresholds: CoherentAnchorThrustThresholds,
): CoherentAnchorThrustSummary {
  let strongest: CoherentAnchorThrustSummary['strongest_coherent_pair'] = null;
  let qualifying: CoherentAnchorThrustSummary['strongest_coherent_pair'] = null;
  for (const anchor of anchors) {
    const gain = numberOrNull(anchor.pct_chg);
    const pace = numberOrNull(anchor.midday_volume_pace_ratio);
    if (gain === null || pace === null) continue;
    const pair = { ts_code: anchor.ts_code, pct_chg: gain, midday_volume_pace_ratio: pace };
    if (!strongest || pair.pct_chg > strongest.pct_chg
      || (pair.pct_chg === strongest.pct_chg && pair.midday_volume_pace_ratio > strongest.midday_volume_pace_ratio)) {
      strongest = pair;
    }
    if (gain >= thresholds.minGainPct && pace >= thresholds.minVolPace) {
      if (!qualifying || gain > qualifying.pct_chg
        || (gain === qualifying.pct_chg && pace > qualifying.midday_volume_pace_ratio)) {
        qualifying = pair;
      }
    }
  }
  return {
    triggered: qualifying !== null,
    qualifying_anchor_code: qualifying?.ts_code ?? null,
    qualifying_anchor_gain_pct: qualifying?.pct_chg ?? null,
    qualifying_anchor_vol_pace: qualifying?.midday_volume_pace_ratio ?? null,
    strongest_coherent_pair: strongest,
  };
}

export function buyExecutionGuard(overrides: Partial<BuyExecutionGuard> = {}): BuyExecutionGuard {
  return { ...DEFAULT_BUY_EXECUTION_GUARD, ...overrides };
}

export function suspendSellOnReclaimGuard(
  overrides: Partial<SuspendSellOnReclaimGuard> = {},
): SuspendSellOnReclaimGuard {
  return { ...DEFAULT_SUSPEND_SELL_ON_RECLAIM, ...overrides };
}

function splitSellReasonCodes(reasonCodes: readonly string[]): string[] {
  return reasonCodes
    .flatMap(code => String(code ?? '').split('+'))
    .map(code => code.trim())
    .filter(Boolean);
}

/**
 * 按原因码经济语义推导暂停模式：
 * - 含纪律红线码 → null（整条腿永不暂停）；
 * - 含标的趋势破位码 → INSTRUMENT_RECLAIM_MA20（合并腿同时含 P3 时以更严格者为准）；
 * - 仅含组合预算/非目标收敛码 → PORTFOLIO_THRUST_HOLD_UNTIL_CLOSE；
 * - 其余非防御卖出 → null。
 */
export function sellSuspendModeForReasonCodes(reasonCodes: readonly string[]): SellSuspendMode | null {
  const codes = splitSellReasonCodes(reasonCodes);
  if (codes.some(isDisciplineOnlySellReasonCode)) return null;
  if (codes.some(code => INSTRUMENT_TREND_EXIT_SELL_REASON_CODES.includes(code))) {
    return 'INSTRUMENT_RECLAIM_MA20';
  }
  if (codes.some(code => PORTFOLIO_THRUST_HOLD_SELL_REASON_CODES.includes(code))) {
    return 'PORTFOLIO_THRUST_HOLD_UNTIL_CLOSE';
  }
  return null;
}

const SELL_SUSPEND_MODE_STRICTNESS: Readonly<Record<SellSuspendMode, number>> = Object.freeze({
  PORTFOLIO_THRUST_HOLD_UNTIL_CLOSE: 1,
  INSTRUMENT_RECLAIM_MA20: 2,
});

/** 合并腿/持久化护栏与原因码冲突时取更严格的暂停模式。 */
export function stricterSellSuspendMode(a: SellSuspendMode, b: SellSuspendMode): SellSuspendMode {
  return SELL_SUSPEND_MODE_STRICTNESS[a] >= SELL_SUSPEND_MODE_STRICTNESS[b] ? a : b;
}

/** 防御/收敛卖出腿的标准护栏；非防御卖出（含硬止损与熔断清零）返回 null。 */
export function sellExecutionGuardForReasonCodes(
  reasonCodes: readonly string[],
): SellExecutionGuard | null {
  const mode = sellSuspendModeForReasonCodes(reasonCodes);
  return mode ? { suspend_sell_on_reclaim: suspendSellOnReclaimGuard({ mode }) } : null;
}

export function sellExecutionGuardForReasonCode(reasonCode: string | null | undefined): SellExecutionGuard | null {
  return reasonCode ? sellExecutionGuardForReasonCodes([reasonCode]) : null;
}

/**
 * 读取并校验日报腿上的 `execution_guard`（容忍旧 JSON / 非法值）。
 * 返回 null 表示没有可用护栏，调用方再按方向与原因码回退缺省值。
 *
 * 向后兼容：旧版持久化 JSON 没有 `mode` / `min_intraday_rebound_pct` 时，
 * 缺省按组合预算/非目标语义（PORTFOLIO_THRUST_HOLD_UNTIL_CLOSE）与 2.5% 处理；
 * 无法识别的 `mode` 字符串收敛到更严格的 INSTRUMENT_RECLAIM_MA20，防止畸形
 * 护栏放松卖出纪律。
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
      const mode = parsePersistedSellSuspendMode(r.mode);
      const minRebound = numberOrNull(r.min_intraday_rebound_pct);
      const minGain = numberOrNull(r.anchor_min_gain_pct);
      const minPace = numberOrNull(r.anchor_min_vol_pace);
      out.sell = {
        suspend_sell_on_reclaim: suspendSellOnReclaimGuard({
          enabled: r.enabled !== false,
          ...(mode !== null ? { mode } : {}),
          reclaim_ma20: r.reclaim_ma20 !== false,
          ...(minRebound !== null ? { min_intraday_rebound_pct: minRebound } : {}),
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

function parsePersistedSellSuspendMode(value: unknown): SellSuspendMode | null {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (raw === 'PORTFOLIO_THRUST_HOLD_UNTIL_CLOSE') return 'PORTFOLIO_THRUST_HOLD_UNTIL_CLOSE';
  // 包括未识别的历史/未来枚举值：一律收敛到更严格的标的收复 MA20 语义。
  return 'INSTRUMENT_RECLAIM_MA20';
}

export interface LegGuardHints {
  side: 'SELL' | 'BUY';
  reason?: string | null;
  execution_guard?: unknown;
}

/**
 * 计划腿生效护栏：
 * 1. 卖出腿若含硬止损/熔断清零原因码，一律不声明暂停护栏（纪律优先，即使旧数据误带）；
 * 2. 优先使用日报持久化的 `execution_guard`；若原因码语义更严格（如合并腿含
 *    P1_MA20_EXIT），收敛到更严格的暂停模式，绝不放宽卖出纪律；
 * 3. 缺失时，买入腿套用缺省买入护栏；
 * 4. 缺失时，防御/收敛卖出原因码按经济语义套用缺省护栏；
 * 5. 其余（熔断清零、状态机减仓、国债融资）不暂停。
 */
export function executionGuardForLeg(leg: LegGuardHints): OrderExecutionGuard | null {
  const codes = splitSellReasonCodes([leg.reason ?? '']);
  if (leg.side === 'SELL' && codes.some(isDisciplineOnlySellReasonCode)) return null;
  const derivedMode = leg.side === 'SELL' ? sellSuspendModeForReasonCodes(codes) : null;
  const normalized = normalizeExecutionGuard(leg.execution_guard);
  if (normalized) {
    const persisted = normalized.sell?.suspend_sell_on_reclaim;
    if (derivedMode && persisted) {
      return {
        ...normalized,
        sell: {
          suspend_sell_on_reclaim: {
            ...persisted,
            mode: stricterSellSuspendMode(persisted.mode, derivedMode),
          },
        },
      };
    }
    return normalized;
  }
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

export type BuyNavBlockReason =
  | 'ETF_NAV_MISSING'
  | 'ETF_NAV_STALE'
  | 'ETF_PREMIUM_ABOVE_LIMIT';

export interface BuyExecutionGuardInput {
  livePriceCny: number | null;
  /** 昨夜计划参考价（元）；缺失时不做追高判断。 */
  refPriceCny: number | null;
  isEtf: boolean;
  /** 最新单位净值信息；非 ETF 传 null。 */
  nav?: { unit_nav: number; lag_trade_days: number | null } | null;
  guard?: BuyExecutionGuard | null;
  /** ETF 缺失净值时是否 fail-closed 拦截（S5 显式传 true；缺省 false 保持 V3 兼容）。 */
  failClosedOnMissingNav?: boolean;
  /** 同日基准叠加日内涨跌得到的隐含盘中溢价（%）；存在时替代跨日 live/staleNav。 */
  impliedPremiumPct?: number | null;
}

export interface BuyExecutionGuardResult {
  status: BuyExecutionCheckStatus;
  guard: BuyExecutionGuard;
  gap_from_ref_pct: number | null;
  live_premium_pct: number | null;
  premium_blocked: boolean;
  nav_lag_trade_days: number | null;
  block_reason: BuyNavBlockReason | null;
}

export function evaluateBuyExecutionGuard(input: BuyExecutionGuardInput): BuyExecutionGuardResult {
  const guard = input.guard ?? buyExecutionGuard();
  const gap = pctDiff(input.livePriceCny, input.refPriceCny);
  const failClosedOnMissingNav = input.failClosedOnMissingNav === true;
  const navValid = Boolean(input.nav && Number.isFinite(input.nav.unit_nav) && input.nav.unit_nav > 0);
  const navMissing = input.isEtf && !navValid;
  const rawPremium = input.isEtf && navValid ? pctDiff(input.livePriceCny, input.nav!.unit_nav) : null;
  const premium = input.isEtf
    && input.impliedPremiumPct !== undefined
    && input.impliedPremiumPct !== null
    && Number.isFinite(input.impliedPremiumPct)
    ? input.impliedPremiumPct
    : rawPremium;
  const lag = input.isEtf ? (input.nav?.lag_trade_days ?? null) : null;
  const navStale = input.isEtf && lag !== null && lag > guard.max_nav_lag_trade_days;
  const premiumExceeded = premium !== null && premium > guard.max_etf_premium_pct;
  const missingBlocked = navMissing && failClosedOnMissingNav;
  const premiumBlocked = Boolean(missingBlocked || navStale || premiumExceeded);
  const blockReason: BuyNavBlockReason | null = missingBlocked
    ? 'ETF_NAV_MISSING'
    : navStale
      ? 'ETF_NAV_STALE'
      : premiumExceeded
        ? 'ETF_PREMIUM_ABOVE_LIMIT'
        : null;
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
    block_reason: blockReason,
  };
}

export type SellExecutionCheckStatus = 'QUOTE_MISSING' | 'SELL_CHECK_ORDER' | 'SUSPEND_SELL_ON_THRUST_REVERSAL';

export interface SuspendSellGuardInput {
  livePriceCny: number | null;
  /** 标的最近收盘口径 20 日均线（元）。 */
  ma20Cny: number | null;
  /** 标的今日开盘价（元）；缺失时不认定日内强势反攻。 */
  openCny?: number | null;
  /** 标的昨收价（元）。 */
  preCloseCny?: number | null;
  /** 标的日内涨跌幅（%）。 */
  instrumentPctChg?: number | null;
  /** 大盘锚点盘中样本；同一锚点的涨幅与量能节奏必须成对达标。 */
  anchors?: readonly AnchorIntradaySample[];
  guard?: SellExecutionGuard | null;
}

export interface SuspendSellGuardResult {
  status: SellExecutionCheckStatus;
  suspended: boolean;
  /** 生效的暂停语义；未声明护栏时为 null。 */
  mode: SellSuspendMode | null;
  /** 标的是否盘中收复 20 日线（事实口径）。 */
  reclaim_ma20: boolean;
  /** 标的是否确认日内真反攻（收复 MA20 或强势真阳线反攻）。 */
  instrument_counterattack_ok: boolean;
  /** 同锚相干突刺评估（含诊断用的最强单锚完整观测）。 */
  anchor_thrust: CoherentAnchorThrustSummary;
  /** 中文执行提示；未暂停时为 null。 */
  instruction_zh: string | null;
}

/**
 * 防御/收敛卖出腿的同锚推力反转暂停判定（按原因码经济语义正交）：
 * - INSTRUMENT_RECLAIM_MA20：同锚相干放量突刺 且 标的盘中收复 MA20；
 * - PORTFOLIO_THRUST_HOLD_UNTIL_CLOSE：同锚相干放量突刺 且 标的确认日内真反攻
 *   （收复 MA20，或日内涨幅 >= 2.5% 的真阳线：现价 >= 开盘且高于昨收）。
 * 未触发/数据缺失一律按原计划核对，绝不跨锚拼凑或盲目豁免。
 */
export function evaluateSuspendSellGuard(input: SuspendSellGuardInput): SuspendSellGuardResult {
  const guard = input.guard?.suspend_sell_on_reclaim ?? null;
  const active = Boolean(guard?.enabled && guard.reclaim_ma20);
  const live = positiveOrNull(input.livePriceCny);
  const ma20 = positiveOrNull(input.ma20Cny);
  const open = positiveOrNull(input.openCny);
  const preClose = positiveOrNull(input.preCloseCny);
  const pctChg = numberOrNull(input.instrumentPctChg);

  const anchorThrust = evaluateCoherentAnchorThrust(input.anchors ?? [], {
    minGainPct: guard?.anchor_min_gain_pct ?? DEFAULT_SUSPEND_SELL_ON_RECLAIM.anchor_min_gain_pct,
    minVolPace: guard?.anchor_min_vol_pace ?? DEFAULT_SUSPEND_SELL_ON_RECLAIM.anchor_min_vol_pace,
  });
  const reclaim = Boolean(live !== null && ma20 !== null && live >= ma20);
  const minReboundPct = guard?.min_intraday_rebound_pct
    ?? DEFAULT_SUSPEND_SELL_ON_RECLAIM.min_intraday_rebound_pct;
  const strongRally = Boolean(
    live !== null && open !== null && preClose !== null && pctChg !== null
    && pctChg >= minReboundPct
    && live >= open
    && live > preClose,
  );
  const instrumentCounterattackOk = reclaim || strongRally;
  const mode = guard?.mode ?? null;

  const suspended = active && anchorThrust.triggered && (
    mode === 'INSTRUMENT_RECLAIM_MA20' ? reclaim : instrumentCounterattackOk
  );

  let instruction: string | null = null;
  if (suspended && guard && mode) {
    const anchorCode = anchorThrust.qualifying_anchor_code ?? '—';
    const gainText = fmtPct(anchorThrust.qualifying_anchor_gain_pct);
    const paceText = fmtPace(anchorThrust.qualifying_anchor_vol_pace);
    if (mode === 'INSTRUMENT_RECLAIM_MA20') {
      instruction = `盘中价 ${fmtPrice(live)} 元已收复 20 日线（${fmtPrice(ma20)} 元），同锚 ${anchorCode} 盘中涨幅 ${gainText}、`
        + `量能节奏 ${paceText}达放量突刺阈值：标的趋势离场卖单暂缓，请等待 14:45–15:00 收盘确认后再执行，避免午间诱空卖在低点。`;
    } else {
      const confirmText = reclaim
        ? `已收复 20 日线（${fmtPrice(ma20)} 元）`
        : `日内涨幅 ${fmtPct(pctChg)} 的真阳线反攻（现价 ${fmtPrice(live)} 元尚未收复 20 日线 ${fmtPrice(ma20)} 元）`;
      instruction = `同锚 ${anchorCode} 盘中放量突刺（涨幅 ${gainText}、量能节奏 ${paceText}），且标的${confirmText}：`
        + `组合预算/非目标收敛卖出暂缓 13:00 卖出，留待 14:45–15:00 尾盘与盘后 M2_BREADTH_THRUST 状态机重算确认，避免把筹码卖在反转起点。`;
    }
  }

  let status: SellExecutionCheckStatus;
  if (live === null) status = 'QUOTE_MISSING';
  else if (suspended) status = 'SUSPEND_SELL_ON_THRUST_REVERSAL';
  else status = 'SELL_CHECK_ORDER';
  return {
    status,
    suspended,
    mode,
    reclaim_ma20: reclaim,
    instrument_counterattack_ok: instrumentCounterattackOk,
    anchor_thrust: anchorThrust,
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

function positiveOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
}

function fmtPrice(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toFixed(3);
}

function fmtPct(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
}

function fmtPace(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value.toFixed(2)} 倍`;
}
