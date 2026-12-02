import { createHash } from 'node:crypto';
import type { PlanProjection } from './planProjection.js';

export const DECISION_SUMMARY_SCHEMA = 'ashare-decision-summary/1.0';
type Datum = string | number | boolean | null;
type Facts = Record<string, Datum>;
type BrokerState = 'NOT_CHECKED' | 'BLOCKED' | 'BROKER_UNVERIFIED' | 'NO_LEGS_MARKED_ACTIONABLE';

interface DecisionLeg {
  side: 'SELL' | 'BUY';
  ts_code: string;
  quantity: number | null;
  price_milli: number | null;
  fees_cents: number | null;
  quote_trade_date: string | null;
  reason: string | null;
}
interface DecisionAction {
  code: string;
  rank: number;
  legs: readonly DecisionLeg[];
  reasons: readonly string[];
  counter_evidence: readonly string[];
  invalidation_conditions: readonly string[];
}
interface Identity {
  account_id: string;
  as_of_trade_date: string;
  report_id: string;
  report_schema: string;
  generated_at: string | null;
  policy_version: string | null;
  policy_hash: string | null;
  decision_revision: string;
}
interface Rationale {
  classification: 'RULE_TRIGGER' | 'MARKET_CONTEXT' | 'UNTRACED';
  rule: string;
  source: string;
  as_of: string;
  action_ids: string[];
  observed: Facts;
  threshold: Facts;
  explanation_zh: string | null;
  counter_evidence: string | null;
  invalidation: string[];
}
const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];
const stamp = (value: string | null) => value === null ? NaN : Date.parse(value);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export interface DecisionSummaryInput {
  identity: Omit<Identity, 'decision_revision'>;
  next_trade_date: string | null;
  quote_updated_at: string | null;
  market_report_id: string | null;
  market_as_of: string | null;
  engine_status: string;
  research_status: string;
  engineRan: boolean;
  planSuppressed: boolean;
  quotesComplete: boolean;
  gateSatisfied: boolean;
  accountStatus: string;
  accountState: string;
  eventsThrough: string | null;
  declarationRecordedAt: string | null;
  riskUnverified: boolean;
  retainedL2Lock?: boolean;
  blockers: readonly { code: string; detail: string }[];
  warnings: readonly { code: string; detail: string }[];
  actions: readonly DecisionAction[];
  opening: ReadonlyMap<string, { quantity: number; market_value_cents: number | null }>;
  align: { aligned: boolean; target_bps: number; slots: readonly { ts_code: string; sleeve: string; target_cents: number; target_bps: number }[] } | null;
  risk: { effective_regime: string; raw_regime: string | null; work_drawdown_bps: number | null; drawdown_cap_bps: number | null;
    lock_trigger_bps: number; stage: string; breadth_ma20_bps?: number | null; breadth_ma60_bps?: number | null; amount_vs_ma20?: number | null } | null;
  gold: { min_trade_cny: number; drift_band_bps: number } | null;
  projection: PlanProjection | null;
  previous?: DecisionSummary | null;
}

