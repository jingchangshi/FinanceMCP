import type { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { ashareDbPath, getAshareDb } from '../ashare/db.js';
import { resolveAccountId, resolveAccountSnapshot } from './accounts.js';
import { openPortfolioDb, portfolioDbPath, portfolioEnabled } from './db.js';
import { buildDailyReport } from './dailyReport.js';
import { briefNeedsRiskEvidenceRefresh, describeBriefReadiness } from './briefReadiness.js';
import { applyLiveDecisionEvidence, isDecisionSummary } from './decisionSummary.js';
import { DAILY_BRIEF_SCHEMA, dailyBriefPath, latestDailyBriefDate, readDailyBrief } from './dailyBrief.js';
import { buildBenchmarkComparison } from './benchmarks.js';
import { screenEtfCandidates } from '../ashare/etfUniverse.js';
import { resolveResearchDate } from '../ashare/researchDate.js';
import { buildInvestmentResearchBundle } from './researchBundle.js';
import { loadFeeContext } from './fees.js';
import { appendChatgptResearchRecord, CHATGPT_INTAKE_TOOL } from './chatgptIntake.js';
import { journalFeeEstimator } from './researchJournal.js';
import {
  THESIS_APPEND_TOOL, THESIS_EVAL_TOOL, RESEARCH_EVAL_SCHEMA,
  appendResearchThesis, buildResearchEval, isResearchEvalReadError,
} from './researchEval.js';
import { SNAPSHOT_GET_TOOL, getResearchSnapshot, listResearchSnapshots } from './researchSnapshot.js';
import { COMBINED_APPEND_TOOL, appendCombinedResearch } from './combinedResearch.js';

/**
 * 私有账户端点的"研究/日报"工具实现（V1.0 C2/C6/D1）。
 *
 * 与 `portfolio/tools.ts`、`decisionTool.ts` 一致的边界：
 * - 账户库只读；市场库只读；不写任何数据库，不访问网络。
 * - 唯一的写路径是 ashare_chatgpt_research_record_append（只追加、白名单入参；source 取请求
 *   的 source 字段，缺省 chatgpt、hermes 须显式传入，见 chatgptIntake.ts）；成交录入、证据写入、完整性声明、风险配置、费用只能走本地 CLI。
 * - 市场缓存缺失时返回结构化的 DATA_INSUFFICIENT，不抛异常给客户端。
 */

type ToolResult = { content: { type: 'text'; text: string }[] };
const json = (body: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(body, null, 2) }] });

const DISABLED = {
  refused: true,
  reason: 'portfolio_tools_disabled',
  message: '账户工具默认关闭。请设置 ASHARE_PRIVATE_PORTFOLIO_TOKEN 后再启动服务；公网 /mcp 端点永远不暴露账户数据。',
};

function readDb(): DatabaseSync {
  if (!portfolioEnabled()) throw new Error(DISABLED.message);
  const path = portfolioDbPath();
  if (!existsSync(path)) throw new Error(`账户数据库不存在（${path}），请先运行 finance-ashare portfolio-import`);
  return openPortfolioDb(path, { writable: false });
}

/** 只读市场缓存；缺失时返回 null，由调用方降级。
 *
 * 注意：这是**进程级共享**连接（`getAshareDb()`）。调用方**不得**关闭它——关闭会让
 * 公网 /mcp 的九个市场工具全部报 "database is not open"，直到进程重启。
 */
function readOnlyMarket(): DatabaseSync | null {
  try {
    if (!existsSync(ashareDbPath())) return null;
    return getAshareDb();
  } catch {
    return null;
  }
}

function ymd(raw: unknown, label: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = String(raw).replace(/-/g, '');
  if (!/^\d{8}$/.test(value)) throw new Error(`${label} 需要 YYYYMMDD 格式`);
  return value;
}

function latestTradeDayOf(market: DatabaseSync | null): string | undefined {
  return resolveResearchDate(market).as_of_trade_date ?? undefined;
}

