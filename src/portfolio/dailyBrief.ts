import {
  chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { portfolioDbPath } from './db.js';
import { isDecisionSummary, type DecisionSummary } from './decisionSummary.js';

/**
 * 每日行动简报缓存（chat 定时任务专用）。
 *
 * 完整 `buildDailyReport` 在生产全市场库上需要数分钟，且研究 bundle 可达数十 MB；
 * 把它直接放进聊天工具的请求路径会触发客户端 DEADLINE_EXCEEDED。每日流水线在收盘后
 * 预生成这份 compact brief，私有 MCP 的 `ashare_portfolio_daily_brief` 只读缓存，
 * 毫秒级返回；缓存未生成时快速返回 not_ready，绝不重算或等待。
 */
export const DAILY_BRIEF_SCHEMA = 'ashare-daily-brief/1.0';

export function dailyBriefDir(dbPath?: string): string {
  const explicit = process.env.ASHARE_DAILY_BRIEF_DIR?.trim();
  if (explicit) return explicit;
  return join(dirname(dbPath ?? portfolioDbPath()), 'daily-briefs');
}

export function dailyBriefPath(date: string, dbPath?: string): string {
  return join(dailyBriefDir(dbPath), `${date}.json`);
}

/** 把完整日报投影成聊天可消费的 compact brief；不复制大数组字段（候选/研究证据）。 */
export function buildDailyBrief(report: any): Record<string, any> {
  const cockpit = report?.v3_cockpit ?? null;
  const legacyUnverified = cockpit?.router?.risk_anchor_status === 'UNVERIFIED'
    && cockpit.router.risk_evidence_version !== 1;
  let briefCockpit = cockpit;
  if (legacyUnverified) {
    // Older in-memory reports may still contain the engine's fallback risk calculations.
    const { drawdown_control_mode, l2_trigger_drawdown_bps, post_breaker_equity_bps,
      deconcentration_preemptive_active, policy_version, circuit_breaker_status, locked_until_trade_date } = cockpit.router;
    const recordedL2 = circuit_breaker_status === 'L2_LOCKED';
    const riskLabel = recordedL2
      ? '高水位口径待核验；保留原有二级熔断锁定，不自动解除'
      : '高水位口径待核验；不据此判定回撤或熔断';
    const market = { ...cockpit.market_regime };
    for (const key of ['target_equity_bps', 'defensive_cash_bps', 'target_equity_pct', 'defensive_cash_pct']) delete market[key];
    briefCockpit = {
      schema: cockpit.schema,
      as_of_trade_date: cockpit.as_of_trade_date,
      policy_release: cockpit.policy_release,
      principal: cockpit.principal,
      market_regime: market,
      fundamental_regime: cockpit.fundamental_regime,
      ...(cockpit.three_pillar_cockpit ? { three_pillar_cockpit: {
        technical_zh: `${market.regime_label_zh}（${market.style_label_zh}；${riskLabel}）`,
        fundamental_zh: cockpit.three_pillar_cockpit.fundamental_zh,
        forward_view_zh: '高水位口径待核验，暂不确认有效偏移。',
      } } : {}),
      router: {
        risk_anchor_status: 'UNVERIFIED',
        circuit_breaker_label_zh: riskLabel,
        drawdown_control_mode,
        l2_trigger_drawdown_bps,
        post_breaker_equity_bps,
        deconcentration_preemptive_active,
        policy_version,
        ...(recordedL2 ? {
          circuit_breaker_status,
          drawdown_control_stage: 'L2_LOCKED',
          locked_until_trade_date,
        } : {}),
      },
      reconciliation_reminder: cockpit.reconciliation_reminder,
      super_etf_candidates: cockpit.super_etf_candidates,
      cross_border_monitor: cockpit.cross_border_monitor,
      actions_summary: [],
    };
  }
  return {
    schema: DAILY_BRIEF_SCHEMA,
    brief_source: 'generated',
    report_schema: report?.schema ?? null,
    report_id: report?.report_id ?? null,
    as_of_trade_date: report?.as_of_trade_date ?? null,
    expected_next_trade_date: report?.expected_next_trade_date ?? null,
    status: legacyUnverified ? 'DATA_INSUFFICIENT' : report?.status ?? null,
    actionable: legacyUnverified ? false : report?.actionable ?? false,
    generated_at: report?.timestamps?.generated_at ?? report?.generated_at ?? null,
    account_id: report?.account_id ?? null,
    account_id_source: report?.account_id_source ?? null,
    account_status: report?.account_status ?? null,
    first_section: legacyUnverified ? {
      heading: report.first_section?.heading,
      count: 0,
      actions: [],
      no_action_reason: '历史高水位口径未核验；保留现有保护，不确认本日回撤或执行就绪。',
      observation_triggers: ['核验历史高水位口径后重算；当前不能确认新熔断、解除旧锁或可执行委托。'],
    } : report?.first_section ?? null,
    execution_plan: legacyUnverified ? { count: 0, actions: [] } : report?.execution_plan ?? null,
    v3_cockpit: briefCockpit,
    market_judgement: report?.market_judgement ?? null,
    holdings: report?.holdings ?? [],
    concentration: report?.concentration ?? null,
    data_quality: report?.data_quality ?? null,
    ...(!legacyUnverified && isDecisionSummary(report?.decision_summary) ? { decision_summary: report.decision_summary } : {}),
    ...(report?.technical_context ? { technical_context: report.technical_context } : {}),
  };
}

/** A comparison requires exact cache identity; no directory scan or market recomputation. */
export function readPriorDecisionSummary(paths: readonly { path: string; tradeDate: string }[], accountId: string): DecisionSummary | null {
  for (const { path, tradeDate } of paths) {
    const cached = readDailyBrief(path);
    const summary: unknown = cached?.decision_summary;
    if (cached?.account_id !== accountId || cached.as_of_trade_date !== tradeDate || !isDecisionSummary(summary)) continue;
    if (summary.identity.account_id === accountId && summary.identity.as_of_trade_date === tradeDate
      && summary.identity.report_id === cached.report_id && summary.identity.generated_at === cached.generated_at) return summary;
  }
  return null;
}

/** 原子写入私有文件：确保 0700 目录、同目录临时文件 + rename，最终权限 0600。 */
export function writeAtomicPrivateFile(path: string, content: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

/** 原子写入：同目录临时文件 + rename，权限 0600；绝不写半截 JSON。 */
export function writeDailyBrief(path: string, brief: Record<string, any>): void {
  writeAtomicPrivateFile(path, `${JSON.stringify(brief, null, 2)}\n`);
}

export function readDailyBrief(path: string): Record<string, any> | null {
  try {
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.schema !== DAILY_BRIEF_SCHEMA) return null;
    return parsed as Record<string, any>;
  } catch {
    return null;
  }
}

export function latestDailyBriefDate(dbPath?: string): string | null {
  try {
    const dir = dailyBriefDir(dbPath);
    if (!existsSync(dir)) return null;
    const dates = readdirSync(dir)
      .filter(name => /^\d{8}\.json$/.test(name))
      .map(name => name.slice(0, 8))
      .sort();
    return dates.at(-1) ?? null;
  } catch {
    return null;
  }
}
