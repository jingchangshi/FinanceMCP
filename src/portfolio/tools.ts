import type { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { resolveResearchDate } from '../ashare/researchDate.js';
import { accountSummary, DEMO_SNAPSHOT_ID, reconcile } from './account.js';
import { readAccountCompleteness, settlementCalendarFromDb } from './ledger.js';
import { isRiskEquityHolding } from './actionEngine.js';
import { openPortfolioDb, portfolioDbPath, portfolioEnabled } from './db.js';
import { buildScenarioQuotes, openMarketCache, type ScenarioMode } from './quotes.js';
import type { EtfQuoteInput, ScenarioAction, ScenarioEvidence } from './scenario.js';
import { buildScenario } from './scenario.js';
import { resolveAccountId, resolveAccountSnapshot, resolveAccountState } from './accounts.js';
import { loadFeeContext } from './fees.js';
import { evaluateAccountStatus } from './decision.js';
import { trustedEvidencePolicy, verifyTrustedRotation } from './trustedEvidence.js';

/**
 * MCP 账户工具实现。与市场工具隔离：账户数据只从 `portfolio.sqlite`（只读）读取；
 * 换仓情景**只读**打开本地市场缓存（`ashare.sqlite`）以取得可信标的身份与行情，
 * 绝不写入任何数据库，也不调用外部数据源。
 *
 * 默认关闭（ASHARE_PORTFOLIO_ENABLED=1 才可用）。即使工具不可见，直接调用也会
 * 得到明确拒绝而不是账户数据。
 */

type ToolResult = { content: { type: 'text'; text: string }[] };
const json = (body: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(body, null, 2) }] });

const DISABLED = {
  refused: true,
  reason: 'portfolio_tools_disabled',
  message: '账户工具默认关闭。请在受信任的私有部署中设置 ASHARE_PORTFOLIO_ENABLED=1 后再启动服务；公网 ashare_daily profile 不应暴露账户数据。',
};

function readDb(): DatabaseSync {
  if (!portfolioEnabled()) throw new Error(DISABLED.message);
  const path = portfolioDbPath();
  if (!existsSync(path)) throw new Error(`账户数据库不存在（${path}），请先运行 finance-ashare portfolio-import`);
  return openPortfolioDb(path, { writable: false });
}

