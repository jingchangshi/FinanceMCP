import { readRiskRestartDate } from './riskRestart.js';
import { buildDecisionSummary, type DecisionSummary } from './decisionSummary.js';
import { calculatePlanProjection, classifyPlanRiskBucket, type CalculatePlanProjectionInput } from './planProjection.js';
import { investableNavCents } from './riskValuation.js';
import type { DatabaseSync } from 'node:sqlite';
import { buildPortfolioRiskState, loadActiveRiskPolicy } from './riskPolicy.js';
import { createHash } from 'node:crypto';
import { valueCents, THEME_BY_CODE, type AccountSnapshot } from './account.js';
import { resolveAccountSnapshot } from './accounts.js';
import { ASSET_CLASSES, DEFAULT_ASSET_CLASS_STRESS, INDUSTRY_BY_CODE, classifyAssetClass, type AssetClass } from './decision.js';
import { calculateFees, resolveFeeRules, type FeeBreakdown } from './fees.js';
import { loadServerQuote } from './quotes.js';
import { resolveInstrument, normalizeSecurityCode } from './instrument.js';
import { buildDilutedCostView } from './dilutedCost.js';
import { buildResearchSummary } from './researchSummary.js';
import { buildScenarioMatrix, type ScenarioMatrix, type ScenarioOptionState, type ScenarioPosition } from './scenarios.js';
import { evaluateAccountStatus, type AccountStatusEvaluation } from './decision.js';
import { DEFAULT_FEE_RULES, DEFAULT_LOT_RULES, type FeeRules, type LotRules } from './rules.js';
import { screenEtfCandidates, type EtfCandidateRow, type EtfCandidateScreenResult } from '../ashare/etfUniverse.js';
import { fundBaseFactor } from '../ashare/etf.js';
import { adjustmentRatio } from '../ashare/data.js';
import {
  runActionEngine,
  syncAccountV3State,
  type ActionEnginePlan,
  type V3ActionEngineOutput,
} from './actionEngine.js';
import type { OrderExecutionGuard } from './executionGuard.js';
import { computeFvoAttribution60dBps } from './fvoAttribution.js';
import {
  buildRightSideInflectionWatch,
  type RightSideInflectionWatch,
} from '../ashare/marketRegime.js';
import { CASH_RESERVOIR_LABEL_ZH, loadApprovedV3Policy } from './v3Policy.js';
import {
  buildInstrumentTechnicalContext,
  type InstrumentTechnicalAdvisory,
} from './technicalContext.js';

/**
 * D1 收盘日报：先给“下一交易日最值得做的 0–3 个动作及理由”。
 *
 * 设计边界（PRD §9 / §10 / §13）：
 * - 所有事实（持仓、行情、市场环境、数据质量）都来自 `buildResearchSummary`，
 *   本模块**不重复实现**估值/取价/市场证据。
 * - 所有金额、费用与风险数字由程序计算；研究数量只接受显式参数，价格只取缓存。
 * - 研究情景与账户执行门控独立：即使资金与可卖性满足，未接入独立优势证据或
 *   用户已确认的持久风险策略时，也不生成交易动作。五方案是研究对照，
 *   `executable` 恒为 false（研究比较不等于下单授权）；但**可执行门控的成立与否**
 *   由 `risk_track`（账户/权限/费用/行情门控）单独披露，不被 Alpha 证据缺失涂黑——
 *   风险管理研究轨与 Alpha 轮动轨分离（goal-1026 §5.1）。
 * - 没有证据支持的动作时返回 `NO_ACTION`，并给出明确的观察触发条件与失效条件。
 * - 研究性主张一律 `UNVERIFIED`（只在研究/轮动轨字段上标注）；数据质量不足时不给“假装可执行的精确建议”。
 * - 只读：账户库与市场库都只读；历史预案跟踪读 `plan_tracking` 表（若存在），
 *   缺表时降级为 `not_available`，不写库、不补造历史。
 */

export const DAILY_REPORT_SCHEMA = 'ashare-daily-action-report/1.0';

export const DAILY_REPORT_DISCLAIMER =
  '收盘日报是研究材料，不是投资建议，也不是下单指令。所有买卖由用户最终决定并在券商手动执行。'
  + '价格只来自本地只读缓存的收盘价，不是下一交易日可成交价；费用与交易单位均为假设值。'
  + '研究性主张标记为 UNVERIFIED，未经前瞻检验。';

/** 历史预案跟踪表（本模块定义；只读消费，缺表即降级）。 */
export const PLAN_TRACKING_SCHEMA = `
CREATE TABLE IF NOT EXISTS plan_tracking (
  plan_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  as_of_trade_date TEXT NOT NULL,
  generated_at TEXT,
  status TEXT NOT NULL,
  action_code TEXT NOT NULL,
  action_summary TEXT NOT NULL,
  legs_json TEXT NOT NULL DEFAULT '[]',
  observation_triggers_json TEXT NOT NULL DEFAULT '[]',
  invalidation_conditions_json TEXT NOT NULL DEFAULT '[]',
  expected_by TEXT,
  note TEXT NOT NULL DEFAULT '',
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plan_tracking_account_date
  ON plan_tracking (account_id, as_of_trade_date);
`;

export type DailyReportStatus = 'ACTIONABLE' | 'ILLUSTRATIVE' | 'NO_ACTION' | 'DATA_INSUFFICIENT';

export interface DailyReportInput {
  portfolioDb: DatabaseSync;
  /** 只读市场缓存；缺失时返回 DATA_INSUFFICIENT，不伪造行情。 */
  marketDb: DatabaseSync | null | undefined;
  accountId: string;
  /** accountId 是调用方显式给出，还是由本部署唯一真实账户推导（C1）。 */
  accountIdSource?: 'explicit' | 'default';
  /** 目标交易日 YYYYMMDD（收盘日报即该交易日）。 */
  asOfTradeDate: string;
  snapshotId?: string;
  /** 账户确认时间（用户确认当前账户的 ISO 时间）；缺省取快照记录。 */
  accountConfirmedAt?: string | null;
  /** 行情更新时间（ISO）；缺省取缓存同步日志，缺失时 null。 */
  quoteUpdatedAt?: string | null;
  /** 生成时间（ISO）；默认当前时间，仅展示，不进入报告哈希。 */
  generatedAt?: string | null;
  /** 候选池筛选类别；缺省全部。 */
  categories?: readonly string[];
  /** 动作上限（0–3），默认 3。 */
  maxActions?: number;
  priorDecisionSummary?: DecisionSummary | null;
  selectedSellQuantities?: CalculatePlanProjectionInput['selectedSellQuantities'];
  /** Receive the eligible risk update instead of applying it during report construction. */
  deferRiskState?: (apply: () => void) => void;
  /** 费用/交易单位假设；缺省 rules.ts 的默认值。 */
  fees?: FeeRules;
  lots?: LotRules;
  /** Explicit hypothetical quantities; never approval of a strategy or an order. */
  /**
   * 显式研究参数。`sellAll` 表达“全部退出”语义（数量取届时可卖数量内的全部持仓）；
   * `buyCode` 不带 `sellCode` 时表示用现有现金建仓/加仓。两者都只是研究比较。
   */
  researchScenario?: {
    sellCode?: string; sellQuantity?: number; sellAll?: boolean;
    buyCode?: string; buyQuantity?: number;
  };
}

export type ActionKind = 'REDUCE' | 'ROTATE' | 'ADD';

export interface FactMeta {
  as_of: string | null;
  source: string;
  quality: 'OK' | 'DEGRADED' | 'MISSING';
  /** 研究性主张一律 UNVERIFIED；账户/行情事实为 FACT。 */
  claim_status: 'FACT' | 'UNVERIFIED';
  detail?: string;
}

export interface ActionLeg {
  side: 'SELL' | 'BUY';
  ts_code: string;
  name: string | null;
  quantity: number | null;
  lot_size: number;
  lots: number | null;
  price_milli: number | null;
  gross_cents: number | null;
  fees_cents: number | null;
  net_cents: number | null;
  quote_trade_date: string | null;
  /** 只有账户门控全满足时才可能为 true；否则恒为 false。 */
  executable: boolean;
  /** 不可执行原因码。 */
  reason: string | null;
  /**
   * v3.4.1+ 双向盘中执行护栏（随腿持久化到日报，午间检查直接消费）：
   * 买入腿为防追高 +2%、跨境溢价 +2.5%、净值滞后 3 日；
   * 防御/收敛卖出腿为“收复 20 日线 + 双锚推力”时暂停并等 14:45–15:00 收盘确认。
   */
  execution_guard?: OrderExecutionGuard;
}

export interface ActionPlan {
  priority?: 'P0' | 'P1' | 'P2' | 'P3';
  code: string;
  kind: ActionKind;
  rank: number;
  title: string;
  /** 为什么做：来自 buildResearchSummary 的证据与持仓事实。 */
  reasons: string[];
  /** 反证 / 机会成本 / 风险。 */
  counter_evidence: string[];
  legs: ActionLeg[];
  /** 非可执行腿的示意块；与 legs 内容相同但显式标注 illustrative。 */
  illustrative: { executable: false; legs: ActionLeg[] } | null;
  fees_cents: number | null;
  fees_assumed: boolean;
  /** 条件化执行：触发条件 + 失效条件。 */
  triggers: string[];
  invalidation_conditions: string[];
  risk_impact: string[];
  fact_meta: FactMeta;
}

export interface HoldingAssessment {
  ts_code: string;
  name: string;
  quantity: number;
  weight: number;
  market_value_cents: number;
  price_milli: number;
  price_source: string;
  latest_bar_date: string | null;
  bar_quality: string;
  stance: 'HOLD' | 'REDUCE' | 'ROTATE' | 'WAIT';
  reasons: string[];
  counter_evidence: string[];
  /**
   * 摊薄成本估算（元/份）；具体口径需与券商核对。
   * 账本的 ledger.cost_milli_avg 用的是平均成本法，卖出按份额比例扣成本，
   * 有卖出后两者会分叉；正文优先展示摊薄成本估算。
   * 无法计算（缺基线/事件异常）时为 null，绝不回填账本值冒充摊薄值。
   */
  diluted_cost_per_share: number | null;
  /** 券商摊薄口径总成本（分）；null 同上。 */
  diluted_total_cost_cents: number | null;
  /** 摊薄口径成本来源说明；null 表示成本不可得。 */
  cost_basis: 'broker_diluted' | 'ledger_average' | null;
  /** 单只 ETF 的研究切片（D3）：当日行情、趋势/相对强弱/风险、条件与失效。 */
  research: HoldingResearch;
  fact_meta: FactMeta;
}

/**
 * 单只持仓的研究切片（任务书 D3）。所有数字都由本地只读缓存计算：
 * - 不使用宽泛行业中位收益替代 ETF 自身收益；
 * - 数据缺失时字段为 null 并在 `unavailable` 说明，而不是补 0 或沿用旧值。
 */
export interface HoldingResearch {
  /** 切片依据的行情日期与可用性；与 as_of 不同即过期。 */
  data: {
    bar_date: string | null;
    as_of_trade_date: string;
    fresh: boolean;
    /** 用于计算的 bar 根数（最多61；60个收益区间）。 */
    bars_used: number;
    price_basis: 'qfq_adjusted' | 'unavailable_adjustment';
  };
  /** 1. 当日行情。 */
  quote: {
    close_cny: number | null;
    pct_chg: number | null;
    amount_cny: number | null;
    vol_shares: number | null;
    /** 一手成本（100 份，分）。 */
    one_lot_cents: number | null;
  };
  /** 2. 趋势 / 相对强弱 / 波动与风险。 */
  trend: {
    ret5_pct: number | null;
    ret20_pct: number | null;
    ret60_pct: number | null;
    ma20_cny: number | null;
    ma60_cny: number | null;
    above_ma20: boolean | null;
    above_ma60: boolean | null;
    /** 相对沪深300（或可用宽基）的同窗口超额收益，单位百分点。 */
    excess_ret20_vs_broad_pct: number | null;
    /** 相对持有主题行业 20 日中位收益的差额，单位百分点（ETF 自身收益，不是行业中位）。 */
    excess_ret20_vs_theme_pct: number | null;
    realized_vol_60d_pct: number | null;
    max_drawdown_60d_pct: number | null;
    /** 最新 bar 距最近 20 日最低收盘的距离（%），用于观察触发。 */
    distance_to_20d_low_pct: number | null;
  };
  /** 3. 与相关行业/宽基的对比对象（真实代码与窗口，便于复核）。 */
  comparison: { kind: 'index' | 'sector' | 'benchmark'; reference: string; window_bars: number; as_of: string | null }[];
  /** 4. 投资逻辑与反证。 */
  investment_thesis: string[];
  counter_thesis: string[];
  /** 5. 持有 / 观察 / 减仓 / 轮动的研究条件（条件化，不是指令）。 */
  conditions: { stance: 'HOLD' | 'WATCH' | 'REDUCE' | 'ROTATE'; when: string[] }[];
  /** 6. 数据日期、可用性与失效条件。 */
  availability: { available: boolean; unavailable: string[]; invalid_if: string[] };
}

/**
 * 主动轮动与风险比较（任务书 D4 / goal-1026 §5.1、§5.2）。
 *
 * 这不是收益预测，也不是下单计划：五个方案并列给出同一套可复核的数字
 * （资金来源、可卖数量、一手金额、费用、交易前后集中度、压力情景），
 * 并各自说明“为什么当前不可执行”。没有 RESEARCH_VERIFIED 证据时，
 * REDUCE / ROTATE / DEFENSIVE 一律只是研究比较，绝不自动生成卖出指令。
 *
 * §5.1 双轨：`executable` 恒为 false（研究比较≠下单授权），但**为什么不成立**
 * 分两轨披露——`risk_track` 只列账户/权限/费用/行情门控，`alpha_track` 单独披露
 * 轮动证据状态；风险管理轨的研究与门控判定不再被 Alpha 证据缺失涂黑。
 * §5.2 七情景：`scenario_matrix` 给出七情景 × 五方案的十列对照（幅度为声明式假设）。
 */
export type RotationScenario = 'HOLD' | 'REDUCE' | 'ROTATE' | 'DEFENSIVE' | 'NO_ACTION' | 'ADD';

/** 风险轨门控状态：只编码账户完整性、权限、费用、行情（+已确认风险策略，由 risk_budget 披露）。 */
export interface DailyRiskTrack {
  gates_satisfied: boolean;
  blocked_by: string[];
  /** 该方案是否具备可执行参考的内容（执行腿/示意腿）；HOLD/NO_ACTION 恒为 false。 */
  has_execution_reference: boolean;
  blocked_by_alpha: false;
  note: string;
}

/** Alpha 轮动轨证据状态：只出现在轮动轨字段，不进入风险轨判定。 */
export interface DailyAlphaTrack {
  status: 'VERIFIED' | 'UNVERIFIED' | 'NOT_SUPPLIED' | 'NOT_APPLICABLE';
  evidence_verified: boolean | null;
  reason: string | null;
  note: string;
}

export interface DecisionComparison {
  as_of_trade_date: string;
  /** 研究起点：集中度最高的持仓（不是“必须卖出的标的”）。 */
  focus: { ts_code: string; name: string | null; weight: number; market_value_cents: number; quantity: number } | null;
  cash: { before_cents: number; min_equity_lot_cents: number | null; sufficient_for_one_lot: boolean | null };
  concentration_before: { hhi: number | null; effective_positions: number | null; top_weight: number | null; equity_weight: number | null };
  /** 卖出资金的来源与可卖性（来自账本门控；缺失时为 null）。 */
  sellable: Record<string, { quantity: number; sellable_quantity: number; settlement_rule: string }>;
  options: {
    action: RotationScenario;
    label: string;
    summary: string;
    executable: false;
    not_actionable_because: string[];
    /** §5.1 风险轨：只由账户/权限/费用/行情门控决定，不含 Alpha 证据原因。 */
    risk_track: DailyRiskTrack;
    /** §5.1 Alpha 轮动轨：证据状态只在这里与 rotation_plan 出现。 */
    alpha_track: DailyAlphaTrack;
    cash_after_cents: number | null;
    total_assets_after_cents: number | null;
    fees_cents: number;
    fee_breakdowns: { ts_code: string; side: 'BUY' | 'SELL'; breakdown: FeeBreakdown }[];
    quantity_basis: 'user_research_parameter' | 'no_trade' | 'equity_liquidation_stress_only' | 'not_provided';
    funding_status: 'NO_TRADE' | 'QUANTITY_REQUIRED' | 'INVALID_QUANTITY' | 'PRICE_UNAVAILABLE' | 'SELLABILITY_UNKNOWN' | 'NOT_SELLABLE' | 'INSUFFICIENT_CASH' | 'FUNDED';
    by_asset_class_after: { asset_class: AssetClass; market_value_cents: number; weight: number }[];
    theme_exposure_after: { key: string; market_value_cents: number; weight: number }[];
    industry_exposure_after: { key: string; market_value_cents: number; weight: number }[];
    concentration_after: { hhi: number | null; effective_positions: number | null };
    exposure_after: { equity_weight: number | null };
    stress_after: { equity_shock_pct: number; loss_cents: number | null; note: string } | null;
    /** 压力损失占该情景总资产比例；没有用户确认的组合级风险预算时不判断是否超限。 */
    risk_budget: {
      status: 'NO_USER_CONFIRMED_PORTFOLIO_BUDGET' | 'PORTFOLIO_RISK_POLICY_APPROVED';
      stress_loss_pct_of_total_assets: number | null; per_stock_plan_risk_limit_pct: 0.5; note: string;
      /** 已批准政策存在时（asOf ≥ 批准日）逐情景给出同一份政策与回撤状态，与 portfolio_risk 一致。 */
      policy?: {
        rule_version: string; approved_on: string; per_trade_risk_budget_pct: number; position_cap: null;
        warning_level: string; warning_triggered: boolean;
        drawdown: { scope: string; full_history: false; window: { start: string; end: string } | null; points_used: number; current_drawdown_pct: number | null };
      };
    };
    /** 主动轮动需要相对优势证据；风险控制依据用户确认的风险约束，但仍受账户状态、交易规则与成本检查。 */
    decision_basis: 'ACTIVE_ROTATION' | 'RISK_CONTROL' | 'NO_TRADE';
    opportunity_cost: string;
    sell_plan: {
      ts_code: string; quantity: number; sellable_quantity: number; settlement_rule: string;
      /** 全部退出研究（数量 = 持仓，且必须在可卖数量内）。 */
      sell_all: boolean;
      one_lot_cents: number; gross_cents: number; fees_cents: number; net_cents: number; cash_after_cents: number;
    } | null;
    rotation_plan: {
      buy_code: string; buy_name: string | null; category: string; price_milli: number | null;
      one_lot_cents: number | null; cash_sufficient_for_one_lot: boolean | null;
      quantity: number | null; fees_cents: number | null;
      spend_cents: number | null; cash_after_cents: number | null; advantage_status: 'UNVERIFIED';
    } | null;
    invalidation_conditions: string[];
    fact_meta: FactMeta;
  }[];
  /**
   * 现金建仓/加仓研究（WP4）。只要账户有现金就给出容量（一手成本、可买手数、
   * 摩擦成本占拟投入比例）；指定了 `buyCode` 时再给出该标的的整手方案。
   * 现金建仓同样不带执行授权，`executable` 恒为 false。
   */
  cash_plan: {
    code: string | null;
    name: string | null;
    price_milli: number | null;
    one_lot_cents: number | null;
    one_lot_cost_cents: number | null;
    /** 现有现金可负担的整手数量（不含加仓的卖出回款）。 */
    affordable_lots: number | null;
    max_quantity: number | null;
    quantity: number | null;
    spend_cents: number | null;
    fees_cents: number | null;
    /** 预估摩擦成本占拟投入金额比例（%）；滑点单列为估计。 */
    fee_pct_of_spend: number | null;
    cash_after_cents: number | null;
    funded: boolean;
    funding_status: 'FUNDED' | 'PRICE_UNAVAILABLE' | 'INSUFFICIENT_CASH' | 'INVALID_QUANTITY' | 'NOT_PROVIDED' | 'CASH_UNAVAILABLE';
    invalidation_conditions: string[];
    fact_meta: FactMeta;
  };
  /**
   * 首选＋备选（WP4）。研究倾向、执行可行性、策略证据等级分开列示：
   * 首选只表示“在当前证据与资金约束下更值得研究的方向”，不是下单指令；
   * 没有经复核的优势证据时策略证据恒为 UNVERIFIED。
   */
  decision_plans: {
    role: 'PREFERRED' | 'BACKUP';
    action: RotationScenario;
    label: string;
    research_lean: string;
    execution_feasibility: 'NOT_AUTHORIZED' | 'BLOCKED';
    execution_blockers: string[];
    strategy_evidence: 'UNVERIFIED' | 'VERIFIED';
    strongest_counter: string;
    conditions: string[];
    invalidation_conditions: string[];
  }[];
  /** §5.2 七情景 × 五方案十列对照（幅度为声明式假设；情景 1 与 r1-asset-stress 同口径合并）。 */
  scenario_matrix: ScenarioMatrix;
  note: string;
}

