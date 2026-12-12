import { existsSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ashareDbPath, ashareResearchDbPath, getAshareDb } from '../ashare/db.js';
import { isFinalAshareClose } from '../ashare/freeProviderRouter.js';
import { addDays, latestTradeDay } from '../ashare/ingest.js';
import { resolveResearchDate } from '../ashare/researchDate.js';
import { openReadOnlyPortfolioDb } from './accounts.js';
import { portfolioDbPath, portfolioEnabled } from './db.js';
import { buildS5DomHrpReport, renderS5DomHrpMarkdown } from './s5DomHrpEngine.js';
import type { S5DefensiveReservoirMode } from './s5Policy.js';

type ToolResult = { content: { type: 'text'; text: string }[] };

const DISABLED = {
  refused: true,
  reason: 'portfolio_tools_disabled',
  message: '账户工具默认关闭。请设置 ASHARE_PRIVATE_PORTFOLIO_TOKEN 后再启动服务；公网 /mcp 端点永远不暴露账户数据。',
};

function readOnlyMarket(): DatabaseSync | null {
  try {
    if (!existsSync(ashareDbPath())) return null;
    return getAshareDb();
  } catch {
    return null;
  }
}

function readOnlyResearch(): DatabaseSync | null {
  const researchPath = ashareResearchDbPath();
  if (!existsSync(researchPath)) return null;
  try {
    const rReal = realpathSync(researchPath);
    if (existsSync(ashareDbPath()) && rReal === realpathSync(ashareDbPath())) return null;
    if (existsSync(portfolioDbPath()) && rReal === realpathSync(portfolioDbPath())) return null;
    const db = new DatabaseSync(researchPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 15000;');
    return db;
  } catch {
    return null;
  }
}

function parseAsOf(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const cleaned = String(raw).trim().replace(/-/g, '');
  if (!/^\d{8}$/.test(cleaned)) {
    throw new Error('as_of 需要 YYYYMMDD 格式');
  }
  return cleaned;
}

function defaultClosedS5Date(market: DatabaseSync, session: ReturnType<typeof resolveResearchDate>): string | null {
  const candidate = session.latest_closed_trade_date ?? session.as_of_trade_date;
  if (!candidate) return null;
  if (isFinalAshareClose(candidate)) return candidate;
  return latestTradeDay(market, addDays(candidate, -1)) ?? addDays(candidate, -1);
}

export async function runS5ReportTool(args: Record<string, any> = {}): Promise<ToolResult> {
  if (!portfolioEnabled()) {
    return { content: [{ type: 'text', text: JSON.stringify(DISABLED, null, 2) }] };
  }
  const market = readOnlyMarket();
  if (!market) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          schema: 's5-dom-hrp-report/1.0',
          status: 'NOT_READY',
          can_present_as_executable: false,
          reasons: ['ashare_market_cache_unavailable'],
        }, null, 2),
      }],
    };
  }

  const requestedAsOf = parseAsOf(args.as_of);
  const session = resolveResearchDate(market, requestedAsOf);
  const asOf = requestedAsOf ?? defaultClosedS5Date(market, session);
  if (!asOf) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          schema: 's5-dom-hrp-report/1.0',
          status: 'NOT_READY',
          can_present_as_executable: false,
          reasons: [session.reason ?? 'unable_to_resolve_as_of_trade_date'],
        }, null, 2),
      }],
    };
  }

  let defensiveOverride: S5DefensiveReservoirMode | undefined;
  if (args.defensive_mode !== undefined && args.defensive_mode !== null && args.defensive_mode !== '') {
    const mode = String(args.defensive_mode).trim().toUpperCase();
    if (mode !== 'CASH_EQUIVALENT' && mode !== 'TREASURY_ETF') {
      throw new Error('defensive_mode 需要 CASH_EQUIVALENT 或 TREASURY_ETF');
    }
    defensiveOverride = mode;
  }

  const format = args.format ? String(args.format).trim().toLowerCase() : 'json';
  if (format !== 'json' && format !== 'markdown') {
    throw new Error('format 需要 json 或 markdown');
  }

  const portfolioDb = openReadOnlyPortfolioDb();
  const researchDb = readOnlyResearch();
  try {
    const report = buildS5DomHrpReport({
      portfolioDb,
      ashareDb: market,
      researchDb,
      accountId: args.account_id ? String(args.account_id).trim() : undefined,
      asOf,
      defensiveModeOverride: defensiveOverride,
    });
    const text = format === 'markdown'
      ? renderS5DomHrpMarkdown(report)
      : JSON.stringify(report, null, 2);
    return { content: [{ type: 'text', text }] };
  } finally {
    researchDb?.close();
    portfolioDb.close();
  }
}