function summaryTool(args: Record<string, any>): ToolResult {
  const db = readDb();
  const market = openMarketCache();
  try {
    const account = resolveAccountId(db, args.account_id);
    const resolved = resolveAccountSnapshot(db, account.account_id, args.snapshot_id);
    const baseline = resolved.snapshot;
    const isDemo = baseline.snapshot_id === DEMO_SNAPSHOT_ID;
    const accountFields = {
      account_id: account.account_id,
      account_id_source: account.source,
      baseline_snapshot_id: baseline.snapshot_id,
      baseline_as_of_trade_date: baseline.as_of.replace(/-/g, ''),
      baseline_is_current: baseline.is_current,
    };
    const session = resolveResearchDate(market, args.as_of_trade_date);
    const snapshotOnly = isDemo || (session.requested_trade_date === null && resolved.source === 'explicit');
    const date = snapshotOnly ? accountFields.baseline_as_of_trade_date : session.as_of_trade_date;
    const unavailable = !snapshotOnly && (session.status !== 'READY' || !date || date < accountFields.baseline_as_of_trade_date);
    const reason = unavailable
      ? (session.status === 'READY' ? 'requested_date_precedes_account_snapshot' : session.reason)
      : null;
    // A missing calendar may still return the baseline for reference, but never
    // claim it is the requested session or silently replay an unclosed session.
    if (unavailable && session.requested_trade_date !== null) {
      return json({ ...accountFields, status: 'DATA_INSUFFICIENT', reason, session, as_of_trade_date: null, summary: null, reconciliation: null });
    }
    const state = !snapshotOnly && !unavailable && date
      ? resolveAccountState(db, account.account_id, date, args.snapshot_id, { calendar: market ? settlementCalendarFromDb(market) : undefined })
      : null;
    const replayed = state?.reconstruction != null;
    const snapshotDateMismatch = !snapshotOnly && !unavailable && !replayed && date !== accountFields.baseline_as_of_trade_date;
    const snapshot = replayed && date ? {
      ...state.snapshot,
      as_of: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`,
      // is_current is a flag on a stored snapshot, not on a replayed view.
      is_current: false,
    } : baseline;
    const check = reconcile(snapshot);
    const summary = accountSummary(snapshot);
    const servedDate = unavailable || snapshotDateMismatch ? null : (replayed ? date : accountFields.baseline_as_of_trade_date);
    const declaration = isDemo ? null : readAccountCompleteness(db, account.account_id);
    const coverage = !servedDate ? 'REPLAY_UNAVAILABLE'
      : !declaration ? 'NOT_DECLARED'
      : declaration.as_of > servedDate ? 'DECLARATION_AFTER_REPLAY_DATE'
      : declaration.unreported_trade_risk ? 'UNREPORTED_TRADE_RISK'
      : !declaration.reported_events_through || declaration.reported_events_through < servedDate ? 'NOT_CONFIRMED_THROUGH_REPLAY_DATE'
      : 'CONFIRMED_THROUGH_REPLAY_DATE';
    const strategyRiskValue = summary.positions.reduce((value, position) => (
      value + (isRiskEquityHolding(position.ts_code) ? position.market_value_cents : 0)
    ), 0);
    return json({
      ...accountFields,
      status: unavailable || snapshotDateMismatch ? 'DATA_INSUFFICIENT' : 'OK',
      reason: snapshotDateMismatch ? 'account_reconstruction_unavailable' : reason,
      as_of_trade_date: servedDate,
      account_state_basis: replayed ? 'ledger_reconstruction' : 'stored_snapshot',
      cash_basis: replayed ? 'ledger_balance' : 'stored_snapshot',
      wealth_basis: 'stored_snapshot',
      reconstruction: state?.reconstruction ?? null,
      event_completeness: {
        coverage,
        declaration_as_of_trade_date: declaration?.as_of ?? null,
        reported_events_through: declaration?.reported_events_through ?? null,
        declared_unreported_trade_risk: declaration?.unreported_trade_risk ?? null,
        broker_verified: false,
      },
      strategy_risk_exposure: {
        basis: 'reference_values_v3_risk_bucket',
        market_value_cents: strategyRiskValue,
        weight_of_total_assets: summary.totals.total_assets_cents > 0
          ? strategyRiskValue / summary.totals.total_assets_cents : null,
        unclassified_theme_codes: summary.positions.filter(p => p.theme === 'unknown').map(p => p.ts_code),
      },
      valuation_basis: replayed ? 'baseline_reference_prices_or_cost' : 'snapshot_reference_prices',
      session: snapshotOnly ? null : session,
      summary,
      reconciliation: args.include_checks === false ? { ok: check.ok, reasons: check.reasons } : check,
      db: portfolioDbPath(),
    });
  } finally {
    market?.close();
    db.close();
  }
}

function scenarioTool(args: Record<string, any>): ToolResult {
  const db = readDb();
  const market = openMarketCache();
  try {
    const actionRaw = String(args.action ?? 'hold');
    if (actionRaw !== 'hold' && actionRaw !== 'sell-buy') throw new Error('action 需要 hold 或 sell-buy');
    const accountId = resolveAccountId(db, args.account_id).account_id;
    const original = resolveAccountSnapshot(db, accountId, args.snapshot_id).snapshot;
    const tradeDate = ymdOr(args.as_of_trade_date, original.as_of.replace(/-/g, ''));
    const snapshot = resolveAccountState(db, accountId, tradeDate, args.snapshot_id).snapshot;
    const summary = accountSummary(snapshot);
    const accountGate = evaluateAccountStatus(db, original, accountId, tradeDate);

    // 默认只信任服务端只读缓存；只有调用方显式声明 mode:'research' 才接受自填价格。
    const mode: ScenarioMode = String(args.mode ?? 'server').toLowerCase() === 'research' ? 'research' : 'server';

    let action: ScenarioAction;
    if (actionRaw === 'hold') {
      action = { type: 'HOLD' };
    } else {
      if (!args.sell_code || !args.buy_code) throw new Error('sell-buy 需要 sell_code 与 buy_code');
      action = {
        type: 'SELL_AND_BUY',
        sell_code: String(args.sell_code),
        sell_shares: Number(args.sell_shares),
        buy_code: String(args.buy_code),
        // 声明只用于核对，身份以服务端解析为准（见 scenario.ts identityOfBuy）。
        // 未提供时不产生声明，避免用默认值去覆盖服务端判定。
        buy_instrument: {
          kind: (args.buy_kind ? String(args.buy_kind).toUpperCase() : undefined) as 'ETF' | 'STOCK',
          board: args.buy_board ? String(args.buy_board) : undefined,
        },
      };
    }

    // 研究/演示模式才读取调用方价格；这些报价被标记为 caller_supplied，结果最多 ILLUSTRATIVE。
    const callerQuotes = new Map<string, EtfQuoteInput>();
    if (mode === 'research') {
      const quoteDate = ymdOr(args.quote_date, tradeDate);
      if (args.sell_code && Number.isFinite(Number(args.sell_price))) {
        callerQuotes.set(String(args.sell_code), { trade_date: quoteDate, close: Number(args.sell_price), quality: 'READY' });
      }
      if (args.buy_code && Number.isFinite(Number(args.buy_price))) {
        callerQuotes.set(String(args.buy_code), { trade_date: quoteDate, close: Number(args.buy_price), quality: 'READY' });
      }
    }

    const bundle = buildScenarioQuotes({
      marketDb: market, asOf: tradeDate,
      sellCode: action.type === 'SELL_AND_BUY' ? action.sell_code : undefined,
      buyCode: action.type === 'SELL_AND_BUY' ? action.buy_code : undefined,
      mode, callerQuotes,
    });

    const evidence: ScenarioEvidence | null = args.advantage === undefined && args.advantage_basis === undefined
      && args.evidence_source === undefined && args.evidence_id === undefined
      ? null
      : {
          advantage: args.advantage === undefined ? true : args.advantage === true,
          basis: String(args.advantage_basis ?? ''),
          source: args.evidence_source === 'RESEARCH_VERIFIED' ? 'RESEARCH_VERIFIED' : 'UNVERIFIED',
          evidence_id: args.evidence_id === undefined ? undefined : String(args.evidence_id),
          as_of: args.evidence_as_of === undefined ? undefined : ymdOr(args.evidence_as_of, tradeDate),
        };

    const verification = evidence && action.type === 'SELL_AND_BUY' ? verifyTrustedRotation(db, {
      evidence_id: evidence.evidence_id, claim: evidence.basis, buyCode: action.buy_code, sellCode: action.sell_code, asOf: tradeDate,
    }, trustedEvidencePolicy()) : null;
    const checkedEvidence = evidence ? { ...evidence,
      source: verification?.verified && evidence.source === 'RESEARCH_VERIFIED' ? 'RESEARCH_VERIFIED' as const : 'UNVERIFIED' as const,
    } : null;
    // 账户门控与 decision.ts 同源：原始未上报交易风险不能由本层自行解释成固定前置条件。
    // 只在有效处置阻塞执行时加入前置原因；声明缺失/滞后被降级时保留原始披露。
    const declaration = accountGate.declaration;
    const accountBlockDetails: string[] = [];
    if (!accountGate.ok) {
      const codes = accountGate.reasons.map(reason => reason.code).join(', ');
      accountBlockDetails.push(`Account ledger verification or state basis is insufficient${codes ? ` (${codes})` : ''}`);
    }
    if (declaration.blocks_execution && declaration.reason) {
      accountBlockDetails.push(`Completeness disposition blocks execution (${declaration.risk_basis ?? 'unknown'}): ${declaration.reason.detail}`);
    }
    const accountPreconditions = accountBlockDetails.length > 0
      ? [{ code: 'account_not_current' as const, detail: accountBlockDetails.join('; ') }]
      : [];
    const result = buildScenario({
      snapshot: summary,
      as_of_trade_date: tradeDate,
      quotes: bundle.quotes,
      action,
      evidence: checkedEvidence,
      resolved: bundle.resolved,
      preconditions: [...bundle.preconditions, ...accountPreconditions],
      fee_context: loadFeeContext(db, accountId, tradeDate),
      share_data_available: false,
    });

    return json({
      ...result,
      evidence_verification: verification ? { verified: verification.verified, reason: verification.reason } : null,
      quote_mode: bundle.mode,
      server_quote_source: 'market_cache',
      server_quotes: bundle.server_quotes.map(q => ({
        ts_code: q.ts_code, found: q.found, trade_date: q.trade_date, quality: q.quality,
        reasons: q.reasons, expected_trade_date: q.expected_trade_date, list_status: q.list_status,
        suspended: q.suspended, adj_factor: q.adj_factor, suspension_known: q.suspension_known,
      })),
      account: { snapshot_id: snapshot.snapshot_id, is_current: snapshot.is_current, as_of: snapshot.as_of },
      warnings: [...new Set([...(result.warnings ?? []), ...bundle.warnings, ...declaration.warnings.map(w => w.code)])],
      execution_price_is_reference: true,
      execution_price_note: '行情收盘价只是参考价，不是下一交易日的保证成交价；实际成交价由市场决定。',
      caller_prices_ignored: mode === 'server'
        && (args.sell_price !== undefined || args.buy_price !== undefined),
    });
  } finally {
    market?.close();
    db.close();
  }
}

function ymdOr(raw: unknown, fallback: string): string {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = String(raw).replace(/-/g, '');
  if (!/^\d{8}$/.test(value)) throw new Error('日期需要 YYYYMMDD 格式');
  return value;
}

export async function runPortfolioTool(name: string, args: Record<string, any>): Promise<ToolResult> {
  if (!portfolioEnabled()) return json(DISABLED);
  switch (name) {
    case 'ashare_portfolio_summary': return summaryTool(args ?? {});
    case 'ashare_portfolio_scenario': return scenarioTool(args ?? {});
    default: throw new Error(`Unknown tool: ${name}`);
  }
}