export interface CandidateCashCompetition {
  available: boolean;
  cash_cents: number | null;
  /** 一手候选所需金额（分）与现金比较；只在候选有价时计算。 */
  entries: {
    ts_code: string;
    name: string | null;
    category: string;
    status: string;
    score: number | null;
    price_milli: number | null;
    one_lot_cents: number | null;
    one_lot_total_cents: number | null;
    fees_cents: number | null;
    cash_sufficient_for_one_lot: boolean | null;
    /**
     * 直接复用 etfUniverse 的筛选资格，不在这里重新筛选：
     * eligible = 身份、报价及筛选证据齐全；research_only = 仅研究观察；
     * excluded = 有排除原因（真实持仓仍可能作为行展示）。
     * 旧报告没有该字段，渲染层按“资格未知”保持原有口径。
     */
    eligibility?: EtfCandidateRow['eligibility'];
    note: string;
    /** 每个候选事实都带 as_of / 来源 / 质量状态。 */
    fact_meta: FactMeta;
  }[];
  screening: EtfCandidateScreenResult | null;
  note: string;
}

export interface PlanTrackingEntry {
  plan_id: string;
  as_of_trade_date: string;
  status: string;
  action_code: string;
  action_summary: string;
  expected_by: string | null;
  outcome: 'unknown' | 'triggered' | 'invalidated' | 'not_applicable';
  outcome_basis: string;
}

export interface PlanTracking {
  available: boolean;
  reason: string | null;
  entries: PlanTrackingEntry[];
  note: string;
}

export interface V3CockpitSummary {
  schema: 'v3-offensive-cockpit/1.0';
  as_of_trade_date: string;
  policy_release: {
    strategy_id: string;
    version: string;
    content_hash: string;
    production_admission: string;
    bp1_pullback_enabled: boolean;
    bp2_breakout_enabled: boolean;
    bp2_status: string;
    /** 覆盖文件回退诊断（空 = 无覆盖或覆盖有效）。 */
    diagnostics: string[];
    /** 准入账本是否允许新开仓（只停新增买入，不阻断报告/止损）。 */
    runtime_can_open: boolean;
    runtime_admission: {
      configured: boolean;
      store_available: boolean;
      latest_action: string | null;
      latest_in_validity: boolean;
      evaluated_as_of: string | null;
    };
    defensive_bond_reservoir_etf?: string;
    defensive_reservoir_mode?: 'TREASURY_ETF' | 'CASH_EQUIVALENT';
    treat_wealth_as_cash_equivalent?: boolean;
    drawdown_control_mode?: 'HARD_STEP_LOCK' | 'TWO_STAGE_GRADUAL' | 'CPPI_F15_M5';
    recovery_overlay_enabled?: boolean;
    sector_pioneer_enabled?: boolean;
    lowvol_core_permanent_share_bps?: number;
    deconcentration_plan_enabled?: boolean;
    regime_target_enforced_on_existing_holdings?: boolean;
    align_glide_carryover_bps?: number;
    equity_align_drift_band_bps?: number;
    chassis_single_etf_per_style_bucket?: boolean;
  };
  principal: {
    initial_principal_cents: number;
    current_nav_cents: number;
    to_principal_gap_cents: number;
    to_principal_return_needed_pct: number;
    loss_from_principal_pct: number;
  };
  market_regime: {
    regime: V3ActionEngineOutput['market_regime']['regime'];
    regime_label_zh: string;
    raw_regime: V3ActionEngineOutput['market_regime']['raw_regime'];
    hysteresis_held: boolean;
    crash_override: boolean;
    style: V3ActionEngineOutput['market_regime']['style'];
    style_label_zh: string;
    style_spread_20d_pp: number | null;
    target_equity_bps?: number;
    defensive_cash_bps?: number;
    target_equity_pct?: number;
    defensive_cash_pct?: number;
    pct_above_ma60: number | null;
    pct_above_ma20?: number | null;
    amount_vs_ma20: number | null;
    limit_down: number | null;
    hs300_above_ma60: boolean | null;
    zz500_above_ma60: boolean | null;
    cyb_above_ma60: boolean | null;
    recovery_state?: V3ActionEngineOutput['market_regime']['recovery_state'];
    ice10_active?: boolean;
    ice10_remaining_days?: number;
  };
  fundamental_regime?: {
    available: boolean;
    b1_state: V3ActionEngineOutput['fundamental_regime']['b1_state'];
    b1_state_label_zh: string;
    erp_pct_756: number | null;
    bp_pct_756: number | null;
    erp_bps: number | null;
    dv_lowvol_bps: number | null;
    cgb_1y_bps: number | null;
    cgb_10y_bps: number | null;
    term_spread_bps: number | null;
    edi_bps: number | null;
    stale_fallback_days: number;
    warning: string | null;
    summary_zh: string;
  };
  fvo?: {
    overlay_id: string | null;
    raw_delta_bps: number;
    effective_delta_bps: number;
    expires_trade_date: string | null;
    attribution_60d_bps: number | null;
    band_halved: boolean;
    zeroed_reason: string | null;
    summary_zh: string;
  };
  /** 右侧修复档前瞻监控：冰点底座、次日触发门槛、目标权益与 FVO 解锁状态（只读诊断）。 */
  right_side_inflection_watch?: RightSideInflectionWatch;
  three_pillar_cockpit?: {
    technical_zh: string;
    fundamental_zh: string;
    forward_view_zh: string;
  };
  router: {
    circuit_breaker_label_zh: string;
    risk_evidence_version?: 1;
    risk_measurement_start_trade_date?: string;
    drawdown_control_mode?: V3ActionEngineOutput['router']['drawdown_control_mode'];
    l2_trigger_drawdown_bps: number;
    post_breaker_equity_bps: number;
    deconcentration_preemptive_active: boolean;
    policy_version: string;
  } & ({
    risk_anchor_status: 'UNVERIFIED';
    // Only a previously recorded L2 lock can be stated without a verified anchor.
    circuit_breaker_status?: 'L2_LOCKED';
    drawdown_control_stage?: 'L2_LOCKED';
    locked_until_trade_date?: string | null;
  } | {
    risk_anchor_status?: 'VERIFIED';
    effective_regime: V3ActionEngineOutput['router']['effective_regime'];
    circuit_breaker_status: V3ActionEngineOutput['router']['circuit_breaker_status'];
    drawdown_control_stage?: V3ActionEngineOutput['router']['drawdown_control_stage'];
    drawdown_equity_cap_bps?: number | null;
    locked_until_trade_date: string | null;
    hwm_nav_cents: number;
    hwm_date: string;
    hwm_drawdown_pct: number;
    work_hwm_nav_cents?: number;
    work_hwm_date?: string;
    work_hwm_drawdown_pct?: number;
    ramp_until_trade_date?: string | null;
    ramp_factor_bps?: number;
    lifeline_nav_cents: number;
    lifeline_buffer_cents: number;
    lifeline_buffer_pct: number;
    sub_strategies: V3ActionEngineOutput['router']['sub_strategies'];
    sub_strategies_zh: V3ActionEngineOutput['router']['sub_strategies_zh'];
  });
  deconcentration?: {
    plan_present: boolean;
    ts_code: string;
    plan_status: V3ActionEngineOutput['deconcentration']['plan_status'];
    plan_mode: V3ActionEngineOutput['deconcentration']['plan_mode'];
    initial_shares: number;
    current_shares: number;
    target_keep_bps: number;
    target_keep_pct: number;
    target_keep_shares: number;
    tactical_slot_bps: number;
    tactical_slot_pct: number;
    max_grind_weight_pct: number;
    drift_harvest_trigger_pct: number;
    preemptive_weight_threshold_pct: number;
    normal_lifeline_pct: number;
    reload_discount_pct: number;
    take_profit_pct: number;
    rebound_pct: number;
    tactical_shares: number;
    tactical_entry_price_cny: number | null;
    tactical_entry_date: string | null;
    tactical_take_profit_cny: number | null;
    completed_swing_count: number;
    live_weight_pct: number | null;
    reference_price_cny: number | null;
    rebound_trigger_cny: number | null;
    support_floor_cny: number | null;
    ma60_cny: number | null;
    ma60_protect_cny: number | null;
    downside_protect_cny: number | null;
    downside_protect_mode: V3ActionEngineOutput['deconcentration']['downside_protect_mode'];
    breakdown_ma60_2d: boolean;
    next_monthly_trigger_date: string | null;
    recommended_sell_shares: number;
    recommended_buy_shares: number;
    active_trigger_reason: V3ActionEngineOutput['deconcentration']['active_trigger_reason'];
    tranches: V3ActionEngineOutput['deconcentration']['tranches'];
    grind_guards: V3ActionEngineOutput['deconcentration']['grind_guards'];
    status_summary_zh: string;
  };
  reconciliation_reminder: V3ActionEngineOutput['reconciliation_reminder'];
  super_etf_candidates: V3ActionEngineOutput['super_etf_candidates'];
  cross_border_monitor: V3ActionEngineOutput['cross_border_monitor'];
  stock_swing_candidates?: V3ActionEngineOutput['stock_swing_candidates'];
  sector_pioneer_candidates?: V3ActionEngineOutput['sector_pioneer_candidates'];
  align_summary?: V3ActionEngineOutput['align_summary'];
  actions_summary: Array<{
    priority: ActionEnginePlan['priority'];
    code: string;
    kind: ActionEnginePlan['kind'];
    title: string;
    legs: ActionEnginePlan['legs'];
    fees_cents: number;
  }>;
}

export interface DailyReportResult {
  schema: typeof DAILY_REPORT_SCHEMA;
  decision_summary?: DecisionSummary;
  report_id: string;
  status: DailyReportStatus;
  actionable: boolean;
  /** 报告第一节，永远是这一项。 */
  /** 第一节（一页摘要）：最多 maxActions 个动作。 */
  first_section: {
    heading: '下一交易日最值得做的 0-3 个动作及理由';
    count: number;
    actions: ActionPlan[];
    no_action_reason: string | null;
    observation_triggers: string[];
  };
  /** 完整执行清单：不按一页摘要上限截断，执行腿必须在任何动作数下保留。 */
  execution_plan: {
    count: number;
    actions: ActionPlan[];
  };
  as_of_trade_date: string;
  expected_next_trade_date: string | null;
  /** 各时间戳：日报目标日、账户确认、行情更新、生成时间。 */
  timestamps: {
    as_of_trade_date: string;
    account_confirmed_at: string | null;
    quote_updated_at: string | null;
    generated_at: string | null;
  };
  account_status: string;
  /** 本次日报实际使用的账户标识，以及它来自显式参数还是默认解析（C1）。 */
  account_id: string;
  account_id_source: 'explicit' | 'default';
  /** 账户口径对照：快照参考价 vs 当日收盘重估（C4）。 */
  account_view: ReturnType<typeof buildAccountView>;
  /** 主动轮动与风险比较：五个方案并列，全部不可执行（D4）。 */
  decision_comparison: DecisionComparison;
  data_quality: {
    status: 'OK' | 'DEGRADED' | 'INSUFFICIENT';
    summary_status: string;
    missing_fields: string[];
    quotes: { ready: string[]; stale: string[]; not_ready: string[]; missing: string[] };
    market_report: { available: boolean; report_id: string | null; as_of_trade_date: string | null; freshness: string };
    screening: { status: string; missing_tables: string[] };
    /** 市场 / ETF 价格 / ETF 份额与复权 / 账户身份 / 交易完整性 / 研究证据 / 可执行性。 */
    tiers: {
      market_data: { status: string; as_of: string | null; detail: string };
      etf_price: { status: string; ready: string[]; not_ready: string[]; detail: string };
      etf_share_adjustment: { status: string; detail: string };
      account_identity: { status: string; verified: boolean; detail: string };
      account_trade_completeness: { status: string; detail: string };
      research_evidence: { status: string; detail: string };
      trade_plan_executability: { status: string; detail: string };
    };
    notes: string[];
  };
  market_judgement: {
    available: boolean;
    regime: string | null;
    regime_label: string | null;
    tone: string | null;
    judgement: string[];
    /** 当日涨跌停/成交参与事实；无该区块或数据不完整时为 null。 */
    sentiment: {
      status: 'complete' | 'partial' | 'missing' | 'unavailable';
      as_of: string | null;
      limit_up: number | null;
      limit_down: number | null;
      limit_up_ratio: number | null;
      limit_down_ratio: number | null;
      amount_vs_ma20: number | null;
    } | null;
    counter_evidence: { id: string; statement: string; as_of: string; source: string }[];
    support_evidence: { id: string; statement: string; as_of: string; source: string }[];
    research_status: 'UNVERIFIED';
    fact_meta: FactMeta;
  };
  holdings: HoldingAssessment[];
  candidate_vs_cash: CandidateCashCompetition;
  concentration: {
    hhi: number | null;
    effective_positions: number | null;
    top_position: { ts_code: string; name: string; weight: number } | null;
    equity_weight: number | null;
    cash_ratio: number | null;
    disclosure: string[];
  };
  drawdown: {
    /** 账户全历史最大回撤是否可得；有已批准政策时仍为 false，观察窗口回撤另见 observation_window。 */
    available: false;
    reason: 'no_history';
    disclosure: string;
    scope?: 'FULL_HISTORY';
    observation_window?: {
      available: boolean; scope: 'OBSERVATION_WINDOW_SINCE_BASELINE'; full_history: false;
      window: { start: string; end: string } | null; points_used: number;
      current_drawdown_pct: number | null; max_drawdown_pct_in_window: number | null; source: 'portfolio_risk.drawdown';
    };
  };
  plan_tracking: PlanTracking;
  /** 已批准组合风险政策与当前风险状态；asOf 早于批准日或未记录政策时省略（旧报告字节不变）。 */
  portfolio_risk?: any;
  gate: {
    satisfied: boolean;
    is_current: boolean;
    account_status: string;
    /** 与 decision.ts 同源：same_day_snapshot / ledger_reconstruction / none。 */
    state_basis: 'same_day_snapshot' | 'ledger_reconstruction' | 'none';
    snapshot_as_of: string | null;
    reported_events_through: string | null;
    last_user_reconciled_at: string | null;
    unreported_trade_risk: boolean;
    /** 与 decision.ts 同源的完整性声明有效处置（原始风险 vs 执行阻塞位）。 */
    declaration: AccountStatusEvaluation['declaration'] | null;
    reasons: { code: string; detail: string }[];
    warnings: { code: string; detail: string }[];
    note: string;
  };
  fact_register: { id: string; value: string | number | boolean | null; as_of: string | null; source: string; quality: string; claim_status: 'FACT' | 'UNVERIFIED' }[];
  assumptions: {
    fees: {
      assumed: true; values: FeeRules;
      /** 已批准政策日及之后：values 只是品类默认；逐代码费用档案（若有）见 per_code，优先于默认。 */
      scope?: 'CATEGORY_DEFAULT';
      per_code?: { ts_code: string; classification: string; profile_ids: string[]; commission_rate: number; commission_min_cents: number;
        commission_rate_evidence: string; commission_min_evidence: string }[];
    };
    lots: { assumed: true; values: LotRules };
    note: string;
  };
  not_covered: string[];
  disclaimer: string;
  /** V3 进取型低频攻防驾驶舱（仅注入确定性业务字段，不改变 report[0]==='schema'）。 */
  v3_cockpit?: V3CockpitSummary;
  /** 只读辅助技术面背景（在动作引擎与 report_id 之后计算，不影响任何 V3.4.1 决策）。 */
  technical_context?: InstrumentTechnicalAdvisory;
}

// ---------------------------------------------------------------- 小工具

const YMD = /^\d{8}$/;
const r2 = (value: number): number => Math.round(value * 100) / 100;
const r6 = (value: number): number => Math.round(value * 1000000) / 1000000;

/**
 * Tick-aware price formatting (P0-1, goal-1109): ETFs trade at 0.001 tick below
 * 10 yuan (e.g. 159558 → 0.686); stocks at 0.01 tick. Never 4-decimal padding.
 */
export function tickPrice(value: number): string {
  return value < 10 ? value.toFixed(3) : value.toFixed(2);
}

function tableExists(db: DatabaseSync | null | undefined, name: string): boolean {
  if (!db) return false;
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  } catch {
    return false;
  }
}

/** 下一交易日：交易日历里严格大于 asOf 的第一个开市日；日历缺失为 null。 */
function nextTradeDay(marketDb: DatabaseSync | null | undefined, asOf: string): string | null {
  if (!marketDb || !tableExists(marketDb, 'trade_cal')) return null;
  try {
    const row = marketDb.prepare('SELECT cal_date FROM trade_cal WHERE is_open = 1 AND cal_date > ? ORDER BY cal_date LIMIT 1').get(asOf) as any;
    return row?.cal_date ?? null;
  } catch {
    return null;
  }
}

/** 行情缓存最近一次 fund_daily 同步时间；缺失为 null。 */
function quoteUpdatedAt(marketDb: DatabaseSync | null | undefined): string | null {
  if (!marketDb || !tableExists(marketDb, 'fund_sync_log')) return null;
  try {
    const row = marketDb.prepare("SELECT MAX(synced_at) AS t FROM fund_sync_log WHERE dataset = 'fund_daily'").get() as any;
    return row?.t ? String(row.t) : null;
  } catch {
    return null;
  }
}

/** 单个 ETF 的一手成本（分）；价格来自 researchSummary 的持仓/候选事实。 */
function oneLotCents(priceMilli: number | null, lotSize: number): number | null {
  return priceMilli === null ? null : valueCents(lotSize, priceMilli);
}

// ---------------------------------------------------------------- 单只持仓研究（D3）

const RESEARCH_WINDOW_BARS = 61; // 60 returns require 61 price observations.
const BROAD_INDEX_CODES = ['000300.SH', '000905.SH', '000852.SH', '000001.SH'];

function pctChange(from: number, to: number): number | null {
  if (!(from > 0) || !Number.isFinite(to)) return null;
  return r2((to / from - 1) * 100);
}

function mean(values: number[]): number | null {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

function stdev(values: number[]): number | null {
  if (values.length < 2) return null;
  const m = mean(values)!;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - m) ** 2, 0) / (values.length - 1));
}

function maxDrawdown(values: number[]): number | null {
  if (values.length < 2) return null;
  let peak = values[0];
  let worst = 0;
  for (const value of values) {
    if (value > peak) peak = value;
    if (peak > 0) worst = Math.min(worst, value / peak - 1);
  }
  return r2(worst * 100);
}

/**
 * 单只 ETF 的研究切片。价格口径与候选筛选一致：有复权因子时用 qfq（基准 = as_of
 * 之前最后一个因子），缺因子时显式退化为原始收盘并标注。
 *
 * 关键约束（D3）：不使用宽泛行业中位收益替代 ETF 自身收益。相对强弱分两部分：
 * 1) ETF 自身 20 日收益 vs 宽基指数 20 日收益；
 * 2) ETF 自身 20 日收益 vs 其主题行业 20 日中位收益（行业数字只作为对照，不是 ETF 的收益）。
 */