export function buildDecisionSummary(input: DecisionSummaryInput): DecisionSummary {
  const { align, risk, identity: supplied, previous } = input;
  const date = supplied.as_of_trade_date;
  const status = input.riskUnverified ? 'DATA_BLOCKED' : input.planSuppressed ? 'PLAN_SUPPRESSED'
    : !input.engineRan || input.engine_status === 'DATA_INSUFFICIENT' || !input.quotesComplete ? 'DATA_BLOCKED'
    : input.actions.length ? 'CANDIDATES'
    : input.engine_status === 'NO_ACTION' && input.gateSatisfied && input.blockers.length === 0 ? 'NO_ACTION'
    : 'DATA_BLOCKED';
  const actions = status === 'CANDIDATES' ? input.actions : [];
  const projection = status === 'CANDIDATES' || status === 'NO_ACTION' ? input.projection : null;
  const groups = new Map<string, { intent_zh: string; action_ids: string[]; legs: Array<{ action_id: string; rank: number; leg_index: number; side: DecisionLeg['side']; ts_code: string; quantity: number | null; price_milli: number | null; quote_trade_date: string | null; fees_cents: number | null }> }>();
  const rationale: Rationale[] = [];
  for (const act of actions) {
    const codes = unique(act.legs.flatMap(l => (l.reason ?? 'UNKNOWN').split('+')));
    const clear = codes.length === 1 && codes[0] === 'P3_REGIME_ALIGN_CLEAR_NON_TARGET';
    const goldLeg = act.legs.find(l => l.reason === 'P3_SUPER_ETF_CHASSIS_GOLD');
    const gold = goldLeg !== undefined;
    const drawdown = codes.includes('P0_DRAWDOWN_GRADUAL_CAP');
    const key = clear ? codes[0] : act.code;
    const intent = clear ? '清出不在当前目标组合内的持仓' : gold ? '补配黄金底盘' : '按引擎计划复核';
    const group = groups.get(key) ?? { intent_zh: intent, action_ids: [], legs: [] };
    group.action_ids.push(act.code);
    act.legs.forEach(({ side, ts_code, quantity, price_milli, quote_trade_date, fees_cents }, leg_index) => group.legs.push({
      action_id: act.code, rank: act.rank, leg_index, side, ts_code, quantity, price_milli, quote_trade_date, fees_cents,
    }));
    groups.set(key, group);
    const code = goldLeg?.ts_code ?? act.legs[0]?.ts_code;
    const opening = code ? input.opening.get(code) : undefined;
    const slot = align?.slots.find(s => s.ts_code === code);
    const recognized = clear || gold || drawdown;
    rationale.push({
      classification: recognized ? 'RULE_TRIGGER' : 'UNTRACED',
      rule: gold ? 'P3_SUPER_ETF_CHASSIS_GOLD' : drawdown ? 'P0_DRAWDOWN_GRADUAL_CAP' : codes.join(' + '), source: 'portfolio.actionEngine', as_of: date, action_ids: [act.code],
      observed: clear || gold ? {
        instrument: code ?? null, sleeve: slot?.sleeve ?? null, effective_regime: risk?.effective_regime ?? null,
        target_alignment_due: align?.aligned ?? null, opening_quantity: opening?.quantity ?? 0,
        opening_market_value_cents: opening ? opening.market_value_cents : 0,
      } : drawdown ? { work_drawdown_bps: risk?.work_drawdown_bps ?? null, drawdown_stage: risk?.stage ?? null } : {},
      threshold: clear || gold ? {
        target_cents: slot?.target_cents ?? null, target_bps: slot?.target_bps ?? null, risk_cap_bps: align?.target_bps ?? null,
        ...(gold ? { min_trade_cny: input.gold?.min_trade_cny ?? null, drift_band_bps: input.gold?.drift_band_bps ?? null } : {}),
      } : drawdown ? { effective_drawdown_cap_bps: risk?.drawdown_cap_bps ?? null } : {},
      explanation_zh: act.reasons[0] ?? null,
      counter_evidence: clear ? '若标的随后反弹，已卖部分不能分享涨幅；剩余风险取决于实际成交，不假定已降到目标。' : act.counter_evidence[0] ?? null,
      invalidation: unique(act.invalidation_conditions),
    });
  }
  if (risk?.raw_regime) rationale.push({
    classification: 'MARKET_CONTEXT', rule: 'MARKET_REGIME', source: 'ashare.marketRegime', as_of: date, action_ids: [],
    observed: { raw_regime: risk.raw_regime, effective_regime: risk.effective_regime, work_drawdown_bps: risk.work_drawdown_bps,
      target_alignment_due: align?.aligned ?? null, breadth_ma20_bps: risk.breadth_ma20_bps ?? null,
      breadth_ma60_bps: risk.breadth_ma60_bps ?? null, amount_vs_ma20: risk.amount_vs_ma20 ?? null },
    threshold: { l2_drawdown_bps: risk.lock_trigger_bps, risk_cap_bps: align?.target_bps ?? null },
    explanation_zh: null, counter_evidence: null, invalidation: status === 'NO_ACTION'
      ? ['持仓、资金或市场档位发生实质变化时，重新运行策略。'] : [],
  });
  const reasons = unique(input.blockers.map(b => b.code));
  const openingPositions = [...input.opening].map(([code, value]) => [code, value.quantity] as const).sort(([a], [b]) => a.localeCompare(b));
  const signals = {
    posture: hash([status, risk?.raw_regime, risk?.effective_regime, risk?.stage, align?.target_bps]),
    plan: hash(actions.map(a => [a.code, a.legs.map(l => [l.side, l.ts_code, l.quantity])])),
    references: hash(actions.map(a => a.legs.map(l => [l.ts_code, l.price_milli, l.fees_cents]))),
    account: hash([input.accountStatus, input.accountState, input.eventsThrough, input.declarationRecordedAt, openingPositions, projection?.opening_cash_cents, reasons]),
    risk_projection: hash(projection?.all_fills ?? null),
  };
  const identity = { ...supplied, decision_revision: hash([supplied.report_id, signals]) };
  const earlier = previous?.identity;
  const comparable = previous?.schema === DECISION_SUMMARY_SCHEMA && earlier?.account_id === supplied.account_id
    && earlier.report_schema === supplied.report_schema && earlier.policy_hash !== null && earlier.policy_hash === supplied.policy_hash
    && earlier.policy_version === supplied.policy_version && earlier.as_of_trade_date <= date
    && (earlier.as_of_trade_date < date || stamp(earlier.generated_at) <= stamp(supplied.generated_at))
    && !!previous.signals;
  const changes = comparable ? (Object.keys(signals) as Array<keyof typeof signals>).filter(key => signals[key] !== previous.signals[key]) : [];
  const kind = !comparable ? 'NOT_COMPARABLE' : earlier.as_of_trade_date === date
    ? changes.length ? 'SAME_SESSION_REVISION' : 'SAME_SESSION_UNCHANGED'
    : changes.some(c => c === 'posture' || c === 'plan' || c === 'account') ? 'SESSION_DECISION_CHANGED' : 'SESSION_DECISION_UNCHANGED';
  const sellCount = actions.flatMap(a => a.legs).filter(l => l.side === 'SELL').length;
  const buyCount = actions.flatMap(a => a.legs).filter(l => l.side === 'BUY').length;
  const conclusion = status === 'CANDIDATES' ? `引擎候选：${sellCount} 卖、${buyCount} 买。${[...new Set([...groups.values()].map(g => g.intent_zh))].join('；')}。`
    : status === 'NO_ACTION' ? '策略已完整运行，本期没有调仓动作。'
    : status === 'PLAN_SUPPRESSED' ? '本次使用零项模式，未生成计划；不能判定为零调仓。'
    : input.riskUnverified ? `高水位口径待核验。${input.retainedL2Lock ? '保留原有二级熔断锁定，不自动解除。' : ''}不能据此判断回撤或给出已核实的调仓结论。`
    : '决策证据不足，无法确认策略动作或零调仓。';
  return {
    schema: DECISION_SUMMARY_SCHEMA, identity, status, conclusion_zh: conclusion,
    knowledge_cutoff: { generated_at: supplied.generated_at, quote_updated_at: input.quote_updated_at,
      market_as_of_trade_date: input.market_as_of, market_report_id: input.market_report_id },
    next_trade_date: input.next_trade_date,
    comparison: { kind, prior: comparable ? earlier : null, changes }, signals,
    groups: [...groups.values()], rationale, projection,
    evidence: {
      engine_status: input.engine_status, research_status: input.research_status, plan_generated: input.engineRan && !input.planSuppressed && !input.riskUnverified,
      account: { status: input.accountStatus, state_basis: input.accountState, reported_events_through: input.eventsThrough,
        declaration_recorded_at: input.declarationRecordedAt, model_gate_satisfied: input.gateSatisfied, broker_verified: false, live: null },
      broker: { state: 'NOT_CHECKED', can_present_as_executable: false, reasons: [] },
      blockers: [...input.blockers], warnings: [...input.warnings],
    },
  };
}