export function runPortfolioResearchTool(name: string, args: Record<string, any>): ToolResult {
  switch (name) {
    case 'ashare_portfolio_daily_brief': {
      // 快路径：只读每日流水线预生成的 compact brief；绝不在此重算全市场。
      const db = readDb();
      const market = readOnlyMarket();
      try {
        const account = resolveAccountId(db, args.account_id);
        const session = resolveResearchDate(market, ymd(args.as_of_trade_date, 'as_of_trade_date'));
        const asOf = session.as_of_trade_date ?? null;
        let reason = session.status === 'READY' ? 'daily_brief_not_ready' : (session.reason ?? 'daily_brief_not_ready');
        if (asOf && session.status === 'READY') {
          const path = dailyBriefPath(asOf);
          const brief = readDailyBrief(path);
          if (brief && brief.as_of_trade_date === asOf) {
            // The file is keyed by date, not by account. Never relabel it or
            // return another account's holdings, even if the caller is authorized.
            if (brief.account_id !== account.account_id) {
              reason = 'daily_brief_account_mismatch';
            } else if (briefNeedsRiskEvidenceRefresh(brief)) {
              reason = 'daily_brief_risk_evidence_refresh_required';
            } else {
              const execution_readiness = describeBriefReadiness({ db, market, accountId: account.account_id, tradeDate: asOf, brief });
              const decision = brief.decision_summary;
              const current = isDecisionSummary(decision) && decision.identity.report_id === brief.report_id
                && decision.identity.account_id === account.account_id && decision.identity.as_of_trade_date === asOf
                && decision.identity.generated_at === brief.generated_at;
              return json({
                ...brief, brief_source: 'cached', cache_path: path, account_id_source: account.source, session,
                execution_readiness,
                decision_summary: current ? applyLiveDecisionEvidence(decision, execution_readiness) : null,
                decision_summary_availability: current ? 'READY' : 'LEGACY_OR_INVALID_CACHE',
              });
            }
          }
        }
        // 缓存未命中时才查询最新日期；report 表在市场库，不在账户库。任何查询失败都必须
        // 退化为 not_ready，不能把聊天请求变成异常。
        let latestCached: string | null = null;
        let latestReport: string | null = null;
        try { latestCached = latestDailyBriefDate(); } catch { /* ignore */ }
        try {
          const latestReportRow = market?.prepare('SELECT MAX(trade_date) AS d FROM report').get() as { d?: string } | undefined;
          latestReport = latestReportRow?.d ? String(latestReportRow.d) : null;
        } catch { /* ignore */ }
        return json({
          schema: DAILY_BRIEF_SCHEMA,
          brief_source: 'not_ready',
          status: 'DATA_INSUFFICIENT',
          actionable: false,
          as_of_trade_date: asOf,
          account_id: account.account_id,
          account_id_source: account.source,
          reason,
          session,
          decision_summary: null,
          decision_summary_availability: 'BRIEF_NOT_READY',
          execution_readiness: describeBriefReadiness({ db, market, accountId: account.account_id, tradeDate: asOf, brief: null }),
          latest_cached_date: latestCached,
          latest_report_date: latestReport,
          message_zh: reason === 'daily_brief_account_mismatch'
            ? '指定日期的简报缓存未通过账户归属核验。'
            : reason === 'daily_brief_risk_evidence_refresh_required'
              ? '指定日期的简报须重新生成以核验高水位口径。'
              : `${asOf ?? '目标日'} 的简报当前不可用。最新缓存：${latestCached ?? '无'}；最新市场报告：${latestReport ?? '无'}。请核对交易日和流水线状态后重试；本工具不会重算。`,
        });
      } finally { db.close(); }
    }
    case 'ashare_investment_research_bundle': {
      const db = readDb();
      try {
        return json(buildInvestmentResearchBundle({
          portfolioDb: db, marketDb: readOnlyMarket(), accountId: args.account_id,
          asOfTradeDate: ymd(args.as_of_trade_date, 'as_of_trade_date'), maxCandidates: args.max_candidates,
        }));
      } finally { db.close(); }
    }
    case 'ashare_portfolio_daily_report': {
      const db = readDb();
      const market = readOnlyMarket();
      try {
        // 账户身份与持仓快照一起解析：缺省 account_id 指向本部署唯一的真实账户，
        // 且不再静默使用演示快照（C1）。
        const account = resolveAccountId(db, args.account_id);
        const resolved = resolveAccountSnapshot(db, account.account_id, args.snapshot_id);
        const snapshot = resolved.snapshot;
        const session = resolveResearchDate(market, ymd(args.as_of_trade_date, 'as_of_trade_date'));
        if (session.status !== 'READY') return json({ schema: 'ashare-daily-action-report/1.0', status: 'DATA_INSUFFICIENT', actionable: false,
          as_of_trade_date: session.as_of_trade_date, session, reason: session.reason });
        const asOf = session.as_of_trade_date!;
        const rawMax = args.max_actions;
        const maxActions = rawMax === undefined || rawMax === null ? undefined : Number(rawMax);
        if (maxActions !== undefined && (!Number.isInteger(maxActions) || maxActions < 0 || maxActions > 3)) {
          throw new Error('max_actions 需要 0–3 的整数');
        }
        const categories = Array.isArray(args.categories)
          ? args.categories.map(String)
          : args.categories ? [String(args.categories)] : undefined;
        const report = buildDailyReport({
          portfolioDb: db,
          marketDb: market,
          accountId: account.account_id,
          accountIdSource: account.source,
          asOfTradeDate: asOf,
          snapshotId: resolved.snapshot_id,
          maxActions,
          categories,
        });
        return json(report);
      } finally {
        // 只关闭账户库；市场缓存是共享连接，关闭会让公网市场工具全部失效。
        db.close();
      }
    }

    case 'ashare_etf_candidates': {
      const market = readOnlyMarket();
      try {
        const session = resolveResearchDate(market, ymd(args.as_of_trade_date, 'as_of_trade_date'));
        const asOf = session.as_of_trade_date;
        if (!asOf || session.status !== 'READY') {
          return json({
            schema: 'ashare-etf-candidate-screen/1.0',
            status: 'DATA_INSUFFICIENT',
            reason: session.reason ?? 'market_cache_or_calendar_unavailable',
            session,
            detail: '本地只读市场缓存或交易日历不可用，无法确定候选筛选的交易日；不伪造 as_of。',
          });
        }
        const categories = Array.isArray(args.categories)
          ? args.categories.map(String)
          : args.categories ? [String(args.categories)] : undefined;
        const limit = args.limit === undefined || args.limit === null ? undefined : Number(args.limit);
        if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
          throw new Error('limit 需要正整数');
        }
        return json(screenEtfCandidates(market, { asOf, categories, limit }));
      } finally {
        // 共享连接不关闭（见 readOnlyMarket 注释）。
      }
    }

    case 'ashare_portfolio_benchmarks': {
      const market = readOnlyMarket();
      const db = readDb();
      try {
        const account = resolveAccountId(db, args.account_id);
        const session = resolveResearchDate(market, ymd(args.end_date, 'end_date'));
        if (session.status !== 'READY') return json({ status: 'UNAVAILABLE', session, reason: session.reason, benchmarks: [] });
        const end = session.as_of_trade_date!;
        return json(buildBenchmarkComparison({
          marketDb: market, start: ymd(args.start_date, 'start_date'), end,
          fee_context: end ? loadFeeContext(db, account.account_id, end) : undefined,
        }));
      } finally { db.close(); }
    }

    case CHATGPT_INTAKE_TOOL: {
      if ((process.env.ASHARE_CHATGPT_INTAKE_DISABLED ?? '').trim() === '1') throw new Error('chatgpt_intake_disabled: ASHARE_CHATGPT_INTAKE_DISABLED=1');
      if (!portfolioEnabled()) throw new Error(DISABLED.message);
      const path = portfolioDbPath();
      if (!existsSync(path)) throw new Error(`账户数据库不存在（${path}）`);
      const limit = Number(process.env.ASHARE_CHATGPT_INTAKE_DAILY_LIMIT);
      // 注意：不是 openReadOnly；只此一处以可写方式打开，且只调用只追加函数。
      const db = openPortfolioDb(path, { writable: true });
      try {
        const account = resolveAccountId(db, (args ?? {}).account_id);
        return json(appendChatgptResearchRecord(db, account.account_id, args ?? {}, Date.now(), Number.isInteger(limit) && limit > 0 ? limit : undefined,
          { market: readOnlyMarket() }));
      } finally { db.close(); }
    }

    case THESIS_APPEND_TOOL: {
      // 结构化研究判断单元追加（goal-1026 §7.2）。与 intake 同一边界：唯一以可写方式打开
      // 的路径，且只调用只追加函数（research_thesis 触发器禁止 UPDATE/DELETE/REPLACE）；
      // 不碰研究日志本身——旧记录永不删除、永不修改、永不重分类。
      if (!portfolioEnabled()) throw new Error(DISABLED.message);
      const path = portfolioDbPath();
      if (!existsSync(path)) throw new Error(`账户数据库不存在（${path}），请先运行 finance-ashare portfolio-import`);
      const db = openPortfolioDb(path, { writable: true });
      try {
        const account = resolveAccountId(db, (args ?? {}).account_id);
        return json(appendResearchThesis(db, account.account_id, args ?? {}, Date.now()));
      } finally { db.close(); }
    }

    case THESIS_EVAL_TOOL: {
      // 三层×六指标研究价值评价（goal-1026 §7.3）。纯只读：研究日志 + 行情缓存 → 分层分指标
      // 结构；无成熟样本输出 PENDING 及原因，无真实记录输出 NO_RECORDS，不补造历史表现。
      const db = readDb();
      try {
        const account = resolveAccountId(db, args.account_id);
        const asOf = ymd(args.as_of_trade_date, 'as_of_trade_date') ?? latestTradeDayOf(readOnlyMarket());
        if (!asOf) {
          return json({ schema: RESEARCH_EVAL_SCHEMA, status: 'DATA_INSUFFICIENT', account_id: account.account_id,
            reason: 'market_cache_or_calendar_unavailable', detail: '本地只读市场缓存或交易日历不可用，无法确定评价截止交易日；不伪造 as_of。' });
        }
        const horizon = args.horizon === undefined || args.horizon === null ? undefined : Number(args.horizon);
        if (horizon !== undefined && (!Number.isInteger(horizon) || horizon < 1 || horizon > 252)) throw new Error('horizon 需要 1–252 的整数');
        const market = readOnlyMarket();
        return json(buildResearchEval({
          portfolioDb: db, marketDb: market, accountId: account.account_id, asOf, horizon,
          feeEstimator: journalFeeEstimator(db, market, account.account_id),
        }));
      } catch (error) {
        // 数据库/磁盘错误必须返回结构化 READ_ERROR（goal-1109 P0-3/A07）：
        // 永不翻译成 NO_RECORDS（那是"没有记录"，不是"读失败"），永不假成功。
        if (isResearchEvalReadError(error)) {
          return json(error.envelope);
        }
        throw error;
      } finally { db.close(); }
    }

    case SNAPSHOT_GET_TOOL: {
      // 持久化 VPS 快照只读获取（goal-1027 P0-1）。纯只读：不建表、不写行、不创建快照。
      const db = readDb();
      try {
        const account = resolveAccountId(db, args.account_id);
        const recordId = args.record_id === undefined || args.record_id === null || args.record_id === '' ? undefined : String(args.record_id);
        const asOf = ymd(args.as_of_trade_date, 'as_of_trade_date');
        if (!recordId && !asOf) {
          // record_id 与 as_of_trade_date 都缺省时列出全部（不隐式挑选快照）。
          return json(listResearchSnapshots(db, { accountId: account.account_id }));
        }
        if (!recordId && asOf) {
          // 只给交易日：优先列清单；调用方再按 record_id 精确读取。同时返回缺省最新命中的完整快照。
          const list = listResearchSnapshots(db, { accountId: account.account_id, asOf });
          if (!list.snapshots.length) return json({ ...list, note: '该交易日没有持久化 VPS 快照；只读查询不会创建快照。' });
          const full = getResearchSnapshot(db, { accountId: account.account_id, asOf });
          return json({ ...list, latest: full });
        }
        return json(getResearchSnapshot(db, { accountId: account.account_id, recordId, asOf }));
      } finally { db.close(); }
    }

    case COMBINED_APPEND_TOOL: {
      // Combined 联合判断生成与冻结（goal-1027 P0-3）。与 intake/thesis 同一边界：唯一以
      // 可写方式打开的路径，且只调用只追加函数（研究日志表触发器禁止 UPDATE/DELETE）。
      if (!portfolioEnabled()) throw new Error(DISABLED.message);
      const path = portfolioDbPath();
      if (!existsSync(path)) throw new Error(`账户数据库不存在（${path}），请先运行 finance-ashare portfolio-import`);
      const db = openPortfolioDb(path, { writable: true });
      try {
        const account = resolveAccountId(db, (args ?? {}).account_id);
        const asOf = ymd((args ?? {}).as_of_trade_date, 'as_of_trade_date');
        if (!asOf) throw new Error('as_of_trade_date 需要 YYYYMMDD');
        return json(appendCombinedResearch(db, {
          accountId: account.account_id, asOf,
          vpsRecordId: args.vps_record_id ? String(args.vps_record_id) : undefined,
          chatgptRecordId: args.chatgpt_record_id ? String(args.chatgpt_record_id) : undefined,
          market: readOnlyMarket(),
        }));
      } finally { db.close(); }
    }

    default:
      throw new Error(`Unknown research tool: ${name}`);
  }
}

/** 供 dispatch.ts 判断一个私有工具是否由本模块实现。 */
export const RESEARCH_PRIVATE_TOOLS = new Set([
  'ashare_portfolio_daily_brief',
  'ashare_investment_research_bundle',
  'ashare_portfolio_daily_report',
  'ashare_etf_candidates',
  'ashare_portfolio_benchmarks',
  CHATGPT_INTAKE_TOOL,
  THESIS_APPEND_TOOL,
  THESIS_EVAL_TOOL,
  SNAPSHOT_GET_TOOL,
  COMBINED_APPEND_TOOL,
]);