function buildHoldingResearch(
  marketDb: DatabaseSync | null | undefined,
  holding: any,
  asOf: string,
  market: any,
  lots: LotRules,
): HoldingResearch {
  const code = String(holding.ts_code);
  const unavailable: string[] = [];
  const empty: HoldingResearch = {
    data: { bar_date: holding.latest_bar_date ?? null, as_of_trade_date: asOf, fresh: false, bars_used: 0, price_basis: 'unavailable_adjustment' },
    quote: { close_cny: null, pct_chg: null, amount_cny: null, vol_shares: null, one_lot_cents: null },
    trend: {
      ret5_pct: null, ret20_pct: null, ret60_pct: null, ma20_cny: null, ma60_cny: null,
      above_ma20: null, above_ma60: null, excess_ret20_vs_broad_pct: null, excess_ret20_vs_theme_pct: null,
      realized_vol_60d_pct: null, max_drawdown_60d_pct: null, distance_to_20d_low_pct: null,
    },
    comparison: [],
    investment_thesis: [],
    counter_thesis: [],
    conditions: [],
    availability: { available: false, unavailable, invalid_if: [] },
  };
  if (!marketDb) {
    unavailable.push('市场缓存不可用');
    return empty;
  }
  let bars: any[];
  try {
    bars = marketDb.prepare(`
      SELECT trade_date, open, high, low, close, pct_chg, vol, amount
      FROM fund_daily WHERE ts_code = ? AND trade_date <= ? ORDER BY trade_date DESC LIMIT ?`)
      .all(code, asOf, RESEARCH_WINDOW_BARS) as any[];
  } catch {
    unavailable.push('fund_daily 不可读');
    return empty;
  }
  bars.reverse();
  if (!bars.length) {
    unavailable.push('窗口内没有基金日线');
    return empty;
  }
  const validOhlc = (bar: any) => [bar.open, bar.high, bar.low, bar.close].every(value => typeof value === 'number' && Number.isFinite(value) && value > 0)
    && bar.high >= Math.max(bar.open, bar.close, bar.low) && bar.low <= Math.min(bar.open, bar.close, bar.high);
  const base = safeFundBaseFactor(marketDb, code, asOf);
  const factors = new Map<string, number>();
  if (base) for (const row of marketDb.prepare('SELECT trade_date, adj_factor FROM fund_adj WHERE ts_code = ? AND trade_date <= ? AND adj_factor > 0')
    .all(code, asOf) as any[]) factors.set(String(row.trade_date), Number(row.adj_factor));
  // Preserve every observation and its date. Missing factors/OHLC invalidate a
  // window; dropping rows would silently change its holding period.
  const priced = bars.map(bar => {
    const factor = factors.get(String(bar.trade_date));
    const valid = validOhlc(bar);
    if (!valid) unavailable.push(`OHLC异常:${bar.trade_date}`);
    if (!base || !factor || !Number.isFinite(factor)) unavailable.push(`复权因子缺失:${bar.trade_date}`);
    const ratio = base && factor && Number.isFinite(factor) ? adjustmentRatio('qfq', factor, base.adj_factor) : Number.NaN;
    return { ...bar, price: valid && Number.isFinite(ratio) && ratio > 0 ? bar.close * ratio : null };
  });
  const closes = priced.map(bar => bar.price ?? Number.NaN);
  const last = priced.at(-1)!;
  const lastBar = bars.at(-1)!;
  const expectedDates = tableExists(marketDb, 'trade_cal')
    ? (marketDb.prepare('SELECT cal_date FROM trade_cal WHERE is_open=1 AND cal_date<=? ORDER BY cal_date DESC LIMIT 61').all(asOf) as any[])
      .reverse().map(row => String(row.cal_date)) : [];
  const window = (n: number): number[] | null => {
    const values = closes.slice(-n);
    const actualDates = priced.slice(-n).map(bar => String(bar.trade_date));
    const dates = expectedDates.slice(-n);
    return values.length === n && values.every(Number.isFinite) && dates.length === n
      && actualDates.every((date, i) => date === dates[i]) ? values : null;
  };
  if (priced.length && expectedDates.length && priced.slice(-expectedDates.length).some((bar, i, rows) =>
    String(bar.trade_date) !== expectedDates.slice(-rows.length)[i])) unavailable.push('交易日日线缺口：不得压缩收益窗口');
  const retOver = (n: number): number | null => { const values = window(n + 1); return values ? pctChange(values[0], values.at(-1)!) : null; };
  const ma = (n: number): number | null => { const values = window(n); return values ? mean(values) : null; };
  const ma20 = ma(20);
  const ma60 = ma(60);
  const riskWindow = window(61);
  const returns = riskWindow ? riskWindow.slice(1).map((price, index) => price / riskWindow[index] - 1) : [];
  const lowWindow = window(20);
  const low20 = lowWindow ? Math.min(...lowWindow) : null;

  // 对照：真实的宽基指数与主题行业；只用缓存里确实存在的数据。
  const comparison: HoldingResearch['comparison'] = [];
  let broadRet20: number | null = null;
  let broadName: string | null = null;
  for (const indexCode of BROAD_INDEX_CODES) {
    try {
      const rows = (marketDb.prepare('SELECT trade_date, close FROM index_daily WHERE ts_code = ? AND trade_date <= ? ORDER BY trade_date DESC LIMIT 21')
        .all(indexCode, asOf) as any[]).reverse();
      const own = priced.slice(-21);
      if (rows.length !== 21 || own.length !== 21 || !rows.every((row, i) => row.trade_date === own[i].trade_date
        && typeof row.close === 'number' && Number.isFinite(row.close) && row.close > 0)
        || own.at(-1)?.trade_date !== asOf) continue;
      broadRet20 = pctChange(rows[0].close, rows.at(-1)!.close);
      broadName = indexCode;
      comparison.push({ kind: 'index', reference: indexCode, window_bars: 20, as_of: rows.at(-1)!.trade_date });
      break;
    } catch { /* Missing index cache remains explicitly unavailable. */ }
  }
  if (broadRet20 === null) unavailable.push('index_daily 缺少与ETF窗口日期一致的宽基指数窗口，无法计算相对宽基强弱');

  const themeIndustry = holding.industry && holding.industry !== 'unclassified' ? String(holding.industry) : null;
  const sector = themeIndustry && market?.sectors?.all
    ? market.sectors.all.find((row: any) => row.industry === themeIndustry) ?? null
    : null;
  if (sector) comparison.push({ kind: 'sector', reference: String(sector.industry), window_bars: 20, as_of: market?.as_of_trade_date ?? null });
  else if (themeIndustry) unavailable.push('市场日报缺少该持仓行业的中位收益，无法做行业对照');

  const ret20 = retOver(20);
  const excessBroad = ret20 != null && broadRet20 != null ? r2(ret20 - broadRet20) : null;
  const excessTheme = ret20 != null && sector && market?.as_of_trade_date === lastBar.trade_date && typeof sector.ret20_median_pct === 'number'
    ? r2(ret20 - sector.ret20_median_pct) : null;

  const priceBasis: HoldingResearch['data']['price_basis'] = base ? 'qfq_adjusted' : 'unavailable_adjustment';
  if (!base) unavailable.push('缺少 fund_adj 因子，复权收益不可用，不回退混合原始收盘');
  if (closes.length < 61) unavailable.push(`可比收益序列只有 ${closes.length} 根（60日收益和风险需要61根）`);

  const closeCny = validOhlc(lastBar) ? lastBar.close : null;
  const oneLot = closeCny === null ? null : valueCents(lots.etf_lot_size, Math.round(closeCny * 1000));
  const fresh = holding.bar_quality === 'READY';
  if (!fresh) unavailable.push(`行情质量 ${holding.bar_quality}：目标交易日收盘行情不可用`);

  const themeLabel = holding.theme_label ?? holding.theme;
  const investmentThesis = [
    `持仓 ${holding.name ?? code}（${themeLabel}）当前权重 ${(holding.weight * 100).toFixed(2)}%`,
    ...(excessBroad != null
      ? [`ETF 自身 20 日收益 ${ret20?.toFixed(2)}%，相对 ${broadName} ${excessBroad >= 0 ? '高' : '低'} ${Math.abs(excessBroad).toFixed(2)} 个百分点`]
      : []),
    ...(excessTheme != null
      ? [`ETF 自身 20 日收益相对其行业（${themeIndustry}）中位收益 ${excessTheme >= 0 ? '高' : '低'} ${Math.abs(excessTheme).toFixed(2)} 个百分点`]
      : []),
    ...(ma20 != null && last.price != null ? [`收盘 ${ma20 === null ? '' : last.price >= ma20 ? '站上' : '低于'} 20 日均价`] : []),
  ];
  const counterThesis = [
    '20 日相对强弱只描述过去，不预测未来；ETF 收益不能由行业中位收益代替。',
    ...(excessBroad != null && excessBroad < 0 ? ['ETF 自身 20 日收益弱于宽基：持有它的机会成本仍在。'] : []),
    ...(ma60 != null && last.price != null && last.price < ma60 ? ['收盘低于 60 日均价：中期趋势尚未修复。'] : []),
    '没有 RESEARCH_VERIFIED 级别的轮动证据，任何减仓/轮动都只是研究比较。',
  ];

  const conditions: HoldingResearch['conditions'] = [
    {
      stance: 'HOLD',
      when: fresh && excessBroad != null && excessBroad >= 0
        ? ['行情 READY 且 20 日相对宽基不落后时，继续持有；每次收盘后按同一口径复核。']
        : ['在行情 READY 之前不改变研究结论：当前数据不足以证明继续持有或卖出更优。'],
    },
    {
      stance: 'WATCH',
      when: [
        // Next-open watch threshold: 20 completed bars ending at as-of (P0-1).
        // The bar set is the last 20 closes up to and including as-of; it can
        // never be the same-day close of the future day being tested (no circularity).
        `收盘跌破最近 20 日最低收盘（${low20 === null ? '不可用' : tickPrice(low20)} 元，前复权口径）后，重新评估。`,
        ...(ma20 === null ? [] : [`收盘持续低于 20 日均价（${tickPrice(ma20)} 元）且相对宽基继续走弱。`]),
      ],
    },
    {
      stance: 'REDUCE',
      when: [
        '集中度风险 + 自身趋势转弱 + 存在同类别中数据更优的候选，三者同时成立时研究减仓。',
        '不设置机械的固定仓位阈值；减仓数量必须经过账户门控与可卖数量核对。',
      ],
    },
    {
      stance: 'ROTATE',
      when: [
        '只有当候选具备同日可校验行情、可比的自身收益/风险指标，且存在可追溯的 RESEARCH_VERIFIED 证据时，才研究轮动。',
        '轮动需要同时核对卖出资金来源、费用、一手金额和换仓后的集中度。',
      ],
    },
  ];

  const invalidIf = [
    `数据失效：${asOf} 之后出现新的交易日而本切片未更新。`,
    '复权因子发生变化（拆分/份额折算）：复权前后收益不可直接比较，必须重算。',
    '持仓数量或账户现金发生变化：集中度与可执行数量需要重新计算。',
    '行情被更正（上游修订）：本切片的收益与均线全部失效。',
  ];

  return {
    data: { bar_date: lastBar.trade_date ? String(lastBar.trade_date) : null, as_of_trade_date: asOf, fresh, bars_used: closes.length, price_basis: priceBasis },
    quote: {
      close_cny: closeCny,
      pct_chg: typeof lastBar.pct_chg === 'number' ? lastBar.pct_chg : null,
      amount_cny: typeof lastBar.amount === 'number' ? Math.round(lastBar.amount * 1000 * 100) / 100 : null,
      vol_shares: typeof lastBar.vol === 'number' ? Math.round(lastBar.vol * 100 * 100) / 100 : null,
      one_lot_cents: oneLot,
    },
    trend: {
      ret5_pct: retOver(5),
      ret20_pct: ret20,
      ret60_pct: retOver(60),
      ma20_cny: ma20 === null ? null : r2(ma20 * 1000) / 1000,
      ma60_cny: ma60 === null ? null : r2(ma60 * 1000) / 1000,
      above_ma20: ma20 === null || last.price === null ? null : last.price >= ma20,
      above_ma60: ma60 === null || last.price === null ? null : last.price >= ma60,
      excess_ret20_vs_broad_pct: excessBroad,
      excess_ret20_vs_theme_pct: excessTheme,
      realized_vol_60d_pct: returns.length === 60 ? r2(stdev(returns)! * Math.sqrt(252) * 100) : null,
      max_drawdown_60d_pct: riskWindow ? maxDrawdown(riskWindow) : null,
      distance_to_20d_low_pct: low20 && last.price ? r2((last.price / low20 - 1) * 100) : null,
    },
    comparison,
    investment_thesis: investmentThesis,
    counter_thesis: counterThesis,
    conditions,
    availability: { available: unavailable.length === 0, unavailable: [...new Set(unavailable)], invalid_if: invalidIf },
  };
}