export interface DecisionSummary {
  schema: typeof DECISION_SUMMARY_SCHEMA;
  identity: Identity;
  status: 'CANDIDATES' | 'NO_ACTION' | 'PLAN_SUPPRESSED' | 'DATA_BLOCKED';
  conclusion_zh: string;
  knowledge_cutoff: { generated_at: string | null; quote_updated_at: string | null; market_as_of_trade_date: string | null; market_report_id: string | null };
  next_trade_date: string | null;
  comparison: { kind: 'NOT_COMPARABLE' | 'SAME_SESSION_REVISION' | 'SAME_SESSION_UNCHANGED' | 'SESSION_DECISION_CHANGED' | 'SESSION_DECISION_UNCHANGED'; prior: Identity | null; changes: string[] };
  signals: { posture: string; plan: string; references: string; account: string; risk_projection: string };
  groups: Array<{ intent_zh: string; action_ids: string[]; legs: Array<{ action_id: string; rank: number; leg_index: number; side: DecisionLeg['side']; ts_code: string; quantity: number | null; price_milli: number | null; quote_trade_date: string | null; fees_cents: number | null }> }>;
  rationale: Rationale[];
  projection: PlanProjection | null;
  evidence: {
    engine_status: string; research_status: string; plan_generated: boolean;
    account: { status: string; state_basis: string; reported_events_through: string | null; declaration_recorded_at: string | null; model_gate_satisfied: boolean; broker_verified: false; live: unknown };
    broker: { state: BrokerState; can_present_as_executable: false; reasons: string[] };
    blockers: { code: string; detail: string }[];
    warnings: { code: string; detail: string }[];
  };
}

export function isDecisionSummary(value: unknown): value is DecisionSummary {
  if (!value || typeof value !== 'object') return false;
  const s = value as Partial<DecisionSummary>;
  return s.schema === DECISION_SUMMARY_SCHEMA && typeof s.conclusion_zh === 'string' && !!s.identity && !!s.evidence
    && !!s.signals && !!s.comparison && Array.isArray(s.groups) && Array.isArray(s.rationale);
}

export function applyLiveDecisionEvidence(summary: DecisionSummary, readiness: {
  state: Exclude<BrokerState, 'NOT_CHECKED'>; reasons: readonly string[];
  account_evidence: { event_completeness: { reported_events_through: string | null }; declaration_recorded_at: string | null };
}): DecisionSummary {
  return { ...summary, evidence: { ...summary.evidence,
    account: { ...summary.evidence.account, live: readiness.account_evidence },
    broker: { state: readiness.state, reasons: [...readiness.reasons], can_present_as_executable: false },
  } };
}

const names: Record<string, string> = {
  DEFENSIVE: '防守档', OFFENSIVE: '进攻档', STRUCTURAL: '结构市', RECOVERY: '修复档', ICE_10: '冰点防守档',
  UNMANAGED_LEGACY: '非目标遗留仓', CHASSIS_GOLD: '黄金底盘', NORMAL: '未触发回撤压降',
  L2_LOCKED: '二级熔断锁定', STAGE1_CAP_50: '一级压降', STAGE2_CAP_25: '二级压降',
};
const shown = (v: Datum | undefined) => v == null ? '未知' : typeof v === 'boolean' ? (v ? '是' : '否') : names[String(v)] ?? String(v);
const ruleLabels: Record<string, string> = {
  P3_REGIME_ALIGN_CLEAR_NON_TARGET: '清理非目标持仓', P3_SUPER_ETF_CHASSIS_GOLD: '按黄金底盘目标补配',
  P0_DRAWDOWN_GRADUAL_CAP: '阶段性回撤压降', MARKET_REGIME: '市场档位与回撤参考',
};
const labels: Record<string, string> = {
  instrument: '证券', sleeve: '组合槽位', effective_regime: '策略档位', raw_regime: '市场原始档位', target_alignment_due: '触发目标对齐',
  opening_quantity: '原持有份数', opening_market_value_cents: '原市值（分）', target_cents: '目标市值（分）', target_bps: '槽位目标（bp）',
  risk_cap_bps: '组合风险上限（bp）', min_trade_cny: '最小交易金额（元）', drift_band_bps: '槽位漂移带（bp）',
  work_drawdown_bps: '工作峰回撤（bp）', drawdown_stage: '回撤状态', effective_drawdown_cap_bps: '回撤风控上限（bp）', l2_drawdown_bps: '二级熔断门槛（bp）',
  breadth_ma20_bps: '站上20日均线的股票比例（bp）', breadth_ma60_bps: '站上60日均线的股票比例（bp）', amount_vs_ma20: '成交额相对20日均值（倍）',
  posture: '策略档位或风控', plan: '方向、份数或顺序', references: '参考价或费用', account: '账户证据', risk_projection: '风险投影',
};
const explain = (facts: Facts) => Object.entries(facts).map(([key, value]) => `${labels[key] ?? key} ${shown(value)}`).join('；');
const percent = (bps: number | null | undefined) => bps == null ? '未知' : `${(bps / 100).toFixed(2)}%`;
const currency = (v: number | null | undefined) => v == null ? '未知' : `¥${(v / 100).toFixed(2)}`;