/** 与 etf.ts 的 qfq 基准同源：asOf 之前最后一个正因子；表缺失时返回 null。 */
function safeFundBaseFactor(db: DatabaseSync, code: string, asOf: string): { trade_date: string; adj_factor: number } | null {
  try {
    return fundBaseFactor(db, code, asOf);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- 数据质量分层

/**
 * 独立披露的数据质量维度（任务书 D1）。市场 READY 不代表 ETF READY；
 * 账户 VERIFIED 不代表当天成交已确认；候选分数高不代表存在已验证的换仓优势。
 */
function buildQualityTiers(
  summary: any, screening: EtfCandidateScreenResult | null, gateSatisfied: boolean,
  accountStatus: string, gateReasons: { code: string }[], holdingsCount: number,
  accountEvaluation: AccountStatusEvaluation | null,
  hasActionable = false,
): {
  market_data: { status: string; as_of: string | null; detail: string };
  etf_price: { status: string; ready: string[]; not_ready: string[]; detail: string };
  etf_share_adjustment: { status: string; detail: string };
  account_identity: { status: string; verified: boolean; detail: string };
  account_trade_completeness: { status: string; detail: string };
  research_evidence: { status: string; detail: string };
  trade_plan_executability: { status: string; detail: string };
} {
  const marketReport = summary?.data_quality?.market_report ?? {};
  const quotes = summary?.data_quality?.quotes ?? {};
  const ready: string[] = quotes.ready ?? [];
  const notReady: string[] = [...(quotes.stale ?? []), ...(quotes.not_ready ?? []), ...(quotes.missing ?? [])];
  const shareReasons: string[] = (summary?.holdings ?? []).flatMap((holding: any) => (holding.bar_reasons ?? [])
    .filter((reason: string) => /share_|adj_factor/.test(String(reason))));
  if (screening?.data_coverage.status !== 'READY') shareReasons.push('候选筛选的份额或复权覆盖未全部READY');
  return {
    market_data: {
      status: marketReport.available ? (marketReport.freshness === 'same_day' ? 'READY' : 'STALE') : 'MISSING',
      as_of: marketReport.as_of_trade_date ?? null,
      detail: marketReport.available
        ? `A 股市场日报 ${marketReport.report_id}（${marketReport.as_of_trade_date}，${marketReport.freshness}）`
        : '没有可用的市场日报',
    },
    etf_price: {
      status: notReady.length === 0 && ready.length > 0 ? 'READY' : ready.length > 0 ? 'PARTIAL' : 'NOT_READY',
      ready,
      not_ready: [...new Set(notReady)],
      detail: `逐只 ETF 收盘行情：READY ${ready.length}/${holdingsCount}，其余 ${[...new Set(notReady)].join('、') || '无'}`,
    },
    etf_share_adjustment: {
      status: shareReasons.length === 0 ? 'OK' : 'DEGRADED',
      detail: shareReasons.length === 0
        ? '缓存未报告份额或复权缺口；逐只研究窗口仍需分别检查，份额不用于持仓估值'
        : `复权/份额存在缺口：${[...new Set(shareReasons)].join('; ')}`,
    },
    account_identity: {
      status: accountStatus,
      verified: accountStatus === 'REAL_ACCOUNT_VERIFIED',
      detail: accountStatus === 'REAL_ACCOUNT_VERIFIED'
        ? '账户身份已由用户确认为真实账户'
        : '账户身份未确认，账户数字只能作为研究数据',
    },
    account_trade_completeness: {
      status: accountEvaluation?.ok && !accountEvaluation.unreported_trade_risk ? 'CONFIRMED_THROUGH_TARGET_DATE' : 'UNCONFIRMED_RISK',
      detail: accountEvaluation?.ok && !accountEvaluation.unreported_trade_risk
        ? '完整性声明覆盖目标交易日且账本门控通过'
        : gateReasons.length === 0
          ? accountEvaluation?.reported_events_through
            ? `账本事件声明至 ${accountEvaluation.reported_events_through}（存在滞后提醒，不阻断既定规则执行）`
            : '未声明账本完整性；按可能存在未上报成交披露，已降为提醒，不阻断既定规则执行'
          : `账户完整性或账本门控未满足：${gateReasons.map(reason => reason.code).join('、') || '未知'}`,
    },
    research_evidence: {
      status: 'UNVERIFIED',
      detail: '没有经过前瞻检验的 RESEARCH_VERIFIED 证据；候选分数是启发式排序，不是换仓优势（Alpha 轨状态，不阻塞风险轨研究）',
    },
    trade_plan_executability: {
      status: hasActionable ? 'EXECUTABLE' : 'NOT_EXECUTABLE',
      // §5.1：可执行性只由账户/权限/费用/行情门控决定，**不再引用 Alpha 证据缺失**。
      detail: gateSatisfied
        ? hasActionable
          ? '账户、权限、费用与行情门控满足，已生成下一交易日可执行规则动作（V3 攻防引擎）。'
          : '账户、权限、费用与行情门控满足，但本日未触发新的调仓阈值，保持当前配置。'
        : `交易执行参考被下列门控阻塞：${gateReasons.map(reason => reason.code).join('、') || '未知'}`
          + '（只列账户/权限/费用/行情门控；轮动优势证据状态见 research_evidence 与轮动轨字段）。',
    },
  };
}

// ---------------------------------------------------------------- 主动轮动比较（D4）

/**
 * 五个方案的资金/风险测算。每个数字都可从当日缓存与快照独立复算：
 * - 卖出：可卖数量来自账本门控（T+1 由 replayAccount 决定），费用用 rules.ts 的假设值；
 * - 轮动：候选来自同一套 ETF 候选筛选，一手金额 = 100 × 收盘价；
 * - 集中度：HHI = Σ(持仓市值 / 总资产)²，交易后按“卖出所得现金 + 买入支出”重算；
 * - 压力：全部权益仓位施加声明式冲击（默认 −10%），不是历史回撤。
 *
 * goal-1026 §5.1 双轨：所有方案仍恒为 `executable: false`（研究比较 ≠ 下单授权，
 * 安全约束一条不减），但“为什么不成立”分两轨披露：
 * - `risk_track`：只由账户完整性、权限、费用、行情（与 risk_budget 的已确认风险策略）
 *   门控决定；**Alpha 优势证据缺失绝不进入该判定**——风险管理研究轨不再被涂黑；
 * - `alpha_track`：轮动证据状态只出现在轮动轨字段（ROTATE 与 rotation_plan）。
 *
 * goal-1026 §5.2：`scenario_matrix` 给出七个具名情景 × 五方案的十列对照，
 * 情景幅度全部是声明式假设/预固定口径，不是预测；情景 1 与 r1-asset-stress 同口径合并。
 */
function buildDecisionComparison(input: {
  asOf: string; holdings: HoldingAssessment[]; summary: any;
  accountView: ReturnType<typeof buildAccountView>; accountEvaluation: AccountStatusEvaluation | null;
  screening: EtfCandidateScreenResult | null; fees: FeeRules; lots: LotRules;
  gateReasons: { code: string; detail: string }[]; gateSatisfied: boolean;
  portfolioDb: DatabaseSync; marketDb: DatabaseSync | null | undefined; accountId: string;
  feeOverride?: FeeRules; scenario?: DailyReportInput['researchScenario'];
}): DecisionComparison {
  const { asOf, holdings, summary, accountView, accountEvaluation, lots, scenario } = input;
  type Option = DecisionComparison['options'][number];
  type Position = { ts_code: string; value: number; asset_class: AssetClass; theme: string; industry: string };
  const cash = accountView.revalued_basis.cash_cents;
  const wealth = summary.portfolio?.wealth_cents ?? 0;
  const facts = new Map<string, any>((summary.holdings ?? []).map((row: any) => [row.ts_code, row]));
  const positions: Position[] = holdings.map(h => ({
    ts_code: h.ts_code, value: h.market_value_cents,
    asset_class: facts.get(h.ts_code)?.asset_class ?? 'UNKNOWN',
    theme: facts.get(h.ts_code)?.theme ?? 'unknown', industry: facts.get(h.ts_code)?.industry ?? 'unclassified',
  }));
  const feeFor = (code: string, gross: number, side: 'buy' | 'sell') => {
    const kind = input.marketDb && resolveInstrument(input.marketDb, code).kind === 'STOCK' ? 'STOCK' : 'ETF';
    return calculateFees(gross, side, input.feeOverride ?? resolveFeeRules({
      db: input.portfolioDb, accountId: input.accountId, code, kind, asOf,
    }));
  };
  const metrics = (rows: Position[], nextCash: number) => {
    const total = rows.reduce((sum, p) => sum + p.value, 0) + nextCash + wealth;
    const stressLoss = rows.reduce((sum, p) => sum + Math.round(p.value * DEFAULT_ASSET_CLASS_STRESS.shocks[p.asset_class]), 0);
    const hhi = total > 0 ? r6(rows.reduce((sum, p) => sum + (p.value / total) ** 2, 0)) : null;
    const byClass = ASSET_CLASSES.map(asset_class => {
      const value = rows.filter(p => p.asset_class === asset_class).reduce((sum, p) => sum + p.value, 0);
      return { asset_class, market_value_cents: value, weight: total > 0 ? r6(value / total) : 0 };
    });
    const exposure = (key: 'theme' | 'industry') => {
      const groups = new Map<string, number>();
      for (const p of rows) groups.set(p[key], (groups.get(p[key]) ?? 0) + p.value);
      return [...groups].map(([key, value]) => ({ key, market_value_cents: value, weight: total > 0 ? r6(value / total) : 0 }));
    };
    return {
      cash_after_cents: nextCash, total_assets_after_cents: total,
      concentration_after: { hhi, effective_positions: hhi && hhi > 0 ? r6(1 / hhi) : null },
      exposure_after: { equity_weight: byClass.find(row => row.asset_class === 'EQUITY')!.weight },
      by_asset_class_after: byClass, theme_exposure_after: exposure('theme'), industry_exposure_after: exposure('industry'),
      risk_budget: {
        status: 'NO_USER_CONFIRMED_PORTFOLIO_BUDGET' as const,
        stress_loss_pct_of_total_assets: total > 0 ? r6(stressLoss / total * 100) : null,
        per_stock_plan_risk_limit_pct: 0.5 as const,
        note: '0.5% 净资产单笔计划风险只适用于新建主板个股；尚无用户确认的组合级风险预算，因此不判断是否超限。',
      },
      stress_after: {
        equity_shock_pct: DEFAULT_ASSET_CLASS_STRESS.shocks.EQUITY,
        loss_cents: stressLoss,
        note: `按资产类别施加声明式压力（${DEFAULT_ASSET_CLASS_STRESS.version}）：权益-10%、债券-1%、黄金-5%、跨境-12%、未知-10%；现金与理财不计冲击，非预测或历史回撤。`,
      },
    };
  };
  const baseline = metrics(positions, cash);
  const focus = holdings.length ? holdings.reduce((best, h) => h.weight > best.weight ? h : best) : null;
  const sellable: DecisionComparison['sellable'] = {};
  for (const [code, row] of Object.entries(accountEvaluation?.sellable ?? {})) sellable[code] = { ...row };
  // §5.1 解耦：不可执行原因只分两轨列示。gateLines 只含账户/权限/费用/行情门控码，
  // 绝不出现 Alpha 证据词；“研究数量不是策略约束或交易授权”是通用研究声明，不是
  // Alpha 验证结论，保留为研究轨说明。轮动证据状态只进 ROTATE 的 alpha_track。
  const gateLines = input.gateReasons.map(reason => `${reason.code}: ${reason.detail}`);
  const researchNote = '研究数量不是用户确认的策略约束或交易授权。';
  const noExecution = [...gateLines, researchNote];
  // 风险轨：门控只由 gateReasons（账户/权限/费用/行情）与方案自身约束构成，与 Alpha 证据无关。
  const riskTrackOf = (extraBlockers: string[] = []): DailyRiskTrack => ({
    gates_satisfied: gateLines.length === 0 && extraBlockers.length === 0,
    blocked_by: [...input.gateReasons.map(reason => reason.code), ...extraBlockers],
    has_execution_reference: false, // 五方案无执行腿：日报本身不产生交易动作。
    blocked_by_alpha: false,
    note: gateLines.length === 0 && extraBlockers.length === 0
      ? '账户完整性、权限、费用与行情门控满足；风险轨可继续研究与对照。本日报仍不产生交易动作，门控满足不等于下单授权。'
      : '交易执行参考被下列门控阻塞（只列账户/权限/费用/行情门控，不含 Alpha 证据）。',
  });
  const option = (action: RotationScenario, label: string, text: string): Option => ({
    action, label, summary: text, executable: false, not_actionable_because: [...noExecution],
    risk_track: riskTrackOf(),
    alpha_track: action === 'ROTATE'
      ? { status: 'NOT_SUPPLIED', evidence_verified: false, reason: 'no_demonstrated_advantage', note: '本日报未接入独立复核的轮动优势证据。' }
      : { status: 'NOT_APPLICABLE', evidence_verified: null, reason: null, note: '本方案是风险轨/不交易对照，不依赖轮动优势证据。' },
    decision_basis: action === 'ROTATE' ? 'ACTIVE_ROTATION' : action === 'REDUCE' || action === 'DEFENSIVE' ? 'RISK_CONTROL' : 'NO_TRADE',
    ...baseline, fees_cents: 0, fee_breakdowns: [], quantity_basis: 'no_trade', funding_status: 'NO_TRADE',
    opportunity_cost: '保留当前暴露会承担下行风险；卖出或换仓可能放弃后续上涨，并产生费用。',
    sell_plan: null, rotation_plan: null,
    invalidation_conditions: ['持仓、现金、费用模型、行情或可卖数量变化后重算；出现独立复核的相对优势证据后重新研究。'],
    fact_meta: { as_of: asOf, source: 'research_summary + server_cache + portfolio_fee_model', quality: 'OK', claim_status: 'UNVERIFIED' },
  });
  const hold = option('HOLD', '继续持有，不交易', '保留现有持仓和现金；不把集中度或启发式分数当作卖出理由。');
  const reduce = option('REDUCE', '显式数量减仓研究', '需要用户提供研究标的和数量；不按固定50%阈值生成卖量。');
  const rotate = option('ROTATE', '显式数量轮动研究', '需要用户提供卖出、买入标的和整手数量；没有优势证据时不产生动作。');
  const defensive = option('DEFENSIVE', '权益清零压力对照', '仅作权益清零压力对照，保留债券、黄金和跨境资产；受可卖数量与费用约束。');
  const noAction = option('NO_ACTION', '没有充分证据时不操作', '缺少经过复核的相对优势证据或用户已确认的风险策略约束，明确不操作。');
  // 现金建仓/加仓研究是第六个比较项：只用现有现金，不依赖卖出回款。
  // 未指定候选时如实标 QUANTITY_REQUIRED，不按候选排名自动挑标的。
  const add = option('ADD', '现金建仓/加仓研究', '只用现有现金，不依赖卖出回款；需要指定建仓标的与整手数量，不自动推荐标的。');
  add.quantity_basis = 'not_provided';
  reduce.quantity_basis = rotate.quantity_basis = scenario ? 'user_research_parameter' : 'not_provided';
  reduce.funding_status = rotate.funding_status = 'QUANTITY_REQUIRED';
  const reject = (target: Option, status: Option['funding_status'], detail: string) => {
    target.funding_status = status;
    target.summary = detail;
    target.not_actionable_because.push(detail);
    target.fact_meta.quality = 'DEGRADED';
    // 风险轨在函数末尾统一按最终 funding_status 定稿（此处不改，避免与直接赋值路径不一致）。
  };
  let soldRows: Position[] | null = null;
  let rotationRows: Position[] | null = null;
  if (scenario?.sellCode) {
    const code = normalizeSecurityCode(scenario.sellCode);
    const holding = holdings.find(h => h.ts_code === code);
    // sellAll = 全部退出研究：数量取全部持仓；零股退出的整手约束只对部分卖出生效。
    const requestedQuantity = scenario.sellAll ? (holding?.quantity ?? 0) : (scenario.sellQuantity ?? 0);
    const availability = sellable[code];
    const quantityValid = Number.isSafeInteger(requestedQuantity) && requestedQuantity > 0
      && (!holding || requestedQuantity <= holding.quantity)
      && (scenario.sellAll === true || requestedQuantity % lots.etf_sell_multiple === 0);
    if (!holding || !quantityValid) {
      reject(reduce, 'INVALID_QUANTITY', scenario.sellAll
        ? '全部退出研究需要该持仓存在且数量大于零；不自动补足零股。'
        : '研究卖量必须是持仓以内的正整数整手，不自动截断或补足。');
    } else if (!availability) {
      reject(reduce, 'SELLABILITY_UNKNOWN', '账本未提供可卖数量，不能假设全部持仓可卖。');
    } else if (requestedQuantity > availability.sellable_quantity) {
      reject(reduce, 'NOT_SELLABLE', `研究卖量超过截至${asOf}的可卖数量${availability.sellable_quantity}。`);
    } else if (holding.bar_quality !== 'READY' || holding.latest_bar_date !== asOf || holding.price_source !== 'server_cache_close') {
      reject(reduce, 'PRICE_UNAVAILABLE', '卖出标的缺少目标交易日可校验行情。');
    } else {
      const gross = valueCents(requestedQuantity, holding.price_milli);
      const fee = feeFor(code, gross, 'sell');
      const nextCash = cash + gross - fee.total_cents;
      if (nextCash < 0) reject(reduce, 'INSUFFICIENT_CASH', '卖出后现金不足支付费用。');
      else {
        soldRows = positions.map(p => p.ts_code === code ? { ...p, value: valueCents(holding.quantity - requestedQuantity, holding.price_milli) } : { ...p });
        Object.assign(reduce, metrics(soldRows, nextCash));
        reduce.funding_status = 'FUNDED'; reduce.fees_cents = fee.total_cents;
        reduce.fee_breakdowns = [{ ts_code: code, side: 'SELL', breakdown: fee }];
        reduce.sell_plan = { ts_code: code, quantity: requestedQuantity, sellable_quantity: availability.sellable_quantity,
          settlement_rule: availability.settlement_rule, sell_all: scenario.sellAll === true,
          one_lot_cents: valueCents(lots.etf_lot_size, holding.price_milli),
          gross_cents: gross, fees_cents: fee.total_cents, net_cents: gross - fee.total_cents, cash_after_cents: nextCash };
        reduce.summary = `${scenario.sellAll === true ? '全部退出' : '研究卖出'}${requestedQuantity}份${code}，费用及滑点估计${fee.total_cents}分，现金${nextCash}分；仅示意。`;
      }
    }
    if (!soldRows) reject(rotate, reduce.funding_status, reduce.summary);
    else if (scenario.buyCode) {
      const buyCode = normalizeSecurityCode(scenario.buyCode);
      const resolved = input.marketDb ? resolveInstrument(input.marketDb, buyCode) : null;
      const quote = input.marketDb && resolved?.kind === 'ETF' ? loadServerQuote(input.marketDb, buyCode, asOf, 'ETF') : null;
      const quantity = scenario.buyQuantity ?? lots.etf_lot_size;
      if (!Number.isSafeInteger(quantity) || quantity < lots.etf_min_buy || quantity % lots.etf_lot_size !== 0) {
        reject(rotate, 'INVALID_QUANTITY', '研究买量必须满足最小买入份数和整手规则。');
      } else if (!quote || quote.quality !== 'READY' || quote.trade_date !== asOf || quote.price === null) {
        reject(rotate, 'PRICE_UNAVAILABLE', '候选必须是具有同日可校验行情的场内ETF。');
      } else {
        const price = Math.round(quote.price * 1000);
        const basic = input.marketDb!.prepare('SELECT * FROM fund_basic WHERE ts_code=?').get(buyCode) as any;
        const assetClass = classifyAssetClass(basic).asset_class;
        const oneLot = valueCents(lots.etf_lot_size, price);
        const gross = valueCents(quantity, price);
        const buyFee = feeFor(buyCode, gross, 'buy');
        const budget = reduce.cash_after_cents!;
        const oneLotCost = oneLot + feeFor(buyCode, oneLot, 'buy').total_cents;
        const funded = budget >= gross + buyFee.total_cents;
        rotate.rotation_plan = {
          buy_code: buyCode, buy_name: basic?.name ?? null, category: assetClass,
          price_milli: price, one_lot_cents: oneLot, cash_sufficient_for_one_lot: budget >= oneLotCost,
          quantity: funded ? quantity : null, fees_cents: funded ? buyFee.total_cents : null,
          spend_cents: funded ? gross + buyFee.total_cents : null, cash_after_cents: funded ? budget - gross - buyFee.total_cents : null,
          advantage_status: 'UNVERIFIED',
        };
        if (!funded) reject(rotate, 'INSUFFICIENT_CASH', '卖出净回款与原现金不足支付候选整手金额及买入费用；整个轮动情景保持HOLD。');
        else {
          const rows = soldRows.map(p => ({ ...p }));
          const existing = rows.find(p => p.ts_code === buyCode);
          if (existing) existing.value += gross;
          else rows.push({ ts_code: buyCode, value: gross, asset_class: assetClass, theme: THEME_BY_CODE[buyCode] ?? 'unknown', industry: INDUSTRY_BY_CODE[buyCode] ?? 'unclassified' });
          rotationRows = rows;
          Object.assign(rotate, metrics(rows, budget - gross - buyFee.total_cents));
          rotate.funding_status = 'FUNDED'; rotate.sell_plan = reduce.sell_plan;
          rotate.fees_cents = reduce.fees_cents + buyFee.total_cents;
          rotate.fee_breakdowns = [...reduce.fee_breakdowns, { ts_code: buyCode, side: 'BUY', breakdown: buyFee }];
          // sellAll 场景的卖出数量只在 reduce.sell_plan 里；直接读 scenario.sellQuantity 会渲染 undefined。
          rotate.summary = `研究卖出${reduce.sell_plan?.quantity ?? quantity}份${code}并买入${quantity}份${buyCode}；双边费用及滑点估计${rotate.fees_cents}分，优势UNVERIFIED。`;
        }
      }
    }
  }
  // ---- 现金建仓/加仓（WP4）：只用现有现金，不依赖卖出回款；一手成本与摩擦占比
  // 按同一费用模型计算。没有指定候选时如实返回 NOT_PROVIDED，不用持仓价格代替。
  const requestedBuyCode = scenario?.buyCode ? normalizeSecurityCode(scenario.buyCode) : null;
  const buyInstrument = requestedBuyCode && input.marketDb ? resolveInstrument(input.marketDb, requestedBuyCode) : null;
  const buyKind = buyInstrument?.kind === 'STOCK' ? 'STOCK' : buyInstrument?.kind === 'ETF' ? 'ETF' : null;
  const buyQuote = requestedBuyCode && input.marketDb && buyKind
    ? loadServerQuote(input.marketDb, requestedBuyCode, asOf, buyKind) : null;
  const buyLotSize = buyKind === 'STOCK' ? 100 : lots.etf_lot_size;
  const cashPlanBase = {
    code: requestedBuyCode, name: (buyInstrument as any)?.name ?? null,
    price_milli: null as number | null, one_lot_cents: null as number | null, one_lot_cost_cents: null as number | null,
    affordable_lots: null as number | null, max_quantity: null as number | null, quantity: null as number | null,
    spend_cents: null as number | null, fees_cents: null as number | null, fee_pct_of_spend: null as number | null,
    cash_after_cents: null as number | null, funded: false,
    funding_status: 'NOT_PROVIDED' as DecisionComparison['cash_plan']['funding_status'],
    invalidation_conditions: [
      '行情、现金、费用模型或账户可卖/可买数量变化后重算。',
      '候选与现有持仓的行业重叠或集中度超出已确认政策时，本方案不再成立。',
    ],
    fact_meta: { as_of: asOf, source: 'research_summary + server_cache + portfolio_fee_model', quality: 'OK', claim_status: 'UNVERIFIED' } as FactMeta,
  };
  let cashPlan: DecisionComparison['cash_plan'];
  if (!requestedBuyCode) {
    cashPlan = { ...cashPlanBase, funding_status: 'NOT_PROVIDED' };
  } else if (!input.marketDb || !buyKind || !buyQuote || buyQuote.quality !== 'READY' || buyQuote.trade_date !== asOf || buyQuote.price === null) {
    cashPlan = { ...cashPlanBase, funding_status: 'PRICE_UNAVAILABLE' };
  } else {
    const price = Math.round(buyQuote.price * 1000);
    const oneLot = valueCents(buyLotSize, price);
    const oneLotCost = oneLot + feeFor(requestedBuyCode, oneLot, 'buy').total_cents;
    const quantityRequested = scenario?.buyQuantity ?? null;
    const affordableLots = oneLotCost > 0 ? Math.floor(cash / oneLotCost) : 0;
    const maxQuantity = affordableLots * buyLotSize;
    const quantity = quantityRequested ?? maxQuantity;
    const quantityValid = Number.isSafeInteger(quantity) && quantity > 0 && quantity % buyLotSize === 0
      && (buyKind !== 'ETF' || quantity >= lots.etf_min_buy);
    if (cash <= 0) {
      cashPlan = { ...cashPlanBase, price_milli: price, one_lot_cents: oneLot, one_lot_cost_cents: oneLotCost,
        affordable_lots: 0, max_quantity: 0, funding_status: 'CASH_UNAVAILABLE' };
    } else if (!quantityValid) {
      // 未指定买量时，quantity 取可负担上限；上限为 0 是现金不足一手，而不是数量格式非法。
      const status = quantityRequested == null && affordableLots === 0 ? 'INSUFFICIENT_CASH' : 'INVALID_QUANTITY';
      cashPlan = { ...cashPlanBase, price_milli: price, one_lot_cents: oneLot, one_lot_cost_cents: oneLotCost,
        affordable_lots: affordableLots, max_quantity: maxQuantity, funding_status: status };
    } else {
      const gross = valueCents(quantity, price);
      const fee = feeFor(requestedBuyCode, gross, 'buy');
      const spend = gross + fee.total_cents;
      const funded = spend <= cash;
      cashPlan = { ...cashPlanBase, price_milli: price, one_lot_cents: oneLot, one_lot_cost_cents: oneLotCost,
        affordable_lots: affordableLots, max_quantity: maxQuantity, quantity, spend_cents: gross,
        fees_cents: fee.total_cents, fee_pct_of_spend: gross > 0 ? r2(fee.total_cents / gross * 100) : null,
        cash_after_cents: funded ? cash - spend : null, funded,
        funding_status: funded ? 'FUNDED' : 'INSUFFICIENT_CASH' };
    }
  }
  // 现金建仓/加仓比较：把 cash_plan 的结果映射成第六个方案，费用、敞口与集中度
  // 按同一模型计算。未指定候选时只披露现金容量与缺口原因，不生成建仓数量。
  if (cashPlan.funding_status === 'FUNDED' && cashPlan.code && cashPlan.spend_cents != null && cashPlan.cash_after_cents != null) {
    const addRows = positions.map(p => ({ ...p }));
    const existing = addRows.find(p => p.ts_code === cashPlan.code);
    if (existing) existing.value += cashPlan.spend_cents;
    else {
      const basic = input.marketDb?.prepare('SELECT * FROM fund_basic WHERE ts_code=?').get(cashPlan.code) as any;
      addRows.push({ ts_code: cashPlan.code, value: cashPlan.spend_cents, asset_class: classifyAssetClass(basic).asset_class,
        theme: THEME_BY_CODE[cashPlan.code] ?? 'unknown', industry: INDUSTRY_BY_CODE[cashPlan.code] ?? 'unclassified' });
    }
    const buyFee = feeFor(cashPlan.code, cashPlan.spend_cents, 'buy');
    Object.assign(add, metrics(addRows, cashPlan.cash_after_cents));
    add.funding_status = 'FUNDED';
    add.fees_cents = buyFee.total_cents;
    add.fee_breakdowns = [{ ts_code: cashPlan.code, side: 'BUY', breakdown: buyFee }];
    add.summary = `用现有现金买入${cashPlan.quantity}份/股${cashPlan.code}；一手成本${cashPlan.one_lot_cost_cents}分，可负担${cashPlan.affordable_lots}手，费用及滑点占拟投入${cashPlan.fee_pct_of_spend}%；仅示意。`;
  } else {
    const status: Option['funding_status'] = cashPlan.funding_status === 'NOT_PROVIDED' || cashPlan.funding_status === 'CASH_UNAVAILABLE'
      ? 'QUANTITY_REQUIRED' : cashPlan.funding_status;
    add.funding_status = status;
    add.summary = cashPlan.funding_status === 'NOT_PROVIDED'
      ? `现有现金${cash}分；未指定建仓标的，只给出现金容量，不生成建仓数量，也不按候选排名代替用户选择。`
      : `现金建仓/加仓研究未成立：${cashPlan.funding_status}。`;
    add.not_actionable_because.push(`cash_plan:${cashPlan.funding_status}`);
  }

  // A named stress comparison, never an automatically generated sell instruction.
  defensive.quantity_basis = 'equity_liquidation_stress_only';
  let defensiveCash = cash;
  let defensiveStatus: Option['funding_status'] = 'FUNDED';
  const defensiveFees: Option['fee_breakdowns'] = [];
  for (const position of positions.filter(p => p.asset_class === 'EQUITY' && p.value > 0)) {
    const holding = holdings.find(h => h.ts_code === position.ts_code)!;
    const available = sellable[position.ts_code];
    if (!available) defensiveStatus = 'SELLABILITY_UNKNOWN';
    else if (available.sellable_quantity < holding.quantity || holding.quantity % lots.etf_sell_multiple !== 0) defensiveStatus = 'NOT_SELLABLE';
    else if (holding.bar_quality !== 'READY' || holding.latest_bar_date !== asOf) defensiveStatus = 'PRICE_UNAVAILABLE';
    const fee = feeFor(position.ts_code, position.value, 'sell');
    defensiveCash += position.value - fee.total_cents;
    defensiveFees.push({ ts_code: position.ts_code, side: 'SELL', breakdown: fee });
  }
  if (defensiveCash < 0) defensiveStatus = 'INSUFFICIENT_CASH';
  if (defensiveStatus === 'FUNDED') {
    Object.assign(defensive, metrics(positions.map(p => p.asset_class === 'EQUITY' ? { ...p, value: 0 } : p), defensiveCash));
    defensive.fees_cents = defensiveFees.reduce((sum, row) => sum + row.breakdown.total_cents, 0);
    defensive.fee_breakdowns = defensiveFees;
    defensive.funding_status = 'FUNDED';
  } else reject(defensive, defensiveStatus, '权益清零对照因可卖性、行情或费用约束无法成立；保持HOLD，不伪造清仓回款。');
  const equityLots = holdings.filter(h => facts.get(h.ts_code)?.asset_class === 'EQUITY' && h.bar_quality === 'READY')
    .map(h => { const gross = valueCents(lots.etf_lot_size, h.price_milli); return gross + feeFor(h.ts_code, gross, 'buy').total_cents; });
  const minLot = equityLots.length ? Math.min(...equityLots) : null;
  const sufficientForLot = (after: number | null) => (minLot === null || after === null ? null : after >= minLot);

  // ROTATE 的轮动证据状态是 Alpha 轨字段：优势未复核这一事实只在轮动轨上披露，
  // 不进入任何方案的风险轨判定（§5.1）。D4 断言依赖该行出现 UNVERIFIED。
  rotate.not_actionable_because.push('相对优势 UNVERIFIED：本日报未接入独立复核的轮动优势证据。');

  // 风险轨定稿（§5.1）：在所有 funding_status 直接赋值与 reject 路径之后统一重建，
  // 保证 blocked_by 只反映账户/权限/费用/行情门控 + 资金可得性，永不混入 Alpha 证据。
  for (const o of [hold, reduce, add, rotate, defensive, noAction]) {
    const fundingBlocked = o.funding_status !== 'NO_TRADE' && o.funding_status !== 'FUNDED'
      ? [`funding_status:${o.funding_status}`] : [];
    o.risk_track = riskTrackOf(fundingBlocked);
  }

  // ---- §5.2 七情景 × 五方案（scenarios.ts；幅度为声明式假设，不是预测）。
  const scenarioOfState = (
    action: ScenarioOptionState['action'], rows: Position[] | null, nextCash: number,
    state: Option, cashLot: boolean | null, unverified: string[],
  ): ScenarioOptionState => ({
    action,
    positions: (rows ?? positions).map(p => ({ ts_code: p.ts_code, value: p.value, asset_class: p.asset_class, theme: p.theme, industry: p.industry })),
    cash_cents: nextCash,
    wealth_cents: wealth,
    funding_status: state.funding_status,
    fee_breakdowns: state.fee_breakdowns,
    cash_sufficient_for_one_lot: cashLot,
    invalidation_conditions: state.invalidation_conditions,
    unverified_information: unverified,
  });
  // 只有轮动真正 FUNDED（卖出+买入都成立）时才用成交后持仓；否则回退基准持仓与基准现金。
  const rotateRows = rotate.funding_status === 'FUNDED' ? (rotationRows ?? soldRows) : null;
  const scenarioMatrix = buildScenarioMatrix({
    as_of_trade_date: asOf,
    baseline_positions: positions.map(p => ({ ts_code: p.ts_code, value: p.value, asset_class: p.asset_class, theme: p.theme, industry: p.industry })),
    baseline_cash_cents: cash,
    wealth_cents: wealth,
    options: [
      scenarioOfState('HOLD', positions, baseline.cash_after_cents, hold, sufficientForLot(baseline.cash_after_cents),
        ['继续持有的机会成本（放弃的再平衡收益）未被独立验证。']),
      scenarioOfState('REDUCE', soldRows, reduce.cash_after_cents ?? cash, reduce, sufficientForLot(reduce.cash_after_cents ?? null),
        ['减仓数量是显式研究参数，不是经复核的研究结论，也不是下单授权。',
          '减仓放弃的上涨参与度与卖出后的下行改善均未前瞻验证。']),
      scenarioOfState('ROTATE', rotateRows, rotate.cash_after_cents ?? cash, rotate,
        rotate.rotation_plan ? rotate.rotation_plan.cash_sufficient_for_one_lot : sufficientForLot(rotate.cash_after_cents ?? null),
        ['轮动优势证据 UNVERIFIED：换仓候选的相对优势未接入独立复核证据，换仓后表现未前瞻验证。',
          '研究数量是显式研究参数，不是下单授权。']),
      scenarioOfState('DEFENSIVE', defensive.funding_status === 'FUNDED' ? positions.map(p => p.asset_class === 'EQUITY' ? { ...p, value: 0 } : p) : positions,
        defensive.cash_after_cents ?? cash, defensive, sufficientForLot(defensive.cash_after_cents ?? null),
        ['权益清零是声明式压力对照，不是计划操作；清零后的再投资路径未验证。']),
      scenarioOfState('NO_ACTION', positions, baseline.cash_after_cents, noAction, sufficientForLot(baseline.cash_after_cents),
        ['明确不操作的观察触发条件是否充分未被独立验证。']),
    ],
  });

  // ---- 首选＋备选（WP4）：三件事分开——研究倾向、执行可行性、策略证据。
  // 执行恒为 NOT_AUTHORIZED（只读研究引擎），不因风险轨门控满足而变成可下单。
  const executionBlockers = [...new Set([
    ...input.gateReasons.map(reason => reason.code),
    ...(input.gateSatisfied ? [] : ['account_gate_unsatisfied']),
  ])];
  const planOf = (role: 'PREFERRED' | 'BACKUP', action: RotationScenario, label: string,
    researchLean: string, strongestCounter: string, conditions: string[]): DecisionComparison['decision_plans'][number] => ({
    role, action, label, research_lean: researchLean,
    execution_feasibility: executionBlockers.length ? 'BLOCKED' : 'NOT_AUTHORIZED',
    execution_blockers: executionBlockers,
    strategy_evidence: 'UNVERIFIED',
    strongest_counter: strongestCounter, conditions,
    invalidation_conditions: ['持仓、现金、行情、费用模型或账户完整性变化后重新比较。',
      '出现独立复核的优势证据后可改变首选，但必须重新走账户与费用门控。'],
  });
  const decisionPlans: DecisionComparison['decision_plans'] = [];
  const quotesComplete = holdings.every(h => h.bar_quality === 'READY' && h.latest_bar_date === asOf);
  // 用户指定与资金可行只支持情景计算，不构成轮动相对优势证据。
  const rotationRequested = Boolean(scenario?.sellCode && scenario?.buyCode);
  if (rotationRequested && rotate.funding_status === 'FUNDED') {
    decisionPlans.push(planOf('PREFERRED', 'HOLD', '继续持有，不做轮动',
      '轮动相对优势尚未独立复核，持有避免为未经验证的换仓支付双边费用。',
      '继续持有会承担原有集中度与方向暴露，且可能错过候选的相对表现。',
      ['轮动候选的相对优势获得独立复核后重新比较。']));
    decisionPlans.push(planOf('BACKUP', 'ROTATE',
      `用户指定轮动情景：卖出${reduce.sell_plan?.quantity}份${reduce.sell_plan?.ts_code}，买入${rotate.rotation_plan?.quantity}份${rotate.rotation_plan?.buy_code}`,
      `卖出净回款后现金${reduce.cash_after_cents}分，轮动买入后现金${rotate.cash_after_cents}分；双边费用及滑点估计${rotate.fees_cents}分。资金可行不代表相对优势。`,
      '换仓候选的相对优势未复核（strategy_evidence=UNVERIFIED）；轮动同时承担两次交易费用与换错方向的风险。',
      ['成交价、费用或可卖数量变化使任一侧无法成立时，放弃整个轮动情景。',
        '候选与现有持仓的行业重叠或集中度超出已确认政策时，重算轮动数量。']));
  } else if (cashPlan.funded) {
    decisionPlans.push(planOf('PREFERRED', 'HOLD', '继续持有并保留现金',
      '候选相对优势尚未独立复核，保留现金以便后续比较。',
      '继续持有会承担现有集中度与下行暴露，也可能错过候选表现。',
      ['候选优势获得独立复核后重新比较。']));
    decisionPlans.push(planOf('BACKUP', 'ADD',
      `现金建仓/加仓研究：${cashPlan.code}（${cashPlan.quantity}份/股）`,
      `现有现金${cash}分可覆盖${cashPlan.affordable_lots}手；费用及滑点估计占拟投入${cashPlan.fee_pct_of_spend}%。资金可行不代表相对优势。`,
      '候选相对优势未复核（strategy_evidence=UNVERIFIED），加仓会放大集中度与压力损失。',
      ['成交价、费用或现金变化使方案不再可负担时放弃。', '候选行业与现有持仓重叠导致集中度上升时优先降低拟投金额。']));
  } else if (reduce.funding_status === 'FUNDED') {
    decisionPlans.push(planOf('PREFERRED', 'HOLD', '继续持有',
      '显式卖出数量与资金计算本身不能证明减仓符合已确认的风险约束。',
      '继续持有会保留现有集中度与下行暴露，也可能错过降低风险的机会。',
      ['结合已确认的风险约束和持仓暴露重新评估。']));
    decisionPlans.push(planOf('BACKUP', 'REDUCE',
      scenario?.sellAll ? `全部退出研究：${reduce.sell_plan?.ts_code}` : `显式数量减仓研究：${reduce.sell_plan?.ts_code}`,
      `卖出回款后现金${reduce.cash_after_cents}分；费用及滑点估计${reduce.fees_cents}分。`,
      '减仓数量来自显式研究参数而非经确认的风险约束；卖出放弃后续上涨参与度。',
      ['可卖数量或行情变化后重算。', '若风险暴露并未实质下降，减仓只是增加费用。']));
  } else {
    decisionPlans.push(planOf('PREFERRED', 'HOLD', '继续持有，不交易',
      quotesComplete && input.gateSatisfied
        ? '没有经复核的相对优势证据，且账户门控满足；持有是当前证据下的默认研究倾向。'
        : quotesComplete
          ? '没有经复核的相对优势证据，但账户核对或完整性门控未满足；持有只是研究比较中的暂定方向，不提供可直接使用的数量。'
          : '目标交易日行情不完整，任何加减仓比较都建立在不可校验价格上，倾向等待。',
      focus ? `集中度最高持仓${focus.ts_code}占比${(focus.weight * 100).toFixed(2)}%，这是持有方案的主要反证。` : '集中度信息不可用。',
      ['行情恢复完整后复核相对强弱、压力损失与现金容量。', '账户或持仓事实变化后重新比较。']));
    decisionPlans.push(planOf('BACKUP', 'NO_ACTION', '明确不操作，等待条件',
      '在缺少可复核证据时，不操作是可解释的备选，而不是默认敷衍。',
      '等待可能错过行情，但避免了无证据交易的成本。', ['观察触发条件成立后重新进入比较。']));
  }

  return {
    as_of_trade_date: asOf,
    focus: focus ? { ts_code: focus.ts_code, name: focus.name, weight: focus.weight, market_value_cents: focus.market_value_cents, quantity: focus.quantity } : null,
    cash: { before_cents: cash, min_equity_lot_cents: minLot, sufficient_for_one_lot: minLot === null ? null : cash >= minLot },
    concentration_before: { hhi: baseline.concentration_after.hhi, effective_positions: baseline.concentration_after.effective_positions,
      top_weight: focus?.weight ?? null, equity_weight: baseline.exposure_after.equity_weight },
    sellable, options: [hold, reduce, add, rotate, defensive, noAction],
    cash_plan: cashPlan,
    decision_plans: input.gateReasons.some(reason => reason.code === 'risk_anchor_unverified') ? [] : decisionPlans,
    scenario_matrix: scenarioMatrix,
    note: '五个情景方案加现金建仓/加仓比较均为非执行研究比较（executable 恒为 false：研究比较不是下单授权），但风险轨与 Alpha 轨分列披露：'
      + 'risk_track 只列账户/权限/费用/行情门控，alpha_track 只在轮动轨出现。'
      + 'HHI仅累加证券权重平方，分母含现金与理财；现金不作为证券加入分子。数量来自显式研究参数，费用采用账户/代码模型；'
      + '缺乏优势与已确认风险策略时不生成交易动作；情景幅度为声明式假设，不是预测。',
  };
}

// ---------------------------------------------------------------- 账户口径对照

/**
 * 账户口径对照（任务书 C4）。同一真实账户分别从 CLI、私有 MCP 与日报查询时，
 * 必须能解释“证券数量 / 现金 / 证券市值 / 总资产 / 集中度”是否一致。
 *
 * 生产上出现过的真实差异：`ashare_portfolio_summary` 用**快照参考价**计算市值与 HHI，
 * 日报用**当日收盘价**重估持仓，因此同一账户得到 HHI 0.557087 与 0.540059。
 * 两者都不算错，但必须并列披露并说明差异来源，否则会被读成账户数据矛盾。
 */
function buildAccountView(
  snapshot: AccountSnapshot | undefined, accountId: string, holdings: HoldingAssessment[],
  concentration: { hhi: number | null; effective_positions: number | null }, asOf: string,
  portfolio: any,
): {
  as_of_trade_date: string;
  account_id_in_report: string;
  snapshot_id: string | null;
  snapshot_as_of: string | null;
  snapshot_basis: { securities_mv_cents: number; cash_cents: number; total_assets_cents: number; hhi: number | null };
  revalued_basis: {
    securities_mv_cents: number; cash_cents: number; wealth_cents: number; total_assets_cents: number; hhi: number | null;
    price_source: 'server_cache_close' | 'snapshot_reference_price' | 'mixed';
    codes_from_snapshot_price: string[];
  };
  quantity_consistent: boolean;
  reconciliation: { field: string; snapshot: number | null; revalued: number | null; explanation: string }[];
  note: string;
} {
  const positions = snapshot?.positions ?? [];
  const snapshotSecurities = snapshot?.totals.securities_mv_cents ?? 0;
  const snapshotCash = snapshot?.totals.cash_cents ?? 0;
  const snapshotTotal = snapshot?.totals.total_assets_cents ?? 0;
  const snapshotHhi = snapshotTotal > 0 && positions.length
    ? r6(positions.reduce((sum, position) => sum + (position.market_value_cents / snapshotTotal) ** 2, 0))
    : null;
  const revaluedSecurities = holdings.reduce((sum, holding) => sum + holding.market_value_cents, 0);
  const revaluedCash = portfolio?.cash_cents ?? 0;
  const revaluedWealth = portfolio?.wealth_cents ?? 0;
  const revaluedTotal = revaluedSecurities + revaluedCash + revaluedWealth;
  const fallbackCodes = holdings.filter(holding => holding.price_source !== 'server_cache_close').map(holding => holding.ts_code);
  const quantityByCode = new Map(positions.map(position => [position.ts_code, position.quantity]));
  const quantityConsistent = holdings.length === positions.length && holdings.every(holding => quantityByCode.get(holding.ts_code) === holding.quantity);
  return {
    as_of_trade_date: asOf,
    account_id_in_report: accountId,
    snapshot_id: snapshot?.snapshot_id ?? null,
    snapshot_as_of: snapshot?.as_of ?? null,
    snapshot_basis: {
      securities_mv_cents: snapshotSecurities,
      cash_cents: snapshotCash,
      total_assets_cents: snapshotTotal,
      hhi: snapshotHhi,
    },
    revalued_basis: {
      securities_mv_cents: revaluedSecurities,
      cash_cents: revaluedCash,
      wealth_cents: revaluedWealth,
      total_assets_cents: revaluedTotal,
      hhi: concentration.hhi,
      price_source: fallbackCodes.length === 0
        ? 'server_cache_close'
        : fallbackCodes.length === holdings.length ? 'snapshot_reference_price' : 'mixed',
      codes_from_snapshot_price: fallbackCodes,
    },
    quantity_consistent: quantityConsistent,
    reconciliation: [
      {
        field: 'cash_cents', snapshot: snapshotCash, revalued: revaluedCash,
        explanation: '重估现金来自目标交易日账户状态（基线及已记录事件）；快照现金保留作对照。',
      },
      {
        field: 'securities_mv_cents', snapshot: snapshotSecurities, revalued: revaluedSecurities,
        explanation: '快照是用户确认时的市值；日报按目标交易日收盘价重估（行情缺失的代码回退到快照参考价）。',
      },
      {
        field: 'total_assets_cents', snapshot: snapshotTotal, revalued: revaluedTotal,
        explanation: '目标日账户持仓按收盘重估，加目标日现金与理财；与基线差异可来自事件及价格。',
      },
      {
        field: 'hhi', snapshot: snapshotHhi, revalued: concentration.hhi,
        explanation: 'HHI = Σ(持仓市值/总资产)²；两者的分母不同（快照总资产 vs 重估后总资产），因此数值不同不是账户矛盾。',
      },
    ],
    note: quantityConsistent
      ? '证券数量与参考快照一致；现金、市值和HHI按目标日账户状态与收盘行情计算。'
      : '目标日证券数量与参考快照不同；差异须结合已记录账户事件核对，不把旧快照当作重建后的余额。',
  };
}

// ---------------------------------------------------------------- 历史预案跟踪

function loadPlanTracking(portfolioDb: DatabaseSync, accountId: string, asOf: string): PlanTracking {
  if (!tableExists(portfolioDb, 'plan_tracking')) {
    return {
      available: false,
      reason: 'plan_tracking_table_missing',
      entries: [],
      note: '账户库没有 plan_tracking 表：历史预案的触发/失效无法核对。本模块只读，不会建表或补造历史。',
    };
  }
  let rows: any[];
  try {
    rows = portfolioDb.prepare(`
      SELECT * FROM plan_tracking
      WHERE account_id = ? AND as_of_trade_date < ?
      ORDER BY as_of_trade_date DESC LIMIT 10`).all(accountId, asOf) as any[];
  } catch (error: any) {
    return {
      available: false,
      reason: 'plan_tracking_unreadable',
      entries: [],
      note: `plan_tracking 读取失败：${error?.message ?? error}`,
    };
  }
  return {
    available: true,
    reason: null,
    entries: rows.map(row => ({
      plan_id: String(row.plan_id),
      as_of_trade_date: String(row.as_of_trade_date),
      status: String(row.status),
      action_code: String(row.action_code),
      action_summary: String(row.action_summary),
      expected_by: row.expected_by ?? null,
      // 没有后续行情/成交核对时一律 unknown，绝不臆断已触发或已失效。
      outcome: 'unknown' as const,
      outcome_basis: '只读历史预案记录；没有可核对的后续行情或真实成交，结果保持 unknown。',
    })),
    note: rows.length === 0
      ? '暂无更早的预案记录。'
      : `读取到 ${rows.length} 条更早的预案；结果未经后续行情核对。`,
  };
}

// ---------------------------------------------------------------- 动作构造

interface ActionContext {
  summary: any;
  asOf: string;
  gateSatisfied: boolean;
  fees: FeeRules;
  lots: LotRules;
  candidates: EtfCandidateScreenResult | null;
  engineOut: V3ActionEngineOutput | null;
}

/** 委派给 V3 动作引擎（P0 熔断 > P1 个股止损 > P2 四批换马 > P3 超级 ETF 对齐）。 */
function buildActions(ctx: ActionContext): { actions: ActionPlan[]; blockers: string[] } {
  const stale = (ctx.summary.holdings ?? []).filter((holding: any) => holding.bar_quality !== 'READY');
  const staleBlockers = stale.length ? [
    `${stale.map((holding: any) => holding.ts_code).join('、')} 缺少目标交易日可校验行情。`,
    '触发条件：补齐收盘行情和复权数据后重算。',
    '失效条件：目标交易日、账户状态或行情被更正。',
  ] : [];
  if (!ctx.engineOut) {
    return { actions: [], blockers: staleBlockers };
  }
  const actions: ActionPlan[] = ctx.engineOut.actions.map((plan: ActionEnginePlan, idx: number) => ({
    priority: plan.priority,
    code: plan.code,
    kind: plan.kind,
    rank: idx + 1,
    title: plan.title,
    reasons: plan.reasons,
    counter_evidence: plan.counter_evidence,
    legs: plan.legs.map(leg => ({
      side: leg.side,
      ts_code: leg.ts_code,
      name: leg.name,
      quantity: leg.quantity,
      lot_size: leg.lot_size,
      lots: leg.lots,
      price_milli: leg.price_milli,
      gross_cents: leg.gross_cents,
      fees_cents: leg.fees_cents,
      net_cents: leg.net_cents,
      quote_trade_date: leg.quote_trade_date,
      executable: ctx.gateSatisfied ? Boolean(leg.executable) : false,
      reason: ctx.gateSatisfied ? leg.reason : (leg.reason ?? 'account_gate_not_satisfied'),
      ...(leg.execution_guard ? { execution_guard: leg.execution_guard } : {}),
    })),
    illustrative: null,
    fees_cents: plan.fees_cents,
    fees_assumed: Boolean(plan.fees_estimated),
    triggers: plan.triggers,
    invalidation_conditions: plan.invalidation_conditions,
    risk_impact: plan.risk_impact,
    fact_meta: {
      as_of: ctx.asOf,
      source: 'portfolio.actionEngine',
      quality: stale.length ? 'DEGRADED' : 'OK',
      claim_status: 'FACT',
    },
  }));
  const blockers = [...new Set([...staleBlockers, ...ctx.engineOut.blockers])];
  return { actions, blockers };
}

// ---------------------------------------------------------------- 候选 vs 现金

function buildCandidateCashCompetition(
  summary: any, screening: EtfCandidateScreenResult | null, lots: LotRules,
  context: { portfolioDb: DatabaseSync; accountId: string; asOf: string; feeOverride?: FeeRules },
): CandidateCashCompetition {
  const cashCents: number | null = typeof summary?.portfolio?.cash_cents === 'number' ? summary.portfolio.cash_cents : null;
  if (!screening) {
    return {
      available: false,
      cash_cents: cashCents,
      entries: [],
      screening: null,
      note: '没有候选池筛选结果（缓存缺少 fund_* 表或未提供市场缓存）；不臆造候选。',
    };
  }
  // 展示优先级：完整资格候选先展示（组内保持 etfUniverse 的原始排名），
  // research_only 随后并明确标注为仅研究观察；有排除原因的行排在最后。
  // 这里只调整展示顺序，不改变任何候选的资金/费用计算。
  const shown = [
    ...screening.candidates.filter(candidate => candidate.eligibility === 'eligible'),
    ...screening.candidates.filter(candidate => candidate.eligibility === 'research_only'),
    ...screening.candidates.filter(candidate => candidate.eligibility !== 'eligible' && candidate.eligibility !== 'research_only'),
  ].slice(0, 8);
  const entries = shown.map((candidate: EtfCandidateRow) => {
    const priceMilli = candidate.data.latest_close_milli;
    const lotCost = oneLotCents(priceMilli, lots.etf_lot_size);
    const fees = lotCost === null ? null : calculateFees(lotCost, 'buy', context.feeOverride ?? resolveFeeRules({
      db: context.portfolioDb, accountId: context.accountId, code: candidate.ts_code, kind: 'ETF', asOf: context.asOf,
    })).total_cents;
    const totalCost = lotCost === null || fees === null ? null : lotCost + fees;
    const fresh = candidate.data.latest_bar_date === context.asOf;
    const baselineNote = candidate.status === 'DEGRADED'
      ? `候选数据降级：${candidate.status_reasons.join('; ') || '缓存缺表或字段'}`
      : `一手 ${lots.etf_lot_size} 份；价格为 ${candidate.data.latest_bar_date ?? '缺失'} 的缓存收盘`;
    // 资格标注只影响展示与文案，不改变上面的资金/费用计算。
    const eligibilityNote = candidate.eligibility === 'research_only'
      ? '仅研究观察（筛选资格未完整），不参与资金竞争；'
      : candidate.eligibility === 'excluded'
        ? '筛选未通过（有排除原因），不构成换入候选；'
        : '';
    return {
      ts_code: candidate.ts_code,
      name: candidate.name,
      category: candidate.category,
      status: candidate.status,
      score: candidate.score,
      price_milli: priceMilli,
      one_lot_cents: lotCost,
      one_lot_total_cents: totalCost,
      fees_cents: fees,
      cash_sufficient_for_one_lot: !fresh || totalCost === null || cashCents === null ? null : cashCents >= totalCost,
      eligibility: candidate.eligibility,
      note: `${eligibilityNote}${baselineNote}`,
      fact_meta: {
        as_of: candidate.data.latest_bar_date,
        source: 'fund_daily + fund_share（候选池筛选）',
        quality: candidate.status === 'OK' ? 'OK' as const : 'DEGRADED' as const,
        claim_status: 'FACT' as const,
        detail: `价格口径 ${candidate.data.price_basis}；筛选分是启发式排序（UNVERIFIED），不是买入信号。`,
      },
    };
  });
  return {
    available: true,
    cash_cents: cashCents,
    entries,
    screening,
    note: '候选筛选是研究排序，不是买入信号；现金是否足够只回答“买得起一手”，不回答“该不该买”。',
  };
}

// ---------------------------------------------------------------- 主入口

export function buildDailyReport(input: DailyReportInput): DailyReportResult {
  const asOf = String(input.asOfTradeDate ?? '').trim();
  if (!YMD.test(asOf)) throw new Error('as_of_trade_date 需要 YYYYMMDD 格式');
  const parsedDate = new Date(`${asOf.slice(0, 4)}-${asOf.slice(4, 6)}-${asOf.slice(6, 8)}T00:00:00Z`);
  if (!Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10).replace(/-/g, '') !== asOf) throw new Error('as_of_trade_date 不是有效日期');
  if (input.generatedAt != null && !Number.isFinite(Date.parse(input.generatedAt))) throw new Error('generatedAt 需要有效ISO时间');
  const { portfolioDb, marketDb, accountId } = input;
  const fees = input.fees ?? DEFAULT_FEE_RULES;
  const lots = input.lots ?? DEFAULT_LOT_RULES;
  for (const size of [lots.etf_lot_size, lots.etf_sell_multiple, lots.etf_min_buy]) {
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('交易单位必须为正整数');
  }
  const maxActions = input.maxActions === undefined ? 3 : Math.max(0, Math.min(3, Math.trunc(input.maxActions)));

  // 复用研究摘要：持仓、行情质量、市场环境与证据都来自这里，不重复实现。
  const summary = buildResearchSummary({
    portfolioDb,
    marketDb,
    accountId,
    asOfTradeDate: asOf,
    snapshotId: input.snapshotId,
  });

  const snapshot: AccountSnapshot | undefined = resolveAccountSnapshot(portfolioDb, accountId, input.snapshotId).snapshot;

  // 账户门控：必须与 decision.ts 的 evaluateAccountStatus 同源，否则会出现
  // "决策说可执行、日报说不可执行"两套口径。这里直接调用同一个门控函数。
  const accountStatus: string = summary.account_status ?? 'REAL_ACCOUNT_PENDING';
  const gateReasons: { code: string; detail: string }[] = [];
  const gateWarnings: { code: string; detail: string }[] = [];
  const snapshotIsCurrent = snapshot?.is_current === true;
  let accountEvaluation: AccountStatusEvaluation | null = null;
  if (snapshot) {
    accountEvaluation = evaluateAccountStatus(
      portfolioDb,
      {
        snapshot_id: snapshot.snapshot_id,
        as_of: snapshot.as_of,
        is_current: snapshot.is_current,
        positions: snapshot.positions.map(p => ({ ts_code: p.ts_code, quantity: p.quantity, ref_price_milli: p.ref_price_milli })),
        totals: { cash_cents: snapshot.totals.cash_cents, securities_mv_cents: snapshot.totals.securities_mv_cents },
      },
      accountId,
      asOf,
    );
    for (const w of accountEvaluation.warnings ?? []) gateWarnings.push({ code: w.code, detail: w.detail });
    // 完整性声明使用与 decision.ts 相同的**有效处置**：原始未上报交易风险照常披露；
    // 只有显式声明存在风险（或可执行依据不成立）时才阻塞。日报不再自行解释原始布尔值。
    const declaration = accountEvaluation.declaration;
    // 反防御护栏（SERVER_EXECUTION_WORK_ORDER §一.2）：已确认真实账户 + 当前快照时，
    // 未交收卖出（decision 层的 T+1 现金歧义）在日报侧仍只作披露，不阻断既定规则执行；
    // 但降级必须显式写出，不能静默丢弃。完整性声明由上面的共享处置单独决定。
    const settlementWaiverEligible = snapshotIsCurrent && accountStatus === 'REAL_ACCOUNT_VERIFIED';
    for (const reason of accountEvaluation.reasons) {
      if (settlementWaiverEligible && reason.code === 'account_settlement_pending') {
        gateWarnings.push({ code: reason.code, detail: reason.detail });
      } else {
        gateReasons.push({ code: reason.code, detail: reason.detail });
      }
    }
    // 原始风险与降级披露一律保留（含 account_completeness_undeclared / 滞后提醒）。
    for (const warning of declaration.warnings) {
      gateWarnings.push({ code: warning.code, detail: warning.detail });
    }
    if (declaration.blocks_execution && declaration.reason) {
      gateReasons.push({ code: declaration.reason.code, detail: declaration.reason.detail });
    }
  } else {
    gateReasons.push({ code: 'account_gate_unavailable', detail: '账户库中没有任何快照' });
  }
  let gateSatisfied = gateReasons.length === 0 && summary.status !== 'DATA_INSUFFICIENT';

  // 候选池：缓存缺 fund_* 表时返回 DEGRADED 行，而不是空列表。
  let screening: EtfCandidateScreenResult | null = null;
  try {
    screening = screenEtfCandidates(marketDb, {
      asOf, categories: input.categories, heldCodes: snapshot?.positions.map(position => position.ts_code) ?? [],
    });
  } catch {
    screening = null;
  }

  // 券商摊薄成本映射（前移以便 V3 动作引擎获取精确参考成本）。
  const costByCode = new Map<string, { diluted_cost_per_share: number | null; diluted_total_cost_cents: number | null }>();
  const costDiagnostics: string[] = [];
  try {
    const dilutedView = buildDilutedCostView(portfolioDb, accountId, { asOf });
    costDiagnostics.push(...dilutedView.warnings);
    for (const row of dilutedView.positions) {
      costByCode.set(row.ts_code, {
        diluted_cost_per_share: row.diluted_cost_per_share,
        diluted_total_cost_cents: row.diluted_total_cost_cents,
      });
    }
  } catch (error) {
    costDiagnostics.push(`摊薄成本不可用：${error instanceof Error ? error.message : String(error)}`);
  }

  let engineOut: V3ActionEngineOutput | null = null;
  // 一次加载策略与准入状态，供 router / 个股筛选 / 动作引擎 / cockpit 共用同一份判断。
  const v3Policy = loadApprovedV3Policy({ accountId, asOf });
  if (snapshot && summary?.portfolio && (summary.portfolio.total_assets_cents ?? 0) > 0 && marketDb) {
    const holdingsForEngine = (summary.holdings ?? []).map((holding: any) => {
      const sellableRow = accountEvaluation?.sellable?.[holding.ts_code];
      const snapPos = snapshot.positions.find(p => p.ts_code === holding.ts_code);
      const dilutedPerShare = costByCode.get(holding.ts_code)?.diluted_cost_per_share ?? null;
      return {
        ts_code: String(holding.ts_code),
        name: String(holding.name ?? holding.ts_code),
        quantity: Number(holding.quantity ?? 0),
        sellable_quantity: sellableRow ? Number(sellableRow.sellable_quantity) : Number(holding.quantity ?? 0),
        weight: Number(holding.weight ?? 0),
        market_value_cents: Number(holding.market_value_cents ?? 0),
        price_milli: Number(holding.price_milli ?? 0),
        latest_bar_date: holding.latest_bar_date ?? null,
        bar_quality: String(holding.bar_quality ?? 'MISSING'),
        ref_cost_milli: dilutedPerShare !== null ? Math.round(dilutedPerShare * 1000) : (snapPos?.ref_price_milli ?? null),
      };
    });
    // v3.4.1 FVO 60 日归因：<= -150bps 时合法带宽自动减半至 ±500bps。
    // 放在生产入口统一计算，禁止调用侧散落硬编码阈值特判。
    const fvoAttribution60dBps = v3Policy.fvo_enabled
      ? computeFvoAttribution60dBps({ portfolioDb, marketDb, accountId, asOf })
      : null;
    engineOut = runActionEngine({
      portfolioDb,
      marketDb,
      accountId,
      asOf,
      holdings: holdingsForEngine,
      cashCents: summary.portfolio.cash_cents ?? 0,
      wealthCents: summary.portfolio.wealth_cents ?? 0,
      totalAssetsCents: summary.portfolio.total_assets_cents,
      baselineTotalAssetsCents: snapshot.totals.total_assets_cents,
      reportedEventsThrough: accountEvaluation?.reported_events_through ?? null,
      lastUserReconciledAt: accountEvaluation?.last_user_reconciled_at ?? null,
      candidates: screening,
      policy: v3Policy,
      fvoAttribution60dBps,
    });
    if (engineOut.reconciliation_reminder.needs_reminder && engineOut.reconciliation_reminder.message_zh) {
      gateWarnings.push({
        code: 'reconciliation_lag_reminder',
        detail: engineOut.reconciliation_reminder.message_zh,
      });
    }
  }

  const riskAnchorUnverified = engineOut?.router.risk_anchor_unverified === true;
  const riskMeasurementStart = readRiskRestartDate(portfolioDb, accountId);
  const riskAnchorDetail = engineOut?.router.risk_policy_unverified
    ? '策略发布身份或高水位证据契约未核验；保留现有保护，不确认本日回撤或执行就绪。'
    : '历史高水位口径未核验；保留现有保护，不确认本日回撤或执行就绪。';
  if (riskAnchorUnverified) {
    gateSatisfied = false;
    gateReasons.push({ code: 'risk_anchor_unverified', detail: riskAnchorDetail });
  }
  // Even illustrative plans can claim a newly triggered L2 from a fallback peak.
  const ctx: ActionContext = { summary, asOf, gateSatisfied, fees, lots, candidates: screening, engineOut };
  const built = maxActions === 0 || riskAnchorUnverified
    ? { actions: [] as ActionPlan[], blockers: [] as string[] }
    : buildActions(ctx);
  // 执行清单保留全部动作；只有一页摘要（first_section）按 maxActions 截断。
  const allActions = built.actions;

  // ---- 状态：只有账户门控满足且有动作时才可能 ACTIONABLE；否则最多 ILLUSTRATIVE。
  const insufficient = summary.status === 'DATA_INSUFFICIENT';
  const anyExecutableLeg = allActions.some(action => action.legs.some(leg => leg.executable === true));
  const quotesReady = summary.data_quality?.quotes?.ready ?? [];
  const quotesNotReady = [...new Set([...(summary.data_quality?.quotes?.stale ?? []), ...(summary.data_quality?.quotes?.not_ready ?? []), ...(summary.data_quality?.quotes?.missing ?? [])])];
  const quotesComplete = quotesNotReady.length === 0 && quotesReady.length > 0;
  let status: DailyReportStatus;
  if (insufficient || riskAnchorUnverified) status = 'DATA_INSUFFICIENT';
  else if (allActions.length === 0) status = quotesComplete ? 'NO_ACTION' : 'DATA_INSUFFICIENT';
  else status = gateSatisfied && anyExecutableLeg ? 'ACTIONABLE' : 'ILLUSTRATIVE';

  // 动作序号按最终顺序重排，保证 rank 连续（1..n）。
  allActions.forEach((action, index) => { action.rank = index + 1; });

  // 任何非 ACTIONABLE 状态下，所有腿都必须是 executable:false。
  const executionActions: ActionPlan[] = allActions.map(action => {
    const legs = action.legs.map(leg => (status === 'ACTIONABLE' ? leg : { ...leg, executable: false, reason: leg.reason ?? 'report_status_not_actionable' }));
    return {
      ...action,
      legs,
      illustrative: status === 'ACTIONABLE'
        ? null
        : { executable: false, legs: legs.map(leg => ({ ...leg, executable: false })) },
    };
  });
  const normalizedActions = executionActions.slice(0, maxActions);

  // ---- 观察触发条件：NO_ACTION 时由“阻塞原因”与持仓质量共同给出，并补充 V3 核心触发线。
  const v3Triggers: string[] = [];
  if (engineOut && !riskAnchorUnverified) {
    if (engineOut.deconcentration.plan_present) {
      const dec = engineOut.deconcentration;
      const hasOpenExcess = dec.tranches.some(t => t.status === 'PENDING' || t.status === 'TRIGGERED');
      if (dec.plan_mode === 'BOTTOM_GRIND_25') {
        if (hasOpenExcess) {
          const reb = dec.rebound_trigger_cny;
          const downsideClause = dec.downside_protect_mode === 'SUPPORT_FLOOR' && dec.downside_protect_cny !== null
            ? `，或连续两日收盘跌破磨底箱体防守位 ${dec.downside_protect_cny.toFixed(3)} 元`
            : dec.ma60_protect_cny !== null
              ? `，或防守期连续两日有效跌破 ${dec.ma60_protect_cny.toFixed(3)} 元`
              : '';
          v3Triggers.push(
            `159558.SZ 25%底仓超额减仓下次触发条件：反弹至 ${reb !== null ? reb.toFixed(3) : '—'} 元（+8%）`
            + `${downsideClause}（已取消低位月度强卖）`,
          );
        } else if (dec.tactical_shares >= 100 && dec.tactical_take_profit_cny !== null) {
          v3Triggers.push(
            `159558.SZ 磨底降本机动槽（${dec.tactical_shares} 份）止盈线：+7.5% 目标价 ${dec.tactical_take_profit_cny.toFixed(3)} 元（不设窄止损，由账户熔断兜底）`,
          );
        } else {
          const rPrice = dec.grind_guards?.reload_target_cny;
          v3Triggers.push(
            `159558.SZ 25%战略底仓震荡磨底回补护栏：60日均线10日斜率走平（当前 ${dec.grind_guards?.ma60_slope10_pct?.toFixed(2) ?? '—'}%）`
            + `、较前次卖出折价7%（${rPrice !== null && rPrice !== undefined ? rPrice.toFixed(3) : '—'} 元）、近3日超卖极值、右侧收阳且收盘位于5日线容差之内`
            + '（系统附加护栏：距上次执行≥3个交易日且实时仓位<30%，非 EXP-V3-04 签发条件）',
          );
        }
      } else if (hasOpenExcess) {
        const reb = dec.rebound_trigger_cny;
        const mon = dec.next_monthly_trigger_date;
        const ma60p = dec.ma60_protect_cny;
        const downsideClause = dec.downside_protect_mode === 'SUPPORT_FLOOR'
          && dec.downside_protect_cny !== null
          ? `，或收盘跌破磨底箱体防守位 ${dec.downside_protect_cny.toFixed(3)} 元`
          : ma60p !== null
            ? `，或防守期连续两日有效跌破 ${ma60p.toFixed(3)} 元`
            : '';
        v3Triggers.push(
          `159558.SZ 四批换马下次触发条件：反弹至 ${reb !== null ? reb.toFixed(3) : '—'} 元（+8%）`
          + `${mon ? `，或月度时间窗至 ${mon}` : ''}`
          + downsideClause,
        );
      }
    } else if (engineOut.align_summary?.enabled) {
      if (engineOut.align_summary.unmanaged_legacy_after_cents > 0) {
        v3Triggers.push(
          v3Policy.defensive_reservoir_mode === 'CASH_EQUIVALENT'
            ? `组合双向对齐推进中：按单日换手平滑上限有序出清非目标持仓，待风控额度释放后分批配置目标底盘，防御剩余资金统一按“${CASH_RESERVOIR_LABEL_ZH}”处理`
            : '组合双向对齐推进中：按单日换手平滑上限有序出清非目标持仓，待风控额度释放后分批配置目标底盘与国债蓄水池',
        );
      } else {
        v3Triggers.push(
          `组合双向对齐监控：当前目标风险权益上限 ${(engineOut.align_summary.target_equity_cap_bps / 100).toFixed(0)}%，持仓偏离达 ${(v3Policy.equity_align_drift_band_bps / 100).toFixed(0)}% 漂移带时触发双向再平衡`,
        );
      }
    }
    if (engineOut.align_summary?.defensive_reservoir_mode === 'CASH_EQUIVALENT') {
      const cr = engineOut.align_summary.cash_reservoir;
      if (cr) {
        v3Triggers.push(
          `东财天天宝现金蓄水池勾稽：目标 ${(cr.target_cents / 100).toFixed(2)} 元，`
          + `期初现金 ${(cr.starting_cash_cents / 100).toFixed(2)} 元 + 卖出回笼（净额） ${(cr.sell_proceeds_net_cents / 100).toFixed(2)} 元`
          + ` - 权益/ETF 买单（含费净额） ${(cr.buy_outflow_net_cents / 100).toFixed(2)} 元`
          + ` = 结余 ${(cr.ending_cash_cents / 100).toFixed(2)} 元（勾稽误差 ${cr.reconciliation_error_cents} 分；停泊佣金/滑点 0）。`,
        );
      }
    }
    const anc = engineOut.router.anchor_snapshot;
    const rawL2Pct = engineOut.router.l2_trigger_drawdown_bps / 100;
    const lifelinePct = Math.round(rawL2Pct * 10) % 10 === 0 ? rawL2Pct.toFixed(0) : rawL2Pct.toFixed(1);
    const preemptiveNote = engineOut.router.deconcentration_preemptive_active
      ? '（存量重仓换马未完成期间启用前置熔断保护）'
      : '';
    v3Triggers.push(
      `账户 ${lifelinePct}% 高水位熔断生命线：动态高水位 ${(anc.hwm_nav_cents / 100).toFixed(2)} 元，`
      + `生命线 ${(anc.lifeline_nav_cents / 100).toFixed(2)} 元（当前缓冲 ${anc.lifeline_buffer_pct.toFixed(2)}%）${preemptiveNote}`,
    );
    v3Triggers.push('跨境 ETF 买入红线：最新净值折溢价高于 +2.5% 或净值滞后超 3 个交易日一律拦截禁买');
  }
  const observationTriggers = riskAnchorUnverified
    ? ['核验历史高水位口径后重算；当前不能确认新熔断、解除旧锁或可执行委托。']
    : status === 'NO_ACTION'
      ? [
          ...built.blockers,
          ...v3Triggers,
          '任一只持仓的缓存收盘跌破最近 20 日最低收盘（需在下一交易日收盘后核对）',
          '市场反证项数量超过支持项数量',
          '持仓行情质量从 READY 降为 STALE/NOT_READY',
          '账户快照被用户确认为当前账户且与目标交易日同日',
        ]
      : status === 'DATA_INSUFFICIENT'
        ? [
            ...built.blockers,
            ...(() => {
              const notReady = [...(summary.data_quality?.quotes?.stale ?? []), ...(summary.data_quality?.quotes?.not_ready ?? []), ...(summary.data_quality?.quotes?.missing ?? [])];
              return notReady.length
                ? [`触发条件：${[...new Set(notReady)].join('、')} 的目标交易日 fund_daily 收盘 bar 落库且通过 OHLC 校验；此前不把“继续持有”当作已证明的最优选择。`]
                : [];
            })(),
            '失效条件：出现新的、可复核的重大持仓风险事实时，本“数据不足”结论立即失效并重新评估。',
          ]
        : [...built.blockers, ...v3Triggers];

  const market = summary.market_context ?? {};
  const evidence = summary.market_evidence ?? { support: [], contradiction: [] };

  const holdings: HoldingAssessment[] = (summary.holdings ?? []).map((holding: any) => {
    const stance: HoldingAssessment['stance'] = holding.bar_quality !== 'READY' ? 'WAIT' : 'HOLD';
    const themeEvidence = evidence.contradiction.find((item: any) => item.id === `theme_relative_strength:${holding.theme}`);
    const supportEvidence = evidence.support.find((item: any) => item.id === `theme_relative_strength:${holding.theme}`);
    const research = buildHoldingResearch(marketDb, holding, asOf, market, lots);
    const cost = costByCode.get(holding.ts_code);
    return {
      ts_code: holding.ts_code,
      name: holding.name,
      quantity: holding.quantity,
      weight: holding.weight,
      market_value_cents: holding.market_value_cents,
      price_milli: holding.price_milli,
      price_source: holding.price_source,
      latest_bar_date: holding.latest_bar_date,
      bar_quality: holding.bar_quality,
      stance,
      diluted_cost_per_share: cost?.diluted_cost_per_share ?? null,
      diluted_total_cost_cents: cost?.diluted_total_cost_cents ?? null,
      cost_basis: cost?.diluted_cost_per_share != null ? 'broker_diluted'
        : (cost ? 'ledger_average' : null),
      reasons: [
        `权重 ${(holding.weight * 100).toFixed(2)}%，市值 ${(holding.market_value_cents / 100).toFixed(2)} 元`,
        `价格来源 ${holding.price_source}，bar 日期 ${holding.latest_bar_date ?? '缺失'}`,
        ...(supportEvidence ? [`支持：${supportEvidence.statement}`] : []),
      ],
      counter_evidence: [
        ...(themeEvidence ? [themeEvidence.statement] : []),
        '行业相对强弱只反映近 20 日，不预测未来。',
      ],
      research,
      fact_meta: {
        as_of: holding.latest_bar_date, source: `research_summary:${holding.source}`, quality: holding.bar_quality === 'READY' ? 'OK' : 'DEGRADED', claim_status: 'FACT',
      },
    };
  });

  // 独立数据质量维度（D1）：在持仓与门控都算完之后统一生成。
  const qualityTiers = buildQualityTiers(
    summary, screening, gateSatisfied, accountStatus, gateReasons, holdings.length, accountEvaluation, status === 'ACTIONABLE',
  );

  const dataQualityNotes: string[] = [...costDiagnostics];
  if (!screening) dataQualityNotes.push('候选池筛选不可用（缓存缺少 fund_* 表或未提供市场缓存）');
  else if (screening.data_coverage.status !== 'READY') {
    dataQualityNotes.push(`候选池数据覆盖 ${screening.data_coverage.status}：${screening.data_coverage.reasons.join('; ')}`);
  }
  if (summary.data_quality?.market_report?.freshness && summary.data_quality.market_report.freshness !== 'same_day') {
    dataQualityNotes.push('市场日报不是目标交易日当天（使用前一交易日报告）');
  }
  if (!snapshot) dataQualityNotes.push('账户库中没有快照');

  const factRegister: DailyReportResult['fact_register'] = [
    {
      id: 'account_snapshot', value: snapshot?.snapshot_id ?? null,
      as_of: snapshot?.as_of ?? null, source: 'portfolio.account_snapshot', quality: snapshot ? 'OK' : 'MISSING', claim_status: 'FACT',
    },
    {
      id: 'account_gate', value: gateSatisfied, as_of: asOf, source: 'portfolio.ledger.realAccountGate',
      quality: gateReasons.length === 0 ? 'OK' : 'DEGRADED', claim_status: 'FACT',
    },
    {
      id: 'market_report', value: summary.data_quality?.market_report?.report_id ?? null,
      as_of: summary.data_quality?.market_report?.as_of_trade_date ?? null, source: 'ashare.report',
      quality: summary.data_quality?.market_report?.available ? 'OK' : 'MISSING', claim_status: 'FACT',
    },
    {
      id: 'candidate_screen', value: screening?.data_coverage.status ?? 'UNAVAILABLE',
      as_of: asOf, source: 'ashare.etfUniverse', quality: screening?.data_coverage.status === 'READY' ? 'OK' : 'DEGRADED', claim_status: 'FACT',
    },
    {
      id: 'market_judgement', value: market.regime ?? null,
      as_of: market.as_of_trade_date ?? null, source: 'ashare_daily_report.market',
      quality: market.available ? 'OK' : 'MISSING', claim_status: 'UNVERIFIED',
    },
  ];

  const reportTotal = summary.portfolio?.total_assets_cents ?? 0;
  const reportHhi = reportTotal > 0 ? r6(holdings.reduce((sum, h) => sum + (h.market_value_cents / reportTotal) ** 2, 0)) : null;
  const concentration = { hhi: reportHhi, effective_positions: reportHhi && reportHhi > 0 ? r6(1 / reportHhi) : null };
  const equityClass = (summary.portfolio?.by_asset_class ?? []).find((row: any) => row.asset_class === 'EQUITY');
  // 与私有 MCP / CLI 的账户口径保持一致：集中度用**同一份快照**（持仓数量 × 当前收盘价）
  // 计算。`mergeAccountViews` 会同时返回账户汇总口径与日报口径，并显式说明差异来源
  // （是否使用当日收盘重估、是否含现金/理财），避免同一个账户在两处出现相互矛盾的 HHI
  // 或“证券数量 / 现金 / 总资产”不一致（任务书 C4）。
  const accountView = buildAccountView(snapshot, accountId, holdings, concentration, asOf, summary.portfolio);
  const decisionComparison = buildDecisionComparison({
    asOf, holdings, summary, accountView, accountEvaluation: accountEvaluation ?? null, screening, fees, lots,
    gateReasons, gateSatisfied, portfolioDb, marketDb, accountId, feeOverride: input.fees, scenario: input.researchScenario,
  });
  const reportId = createHash('sha256').update(JSON.stringify({
    schema: DAILY_REPORT_SCHEMA, account_id: accountId, as_of_trade_date: asOf,
    summary_id: summary.summary_id, status,
    gate: accountEvaluation ? { state_basis: accountEvaluation.state_basis, reasons: accountEvaluation.reasons,
      completeness: accountEvaluation.completeness, unreported_trade_risk: accountEvaluation.unreported_trade_risk,
      declaration: accountEvaluation.declaration,
      sellable: accountEvaluation.sellable } : null,
    holdings, market, screening, decision_comparison: decisionComparison, lots,
  })).digest('hex');

  const holdOption = decisionComparison.options.find(option => option.action === 'HOLD');
  let portfolioRisk: any = null;
  try {
    const policy = loadActiveRiskPolicy(portfolioDb, accountId, asOf);
    portfolioRisk = policy ? buildPortfolioRiskState({
      portfolioDb, marketDb: marketDb ?? null, accountId, asOf,
      concentration: { hhi: concentration.hhi ?? null, effective_positions: concentration.effective_positions ?? null,
        top_position: summary.portfolio?.top_position ?? null },
      exposure: { equity_weight: equityClass?.weight ?? null, cash_ratio: summary.portfolio?.cash_ratio ?? null,
        by_asset_class: holdOption?.by_asset_class_after ?? null },
      stress: holdOption?.stress_after ?? null,
    }) : null;
  } catch (error) {
    dataQualityNotes.push(`组合风险政策计算失败：${error instanceof Error ? error.message : String(error)}`);
  }

  // 已批准政策存在时，各情景/回撤/假设字段统一引用同一份政策状态；report_id 在此之前已定，故不受影响。
  // 注意：scenario_matrix **不注入**政策数据——它是确定性的研究矩阵，必须在政策记录前后
  // 逐字节一致（upgrade-risk-policy 的 strip() 深比较）；政策状态由各方案 risk_budget 披露，
  // 情景行的失效条件只放政策中立的条件引用（见 scenarios.ts）。
  if (portfolioRisk) {
    const dd = portfolioRisk.drawdown;
    const policyView = {
      rule_version: portfolioRisk.policy.rule_version, approved_on: portfolioRisk.policy.approved_on,
      per_trade_risk_budget_pct: portfolioRisk.policy.per_trade_risk_budget_pct, position_cap: null as null,
      warning_level: portfolioRisk.warning.level as string, warning_triggered: Boolean(portfolioRisk.warning.triggered),
      drawdown: { scope: dd.scope as string, full_history: false as const, window: dd.window, points_used: dd.points_used as number,
        current_drawdown_pct: dd.current_drawdown_pct as number | null },
    };
    for (const option of decisionComparison.options) {
      option.risk_budget = {
        ...option.risk_budget,
        status: 'PORTFOLIO_RISK_POLICY_APPROVED',
        policy: policyView,
        note: `已批准组合回撤政策 ${policyView.rule_version}：L1/L2/L3 回撤预警只触发研究复核，不设仓位上限，不自动减仓；`
          + `单笔计划风险预算保持净资产 ${policyView.per_trade_risk_budget_pct}%（只适用于新建主板个股）。`
          + `回撤口径为基线以来观察窗口（${dd.points_used} 个净值点），不是全历史最大回撤；情景压力损失为声明式压力，不是回撤。`,
      };
    }
  }

  const v3Cockpit: V3CockpitSummary | undefined = engineOut
    ? (() => {
        const approvedPolicy = v3Policy;
        const { router } = engineOut;
        const recordedL2 = riskAnchorUnverified && router.circuit_breaker_status === 'L2_LOCKED';
        const riskLabel = riskAnchorUnverified
          ? recordedL2
            ? '高水位口径待核验；保留原有二级熔断锁定，不自动解除'
            : '高水位口径待核验；不据此判定回撤或熔断'
          : router.circuit_breaker_label_zh;
        return {
          schema: 'v3-offensive-cockpit/1.0',
          as_of_trade_date: asOf,
          policy_release: {
            strategy_id: approvedPolicy.strategy_id,
            version: approvedPolicy.version,
            content_hash: approvedPolicy.content_hash,
            production_admission: router.risk_policy_unverified ? 'NOT_APPROVED' : approvedPolicy.release.production_admission,
            bp1_pullback_enabled: approvedPolicy.bp1_pullback_enabled,
            bp2_breakout_enabled: approvedPolicy.bp2_breakout_enabled,
            bp2_status: approvedPolicy.bp2_breakout_status,
            diagnostics: approvedPolicy.override_diagnostics,
            runtime_can_open: approvedPolicy.runtime_can_open,
            runtime_admission: approvedPolicy.runtime_admission,
            defensive_bond_reservoir_etf: approvedPolicy.defensive_bond_reservoir_etf,
            defensive_reservoir_mode: approvedPolicy.defensive_reservoir_mode,
            treat_wealth_as_cash_equivalent: approvedPolicy.treat_wealth_as_cash_equivalent,
            drawdown_control_mode: approvedPolicy.drawdown_control_mode,
            recovery_overlay_enabled: approvedPolicy.recovery_overlay_enabled,
            sector_pioneer_enabled: approvedPolicy.sector_pioneer_enabled,
            lowvol_core_permanent_share_bps: approvedPolicy.lowvol_core_permanent_share_bps,
            deconcentration_plan_enabled: approvedPolicy.deconcentration_plan_enabled,
            regime_target_enforced_on_existing_holdings: approvedPolicy.regime_target_enforced_on_existing_holdings,
            align_glide_carryover_bps: approvedPolicy.align_glide_carryover_bps,
            equity_align_drift_band_bps: approvedPolicy.equity_align_drift_band_bps,
            chassis_single_etf_per_style_bucket: approvedPolicy.chassis_single_etf_per_style_bucket,
          },
          principal: {
          initial_principal_cents: engineOut.router.anchor_snapshot.initial_principal_cents,
          current_nav_cents: engineOut.router.anchor_snapshot.current_nav_cents,
          to_principal_gap_cents:
            engineOut.router.anchor_snapshot.initial_principal_cents - engineOut.router.anchor_snapshot.current_nav_cents,
          to_principal_return_needed_pct: engineOut.router.anchor_snapshot.recovery_needed_pct,
          loss_from_principal_pct: r2(-engineOut.router.anchor_snapshot.cumulative_return_pct),
        },
        market_regime: {
          regime: engineOut.market_regime.regime,
          regime_label_zh: engineOut.market_regime.regime_label_zh,
          raw_regime: engineOut.market_regime.raw_regime,
          hysteresis_held: engineOut.market_regime.hysteresis_held,
          crash_override: engineOut.market_regime.crash_override,
          style: engineOut.market_regime.style,
          style_label_zh: engineOut.market_regime.style_label_zh,
          style_spread_20d_pp: engineOut.market_regime.style_spread_20d_pct,
          ...(riskAnchorUnverified ? {} : {
            target_equity_bps: router.targets.target_equity_bps,
            defensive_cash_bps: router.targets.defensive_cash_bps,
            target_equity_pct: r2(router.targets.target_equity_bps / 100),
            defensive_cash_pct: r2(router.targets.defensive_cash_bps / 100),
          }),
          pct_above_ma60: engineOut.market_regime.breadth.pct_above_ma60,
          pct_above_ma20: engineOut.market_regime.breadth.pct_above_ma20 ?? null,
          amount_vs_ma20: engineOut.market_regime.breadth.amount_vs_ma20,
          limit_down: engineOut.market_regime.breadth.limit_down,
          hs300_above_ma60:
            engineOut.market_regime.value_anchor.close !== null && engineOut.market_regime.value_anchor.ma60 !== null
              ? engineOut.market_regime.value_anchor.close >= engineOut.market_regime.value_anchor.ma60
              : null,
          zz500_above_ma60:
            engineOut.market_regime.growth_anchor.csi500.close !== null && engineOut.market_regime.growth_anchor.csi500.ma60 !== null
              ? engineOut.market_regime.growth_anchor.csi500.close >= engineOut.market_regime.growth_anchor.csi500.ma60
              : null,
          cyb_above_ma60:
            engineOut.market_regime.growth_anchor.chinext.close !== null && engineOut.market_regime.growth_anchor.chinext.ma60 !== null
              ? engineOut.market_regime.growth_anchor.chinext.close >= engineOut.market_regime.growth_anchor.chinext.ma60
              : null,
          ...(engineOut.market_regime.recovery_state ? { recovery_state: engineOut.market_regime.recovery_state } : {}),
          ...(engineOut.market_regime.ice10_active !== undefined ? { ice10_active: engineOut.market_regime.ice10_active } : {}),
          ...(engineOut.market_regime.ice10_remaining_days !== undefined ? { ice10_remaining_days: engineOut.market_regime.ice10_remaining_days } : {}),
        },
        fundamental_regime: {
          available: engineOut.fundamental_regime.available,
          b1_state: engineOut.fundamental_regime.b1_state,
          b1_state_label_zh: engineOut.fundamental_regime.b1_state_label_zh,
          erp_pct_756: engineOut.fundamental_regime.erp_pct_756,
          bp_pct_756: engineOut.fundamental_regime.bp_pct_756,
          erp_bps: engineOut.fundamental_regime.erp_bps,
          dv_lowvol_bps: engineOut.fundamental_regime.dv_lowvol_bps,
          cgb_1y_bps: engineOut.fundamental_regime.cgb_1y_bps,
          cgb_10y_bps: engineOut.fundamental_regime.cgb_10y_bps,
          term_spread_bps: engineOut.fundamental_regime.term_spread_bps,
          edi_bps: engineOut.fundamental_regime.edi_bps,
          stale_fallback_days: engineOut.fundamental_regime.stale_fallback_days,
          warning: engineOut.fundamental_regime.warning,
          summary_zh: engineOut.fundamental_regime.summary_zh,
        },
        ...(!riskAnchorUnverified ? { fvo: {
          overlay_id: router.fvo.active_row?.overlay_id ?? null,
          raw_delta_bps: router.fvo.raw_delta_bps,
          effective_delta_bps: router.fvo.effective_delta_bps,
          expires_trade_date: router.fvo.active_row?.expires_trade_date ?? null,
          attribution_60d_bps: router.fvo.attribution_60d_bps,
          band_halved: router.fvo.band_halved,
          zeroed_reason: router.fvo.zeroed_reason,
          summary_zh: router.fvo.summary_zh,
        } } : {}),
        // 右侧修复档前瞻监控：只读诊断字段，不改变任何已签发阈值；
        // 随 v3_cockpit 自动进入 dailyBrief，午间检查可直接消费。
        ...(approvedPolicy.recovery_overlay_enabled && !riskAnchorUnverified
          ? {
              right_side_inflection_watch: buildRightSideInflectionWatch({
                history: engineOut.market_regime.history,
                regime: engineOut.market_regime.regime,
                recoveryState: engineOut.market_regime.recovery_state ?? null,
                icepointLookbackDays: approvedPolicy.recovery_icepoint_lookback_days,
                icepointPctMa60Max: approvedPolicy.recovery_icepoint_pct_ma60_max_bps / 10000,
                icepointPctMa20Max: approvedPolicy.recovery_icepoint_pct_ma20_max_bps / 10000,
                thrustFloorPctMa20: approvedPolicy.recovery_thrust_floor_pct_ma20_bps / 10000,
                thrustPctMa20Min: approvedPolicy.recovery_thrust_pct_ma20_min_bps / 10000,
                thrust5dJumpMin: approvedPolicy.recovery_thrust_5d_jump_min_bps / 10000,
                amountMa20Yi: engineOut.market_regime.breadth.amount_ma20_yi,
                minAmountVsMa20: approvedPolicy.recovery_min_amount_vs_ma20_bps / 10000,
                b1State: engineOut.fundamental_regime.b1_state,
                workHwmDrawdownBps: engineOut.router.anchor_snapshot.work_hwm_drawdown_bps,
                circuitBreakerStatus: engineOut.router.circuit_breaker_status,
                fvo: engineOut.router.fvo,
              }),
            }
          : {}),
        three_pillar_cockpit: (() => {
          const fr = engineOut.fundamental_regime;
          const fvo = engineOut.router.fvo;
          const mr = engineOut.market_regime;
          const pct60Txt = mr.breadth.pct_above_ma60 !== null
            ? `${(mr.breadth.pct_above_ma60 * 100).toFixed(1)}%`
            : '待补充';
          const iceTxt = (mr.ice10_remaining_days ?? 0) > 0
            ? `，冰点阻尼窗口余 ${mr.ice10_remaining_days} 日`
            : '';
          const technical_zh = `${mr.regime_label_zh}（${mr.style_label_zh}，站上60日线 ${pct60Txt}${iceTxt}；${riskLabel}）`;
          const erpPctTxt = fr.erp_pct_756 !== null ? `${(fr.erp_pct_756 * 100).toFixed(1)}%` : '待补充';
          const bpPctTxt = fr.bp_pct_756 !== null ? `${(fr.bp_pct_756 * 100).toFixed(1)}%` : '待补充';
          const dvTxt = fr.dv_lowvol_bps !== null ? `${(fr.dv_lowvol_bps / 100).toFixed(2)}%` : '待补充';
          const staleNote = fr.stale_fallback_days > 0 ? `；慢变量沿用前 ${fr.stale_fallback_days} 交易日有效值` : '';
          const fundamental_zh = `${fr.b1_state_label_zh}（756日风险溢价分位 ${erpPctTxt}、市净率分位 ${bpPctTxt}、低波股息率 ${dvTxt}${staleNote}）`;
          const spreadTxt = fr.term_spread_bps !== null
            ? `${fr.term_spread_bps >= 0 ? '+' : ''}${Math.round(fr.term_spread_bps)} 基点`
            : '待补充';
          const ediTxt = fr.edi_bps !== null
            ? `${fr.edi_bps >= 0 ? '+' : ''}${(fr.edi_bps / 100).toFixed(1)}%`
            : '待补充';
          const fvoTxt = riskAnchorUnverified
            ? '高水位口径待核验，暂不确认有效偏移'
            : fvo.effective_delta_bps === 0 ? '0 主观偏移，纯系统运行' : fvo.summary_zh;
          const forward_view_zh = `只读参考：国债10Y-1Y期限利差 ${spreadTxt}，季报盈利扩散度 ${ediTxt}；主观视角：${fvoTxt}`;
          return { technical_zh, fundamental_zh, forward_view_zh };
        })(),
        router: {
          circuit_breaker_label_zh: riskLabel,
          ...(riskMeasurementStart && riskMeasurementStart <= asOf ? { risk_measurement_start_trade_date: riskMeasurementStart } : {}),
          ...(router.risk_evidence_version === 1 ? { risk_evidence_version: 1 as const } : {}),
          drawdown_control_mode: router.drawdown_control_mode,
          l2_trigger_drawdown_bps: router.l2_trigger_drawdown_bps,
          post_breaker_equity_bps: router.post_breaker_equity_bps,
          deconcentration_preemptive_active: router.deconcentration_preemptive_active,
          policy_version: router.policy_version,
          ...(riskAnchorUnverified ? {
            risk_anchor_status: 'UNVERIFIED' as const,
            ...(recordedL2 ? {
              circuit_breaker_status: 'L2_LOCKED' as const,
              drawdown_control_stage: 'L2_LOCKED' as const,
              locked_until_trade_date: router.locked_until_trade_date,
            } : {}),
          } : {
            ...(router.risk_evidence_version === 1 ? { risk_anchor_status: 'VERIFIED' as const } : {}),
            effective_regime: router.effective_regime,
            circuit_breaker_status: router.circuit_breaker_status,
            drawdown_control_stage: router.drawdown_control_stage,
            drawdown_equity_cap_bps: router.drawdown_equity_cap_bps,
            locked_until_trade_date: router.locked_until_trade_date,
            hwm_nav_cents: router.anchor_snapshot.hwm_nav_cents,
            hwm_date: router.anchor_snapshot.hwm_date,
            hwm_drawdown_pct: router.anchor_snapshot.hwm_drawdown_pct,
            work_hwm_nav_cents: router.anchor_snapshot.work_hwm_nav_cents,
            work_hwm_date: router.anchor_snapshot.work_hwm_date,
            work_hwm_drawdown_pct: router.anchor_snapshot.work_hwm_drawdown_pct,
            ramp_until_trade_date: router.ramp_until_trade_date,
            ramp_factor_bps: router.ramp_factor_bps,
            lifeline_nav_cents: router.anchor_snapshot.lifeline_nav_cents,
            lifeline_buffer_cents: router.anchor_snapshot.lifeline_buffer_cents,
            lifeline_buffer_pct: router.anchor_snapshot.lifeline_buffer_pct,
            sub_strategies: router.sub_strategies,
            sub_strategies_zh: router.sub_strategies_zh,
          }),
        },
        ...(!riskAnchorUnverified ? { deconcentration: {
          plan_present: engineOut.deconcentration.plan_present,
          ts_code: engineOut.deconcentration.ts_code,
          plan_status: engineOut.deconcentration.plan_status,
          plan_mode: engineOut.deconcentration.plan_mode,
          initial_shares: engineOut.deconcentration.initial_shares,
          current_shares: engineOut.deconcentration.current_shares,
          target_keep_bps: engineOut.deconcentration.target_keep_bps,
          target_keep_pct: engineOut.deconcentration.target_keep_pct,
          target_keep_shares: engineOut.deconcentration.target_keep_shares,
          tactical_slot_bps: engineOut.deconcentration.tactical_slot_bps,
          tactical_slot_pct: engineOut.deconcentration.tactical_slot_pct,
          max_grind_weight_pct: engineOut.deconcentration.max_grind_weight_pct,
          drift_harvest_trigger_pct: engineOut.deconcentration.drift_harvest_trigger_pct,
          preemptive_weight_threshold_pct: engineOut.deconcentration.preemptive_weight_threshold_pct,
          normal_lifeline_pct: engineOut.deconcentration.normal_lifeline_pct,
          reload_discount_pct: engineOut.deconcentration.reload_discount_pct,
          take_profit_pct: engineOut.deconcentration.take_profit_pct,
          rebound_pct: engineOut.deconcentration.rebound_pct,
          tactical_shares: engineOut.deconcentration.tactical_shares,
          tactical_entry_price_cny: engineOut.deconcentration.tactical_entry_price_cny,
          tactical_entry_date: engineOut.deconcentration.tactical_entry_date,
          tactical_take_profit_cny: engineOut.deconcentration.tactical_take_profit_cny,
          completed_swing_count: engineOut.deconcentration.completed_swing_count,
          live_weight_pct: engineOut.deconcentration.live_weight_pct,
          reference_price_cny: engineOut.deconcentration.reference_price_cny,
          rebound_trigger_cny: engineOut.deconcentration.rebound_trigger_cny,
          support_floor_cny: engineOut.deconcentration.support_floor_cny,
          ma60_cny: engineOut.deconcentration.ma60_cny,
          ma60_protect_cny: engineOut.deconcentration.ma60_protect_cny,
          downside_protect_cny: engineOut.deconcentration.downside_protect_cny,
          downside_protect_mode: engineOut.deconcentration.downside_protect_mode,
          breakdown_ma60_2d: engineOut.deconcentration.breakdown_ma60_2d,
          next_monthly_trigger_date: engineOut.deconcentration.next_monthly_trigger_date,
          recommended_sell_shares: engineOut.deconcentration.recommended_sell_shares,
          recommended_buy_shares: engineOut.deconcentration.recommended_buy_shares,
          active_trigger_reason: engineOut.deconcentration.active_trigger_reason,
          tranches: engineOut.deconcentration.tranches,
          grind_guards: engineOut.deconcentration.grind_guards,
          status_summary_zh: engineOut.deconcentration.status_summary_zh,
        },
        stock_swing_candidates: engineOut.stock_swing_candidates,
        sector_pioneer_candidates: engineOut.sector_pioneer_candidates,
        ...(engineOut.align_summary ? { align_summary: engineOut.align_summary } : {}),
        } : {}),
        reconciliation_reminder: engineOut.reconciliation_reminder,
        super_etf_candidates: engineOut.super_etf_candidates,
        cross_border_monitor: engineOut.cross_border_monitor,
        actions_summary: executionActions.map((act, idx) => ({
          priority: act.priority ?? engineOut.actions[idx]?.priority ?? 'P3',
          code: act.code,
          kind: act.kind,
          title: act.title,
          legs: act.legs.map(l => ({
            side: l.side,
            ts_code: l.ts_code,
            name: l.name,
            quantity: Number(l.quantity ?? 0),
            lot_size: l.lot_size,
            lots: Number(l.lots ?? 0),
            price_milli: Number(l.price_milli ?? 0),
            gross_cents: Number(l.gross_cents ?? 0),
            fees_cents: Number(l.fees_cents ?? 0),
            net_cents: Number(l.net_cents ?? 0),
            quote_trade_date: l.quote_trade_date,
            executable: l.executable,
            reason: l.reason,
            ...(l.execution_guard ? { execution_guard: l.execution_guard } : {}),
          })),
          fees_cents: Number(act.fees_cents ?? 0),
        })),
        };
      })()
    : undefined;

  const report: DailyReportResult = {
    ...(portfolioRisk ? { portfolio_risk: portfolioRisk } : {}),
    schema: DAILY_REPORT_SCHEMA,
    report_id: reportId,
    status,
    actionable: status === 'ACTIONABLE',
    first_section: {
      heading: '下一交易日最值得做的 0-3 个动作及理由',
      count: normalizedActions.length,
      actions: normalizedActions,
      no_action_reason: riskAnchorUnverified ? riskAnchorDetail
        : status === 'NO_ACTION'
        ? built.blockers.length > 0
          ? `没有可复核的证据支持下一交易日的交易动作：${built.blockers[0]}`
          : '没有可复核的证据支持下一交易日的交易动作：行情质量、市场证据与候选比较都没有形成可执行的优势。'
        : status === 'DATA_INSUFFICIENT'
          ? (() => {
              const notReady = [...new Set([...(summary.data_quality?.quotes?.stale ?? []), ...(summary.data_quality?.quotes?.not_ready ?? []), ...(summary.data_quality?.quotes?.missing ?? [])])];
              return notReady.length
                ? `DATA_INSUFFICIENT：${notReady.join('、')} 在 ${asOf} 没有可校验的收盘行情，无法估值或比较；行情缺失不等于已证明继续持有最优。`
                : 'DATA_INSUFFICIENT：核心市场或账户数据不足，无法给出动作。';
            })()
          : null,
      observation_triggers: observationTriggers,
    },
    execution_plan: {
      count: executionActions.length,
      actions: executionActions,
    },
    as_of_trade_date: asOf,
    expected_next_trade_date: nextTradeDay(marketDb, asOf),
    timestamps: {
      as_of_trade_date: asOf,
      account_confirmed_at: input.accountConfirmedAt ?? snapshot?.is_current_confirmed_at ?? null,
      quote_updated_at: input.quoteUpdatedAt ?? quoteUpdatedAt(marketDb),
      generated_at: input.generatedAt ?? new Date().toISOString(),
    },
    account_status: accountStatus,
    /** 账户身份是显式提供还是按本部署唯一真实账户推导（C1）。 */
    account_id: accountId,
    account_id_source: input.accountIdSource ?? 'explicit',
    account_view: accountView,
    decision_comparison: decisionComparison,
    data_quality: {
      status: summary.data_quality?.status ?? 'INSUFFICIENT',
      summary_status: summary.status,
      missing_fields: [...(summary.data_quality?.missing_fields ?? []), ...(riskAnchorUnverified ? ['risk_anchor'] : [])],
      quotes: {
        ready: summary.data_quality?.quotes?.ready ?? [],
        stale: summary.data_quality?.quotes?.stale ?? [],
        not_ready: summary.data_quality?.quotes?.not_ready ?? [],
        missing: summary.data_quality?.quotes?.missing ?? [],
      },
      market_report: {
        available: !!summary.data_quality?.market_report?.available,
        report_id: summary.data_quality?.market_report?.report_id ?? null,
        as_of_trade_date: summary.data_quality?.market_report?.as_of_trade_date ?? null,
        freshness: summary.data_quality?.market_report?.freshness ?? 'missing',
      },
      screening: {
        status: screening?.data_coverage.status ?? 'UNAVAILABLE',
        missing_tables: screening?.data_coverage.missing_tables ?? ['fund_basic', 'fund_daily', 'fund_adj', 'fund_share'],
      },
      /** 独立维度（D1）：任何一个 READY 都不代表其他维度也 READY。 */
      tiers: qualityTiers,
      notes: dataQualityNotes,
    },
    market_judgement: {
      available: !!market.available,
      regime: market.regime?.value ?? null,
      regime_label: market.regime?.label ?? null,
      tone: market.regime?.tone ?? null,
      judgement: market.judgement ?? [],
      sentiment: summary.market_context?.sentiment ?? null,
      counter_evidence: (evidence.contradiction ?? []).map((item: any) => ({
        id: item.id, statement: item.statement, as_of: item.as_of, source: item.source,
      })),
      support_evidence: (evidence.support ?? []).map((item: any) => ({
        id: item.id, statement: item.statement, as_of: item.as_of, source: item.source,
      })),
      research_status: 'UNVERIFIED',
      fact_meta: {
        as_of: market.as_of_trade_date ?? null,
        source: 'ashare_daily_report',
        quality: market.available ? 'OK' : 'MISSING',
        claim_status: 'UNVERIFIED',
        detail: evidence.threshold_policy ?? '方向只是可复核的事实现象，不是“反弹已确认”。',
      },
    },
    holdings,
    candidate_vs_cash: buildCandidateCashCompetition(summary, screening, lots, { portfolioDb, accountId, asOf, feeOverride: input.fees }),
    concentration: {
      hhi: concentration.hhi ?? null,
      effective_positions: concentration.effective_positions ?? null,
      top_position: summary.portfolio?.top_position ?? null,
      equity_weight: equityClass?.weight ?? null,
      cash_ratio: summary.portfolio?.cash_ratio ?? null,
      disclosure: [
        `HHI ${concentration.hhi}，有效持仓数 ${concentration.effective_positions}；HHI 越高越集中。`,
        `权益类权重 ${equityClass ? (equityClass.weight * 100).toFixed(2) : '不可用'}%，现金比例 ${summary.portfolio ? (summary.portfolio.cash_ratio * 100).toFixed(2) : '不可用'}%。`,
        '集中度是风险披露，不是卖出指令。',
      ],
    },
    drawdown: {
      available: false,
      reason: 'no_history',
      disclosure: '没有真实账户的历史净值与出入金流水，无法计算历史最大回撤；持仓浮亏不是历史最大回撤（PRD §8）。',
      ...(portfolioRisk ? {
        scope: 'FULL_HISTORY' as const,
        disclosure: '账户全历史最大回撤不可得（没有基线之前的净值与出入金流水）；基线以来的观察窗口回撤见 observation_window / portfolio_risk.drawdown，点数有限，不得当作全历史回撤；持仓浮亏不是历史最大回撤（PRD §8）。',
        observation_window: {
          available: portfolioRisk.drawdown.status === 'AVAILABLE', scope: portfolioRisk.drawdown.scope, full_history: false as const,
          window: portfolioRisk.drawdown.window, points_used: portfolioRisk.drawdown.points_used,
          current_drawdown_pct: portfolioRisk.drawdown.current_drawdown_pct, max_drawdown_pct_in_window: portfolioRisk.drawdown.max_drawdown_pct,
          source: 'portfolio_risk.drawdown' as const,
        },
      } : {}),
    },
    plan_tracking: loadPlanTracking(portfolioDb, accountId, asOf),
    gate: {
      satisfied: gateSatisfied,
      is_current: snapshotIsCurrent,
      account_status: accountStatus,
      state_basis: accountEvaluation?.state_basis ?? 'none',
      snapshot_as_of: accountEvaluation?.snapshot_as_of ?? null,
      reported_events_through: accountEvaluation?.reported_events_through ?? null,
      last_user_reconciled_at: accountEvaluation?.last_user_reconciled_at ?? null,
      unreported_trade_risk: accountEvaluation?.unreported_trade_risk ?? true,
      declaration: accountEvaluation?.declaration ?? null,
      reasons: gateReasons,
      warnings: gateWarnings,
      note: '可执行要求：账本可重建的账户状态（同日快照或基线+增量事件）+ REAL_ACCOUNT_VERIFIED + '
        + '无未交收卖出 + 完整性声明已核实（或声明缺失/滞后但在可执行依据成立时降为提醒）。未满足时每个腿 executable=false；'
        + 'unreported_trade_risk=true 是原始披露（可能存在未录入交易，不能声称与券商实时一致）；'
        + 'declaration.blocks_execution 才是完整性声明的执行门控。',
    },
    fact_register: factRegister,
    assumptions: {
      fees: {
        assumed: true, values: { ...fees },
        ...(portfolioRisk ? {
          scope: 'CATEGORY_DEFAULT' as const,
          per_code: holdings.flatMap(h => {
            const kind = marketDb && resolveInstrument(marketDb, h.ts_code).kind === 'STOCK' ? 'STOCK' : 'ETF';
            const rules = input.fees ?? resolveFeeRules({ db: portfolioDb, accountId, code: h.ts_code, kind, asOf });
            const model = rules.fee_model;
            if (!model?.profile_ids.length) return [];
            return [{ ts_code: h.ts_code, classification: model.classification, profile_ids: model.profile_ids,
              commission_rate: rules.commission_rate, commission_min_cents: rules.commission_min_cents,
              commission_rate_evidence: model.evidence.commission_rate.level, commission_min_evidence: model.evidence.commission_min_cents.level }];
          }),
        } : {}),
      },
      lots: { assumed: true, values: { ...lots } },
      note: '费率、最低佣金、滑点与交易单位均为假设值，未与券商核对；输出中的费用不是真实成交成本。'
        + (portfolioRisk ? '（有逐代码费用档案的标的按档案及其证据等级计费，见 fees.per_code；其余按品类默认。）' : ''),
    },
    not_covered: [
      '盘中实时价格与可成交性：只有日线缓存收盘价',
      portfolioRisk ? '账户全历史收益与最大回撤：缺少基线之前的净值与出入金流水（基线以来观察窗口回撤见 portfolio_risk）'
        : '真实账户历史收益与最大回撤：缺少完整出入金/成交流水',
      '候选池的前瞻有效性：筛选分数是启发式排序，未经检验',
      '历史预案的触发/失效结果：plan_tracking 只读，未与后续行情核对',
      v3Cockpit
        ? '沪深主板个股仅纳入强势股缩量低于 20 日均值回踩20日线买点；平台突破买点因样本外期望为负已剔除'
        : '沪深主板个股的新增机会比较：本轮候选池只覆盖 ETF',
    ],
    disclaimer: DAILY_REPORT_DISCLAIMER,
    ...(v3Cockpit ? { v3_cockpit: v3Cockpit } : {}),
    technical_context: buildInstrumentTechnicalContext(
      marketDb ?? null,
      [
        ...holdings.map(h => h.ts_code),
        ...executionActions.flatMap(a => a.legs.map(l => l.ts_code)),
      ],
      asOf,
    ),
  };
  const aligned = engineOut?.align_summary;
  const marketReport = report.data_quality.market_report;
  const usableQuotes = report.holdings.every(h => h.bar_quality === 'READY' && h.latest_bar_date === asOf && h.price_source === 'server_cache_close');
  const planInputHoldings = report.holdings.map(h => {
    const underlying = (summary.holdings ?? []).find((row: { ts_code: string }) => row.ts_code === h.ts_code);
    const exact = h.bar_quality === 'READY' && h.latest_bar_date === asOf && h.price_source === 'server_cache_close';
    return {
      ts_code: h.ts_code, quantity: h.quantity, price_milli: exact ? h.price_milli : null,
      risk_bucket: classifyPlanRiskBucket(h.ts_code, underlying?.asset_class ?? null, v3Policy.gold_core_etf),
    };
  });
  const opening = new Map(report.holdings.map((h, i) => [h.ts_code, { quantity: h.quantity,
    market_value_cents: planInputHoldings[i].price_milli === null ? null : h.market_value_cents }]));
  const projectedBuckets = new Map(executionActions.flatMap(a => a.legs.map(l => {
    const slot = aligned?.target_slots.find(s => s.ts_code === l.ts_code);
    const candidate = screening?.candidates.find(c => c.ts_code === l.ts_code);
    const assetClass = slot?.sleeve === 'CHASSIS_GOLD' || candidate?.category === 'gold' ? 'GOLD'
      : slot?.sleeve.startsWith('CHASSIS_') ? 'EQUITY'
      : marketDb && resolveInstrument(marketDb, l.ts_code).kind === 'STOCK' ? 'EQUITY' : null;
    return [l.ts_code, classifyPlanRiskBucket(l.ts_code, assetClass, v3Policy.gold_core_etf)] as const;
  })));
  const unverifiedLegMarks = executionActions.flatMap(a => a.legs.filter(l => l.quote_trade_date !== asOf
    || !Number.isSafeInteger(l.price_milli) || (l.price_milli ?? 0) <= 0).map(l => l.ts_code));
  const projection = engineOut && !riskAnchorUnverified && maxActions !== 0 && unverifiedLegMarks.length === 0 ? calculatePlanProjection({
    asOfTradeDate: asOf, holdings: planInputHoldings, plans: executionActions, riskBucketByCode: projectedBuckets,
    openingNavCents: usableQuotes && summary.portfolio ? investableNavCents({
      totalAssetsCents: summary.portfolio.total_assets_cents,
      wealthCents: summary.portfolio.wealth_cents ?? 0,
      treatWealthAsCashEquivalent: v3Policy.treat_wealth_as_cash_equivalent,
    }) : null,
    openingCashCents: aligned?.cash_reservoir.starting_cash_cents ?? null,
    equityCapBps: aligned?.target_equity_cap_bps ?? null,
    selectedSellQuantities: input.selectedSellQuantities,
    estimatePartialSellFeesCents: (leg, grossCents) => {
      const kind = marketDb ? resolveInstrument(marketDb, leg.ts_code).kind : 'UNKNOWN';
      if (kind === 'UNKNOWN') return null;
      return calculateFees(grossCents, 'sell', resolveFeeRules({ db: portfolioDb,
        accountId, code: leg.ts_code, kind, asOf })).total_cents;
    },
  }) : null;
  const decisionBlockers = [...gateReasons, ...built.blockers.map(detail => ({ code: 'ENGINE_PLAN_LIMITATION', detail }))];
  if (!marketReport.available || marketReport.freshness !== 'same_day') decisionBlockers.push({ code: 'MARKET_REPORT_UNAVAILABLE', detail: '目标交易日市场日报缺失或滞后。' });
  if (!usableQuotes) decisionBlockers.push({ code: 'HOLDING_CLOSE_UNVERIFIED', detail: '至少一只持仓缺少可核验的目标日收盘价。' });
  if (unverifiedLegMarks.length) decisionBlockers.push({ code: 'PLAN_REFERENCE_UNVERIFIED', detail: `以下计划标的缺少目标日可核验参考价：${[...new Set(unverifiedLegMarks)].join('、')}。` });
  if (!engineOut) decisionBlockers.push({ code: 'ENGINE_NOT_RUN', detail: '本次没有足够输入运行策略引擎。' });
  else if (!engineOut.market_regime.available) decisionBlockers.push({ code: 'MARKET_REGIME_UNAVAILABLE', detail: '策略档位缺少可核验的市场输入，不能把默认档位当作当日信号。' });
  const decisionWarnings = [...gateWarnings];
  if (executionActions.length && projection && aligned && projection.all_fills.risk_total_bps !== aligned.post_action_risk_equity_bps) {
    decisionWarnings.push({ code: 'PROJECTION_ENGINE_MISMATCH', detail: '按完整交易腿复算的风险占比与引擎投影不一致；执行前须复核估值口径。' });
  }
  if (projection?.all_fills.equity_cap_excess_cents && projection.all_fills.equity_cap_excess_cents > 0) {
    decisionWarnings.push({ code: 'PROJECTED_RISK_CAP_EXCEEDED', detail: '全腿参考价情景仍超过风险上限；不得将该情景当成可执行配置。' });
  }
  const declaredCoverage = accountEvaluation?.completeness;
  report.decision_summary = buildDecisionSummary({
    identity: { account_id: accountId, as_of_trade_date: asOf, report_id: reportId, report_schema: report.schema,
      generated_at: report.timestamps.generated_at, policy_version: v3Policy.version, policy_hash: v3Policy.content_hash },
    next_trade_date: report.expected_next_trade_date, quote_updated_at: report.timestamps.quote_updated_at,
    market_report_id: marketReport.report_id, market_as_of: marketReport.as_of_trade_date,
    engineRan: engineOut !== null, planSuppressed: maxActions === 0,
    quotesComplete: usableQuotes && unverifiedLegMarks.length === 0 && marketReport.available && marketReport.freshness === 'same_day' && engineOut?.market_regime.available === true,
    engine_status: report.status, research_status: report.data_quality.summary_status,
    gateSatisfied, riskUnverified: riskAnchorUnverified, retainedL2Lock: engineOut?.router.circuit_breaker_status === 'L2_LOCKED',
    accountStatus, accountState: report.gate.state_basis,
    eventsThrough: report.gate.reported_events_through, declarationRecordedAt: declaredCoverage?.updated_at ?? null,
    blockers: decisionBlockers, warnings: decisionWarnings, actions: executionActions, opening,
    align: aligned && !riskAnchorUnverified ? { aligned: aligned.align_due, target_bps: aligned.target_equity_cap_bps, slots: aligned.target_slots } : null,
    risk: engineOut?.market_regime.available && !riskAnchorUnverified ? { effective_regime: engineOut.router.effective_regime,
      raw_regime: engineOut.market_regime.raw_regime, work_drawdown_bps: engineOut.router.anchor_snapshot.work_hwm_drawdown_bps,
      drawdown_cap_bps: engineOut.router.drawdown_equity_cap_bps, lock_trigger_bps: engineOut.router.l2_trigger_drawdown_bps,
      stage: engineOut.router.drawdown_control_stage,
      breadth_ma20_bps: v3Cockpit?.market_regime.pct_above_ma20 == null ? null : Math.round(v3Cockpit.market_regime.pct_above_ma20 * 10000),
      breadth_ma60_bps: v3Cockpit?.market_regime.pct_above_ma60 == null ? null : Math.round(v3Cockpit.market_regime.pct_above_ma60 * 10000),
      amount_vs_ma20: v3Cockpit?.market_regime.amount_vs_ma20 ?? null } : null,
    gold: { min_trade_cny: Math.max(5000, v3Policy.gold_core_min_trade_cny), drift_band_bps: v3Policy.gold_core_drift_band_bps },
    projection, previous: input.priorDecisionSummary,
  });
  const state = engineOut;
  if (state && maxActions > 0 && gateSatisfied && quotesComplete) {
    const apply = () => syncAccountV3State(portfolioDb, state);
    if (input.deferRiskState) input.deferRiskState(apply);
    else apply();
  }
  return report;
}