export function renderDecisionSummaryMarkdown(s: DecisionSummary): string {
  const p = s.comparison.prior;
  const changes = s.comparison.changes.map(k => labels[k] ?? k).join('、');
  const comparison = !p ? '无同账户、同签发版本的可比缓存。'
    : `${p.account_id} / ${p.as_of_trade_date} / ${p.policy_version} / 报告 \`${p.report_id}\`（${p.generated_at ?? '生成时间未知'}）：${
      s.comparison.kind === 'SAME_SESSION_REVISION' ? `同日补证或重算（不是市场变化）：${changes}。`
      : s.comparison.kind === 'SAME_SESSION_UNCHANGED' ? '同日重算，决策依据未见变化。'
      : s.comparison.kind === 'SESSION_DECISION_UNCHANGED' ? `策略与账户判断未变${changes ? `；参考变化：${changes}` : ''}。`
      : `跨日比较变化：${changes}。`}`;
  const lines = ['## 决定及变化', '', `**${s.conclusion_zh}**`, '', `- 对照：${comparison}`];
  const legs = s.groups.flatMap(g => g.legs).sort((a, b) => a.rank - b.rank || a.leg_index - b.leg_index);
  if (legs.length) lines.push(`- ${s.groups.map(g => `${g.intent_zh}（${g.legs.length} 腿）`).join('；')}。`);
  lines.push('', '## 规则与证据');
  const reasonRows = s.rationale.filter(r => r.classification !== 'RULE_TRIGGER' || r.rule !== 'P3_REGIME_ALIGN_CLEAR_NON_TARGET');
  const clears = s.rationale.filter(r => r.classification === 'RULE_TRIGGER' && r.rule === 'P3_REGIME_ALIGN_CLEAR_NON_TARGET');
  if (clears.length) lines.push(`- 实际规则：清理非目标持仓（${clears[0].as_of}）。${clears.map(r => `${shown(r.observed.instrument)}（${shown(r.observed.opening_quantity)} 份）`).join('、')}；观察到目标对齐${clears[0].observed.target_alignment_due === true ? '已触发' : '待核验'}，该组目标为零。逐笔动作编号及适用门槛见明细。`);
  const showMarket = s.status !== 'NO_ACTION' || !p || s.comparison.changes.some(k => k === 'posture' || k === 'plan');
  if (!showMarket) lines.push('- 对照期内未观察到足以改变引擎计划的变化。');
  for (const r of reasonRows) {
    if (r.classification === 'MARKET_CONTEXT' && !showMarket) continue;
    const title = ruleLabels[r.rule] ?? (r.classification === 'UNTRACED' ? '引擎交易腿' : '基于已记录的引擎规则');
    lines.push(`- ${r.classification === 'MARKET_CONTEXT' ? '行情背景（不是委托触发）' : r.classification === 'UNTRACED' ? '因果证据未完整记录' : '实际规则'}：${title}（${r.as_of}）${r.action_ids.length ? ` → ${r.action_ids.map(id => `\`${id}\``).join('、')}` : ''}。${Object.keys(r.observed).length ? ` 观测：${explain(r.observed)}。` : ''}${Object.keys(r.threshold).length ? ` 目标或门槛：${explain(r.threshold)}。` : ''}`);
  }
  if (s.projection && legs.length) {
    const all = s.projection.all_fills;
    const none = s.projection.no_sells;
    const partial = s.projection.selected_partial_sells;
    lines.push(`- 假设全腿按参考价成交：股票及股票 ETF ${currency(all.risk_stock_etf_cents)}，黄金 ${currency(all.risk_gold_cents)}，策略风险合计 ${currency(all.risk_total_cents)}（期初净值 ${currency(all.opening_nav_cents)} 的 ${percent(all.risk_total_bps)}；扣估算费用后的分母口径 ${percent(all.after_fees.risk_total_bps)}）。`);
    lines.push(`- 卖腿均未成交、买腿仍按参考价成交：风险占比 ${percent(none.risk_total_bps)}，模型期末现金 ${currency(none.ending_cash_cents)}${none.equity_cap_excess_cents ? `，超过风险上限 ${currency(none.equity_cap_excess_cents)}` : ''}。仅为情景，不是替代委托。`);
    if (none.reference_mark_mismatch_codes.length || all.reference_mark_mismatch_codes.length) {
      lines.push(`- ${unique([...all.reference_mark_mismatch_codes, ...none.reference_mark_mismatch_codes]).join('、')} 的买入参考价与收盘估值不一致；成交资金使用腿报价，已有持仓标的统一按收盘价计量。`);
    }
    if (partial) lines.push(`- 指定卖出部分成交：风险占比 ${percent(partial.risk_total_bps)}，模型期末现金 ${currency(partial.ending_cash_cents)}。仅用于核对依赖。`);
    const deps = s.projection.buy_batch_dependencies;
    if (deps.requires_sell_proceeds || deps.requires_risk_reduction) lines.push(`- 买入批次依赖${deps.requires_sell_proceeds ? '回笼资金' : ''}${deps.requires_sell_proceeds && deps.requires_risk_reduction ? '和' : ''}${deps.requires_risk_reduction ? '卖出释放风险额度' : ''}；未达条件不要照搬全腿计划。`);
    for (const d of s.projection.buy_dependencies) {
      lines.push(`- ${d.ts_code} 单腿复核：${[d.requires_sell_proceeds && '需要卖出资金', d.requires_risk_reduction && '需要卖出释放风险额度'].filter(Boolean).join('、')}。`);
    }
  }
  const counters = unique(s.rationale.flatMap(r => [r.counter_evidence, ...r.invalidation].filter((v): v is string => !!v)));
  lines.push('', '## 最强反证及改判条件', ...(counters.length ? counters.map(c => `- ${c}`) : ['- 没有记录可追溯的反证；以新的行情、账户变动和引擎重算为准。']));
  lines.push('', '## 需要核验的事项');
  if (s.evidence.blockers.length) lines.push(...s.evidence.blockers.map(b => `- ${b.detail}`));
  if (s.evidence.warnings.length && s.status !== 'NO_ACTION') lines.push(...s.evidence.warnings.map(b => `- ${b.detail}`));
  if (s.projection?.all_fills.status === 'DEGRADED' || s.projection?.all_fills.status === 'NOT_READY') lines.push('- 全腿投影不完整，未核实的敞口不能按零处理。');
  if (legs.length) lines.push('- 核对券商实际可卖数量、可用资金与到账，及实时价格护栏。账本模型余额和预计回款不构成委托授权。');
  else if (s.status === 'NO_ACTION') lines.push('- 本期没有委托需要核对。');
  else lines.push('- 证据补齐后重算；不要将缺计划当成零调仓。');
  return lines.join('\n');
}
