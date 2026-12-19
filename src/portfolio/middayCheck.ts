import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  S5_DOM_HRP_CONTENT_HASH,
  S5_DOM_HRP_IMPLEMENTATION_SHA256,
} from '../contracts/s5DomHrpRelease.js';
import {
  S5_EXECUTION_OVERLAY_SHA256,
  S5_EXECUTION_SUBSTITUTES,
} from '../contracts/s5ExecutionOverlay.js';
import { ashareDbPath, ashareResearchDbPath, getAshareDb } from '../ashare/db.js';
import { S5_DOM_HRP_RISK_CODES } from '../ashare/etfDeclarations.js';
import { previousTradeDay } from '../ashare/ingest.js';
import { rightSideInflectionWatchHintZh } from '../ashare/marketRegime.js';
import { fetchHithinkFundSnapshot, hithinkEnabled, isHithinkFundCode } from '../ashare/providers/hithinkClient.js';
import { fetchTencentQuotes, type TencentQuoteRow } from '../ashare/providers/tencentClient.js';
import { isExchangeFundCode, parseTsCode, roundTo } from '../ashare/providers/types.js';
import { accountSummary, valueCents } from './account.js';
import { resolveAccountId, resolveAccountSnapshot, resolveAccountState } from './accounts.js';
import { evaluateAccountStatus, type AccountStatusEvaluation } from './decision.js';
import { replayAccount, settlementCalendarFromDb } from './ledger.js';
import {
  briefNeedsRiskEvidenceRefresh,
  COMPLETENESS_DECLARATION_ADVISORY_REASONS,
  describeBriefReadiness,
} from './briefReadiness.js';
import { dailyBriefDir, readDailyBrief } from './dailyBrief.js';
import { openPortfolioDb, portfolioDbPath, portfolioEnabled, portfolioTableExists } from './db.js';
import {
  buyExecutionGuard,
  DEFAULT_BUY_EXECUTION_GUARD,
  DEFAULT_SUSPEND_SELL_ON_RECLAIM,
  evaluateBuyExecutionGuard,
  evaluateCoherentAnchorThrust,
  evaluateSuspendSellGuard,
  executionGuardForLeg,
  type AnchorIntradaySample,
} from './executionGuard.js';
import {
  gradualDrawdownBuffers,
  hwmDrawdown,
  investableNavCents,
  lifelineNavCents as computeLifelineNavCents,
  resolveGradualDrawdownStage,
} from './riskValuation.js';
import {
  buildS5DomHrpReport,
  computeS5AccountStateHash,
  computeS5TransitionStateHash,
  resolveS5GlideAnchorDate,
  type S5DomHrpReport,
} from './s5DomHrpEngine.js';
import { loadS5DomHrpPolicy, type S5DomHrpPolicy } from './s5Policy.js';
import { evaluateActiveS5Transition } from './s5TransitionGlide.js';
import { readRiskAnchor, resolveIntradayHwm } from './strategyRouter.js';
import { buildInstrumentTechnicalContext } from './technicalContext.js';
import { loadApprovedV3Policy, resolveV3RiskBasisPolicy, type ApprovedV3Policy } from './v3Policy.js';

export const MIDDAY_CHECK_SCHEMA = 'ashare-intraday-midday-check/1.0';
export const S5_MIDDAY_CHECK_SCHEMA = 'ashare-s5-intraday-midday-check/1.0';
export const S5_MIDDAY_STRATEGY_ID = 'S5_DOM_HRP_CAP35_CASH';
export const MIDDAY_CHECK_TOOL = 'ashare_intraday_midday_check';

const S5_SUBSTITUTE_TO_CANONICAL: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(S5_EXECUTION_SUBSTITUTES).map(([canonical, sub]) => [sub, canonical]),
);

export type MiddayCheckStrategy = 'auto' | 's5' | 'v3';

export type SessionPhase =
  | 'CLOSED_HOLIDAY'
  | 'PRE_OPEN'
  | 'OPEN_AUCTION'
  | 'MORNING_TRADING'
  | 'MIDDAY_BREAK'
  | 'AFTERNOON_TRADING'
  | 'CLOSING_AUCTION'
  | 'POST_CLOSE';

export interface MiddayCheckOptions {
  portfolioDb: DatabaseSync;
  marketDb: DatabaseSync | null;
  researchDb?: DatabaseSync | null;
  accountId?: string;
  extraCodes?: string[];
  briefDir?: string;
  nowMs?: number;
  fetchQuotes?: (codes: readonly string[]) => Promise<Map<string, TencentQuoteRow>>;
  /** 调用方已加载的策略（与日报共用同一次加载）；缺省按实际账户/交易日自行加载。 */
  policy?: ApprovedV3Policy;
  /** 策略路由：auto（默认，按 ASHARE_PRIMARY_STRATEGY 路由）、s5 或 v3。 */
  strategy?: MiddayCheckStrategy;
}

interface EodRefMetrics {
  last_date: string | null;
  last_close_cny: number | null;
  ma5_cny: number | null;
  ma20_cny: number | null;
  ma60_cny: number | null;
  avg_amount_20d_qian: number | null;
}

interface FundNavInfo {
  unit_nav: number;
  nav_date: string;
  lag_trade_days: number | null;
}

const VALID_TS_CODE = /^\d{6}\.(SH|SZ|BJ)$/;

const ANCHOR_DEFS = [
  { ts_code: '000300.SH', name: '沪深300', role: 'VALUE_ANCHOR' },
  { ts_code: '000905.SH', name: '中证500', role: 'GROWTH_ANCHOR' },
  { ts_code: '399006.SZ', name: '创业板指', role: 'GROWTH_ANCHOR' },
] as const;

function shanghaiClock(nowMs: number) {
  const iso = new Date(nowMs + 8 * 3600_000).toISOString();
  const dateYmd = iso.slice(0, 10).replace(/-/g, '');
  const timeHms = iso.slice(11, 19);
  const hhmm = Number(timeHms.slice(0, 2)) * 100 + Number(timeHms.slice(3, 5));
  const minuteOfDay = Number(timeHms.slice(0, 2)) * 60 + Number(timeHms.slice(3, 5));
  return {
    date_ymd: dateYmd,
    time_hms: timeHms,
    hhmm,
    minute_of_day: minuteOfDay,
    iso_shanghai: `${iso.slice(0, 19)}+08:00`,
  };
}

function classifySessionPhase(hhmm: number): SessionPhase {
  if (hhmm < 915) return 'PRE_OPEN';
  if (hhmm < 930) return 'OPEN_AUCTION';
  if (hhmm <= 1130) return 'MORNING_TRADING';
  if (hhmm < 1300) return 'MIDDAY_BREAK';
  if (hhmm < 1457) return 'AFTERNOON_TRADING';
  if (hhmm <= 1500) return 'CLOSING_AUCTION';
  return 'POST_CLOSE';
}

/**
 * 估算当前时点在全天 240 分钟连续竞价中的累计成交进度比例，
 * 避免上午开盘/午休时把半天成交额误判成“全天缩量”。
 */
function expectedIntradayVolumeFraction(phase: SessionPhase, minuteOfDay: number): number | null {
  if (phase === 'PRE_OPEN' || phase === 'OPEN_AUCTION' || phase === 'CLOSED_HOLIDAY') return null;
  if (phase === 'MIDDAY_BREAK') return 0.55; // 上午通常略偏集中（经验权重约 55%）
  if (phase === 'POST_CLOSE' || phase === 'CLOSING_AUCTION') return 1;
  if (phase === 'MORNING_TRADING') {
    const elapsed = Math.max(5, Math.min(120, minuteOfDay - 570));
    return Math.max(0.05, (elapsed / 240) * 1.1);
  }
  const elapsedPm = Math.max(1, Math.min(120, minuteOfDay - 780));
  return Math.min(1, 0.55 + (elapsedPm / 240) * 0.9);
}

function marketTableExists(db: DatabaseSync | null, name: string): boolean {
  if (!db) return false;
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function readTradeDayStatus(marketDb: DatabaseSync | null, dateYmd: string): { isOpen: boolean | null; nextTradeDay: string | null } {
  if (!marketTableExists(marketDb, 'trade_cal')) return { isOpen: null, nextTradeDay: null };
  const row = marketDb!.prepare('SELECT is_open FROM trade_cal WHERE cal_date = ?').get(dateYmd) as { is_open?: number } | undefined;
  if (!row || row.is_open === undefined || row.is_open === null) return { isOpen: null, nextTradeDay: null };
  const isOpen = Number(row.is_open) === 1;
  const next = isOpen
    ? null
    : ((marketDb!.prepare('SELECT MIN(cal_date) AS d FROM trade_cal WHERE cal_date > ? AND is_open = 1').get(dateYmd) as { d?: string } | undefined)?.d ?? null);
  return { isOpen, nextTradeDay: next };
}

function avgLast(nums: number[], count: number): number | null {
  if (nums.length < count) return null;
  const slice = nums.slice(0, count);
  return roundTo(slice.reduce((a, b) => a + b, 0) / slice.length, 4);
}

function isEtfOrFundCode(tsCode: string): boolean {
  const { code, suffix } = parseTsCode(tsCode);
  return isExchangeFundCode(code, suffix);
}

function readEodRefMetrics(marketDb: DatabaseSync | null, tsCode: string, beforeDate: string, isIndex = false): EodRefMetrics {
  const empty: EodRefMetrics = { last_date: null, last_close_cny: null, ma5_cny: null, ma20_cny: null, ma60_cny: null, avg_amount_20d_qian: null };
  if (!marketDb) return empty;
  const table = isIndex ? 'index_daily' : (isEtfOrFundCode(tsCode) ? 'fund_daily' : 'daily');
  if (!marketTableExists(marketDb, table)) return empty;
  try {
    const rows = marketDb.prepare(
      `SELECT trade_date, close, amount FROM ${table} WHERE ts_code = ? AND trade_date < ? AND close > 0 ORDER BY trade_date DESC LIMIT 60`,
    ).all(tsCode, beforeDate) as Array<{ trade_date: string; close: number; amount: number | null }>;
    if (!rows.length) return empty;
    const closes = rows.map(r => Number(r.close));
    const amt20 = rows.slice(0, 20).map(r => r.amount).filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
    return {
      last_date: rows[0].trade_date,
      last_close_cny: roundTo(closes[0], 4),
      ma5_cny: avgLast(closes, 5),
      ma20_cny: avgLast(closes, 20),
      ma60_cny: avgLast(closes, 60),
      avg_amount_20d_qian: amt20.length >= 5 ? roundTo(amt20.reduce((a, b) => a + b, 0) / amt20.length, 2) : null,
    };
  } catch {
    return empty;
  }
}

function readLatestFundNav(marketDb: DatabaseSync | null, tsCode: string, asOfDate: string): FundNavInfo | null {
  if (!marketTableExists(marketDb, 'fund_nav')) return null;
  try {
    const row = marketDb!.prepare(
      'SELECT nav_date, unit_nav FROM fund_nav WHERE ts_code = ? AND nav_date <= ? AND unit_nav > 0 ORDER BY nav_date DESC LIMIT 1',
    ).get(tsCode, asOfDate) as { nav_date?: string; unit_nav?: number } | undefined;
    if (!row?.nav_date || !Number.isFinite(row.unit_nav)) return null;
    let lagDays: number | null = null;
    if (marketTableExists(marketDb, 'trade_cal')) {
      const lagRow = marketDb!.prepare(
        'SELECT COUNT(*) AS n FROM trade_cal WHERE cal_date > ? AND cal_date <= ? AND is_open = 1',
      ).get(row.nav_date, asOfDate) as { n?: number } | undefined;
      lagDays = Number(lagRow?.n ?? 0);
    }
    return { unit_nav: Number(row.unit_nav), nav_date: row.nav_date, lag_trade_days: lagDays };
  } catch {
    return null;
  }
}

function readPriorSessionBrief(previousOpenDate: string | null, tradeDate: string, accountId: string, dirOverride?: string) {
  if (previousOpenDate === null || !/^\d{8}$/.test(previousOpenDate) || previousOpenDate >= tradeDate) return null;
  const brief = readDailyBrief(join(dirOverride ?? dailyBriefDir(), `${previousOpenDate}.json`));
  if (brief?.as_of_trade_date !== previousOpenDate || brief.expected_next_trade_date !== tradeDate || brief.account_id !== accountId) return null;
  return briefNeedsRiskEvidenceRefresh(brief) ? null : brief;
}

type LiveQuote = TencentQuoteRow & { close: number };

function validLiveQuote(quote: TencentQuoteRow | undefined, code: string, tradeDate: string): quote is LiveQuote {
  return quote?.ts_code === code && quote.trade_date === tradeDate
    && quote.close !== null && Number.isFinite(quote.close) && quote.close > 0;
}

/**
 * 盘中实时行情默认拉取器：始终优先腾讯行情；仅当 `HITHINK_FINANCE_API_KEY` 已配置、
 * 且腾讯缺失/无效（或抛错）时，对符合 `^(51|56|58|15|16)\d{4}\.(SH|SZ)$` 的 ETF/LOF
 * 使用 HiThink 基金快照做末级兜底，绝不影响指数或股票主路径。
 */
export async function fetchQuotesWithHithinkFallback(
  codes: readonly string[],
  tradeDate: string,
  primaryFetcher: (codes: readonly string[]) => Promise<Map<string, TencentQuoteRow>> = fetchTencentQuotes,
): Promise<Map<string, TencentQuoteRow>> {
  let primaryMap: Map<string, TencentQuoteRow> | null = null;
  let primaryErr: unknown = null;
  try {
    primaryMap = await primaryFetcher(codes);
  } catch (err) {
    primaryErr = err;
  }

  const normalizedCodes = [...new Set(codes.map(c => String(c ?? '').trim().toUpperCase()).filter(Boolean))];
  const missingEtfCodes = normalizedCodes.filter(code =>
    isHithinkFundCode(code) && !validLiveQuote(primaryMap?.get(code), code, tradeDate),
  );

  if (missingEtfCodes.length > 0 && hithinkEnabled()) {
    try {
      const fallbackMap = await fetchHithinkFundSnapshot(missingEtfCodes);
      if (fallbackMap.size > 0) {
        const merged = primaryMap ? new Map(primaryMap) : new Map<string, TencentQuoteRow>();
        for (const [code, row] of fallbackMap.entries()) {
          if (validLiveQuote(row, code, tradeDate) || !merged.has(code)) {
            merged.set(code, row);
          }
        }
        return merged;
      }
    } catch { /* preserve primary outcome below */ }
  }

  if (primaryMap !== null) return primaryMap;
  throw primaryErr;
}

function quoteCoverage(codes: Iterable<string>, quotes: ReadonlyMap<string, LiveQuote>) {
  const uniqueCodes = [...new Set(codes)];
  const missingCodes = uniqueCodes.filter(code => !quotes.has(code));
  return { expected_count: uniqueCodes.length, valid_count: uniqueCodes.length - missingCodes.length, missing_codes: missingCodes };
}

function sanitizeExtraCodes(raw?: string[]): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const code = String(item ?? '').trim().toUpperCase();
    if (!VALID_TS_CODE.test(code) || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
    if (out.length >= 10) break;
  }
  return out;
}

function pctDiff(current: number | null, ref: number | null): number | null {
  if (current === null || ref === null || !Number.isFinite(current) || !Number.isFinite(ref) || ref <= 0) return null;
  return roundTo(((current - ref) / ref) * 100, 2);
}

function buildMarketAnchors(
  marketDb: DatabaseSync | null,
  dateYmd: string,
  quoteMap: ReadonlyMap<string, LiveQuote>,
  volFraction: number | null,
) {
  return ANCHOR_DEFS.map(def => {
    const q = quoteMap.get(def.ts_code);
    const eod = readEodRefMetrics(marketDb, def.ts_code, dateYmd, true);
    const livePrice = q?.close ?? null;
    const estPaceRatio = q?.amount != null && eod.avg_amount_20d_qian && eod.avg_amount_20d_qian > 0 && volFraction
      ? roundTo((q.amount / volFraction) / eod.avg_amount_20d_qian, 2)
      : null;
    return {
      ts_code: def.ts_code,
      name: q?.name || def.name,
      role: def.role,
      quote_date: q?.trade_date ?? null,
      quote_time: q?.quote_time ?? null,
      live_price: livePrice,
      open: q?.open ?? null,
      high: q?.high ?? null,
      low: q?.low ?? null,
      pre_close: q?.pre_close ?? eod.last_close_cny,
      pct_chg: q?.pct_chg ?? pctDiff(livePrice, q?.pre_close ?? eod.last_close_cny),
      amount_yi: q?.amount != null ? roundTo(q.amount / 100000, 2) : null,
      ma20: eod.ma20_cny,
      ma60: eod.ma60_cny,
      dist_to_ma20_pct: pctDiff(livePrice, eod.ma20_cny),
      dist_to_ma60_pct: pctDiff(livePrice, eod.ma60_cny),
      midday_volume_pace_ratio: estPaceRatio,
    };
  });
}

function resolveMiddayStrategy(opts: MiddayCheckOptions): 's5' | 'v3' {
  if (opts.strategy === 'v3') return 'v3';
  if (opts.strategy === 's5') return 's5';
  if (opts.policy) return 'v3';
  return (process.env.ASHARE_PRIMARY_STRATEGY ?? '').trim().toLowerCase() === 's5' ? 's5' : 'v3';
}

function readOnlyDistinctResearchDb(): { db: DatabaseSync | null; owned: boolean } {
  const researchPath = ashareResearchDbPath();
  if (!existsSync(researchPath)) return { db: null, owned: false };
  try {
    const rReal = realpathSync(researchPath);
    if (existsSync(ashareDbPath()) && rReal === realpathSync(ashareDbPath())) return { db: null, owned: false };
    if (existsSync(portfolioDbPath()) && rReal === realpathSync(portfolioDbPath())) return { db: null, owned: false };
    const db = new DatabaseSync(researchPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 15000;');
    return { db, owned: true };
  } catch {
    return { db: null, owned: false };
  }
}

function buildS5StrategyBlock(policy: S5DomHrpPolicy) {
  return {
    id: S5_MIDDAY_STRATEGY_ID,
    version: policy.version,
    content_hash: policy.contentHash,
    implementation_sha256: policy.implementationSha256,
    overlay_sha256: S5_EXECUTION_OVERLAY_SHA256,
    release_production_admission: policy.releaseProductionAdmission,
    live_override: policy.liveOverride,
  };
}

function loadEarlyS5Policy(
  portfolioDb: DatabaseSync,
  accountId: string | undefined,
  asOf: string,
): S5DomHrpPolicy {
  let resolvedAccountId = accountId;
  if (!resolvedAccountId) {
    try {
      resolvedAccountId = resolveAccountId(portfolioDb, accountId).account_id;
    } catch {
      resolvedAccountId = undefined;
    }
  }
  return loadS5DomHrpPolicy({ accountId: resolvedAccountId, asOf });
}

function readPriorS5Brief(
  previousOpenDate: string | null,
  tradeDate: string,
  accountId: string,
  dirOverride?: string,
): S5DomHrpReport | null {
  if (previousOpenDate === null || !/^\d{8}$/.test(previousOpenDate) || previousOpenDate >= tradeDate) return null;
  const briefPath = join(dirOverride ?? dailyBriefDir(), `s5-${previousOpenDate}.json`);
  try {
    if (!existsSync(briefPath)) return null;
    const parsed = JSON.parse(readFileSync(briefPath, 'utf8')) as Record<string, any>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.schema !== 's5-dom-hrp-report/1.0') return null;
    if (parsed.as_of !== previousOpenDate || parsed.account_id !== accountId) return null;
    if (parsed.expected_next_trade_date != null && parsed.expected_next_trade_date !== tradeDate) return null;
    return parsed as S5DomHrpReport;
  } catch {
    return null;
  }
}

export async function buildS5IntradayMiddayCheck(opts: MiddayCheckOptions): Promise<Record<string, any>> {
  const ownedResearch = opts.researchDb === undefined ? readOnlyDistinctResearchDb() : { db: opts.researchDb, owned: false };
  try {
    return await buildS5IntradayMiddayCheckInner(opts, ownedResearch.db);
  } finally {
    if (ownedResearch.owned) ownedResearch.db?.close();
  }
}

async function buildS5IntradayMiddayCheckInner(
  opts: MiddayCheckOptions,
  researchDb: DatabaseSync | null,
): Promise<Record<string, any>> {
  const clock = shanghaiClock(opts.nowMs ?? Date.now());
  const sessionPhase = classifySessionPhase(clock.hhmm);
  const cal = readTradeDayStatus(opts.marketDb, clock.date_ymd);

  if (cal.isOpen === false) {
    const earlyPolicy = loadEarlyS5Policy(opts.portfolioDb, opts.accountId, clock.date_ymd);
    return {
      schema: S5_MIDDAY_CHECK_SCHEMA,
      strategy_id: S5_MIDDAY_STRATEGY_ID,
      strategy: buildS5StrategyBlock(earlyPolicy),
      as_of_date: clock.date_ymd,
      prior_signal_date: null,
      session_phase: 'CLOSED_HOLIDAY' as SessionPhase,
      status: 'NON_TRADING_DAY',
      read_only: true,
      shanghai_date: clock.date_ymd,
      shanghai_time: clock.iso_shanghai,
      is_trade_day: false,
      next_trade_day: cal.nextTradeDay,
      can_execute: false,
      warnings: [],
      message_zh: `今日（${clock.date_ymd}）为 A 股非交易日，不产生盘中/下午操作，下一交易日为 ${cal.nextTradeDay ?? '未知'}。`,
    };
  }

  if (sessionPhase === 'POST_CLOSE') {
    const earlyPolicy = loadEarlyS5Policy(opts.portfolioDb, opts.accountId, clock.date_ymd);
    const nextTradeDay = cal.isOpen === true && opts.marketDb
      ? ((opts.marketDb.prepare('SELECT MIN(cal_date) AS d FROM trade_cal WHERE cal_date > ? AND is_open = 1').get(clock.date_ymd) as { d?: string } | undefined)?.d ?? null)
      : cal.nextTradeDay;
    return {
      schema: S5_MIDDAY_CHECK_SCHEMA,
      strategy_id: S5_MIDDAY_STRATEGY_ID,
      strategy: buildS5StrategyBlock(earlyPolicy),
      as_of_date: clock.date_ymd,
      prior_signal_date: cal.isOpen === true && opts.marketDb ? (previousTradeDay(opts.marketDb, clock.date_ymd) ?? null) : null,
      session_phase: 'POST_CLOSE' as SessionPhase,
      status: 'POST_CLOSE',
      read_only: true,
      shanghai_date: clock.date_ymd,
      shanghai_time: clock.iso_shanghai,
      is_trade_day: cal.isOpen,
      next_trade_day: nextTradeDay,
      can_execute: false,
      planned_legs_check: [],
      warnings: [],
      message_zh: `今日（${clock.date_ymd}）A 股已收盘（${clock.time_hms} >= 15:01），盘中执行核对窗口已关闭，请等待盘后数据落库后运行盘后 S5 报告。`,
    };
  }

  const calendar = opts.marketDb ? settlementCalendarFromDb(opts.marketDb) : undefined;
  const account = resolveAccountId(opts.portfolioDb, opts.accountId);
  const resolved = resolveAccountSnapshot(opts.portfolioDb, account.account_id);
  const state = resolveAccountState(opts.portfolioDb, account.account_id, clock.date_ymd, resolved.snapshot_id, { calendar });
  const liveReplay = replayAccount(opts.portfolioDb, account.account_id, { asOf: clock.date_ymd, calendar });
  const summary = accountSummary(state.snapshot);
  const liveS5Policy = loadS5DomHrpPolicy({ accountId: account.account_id, asOf: clock.date_ymd });

  const previousOpenDate = cal.isOpen === true && opts.marketDb
    ? (previousTradeDay(opts.marketDb, clock.date_ymd) ?? null)
    : null;

  let priorAccountStateHash: string | null = null;
  let priorEval: AccountStatusEvaluation | null = null;
  if (previousOpenDate) {
    try {
      const priorReplay = replayAccount(opts.portfolioDb, account.account_id, { asOf: previousOpenDate, calendar });
      priorEval = evaluateAccountStatus(opts.portfolioDb, resolved.snapshot, account.account_id, previousOpenDate, {
        calendar,
        allowEventsThrough: clock.date_ymd,
        allowPendingSettlementThrough: clock.date_ymd,
      });
      priorAccountStateHash = computeS5AccountStateHash({
        account_id: account.account_id,
        reported_events_through: priorEval.reported_events_through,
        holdings: priorReplay.positions,
        cash_cents: priorReplay.cash.balance_cents,
        wealth_cents: priorReplay.cash.wealth_cents ?? resolved.snapshot.totals.wealth_cents ?? 0,
      });
    } catch {
      priorAccountStateHash = null;
      priorEval = null;
    }
  }

  const priorTransitionState = previousOpenDate
    ? evaluateActiveS5Transition(researchDb, account.account_id, previousOpenDate)
    : null;
  const priorTransitionStateHash = previousOpenDate
    ? computeS5TransitionStateHash(
      priorTransitionState,
      resolveS5GlideAnchorDate(opts.marketDb, researchDb, priorTransitionState),
    )
    : null;

  const liveSettlementCleared = liveReplay.cash.unsettled_cents === 0 && liveReplay.pending_settlement.length === 0;
  let s5Report = readPriorS5Brief(previousOpenDate, clock.date_ymd, account.account_id, opts.briefDir);
  const cachedRawBlockers = s5Report?.broker_blockers ?? [];
  const cachedEffectiveBrokerBlocked = s5Report?.broker_blocked === true
    ? (cachedRawBlockers.length > 0
      ? (liveSettlementCleared
        ? cachedRawBlockers.filter(b => b.code !== 'account_settlement_pending').length > 0
        : true)
      : true)
    : false;
  let briefStaleInvalidated = false;
  if (
    s5Report && (
      s5Report.strategy?.content_hash !== S5_DOM_HRP_CONTENT_HASH
      || s5Report.strategy?.implementation_sha256 !== S5_DOM_HRP_IMPLEMENTATION_SHA256
      || s5Report.strategy?.overlay_sha256 !== S5_EXECUTION_OVERLAY_SHA256
      || !s5Report.account?.account_state_hash
      || !priorAccountStateHash
      || !priorEval
      || s5Report.account.account_state_hash !== priorAccountStateHash
      || cachedEffectiveBrokerBlocked !== !priorEval.ok
      || s5Report.account.unreported_trade_risk !== priorEval.unreported_trade_risk
      || s5Report.account.account_verified !== priorEval.account_verified
      || !s5Report.transition_state_hash
      || !priorTransitionStateHash
      || s5Report.transition_state_hash !== priorTransitionStateHash
      || s5Report.admission_status !== liveS5Policy.admissionStatus
    )
  ) {
    s5Report = null;
    briefStaleInvalidated = true;
  }
  let briefSource: 'cached' | 'recomputed' | 'not_ready' = s5Report ? 'cached' : 'not_ready';
  if (!s5Report && opts.marketDb && previousOpenDate) {
    s5Report = buildS5DomHrpReport({
      portfolioDb: opts.portfolioDb,
      ashareDb: opts.marketDb,
      researchDb,
      accountId: account.account_id,
      asOf: previousOpenDate,
      allowEventsThrough: clock.date_ymd,
    });
    briefSource = 'recomputed';
  }

  const heldPositions = state.snapshot.positions.filter(p => p.quantity > 0);
  const extraCodes = sanitizeExtraCodes(opts.extraCodes);
  const anchorCodes = ANCHOR_DEFS.map(a => a.ts_code);
  const plannedLegs = s5Report?.legs ?? [];
  const plannedLegCodes = plannedLegs.map(l => l.ts_code);

  const codeSet = new Set<string>(anchorCodes);
  for (const pos of heldPositions) {
    if (VALID_TS_CODE.test(pos.ts_code)) codeSet.add(pos.ts_code);
  }
  for (const code of plannedLegCodes) {
    if (VALID_TS_CODE.test(code)) codeSet.add(code);
  }
  for (const code of extraCodes) codeSet.add(code);

  let fetchedQuotes: Map<string, TencentQuoteRow>;
  try {
    fetchedQuotes = opts.fetchQuotes
      ? await opts.fetchQuotes([...codeSet])
      : await fetchQuotesWithHithinkFallback([...codeSet], clock.date_ymd);
  } catch (err: any) {
    return {
      schema: S5_MIDDAY_CHECK_SCHEMA,
      strategy_id: S5_MIDDAY_STRATEGY_ID,
      strategy: buildS5StrategyBlock(liveS5Policy),
      as_of_date: clock.date_ymd,
      prior_signal_date: previousOpenDate,
      session_phase: sessionPhase,
      status: 'QUOTE_UNAVAILABLE',
      read_only: true,
      shanghai_date: clock.date_ymd,
      shanghai_time: clock.iso_shanghai,
      is_trade_day: cal.isOpen,
      account_id: account.account_id,
      admission_status: liveS5Policy.admissionStatus,
      can_execute: false,
      rebalance_decision: s5Report?.cadence.rebalance_decision ?? 'FAIL_CLOSED',
      brief_source: briefSource,
      prior_report_id: s5Report?.report_id ?? null,
      account_state_hash: priorAccountStateHash,
      transition_state_hash: priorTransitionStateHash,
      brief_stale_invalidated: briefStaleInvalidated,
      warnings: ['quote_fetch_failed'],
      error: String(err?.message ?? err),
      message_zh: '实时行情拉取失败，未伪造盘中价格，请稍后重试。',
    };
  }

  const quoteMap = new Map<string, LiveQuote>();
  for (const code of codeSet) {
    const q = fetchedQuotes.get(code);
    if (validLiveQuote(q, code, clock.date_ymd)) quoteMap.set(code, q);
  }

  const quoteFreshForToday = quoteMap.size > 0;
  const heldQuoteCoverage = quoteCoverage(heldPositions.map(pos => pos.ts_code), quoteMap);
  const anchorQuoteCoverage = quoteCoverage(anchorCodes, quoteMap);
  const plannedQuoteCoverage = quoteCoverage(plannedLegCodes, quoteMap);
  const heldQuotesComplete = heldQuoteCoverage.missing_codes.length === 0;
  const anchorQuotesComplete = anchorQuoteCoverage.missing_codes.length === 0;
  const volFraction = expectedIntradayVolumeFraction(sessionPhase, clock.minute_of_day);

  const marketAnchors = buildMarketAnchors(opts.marketDb, clock.date_ymd, quoteMap, volFraction);

  const cashCents = summary.totals.cash_cents;
  const wealthCents = liveReplay.cash.wealth_cents ?? summary.totals.wealth_cents;
  const holdingValuation = heldPositions.map(pos => {
    const q = quoteMap.get(pos.ts_code);
    const livePrice = q?.close ?? null;
    const priceMilli = livePrice !== null ? Math.round(livePrice * 1000) : null;
    const mvCents = priceMilli !== null ? valueCents(pos.quantity, priceMilli) : null;
    return { pos, q, livePrice, mvCents };
  });
  const liveSecuritiesMvCents = holdingValuation.reduce<number | null>(
    (total, { mvCents }) => total === null || mvCents === null ? null : total + mvCents,
    0,
  );
  const liveNavCents = liveSecuritiesMvCents === null ? null : liveSecuritiesMvCents + cashCents + wealthCents;
  const liveWeights: Record<string, number> | null = liveNavCents !== null && liveNavCents > 0
    ? (() => {
        const weights: Record<string, number> = {};
        for (const { pos, mvCents } of holdingValuation) {
          if (mvCents !== null) weights[pos.ts_code] = roundTo(mvCents / liveNavCents, 4);
        }
        if (liveS5Policy.defensiveReservoirMode === 'CASH_EQUIVALENT') {
          weights['CASH_EQUIVALENT'] = roundTo((cashCents + wealthCents) / liveNavCents, 4);
        }
        return weights;
      })()
    : null;

  const admissionBlocked = liveS5Policy.admissionStatus !== 'APPROVED_LIVE';
  const rawBrokerBlockers = s5Report?.broker_blockers ?? [];
  const reportEffectiveBlockers = liveSettlementCleared
    ? rawBrokerBlockers.filter(b => b.code !== 'account_settlement_pending')
    : rawBrokerBlockers;
  const staleSettlementCleared = rawBrokerBlockers.length !== reportEffectiveBlockers.length;
  const livePriorBlockers = priorEval && !priorEval.ok
    ? priorEval.reasons
        .filter(r => !(liveSettlementCleared && r.code === 'account_settlement_pending'))
        .map(r => ({ code: r.code, detail: r.detail }))
    : [];
  const effectiveBrokerBlockers = [...reportEffectiveBlockers];
  for (const b of livePriorBlockers) {
    if (!effectiveBrokerBlockers.some(existing => existing.code === b.code && existing.detail === b.detail)) {
      effectiveBrokerBlockers.push(b);
    }
  }
  const reportBrokerBlocked = s5Report?.broker_blocked === true
    ? (rawBrokerBlockers.length > 0 ? reportEffectiveBlockers.length > 0 : true)
    : false;
  const livePriorBlocked = priorEval !== null && !priorEval.ok
    && (priorEval.reasons.length > 0 ? livePriorBlockers.length > 0 : true);
  const brokerBlocked = reportBrokerBlocked || livePriorBlocked;
  const eodBlockedBuyMap = new Map((s5Report?.blocked_buys ?? []).map(b => [b.ts_code, b]));
  const buyGuard = buyExecutionGuard({
    max_ref_gap_pct: roundTo(liveS5Policy.buyChaseGuardBps / 100, 2),
    max_etf_premium_pct: roundTo(liveS5Policy.etfPremiumGuardBps / 100, 2),
    max_nav_lag_trade_days: liveS5Policy.etfNavMaxLagTradeDays,
  });

  const remainingExecutedByPair = new Map<string, number>();
  if (portfolioTableExists(opts.portfolioDb, 'account_event')) {
    const fillRows = opts.portfolioDb.prepare(
      `SELECT ts_code, event_type, SUM(quantity) AS qty
       FROM account_event
       WHERE account_id = ? AND occurred_on = ? AND reversed_by IS NULL
         AND event_type IN ('TRADE_BUY', 'TRADE_SELL') AND ts_code IS NOT NULL AND quantity > 0
       GROUP BY ts_code, event_type`,
    ).all(account.account_id, clock.date_ymd) as Array<{ ts_code: string; event_type: string; qty: number }>;
    for (const row of fillRows) {
      const side = row.event_type === 'TRADE_BUY' ? 'BUY' : 'SELL';
      remainingExecutedByPair.set(`${row.ts_code}:${side}`, Number(row.qty) || 0);
    }
  }

  const plannedLegsCheck = plannedLegs.map(leg => {
    const pairKey = `${leg.ts_code}:${leg.side}`;
    const availExec = remainingExecutedByPair.get(pairKey) ?? 0;
    const executedTodayShares = Math.min(leg.shares, availExec);
    remainingExecutedByPair.set(pairKey, availExec - executedTodayShares);
    const remainingShares = Math.max(0, leg.shares - executedTodayShares);

    const q = quoteMap.get(leg.ts_code);
    const livePrice = q?.close ?? null;
    const priceMilli = livePrice !== null ? Math.round(livePrice * 1000) : null;
    const liveGrossCents = priceMilli !== null ? valueCents(remainingShares, priceMilli) : null;
    const pctChg = q?.pct_chg ?? pctDiff(livePrice, q?.pre_close ?? leg.ref_price_cny);
    const gapFromRefPct = pctDiff(livePrice, leg.ref_price_cny);

    if (leg.side === 'SELL') {
      const verdict:
        | 'SELL_READY'
        | 'QUOTE_MISSING'
        | 'BLOCKED_NOT_ADMITTED'
        | 'ALREADY_EXECUTED'
        | 'PARTIAL_EXECUTED' = remainingShares === 0
        ? 'ALREADY_EXECUTED'
        : !q
          ? 'QUOTE_MISSING'
          : admissionBlocked || brokerBlocked
            ? 'BLOCKED_NOT_ADMITTED'
            : executedTodayShares > 0
              ? 'PARTIAL_EXECUTED'
              : 'SELL_READY';
      return {
        action: leg.action,
        side: leg.side,
        ts_code: leg.ts_code,
        name: q?.name || leg.ts_code,
        shares: leg.shares,
        lots: leg.lots,
        executed_today_shares: executedTodayShares,
        remaining_shares: remainingShares,
        remaining_lots: Math.ceil(remainingShares / 100),
        ref_price_cny: leg.ref_price_cny,
        live_price_cny: livePrice,
        pct_chg: pctChg,
        gap_from_ref_pct: gapFromRefPct,
        ref_gross_cents: leg.gross_cents,
        live_gross_cents: liveGrossCents,
        funding_status: leg.funding_status,
        execution_window: leg.execution_window ?? null,
        verdict,
      };
    }

    const nav = readLatestFundNav(opts.marketDb, leg.ts_code, clock.date_ymd);
    const eodBlockedBuy = eodBlockedBuyMap.get(leg.ts_code);
    const eodBlocked = Boolean(eodBlockedBuy || leg.nav_check?.buy_blocked === true);
    const priorClose = (q?.pre_close != null && Number.isFinite(q.pre_close) && q.pre_close > 0)
      ? q.pre_close
      : (Number.isFinite(leg.ref_price_cny) && leg.ref_price_cny > 0 ? leg.ref_price_cny : null);
    let impliedPremiumPct: number | null = null;
    if (
      !eodBlocked
      && nav
      && previousOpenDate
      && nav.nav_date < previousOpenDate
      && livePrice !== null
      && livePrice > 0
      && priorClose !== null
      && priorClose > 0
    ) {
      let eodSameDatePremiumBps: number | null = null;
      if (
        leg.nav_check
        && !leg.nav_check.buy_blocked
        && leg.nav_check.premium_bps !== null
        && Number.isFinite(leg.nav_check.premium_bps)
        && leg.nav_check.nav_date === nav.nav_date
      ) {
        eodSameDatePremiumBps = leg.nav_check.premium_bps;
      } else if (opts.marketDb && marketTableExists(opts.marketDb, 'fund_daily')) {
        const navDayBar = opts.marketDb.prepare(
          'SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date = ? AND close > 0',
        ).get(leg.ts_code, nav.nav_date) as { close?: number } | undefined;
        if (navDayBar?.close && Number.isFinite(navDayBar.close) && navDayBar.close > 0) {
          eodSameDatePremiumBps = Math.round(((navDayBar.close / nav.unit_nav) - 1) * 10000);
        }
      }
      if (eodSameDatePremiumBps !== null) {
        const intradayMoveBps = ((livePrice / priorClose) - 1) * 10000;
        impliedPremiumPct = roundTo((eodSameDatePremiumBps + intradayMoveBps) / 100, 2);
      }
    }
    const buyEval = evaluateBuyExecutionGuard({
      livePriceCny: livePrice,
      refPriceCny: leg.ref_price_cny,
      isEtf: true,
      nav: nav ? { unit_nav: nav.unit_nav, lag_trade_days: nav.lag_trade_days } : null,
      guard: buyGuard,
      failClosedOnMissingNav: true,
      impliedPremiumPct,
    });
    const effectivePremiumBlocked = eodBlocked || buyEval.premium_blocked;
    const effectiveGuardStatus = buyEval.status === 'QUOTE_MISSING'
      ? 'QUOTE_MISSING'
      : eodBlocked
        ? 'BLOCKED_ETF_PREMIUM_OR_STALE_NAV'
        : buyEval.status;
    const navBlockReason = eodBlocked
      ? (eodBlockedBuy?.reason ?? 'EOD_NAV_OR_HYSTERESIS_BLOCKED')
      : buyEval.block_reason;
    const verdict = remainingShares === 0
      ? 'ALREADY_EXECUTED'
      : effectiveGuardStatus === 'QUOTE_MISSING'
        ? 'QUOTE_MISSING'
        : admissionBlocked || brokerBlocked
          ? 'BLOCKED_NOT_ADMITTED'
          : (effectiveGuardStatus === 'SKIP_CHASE_ABOVE_2PCT' || effectiveGuardStatus === 'BLOCKED_ETF_PREMIUM_OR_STALE_NAV')
            ? effectiveGuardStatus
            : executedTodayShares > 0
              ? 'PARTIAL_EXECUTED'
              : effectiveGuardStatus;

    return {
      action: leg.action,
      side: leg.side,
      ts_code: leg.ts_code,
      name: q?.name || leg.ts_code,
      shares: leg.shares,
      lots: leg.lots,
      executed_today_shares: executedTodayShares,
      remaining_shares: remainingShares,
      remaining_lots: Math.ceil(remainingShares / 100),
      ref_price_cny: leg.ref_price_cny,
      max_buy_price_cny: leg.max_buy_price_cny,
      live_price_cny: livePrice,
      pct_chg: pctChg,
      gap_from_ref_pct: buyEval.gap_from_ref_pct,
      ref_gross_cents: leg.gross_cents,
      live_gross_cents: liveGrossCents,
      unit_nav: nav?.unit_nav ?? null,
      nav_date: nav?.nav_date ?? null,
      nav_lag_trade_days: buyEval.nav_lag_trade_days,
      live_premium_pct: buyEval.live_premium_pct,
      premium_blocked: effectivePremiumBlocked,
      nav_block_reason: navBlockReason,
      funding_status: leg.funding_status,
      execution_window: leg.execution_window ?? null,
      guard_status: effectiveGuardStatus,
      verdict,
    };
  });

  const s5RiskSet = new Set<string>(S5_DOM_HRP_RISK_CODES);
  const s5SubSet = new Set<string>(Object.values(S5_EXECUTION_SUBSTITUTES));
  const liveSellableByCode = new Map(liveReplay.positions.map(p => [p.ts_code, p.sellable_quantity]));
  const s5HoldingByCode = new Map((s5Report?.holdings ?? []).map(h => [h.ts_code, h]));
  const holdingsLive = holdingValuation.map(({ pos, q, livePrice, mvCents }) => {
    const s5Pos = s5HoldingByCode.get(pos.ts_code);
    const nav = isEtfOrFundCode(pos.ts_code) ? readLatestFundNav(opts.marketDb, pos.ts_code, clock.date_ymd) : null;
    const isS5Risk = s5RiskSet.has(pos.ts_code);
    const isS5Sub = s5SubSet.has(pos.ts_code);
    const isDefTreasury = liveS5Policy.defensiveReservoirMode === 'TREASURY_ETF'
      && pos.ts_code === liveS5Policy.defensiveTreasuryEtf;
    const role = s5Pos?.is_unmanaged
      ? 'UNMANAGED'
      : s5Pos?.is_transition_proxy
        ? 'TRANSITION_PROXY'
        : isS5Risk
          ? 'S5_RISK'
          : isS5Sub
            ? 'S5_SUBSTITUTE'
            : isDefTreasury
              ? 'DEFENSIVE_TREASURY'
              : s5Pos?.is_deferred_legacy
                ? 'DEFERRED_LEGACY'
                : 'LEGACY';
    const canonicalCode = S5_SUBSTITUTE_TO_CANONICAL[pos.ts_code];
    const targetWeight = s5Pos?.target_weight
      ?? s5Report?.allocation.target_weights[pos.ts_code]
      ?? (canonicalCode ? s5Report?.allocation.target_weights[canonicalCode] : undefined)
      ?? 0;
    return {
      ts_code: pos.ts_code,
      name: q?.name || pos.name,
      quantity: pos.quantity,
      sellable_quantity: liveSellableByCode.get(pos.ts_code) ?? 0,
      live_price_cny: livePrice,
      pct_chg: q?.pct_chg ?? pctDiff(livePrice, q?.pre_close ?? null),
      live_market_value_cents: mvCents,
      live_weight: liveNavCents !== null && liveNavCents > 0 && mvCents !== null
        ? roundTo(mvCents / liveNavCents, 4)
        : null,
      target_weight: targetWeight,
      role,
      unit_nav: nav?.unit_nav ?? null,
      nav_date: nav?.nav_date ?? null,
      live_premium_pct: nav ? pctDiff(livePrice, nav.unit_nav) : null,
    };
  });

  const status: 'OK' | 'DEGRADED' | 'QUOTE_UNAVAILABLE' | 'NOT_READY' = !quoteFreshForToday
    ? 'QUOTE_UNAVAILABLE'
    : !s5Report || s5Report.status === 'NOT_READY'
      ? 'NOT_READY'
      : !heldQuotesComplete || !anchorQuotesComplete || plannedQuoteCoverage.missing_codes.length > 0
          || cal.isOpen !== true || s5Report.status === 'DEGRADED'
        ? 'DEGRADED'
        : 'OK';

  const rebalanceDecision = s5Report?.cadence.rebalance_decision ?? 'FAIL_CLOSED';
  const canExecute = status === 'OK' && liveS5Policy.admissionStatus === 'APPROVED_LIVE' && !brokerBlocked;

  const warnings: string[] = [];
  if (briefStaleInvalidated) {
    warnings.push('cached_brief_state_mismatch_recomputed');
  }
  if (s5Report) {
    warnings.push(...s5Report.warnings);
    for (const r of s5Report.reasons) warnings.push(`s5_report:${r}`);
  } else {
    warnings.push('prior_s5_report_unavailable');
  }
  if (admissionBlocked) {
    warnings.push(`admission_shadow_only:${liveS5Policy.admissionReason}`);
  }
  if (staleSettlementCleared) {
    warnings.push('prior_settlement_cleared_at_open');
  }
  if (brokerBlocked) {
    for (const b of effectiveBrokerBlockers) warnings.push(`broker_blocked:${b.code}`);
  }
  if (cal.isOpen !== true) {
    warnings.push(`trade_cal_unconfirmed:${clock.date_ymd}`);
  }
  if (!heldQuotesComplete) {
    warnings.push(`missing_held_quotes:${heldQuoteCoverage.missing_codes.join(',')}`);
  }
  if (!anchorQuotesComplete) {
    warnings.push(`missing_anchor_quotes:${anchorQuoteCoverage.missing_codes.join(',')}`);
  }
  if (plannedQuoteCoverage.missing_codes.length > 0) {
    warnings.push(`missing_planned_leg_quotes:${plannedQuoteCoverage.missing_codes.join(',')}`);
  }
  for (const leg of plannedLegsCheck) {
    if (leg.remaining_shares <= 0) continue;
    if (leg.side === 'BUY' && leg.guard_status === 'SKIP_CHASE_ABOVE_2PCT') {
      warnings.push(`buy_chase_blocked:${leg.ts_code}:gap=${leg.gap_from_ref_pct}%`);
    } else if (leg.side === 'BUY' && leg.guard_status === 'BLOCKED_ETF_PREMIUM_OR_STALE_NAV') {
      warnings.push(`buy_nav_premium_blocked:${leg.ts_code}:premium=${leg.live_premium_pct ?? 'N/A'}%,lag=${leg.nav_lag_trade_days ?? 'N/A'}d`);
    } else if (leg.side === 'BUY' && leg.funding_status === 'FUNDING_DEPENDENT_ON_REDEMPTION') {
      warnings.push(`buy_funding_dependent_on_redemption:${leg.ts_code}`);
    } else if (leg.side === 'BUY' && leg.funding_status === 'FUNDING_DEPENDENT_ON_SELLS') {
      warnings.push(`buy_funding_dependent_on_sells:${leg.ts_code}`);
    }
  }

  let summaryVerdict: string;
  if (status === 'QUOTE_UNAVAILABLE' || status === 'NOT_READY') {
    summaryVerdict = `${status}: 无法完成 S5 盘中估值与调仓核对（brief=${briefSource}）`;
  } else if (admissionBlocked) {
    summaryVerdict = `SHADOW_ONLY: 实盘准入未批准（${liveS5Policy.admissionReason}），仅盘中跟踪，不可执行`;
  } else if (brokerBlocked) {
    summaryVerdict = `BLOCKED_BY_ACCOUNT: 账户证据或状态阻断，不可执行`;
  } else if (status === 'DEGRADED') {
    summaryVerdict = `DEGRADED: 盘中报价或信号不完整，暂不可执行`;
  } else if (
    (rebalanceDecision !== 'REBALANCE' && rebalanceDecision !== 'EXIT_LEGACY_ONLY')
    || plannedLegsCheck.length === 0
  ) {
    summaryVerdict = `${rebalanceDecision}: 今日无 S5 调仓委托腿`;
  } else if (plannedLegsCheck.every(l => l.verdict === 'ALREADY_EXECUTED')) {
    summaryVerdict = `ALREADY_EXECUTED: 今日 ${plannedLegsCheck.length} 腿计划调仓已全部成交执行`;
  } else {
    const blockedCount = plannedLegsCheck.filter(l =>
      l.verdict === 'SKIP_CHASE_ABOVE_2PCT'
      || l.verdict === 'BLOCKED_ETF_PREMIUM_OR_STALE_NAV'
      || l.verdict === 'QUOTE_MISSING'
      || l.verdict === 'BLOCKED_NOT_ADMITTED',
    ).length;
    summaryVerdict = blockedCount > 0
      ? `REBALANCE_WITH_GUARDS: ${plannedLegsCheck.length - blockedCount}/${plannedLegsCheck.length} 腿通过盘中风控，${blockedCount} 腿触发护栏拦截`
      : `EXECUTABLE: ${plannedLegsCheck.length} 腿均通过 S5 盘中护栏核对`;
  }

  return {
    schema: S5_MIDDAY_CHECK_SCHEMA,
    strategy_id: S5_MIDDAY_STRATEGY_ID,
    strategy: buildS5StrategyBlock(liveS5Policy),
    read_only: true,
    account_id: account.account_id,
    as_of_date: clock.date_ymd,
    shanghai_date: clock.date_ymd,
    shanghai_time: clock.iso_shanghai,
    is_trade_day: cal.isOpen,
    prior_signal_date: previousOpenDate,
    session_phase: sessionPhase,
    status,
    admission_status: liveS5Policy.admissionStatus,
    admission_reason: liveS5Policy.admissionReason,
    can_execute: canExecute,
    rebalance_decision: rebalanceDecision,
    brief_source: briefSource,
    prior_report_id: s5Report?.report_id ?? null,
    account_state_hash: priorAccountStateHash,
    prior_brief_account_state_hash: s5Report?.account?.account_state_hash ?? null,
    transition_state_hash: priorTransitionStateHash,
    prior_brief_transition_state_hash: s5Report?.transition_state_hash ?? null,
    transition_glide: s5Report?.transition_glide ?? null,
    brief_stale_invalidated: briefStaleInvalidated,
    market_anchors: marketAnchors,
    live_account: {
      live_nav_cents: liveNavCents,
      live_securities_mv_cents: liveSecuritiesMvCents,
      live_cash_cents: cashCents,
      live_wealth_cents: wealthCents,
      live_weights: liveWeights,
    },
    quote_coverage: {
      holdings: heldQuoteCoverage,
      market_anchors: anchorQuoteCoverage,
      planned_legs: plannedQuoteCoverage,
    },
    planned_legs_check: plannedLegsCheck,
    blocked_buys: s5Report?.blocked_buys ?? [],
    holdings_live: holdingsLive,
    summary_verdict: summaryVerdict,
    warnings,
  };
}

/**
 * 生成纯只读盘中/午间执行与风控核对报告：
 * - 非交易日立即返回休市状态且不抓实时行情；
 * - 实时拉取腾讯行情对标大盘双锚、账户回撤红线、昨夜买单高开防追与持仓止损/磨底触发线；
 * - 严禁写入任何数据库表或产生前瞻记录。
 */
export async function buildIntradayMiddayCheck(opts: MiddayCheckOptions): Promise<Record<string, any>> {
  if (resolveMiddayStrategy(opts) === 's5') {
    return buildS5IntradayMiddayCheck(opts);
  }
  const clock = shanghaiClock(opts.nowMs ?? Date.now());
  const sessionPhase = classifySessionPhase(clock.hhmm);
  const cal = readTradeDayStatus(opts.marketDb, clock.date_ymd);

  if (cal.isOpen === false) {
    return {
      schema: MIDDAY_CHECK_SCHEMA,
      status: 'NON_TRADING_DAY',
      read_only: true,
      shanghai_date: clock.date_ymd,
      shanghai_time: clock.iso_shanghai,
      is_trade_day: false,
      session_phase: 'CLOSED_HOLIDAY',
      next_trade_day: cal.nextTradeDay,
      message_zh: `今日（${clock.date_ymd}）为 A 股非交易日，不产生盘中/下午操作，下一交易日为 ${cal.nextTradeDay ?? '未知'}。`,
    };
  }

  if (sessionPhase === 'POST_CLOSE') {
    const nextTradeDay = cal.isOpen === true && opts.marketDb
      ? ((opts.marketDb.prepare('SELECT MIN(cal_date) AS d FROM trade_cal WHERE cal_date > ? AND is_open = 1').get(clock.date_ymd) as { d?: string } | undefined)?.d ?? null)
      : cal.nextTradeDay;
    return {
      schema: MIDDAY_CHECK_SCHEMA,
      status: 'POST_CLOSE',
      read_only: true,
      shanghai_date: clock.date_ymd,
      shanghai_time: clock.iso_shanghai,
      is_trade_day: cal.isOpen,
      session_phase: 'POST_CLOSE',
      next_trade_day: nextTradeDay,
      planned_actions_check: [],
      message_zh: `今日（${clock.date_ymd}）A 股已收盘（${clock.time_hms} >= 15:01），盘中执行核对窗口已关闭，请等待盘后数据落库后运行盘后决策工具。`,
    };
  }

  const account = resolveAccountId(opts.portfolioDb, opts.accountId);
  const resolved = resolveAccountSnapshot(opts.portfolioDb, account.account_id);
  const state = resolveAccountState(opts.portfolioDb, account.account_id, clock.date_ymd, resolved.snapshot_id);
  const summary = accountSummary(state.snapshot);
  const policy = opts.policy ?? loadApprovedV3Policy({ accountId: account.account_id, asOf: clock.date_ymd });

  const deconcPlan = policy.deconcentration_plan_enabled && portfolioTableExists(opts.portfolioDb, 'deconcentration_plan')
    ? (opts.portfolioDb.prepare("SELECT * FROM deconcentration_plan WHERE account_id = ? AND status = 'ACTIVE' ORDER BY created_at DESC LIMIT 1").get(account.account_id) as Record<string, any> | undefined)
    : undefined;

  const deconcTranches = deconcPlan && portfolioTableExists(opts.portfolioDb, 'deconcentration_tranche')
    ? (opts.portfolioDb.prepare('SELECT * FROM deconcentration_tranche WHERE plan_id = ? ORDER BY tranche_no ASC').all(deconcPlan.plan_id) as Array<Record<string, any>>)
    : [];

  const stopMap = new Map<string, number>();
  if (portfolioTableExists(opts.portfolioDb, 'position_stop_tracker')) {
    const stops = opts.portfolioDb.prepare("SELECT ts_code, current_stop_milli FROM position_stop_tracker WHERE account_id = ? AND status = 'OPEN'").all(account.account_id) as Array<{ ts_code: string; current_stop_milli: number }>;
    for (const s of stops) {
      if (Number.isFinite(s.current_stop_milli) && s.current_stop_milli > 0) stopMap.set(s.ts_code, s.current_stop_milli);
    }
  }

  const previousOpenDate = cal.isOpen === true && opts.marketDb ? (previousTradeDay(opts.marketDb, clock.date_ymd) ?? null) : null;
  const brief = readPriorSessionBrief(previousOpenDate, clock.date_ymd, account.account_id, opts.briefDir);
  const briefAllowsExecution = brief?.status === 'ACTIONABLE' && brief.actionable === true;
  const readiness = describeBriefReadiness({
    db: opts.portfolioDb, market: opts.marketDb ?? null, accountId: account.account_id,
    tradeDate: previousOpenDate, brief,
  });
  const briefDilutedCost = new Map<string, number>();
  for (const h of Array.isArray(brief?.holdings) ? brief.holdings : []) {
    if (h?.ts_code && Number.isFinite(h?.diluted_cost_per_share)) {
      briefDilutedCost.set(String(h.ts_code), Number(h.diluted_cost_per_share));
    }
  }

  const heldPositions = state.snapshot.positions.filter(p => p.quantity > 0);
  const extraCodes = sanitizeExtraCodes(opts.extraCodes);
  const anchorCodes = ANCHOR_DEFS.map(a => a.ts_code);
  const codeSet = new Set<string>(anchorCodes);
  for (const pos of heldPositions) {
    if (VALID_TS_CODE.test(pos.ts_code)) codeSet.add(pos.ts_code);
  }
  // RC-1：执行清单（execution_plan）是完整动作源；first_section 只是一页摘要（<=3 条），
  // 绝不能拿截断摘要当作执行核对清单，否则第 4 条及之后的买卖腿会被静默丢弃。
  const executionPlanActions: Array<Record<string, any>> | null = Array.isArray(brief?.execution_plan?.actions)
    ? brief!.execution_plan.actions
    : null;
  const firstSectionActions: Array<Record<string, any>> | null = Array.isArray(brief?.first_section?.actions)
    ? brief!.first_section.actions
    : null;
  const plannedActions: Array<Record<string, any>> = executionPlanActions ?? firstSectionActions ?? [];
  const plannedActionsSource: 'execution_plan' | 'first_section_fallback' | 'none' =
    executionPlanActions !== null ? 'execution_plan' : firstSectionActions !== null ? 'first_section_fallback' : 'none';
  const actionLegs = (act: Record<string, any>): any[] => Array.isArray(act?.legs) ? act.legs : [];
  const legCode = (leg: any) => String(leg?.ts_code ?? '').trim().toUpperCase();
  const plannedLegCodes = plannedActions.flatMap(act => actionLegs(act).map(legCode));
  for (const c of plannedLegCodes) {
    if (VALID_TS_CODE.test(c)) codeSet.add(c);
  }
  const crossBorderMonitors: Array<Record<string, any>> = Array.isArray(brief?.v3_cockpit?.cross_border_monitor) ? brief.v3_cockpit.cross_border_monitor : [];
  for (const cb of crossBorderMonitors) {
    const c = String(cb?.ts_code ?? '').trim().toUpperCase();
    if (VALID_TS_CODE.test(c)) codeSet.add(c);
  }
  const stockCandidates: Array<Record<string, any>> = Array.isArray(brief?.v3_cockpit?.stock_swing_candidates) ? brief.v3_cockpit.stock_swing_candidates : [];
  for (const sc of stockCandidates) {
    const c = String(sc?.ts_code ?? '').trim().toUpperCase();
    if (VALID_TS_CODE.test(c)) codeSet.add(c);
  }
  if (deconcPlan?.ts_code && VALID_TS_CODE.test(String(deconcPlan.ts_code))) codeSet.add(String(deconcPlan.ts_code));
  // v3.4.1 CASH_EQUIVALENT：防御剩余仓位停泊东财天天宝，不再轮询国债 ETF 代码，
  // 午间行情请求只覆盖真实持仓、计划腿、双锚与显式自选（已持有国债 ETF 仍按持仓纳入）。
  if (policy.defensive_reservoir_mode !== 'CASH_EQUIVALENT') {
    if (policy.defensive_bond_reservoir_etf && VALID_TS_CODE.test(policy.defensive_bond_reservoir_etf)) codeSet.add(policy.defensive_bond_reservoir_etf);
    if (policy.defensive_bond_reservoir_fallback_etf && VALID_TS_CODE.test(policy.defensive_bond_reservoir_fallback_etf)) {
      codeSet.add(policy.defensive_bond_reservoir_fallback_etf);
    }
    if (policy.defensive_bond_reservoir_tertiary_etf && VALID_TS_CODE.test(policy.defensive_bond_reservoir_tertiary_etf)) {
      codeSet.add(policy.defensive_bond_reservoir_tertiary_etf);
    }
  }
  for (const c of extraCodes) codeSet.add(c);

  let fetchedQuotes: Map<string, TencentQuoteRow>;
  try {
    fetchedQuotes = opts.fetchQuotes
      ? await opts.fetchQuotes([...codeSet])
      : await fetchQuotesWithHithinkFallback([...codeSet], clock.date_ymd);
  } catch (err: any) {
    return {
      schema: MIDDAY_CHECK_SCHEMA,
      status: 'QUOTE_UNAVAILABLE',
      read_only: true,
      shanghai_date: clock.date_ymd,
      shanghai_time: clock.iso_shanghai,
      is_trade_day: cal.isOpen,
      session_phase: sessionPhase,
      account_id: account.account_id,
      error: String(err?.message ?? err),
      message_zh: '实时行情拉取失败，未伪造盘中价格，请稍后重试。',
    };
  }

  // 校验每个请求代码；有一条今日报价不代表其余标的的报价也有效。
  const quoteMap = new Map<string, LiveQuote>();
  for (const code of codeSet) {
    const q = fetchedQuotes.get(code);
    if (validLiveQuote(q, code, clock.date_ymd)) quoteMap.set(code, q);
  }
  const quoteFreshForToday = quoteMap.size > 0;
  const heldQuoteCoverage = quoteCoverage(heldPositions.map(pos => pos.ts_code), quoteMap);
  const anchorQuoteCoverage = quoteCoverage(anchorCodes, quoteMap);
  const plannedQuoteCoverage = quoteCoverage(plannedLegCodes, quoteMap);
  const heldQuotesComplete = heldQuoteCoverage.missing_codes.length === 0;
  const anchorQuotesComplete = anchorQuoteCoverage.missing_codes.length === 0;
  const volFraction = expectedIntradayVolumeFraction(sessionPhase, clock.minute_of_day);

  // 1. 大盘双锚盘中温度
  const marketAnchors = buildMarketAnchors(opts.marketDb, clock.date_ymd, quoteMap, volFraction);
  const hs300Pct = marketAnchors[0]?.pct_chg ?? null;
  const csi500Pct = marketAnchors[1]?.pct_chg ?? null;
  const chinextPct = marketAnchors[2]?.pct_chg ?? null;
  const extremeCrashWarning = hs300Pct !== null && hs300Pct <= -3.5
    && ((csi500Pct !== null && csi500Pct <= -3.5) || (chinextPct !== null && chinextPct <= -3.5));
  // RC-2：推力判定必须同锚相干（同一指数的涨幅与量能节奏成对达标），
  // 绝不把 A 指数的缩量上涨与 B 指数的放量下跌拼成“放量上攻”。
  const anchorSamples: AnchorIntradaySample[] = marketAnchors.map(anchor => ({
    ts_code: anchor.ts_code,
    name: anchor.name,
    pct_chg: anchor.pct_chg,
    midday_volume_pace_ratio: anchor.midday_volume_pace_ratio,
  }));
  const anchorThrust = evaluateCoherentAnchorThrust(anchorSamples, {
    minGainPct: DEFAULT_SUSPEND_SELL_ON_RECLAIM.anchor_min_gain_pct,
    minVolPace: DEFAULT_SUSPEND_SELL_ON_RECLAIM.anchor_min_vol_pace,
  });
  // RC-6：昨日盘后日报已把 10 日冰点底座、次日复苏门槛与 FVO 治理写入 v3_cockpit；
  // 午间只叠加“同锚相干放量突刺”实时事实，给出下午严禁低位清仓提示。
  // 旧日报没有该字段时保持 null，不臆造、不改任何已签发阈值。
  const rightSideWatch: Record<string, any> | null = brief?.v3_cockpit?.right_side_inflection_watch
    && typeof brief.v3_cockpit.right_side_inflection_watch === 'object'
    ? brief.v3_cockpit.right_side_inflection_watch as Record<string, any>
    : null;
  // 2. 只有持仓报价全齐才能重估整个账户；成本/昨收只能作为参考，不能当作实时市价。
  const cashCents = summary.totals.cash_cents;
  const wealthCents = summary.totals.wealth_cents;
  const holdingValuation = heldPositions.map(pos => {
    const q = quoteMap.get(pos.ts_code);
    const livePrice = q?.close ?? null;
    const mvCents = livePrice === null ? null : Math.round(livePrice * pos.quantity * 100);
    return { pos, q, livePrice, mvCents };
  });
  const liveHoldingsCents = holdingValuation.reduce<number | null>(
    (total, { mvCents }) => total === null || mvCents === null ? null : total + mvCents, 0,
  );
  const liveTotalAssetsCents = liveHoldingsCents === null ? null : cashCents + wealthCents + liveHoldingsCents;
  // v3.4.1：天天宝理财在策略声明 treat_wealth_as_cash_equivalent 时并入可投资净值；
  // 否则仍按“现金+证券”剔除。与盘后动作引擎共用 riskValuation 单一实现，
  // 避免“盘后含理财、午间不含理财”两套口径制造假回撤/假熔断。
  const liveInvestableNavCents = liveTotalAssetsCents === null ? null : investableNavCents({
    totalAssetsCents: liveTotalAssetsCents,
    wealthCents,
    treatWealthAsCashEquivalent: policy.treat_wealth_as_cash_equivalent,
  });
  const riskAnchor = readRiskAnchor(opts.portfolioDb, account.account_id);
  const hwmNavScope: 'INVESTABLE' | 'TOTAL' = riskAnchor?.hwm_nav_scope === 'INVESTABLE' ? 'INVESTABLE' : 'TOTAL';
  const navForHwmCents = hwmNavScope === 'INVESTABLE' ? liveInvestableNavCents : liveTotalAssetsCents;

  // 用本交易日等价峰值核对实时净值；持久峰值金额与旧日报均不能直接比较。
  const resolvedHwm = resolveIntradayHwm(opts.portfolioDb, opts.marketDb, account.account_id, clock.date_ymd, policy, riskAnchor);
  const positivePeak = (cents: number | null) => cents !== null && Number.isSafeInteger(cents) && cents > 0 ? cents : null;
  const hwmNavCents = positivePeak(resolvedHwm.true_hwm_nav_cents);
  const workHwmNavCents = positivePeak(resolvedHwm.work_hwm_nav_cents);
  const workHwmDate = riskAnchor?.work_hwm_date ?? riskAnchor?.hwm_date ?? null;
  const initialPrincipalCents = riskAnchor?.initial_principal_cents
    ? Number(riskAnchor.initial_principal_cents)
    : 10_000_000;

  let deconcPreemptiveActive: boolean | null = deconcPlan ? null : false;
  if (deconcPlan && navForHwmCents !== null) {
    const holding = holdingValuation.find(h => h.pos.ts_code === deconcPlan.ts_code);
    const liveWeightPct = navForHwmCents > 0 ? roundTo(((holding?.mvCents ?? 0) / navForHwmCents) * 100, 2) : 0;
    const targetKeepShares = deconcPlan.anchor_price_milli > 0
      ? Math.floor(((navForHwmCents * (Number(deconcPlan.target_keep_bps) / 10000)) / (Number(deconcPlan.anchor_price_milli) / 10)) / 100) * 100
      : 0;
    const excessShares = Math.max(0, Math.floor(((holding?.pos.quantity ?? 0) - targetKeepShares) / 100) * 100);
    deconcPreemptiveActive = liveWeightPct > 30 || excessShares >= 100;
  }

  const l1TriggerPct = roundTo(policy.l1_warn_drawdown_bps / 100, 2);
  const l2TriggerPct = deconcPreemptiveActive === null ? null : deconcPreemptiveActive
    ? roundTo(policy.l2_preemptive_deconcentration_trigger_drawdown_bps / 100, 2)
    : roundTo(policy.l2_normal_trigger_drawdown_bps / 100, 2);

  // 回撤口径 SSOT：HARD_STEP_LOCK 用真实峰值，其余模式用工作高水位。
  // 任一峰值不可核验时只报告可核验的一侧，不用另一侧替代风控比较基准。
  const liveDrawdown = navForHwmCents === null ? null : hwmDrawdown({
    hwmNavCents: hwmNavCents ?? workHwmNavCents,
    workHwmNavCents,
    comparisonNavCents: navForHwmCents,
  });
  const liveHwmDrawdownPct = hwmNavCents === null ? null : liveDrawdown?.true_hwm_drawdown_pct ?? null;
  const liveWorkHwmDrawdownPct = workHwmNavCents === null ? null : liveDrawdown?.work_hwm_drawdown_pct ?? null;
  const useWorkHwmComparison = policy.drawdown_control_mode !== 'HARD_STEP_LOCK';
  const referenceHwmCents = useWorkHwmComparison ? workHwmNavCents : hwmNavCents;
  const riskBasisPolicy = resolveV3RiskBasisPolicy(policy);
  const blockedByCurrentRiskBasis = riskBasisPolicy === 'UNSUPPORTED'
    || (riskBasisPolicy === 'PROVENANCE_V1' && referenceHwmCents === null);
  const changedSinceBrief = brief?.v3_cockpit?.router?.risk_evidence_version === 1 && previousOpenDate !== null
    && state.reconstruction?.last_event_date != null && state.reconstruction.last_event_date > previousOpenDate;
  const executionReadiness = blockedByCurrentRiskBasis || changedSinceBrief ? {
    ...readiness,
    state: 'BLOCKED' as const,
    reasons: [...new Set([...readiness.reasons,
      ...(blockedByCurrentRiskBasis ? ['RISK_ANCHOR_UNVERIFIED'] : []),
      ...(changedSinceBrief ? ['ACCOUNT_EVENTS_AFTER_BRIEF'] : []),
    ])],
  } : readiness;
  const blockedByAccountEvidence = brief?.v3_cockpit?.router?.risk_evidence_version === 1 && executionReadiness.state === 'BLOCKED';
  const brokerUnverified = brief?.v3_cockpit?.router?.risk_evidence_version === 1 && executionReadiness.state === 'BROKER_UNVERIFIED';
  const assumedNoNewTradesAdvisory = brokerUnverified && (
    executionReadiness.account_evidence?.assumed_no_new_trades === true
    || executionReadiness.reasons.some(r => COMPLETENESS_DECLARATION_ADVISORY_REASONS.has(r))
  );
  const executionBlockedBy = blockedByCurrentRiskBasis
    ? 'RISK_ANCHOR_UNVERIFIED' as const
    : blockedByAccountEvidence
      ? 'ACCOUNT_EVIDENCE_BLOCKED' as const
      : brokerUnverified
        ? 'BROKER_UNVERIFIED' as const
        : null;
  const rightSideHintZh = rightSideWatch && briefAllowsExecution && heldQuotesComplete && anchorQuotesComplete
    && !blockedByCurrentRiskBasis && !blockedByAccountEvidence
    ? rightSideInflectionWatchHintZh(rightSideWatch as any, { middayCoherentThrust: anchorThrust.triggered })
    : null;

  // 只读技术面背景（T-1 QFQ + 盘中实时距离）：绝不修改 codeSet、不额外抓取行情、不改变 V3.4.1 策略结论。
  const targetCodes = [...new Set([
    ...heldPositions.map(p => p.ts_code),
    ...plannedLegCodes,
    ...extraCodes,
  ].filter(c => VALID_TS_CODE.test(c)))].sort();
  const eodTechnicalAdvisory = buildInstrumentTechnicalContext(opts.marketDb, targetCodes, previousOpenDate);
  const middayTechByCode: Record<string, any> = {};
  for (const tsCode of Object.keys(eodTechnicalAdvisory.by_code)) {
    const eod = eodTechnicalAdvisory.by_code[tsCode];
    const q = quoteMap.get(tsCode);
    const eodRef = readEodRefMetrics(opts.marketDb, tsCode, clock.date_ymd, false);
    const livePrice = q?.close ?? null;
    const livePctChg = q?.pct_chg ?? pctDiff(livePrice, q?.pre_close ?? eod.close_cny);
    const liveVsMa5 = pctDiff(livePrice, eod.ma5_cny);
    const liveVsMa20 = pctDiff(livePrice, eod.ma20_cny);
    const liveVsMa60 = pctDiff(livePrice, eod.ma60_cny);
    const liveAboveMa20 = livePrice !== null && eod.ma20_cny !== null ? livePrice >= eod.ma20_cny : null;
    const liveAboveMa60 = livePrice !== null && eod.ma60_cny !== null ? livePrice >= eod.ma60_cny : null;
    const intradayVolPaceRatio = q?.amount != null && eodRef.avg_amount_20d_qian && eodRef.avg_amount_20d_qian > 0 && volFraction
      ? roundTo((q.amount / volFraction) / eodRef.avg_amount_20d_qian, 2)
      : null;
    const liveBits: string[] = [];
    if (livePrice !== null) {
      liveBits.push(`盘中 ${livePrice}${livePctChg !== null ? ` (${livePctChg >= 0 ? '+' : ''}${livePctChg}%)` : ''}`);
    }
    if (liveVsMa20 !== null) liveBits.push(`较T-1 MA20 ${liveVsMa20 >= 0 ? '+' : ''}${liveVsMa20}%`);
    if (intradayVolPaceRatio !== null) liveBits.push(`量能节奏 ${intradayVolPaceRatio}x`);
    const baseBody = eod.summary_zh.replace(/（仅辅助参考，不改变V3\.4\.1目标）$/, '');
    const combinedSummaryZh = liveBits.length > 0
      ? `${liveBits.join('，')}；T-1 ${baseBody}（仅辅助参考，不改变V3.4.1目标）`
      : eod.summary_zh;
    middayTechByCode[tsCode] = {
      ...eod,
      live_price_cny: livePrice,
      live_pct_chg: livePctChg,
      live_vs_ma5_pct: liveVsMa5,
      live_vs_ma20_pct: liveVsMa20,
      live_vs_ma60_pct: liveVsMa60,
      live_above_ma20: liveAboveMa20,
      live_above_ma60: liveAboveMa60,
      intraday_vol_pace_ratio: intradayVolPaceRatio,
      eod_technical_regime: eod.technical_regime,
      eod_ret_5d_pct: eod.ret_5d_pct,
      eod_ret_20d_pct: eod.ret_20d_pct,
      eod_rel_csi300_20d_pct: eod.rel_csi300_20d_pct,
      summary_zh: combinedSummaryZh,
    };
  }
  const liveReferenceDrawdownPct = useWorkHwmComparison ? liveWorkHwmDrawdownPct : liveHwmDrawdownPct;
  const liveReferenceDrawdownBps = liveReferenceDrawdownPct === null ? undefined
    : useWorkHwmComparison ? liveDrawdown?.work_hwm_drawdown_bps : liveDrawdown?.true_hwm_drawdown_bps;

  // v3.4.1 三档缓冲：-8% -> 50%、-11% -> 25%、-13.5% -> 10% 熔断锁（锁线跟随 L2 触发值）。
  // 熔断后权益上限与路由同口径：重仓换马期用 0% 清零线，常态用 10% 生命线。
  const postBreakerEquityBps = deconcPreemptiveActive === null ? null : deconcPreemptiveActive
    ? policy.l2_deconcentration_post_breaker_equity_bps
    : policy.l2_normal_post_breaker_equity_bps;
  const gradualBuffers = gradualDrawdownBuffers(policy);
  const gradualResolution = liveReferenceDrawdownBps !== undefined && l2TriggerPct !== null && postBreakerEquityBps !== null
    ? resolveGradualDrawdownStage(liveReferenceDrawdownBps, {
        ...gradualBuffers,
        lock: { trigger_bps: Math.round(l2TriggerPct * 100), cap_bps: postBreakerEquityBps },
      })
    : null;

  const lifelineNavCents = l2TriggerPct === null ? null : computeLifelineNavCents(referenceHwmCents, Math.round(l2TriggerPct * 100));

  let liveBreakerAlert: 'BREACHED_L2' | 'NEAR_L2' | 'BREACHED_L1' | 'NEAR_L1' | 'NORMAL' | null = null;
  if (liveReferenceDrawdownPct !== null && l2TriggerPct !== null) {
    if (liveReferenceDrawdownPct >= l2TriggerPct) liveBreakerAlert = 'BREACHED_L2';
    else if (liveReferenceDrawdownPct >= l2TriggerPct - 2) liveBreakerAlert = 'NEAR_L2';
    else if (liveReferenceDrawdownPct >= l1TriggerPct) liveBreakerAlert = 'BREACHED_L1';
    else if (liveReferenceDrawdownPct >= l1TriggerPct - 2) liveBreakerAlert = 'NEAR_L1';
    else liveBreakerAlert = 'NORMAL';
  }
  const persistedL2Locked = riskAnchor?.circuit_breaker_status === 'L2_LOCKED'
    && (riskBasisPolicy !== 'UNSUPPORTED' || riskAnchor.updated_at <= clock.date_ymd);
  const liveDrawdownStage = persistedL2Locked
    ? 'L2_LOCKED'
    : policy.drawdown_control_mode === 'TWO_STAGE_GRADUAL'
      ? gradualResolution?.stage ?? null
      : liveBreakerAlert === null
        ? null
        : liveBreakerAlert === 'BREACHED_L2'
          ? 'L2_LOCKED'
          : liveBreakerAlert === 'BREACHED_L1' || liveBreakerAlert === 'NEAR_L1' || liveBreakerAlert === 'NEAR_L2'
            ? 'L1_WARN'
            : 'NORMAL';
  const gradualBufferView = policy.drawdown_control_mode === 'TWO_STAGE_GRADUAL'
    ? [
        { stage: 'STAGE1_CAP_50', trigger_drawdown_pct: roundTo(gradualBuffers.stage1.trigger_bps / 100, 2), equity_cap_pct: roundTo(gradualBuffers.stage1.cap_bps / 100, 2) },
        { stage: 'STAGE2_CAP_25', trigger_drawdown_pct: roundTo(gradualBuffers.stage2.trigger_bps / 100, 2), equity_cap_pct: roundTo(gradualBuffers.stage2.cap_bps / 100, 2) },
        { stage: 'L2_LOCKED', trigger_drawdown_pct: l2TriggerPct, equity_cap_pct: postBreakerEquityBps === null ? null : roundTo(postBreakerEquityBps / 100, 2) },
      ]
    : null;

  const toPrincipalGapCents = liveTotalAssetsCents === null ? null : Math.max(0, initialPrincipalCents - liveTotalAssetsCents);
  const toPrincipalReturnPct = liveTotalAssetsCents === null || toPrincipalGapCents === null ? null
    : liveTotalAssetsCents > 0 && toPrincipalGapCents > 0 ? roundTo((toPrincipalGapCents / liveTotalAssetsCents) * 100, 2) : 0;

  // 3. 昨夜日报动作盘中核对（双向护栏：买入防追高 +2%/溢价 +2.5%/净值滞后 3 日；
  //    防御与收敛卖出在盘中推力反转收复 20 日线时暂停，等 14:45–15:00 收盘确认）
  const plannedActionsCheck = plannedActions.map(act => {
    const sourceLegs = actionLegs(act);
    // 多腿动作（如融资卖出+买入）不能在任一腿不可执行或缺行情时拆开复核。
    const actionExecutable = sourceLegs.every(leg => leg?.executable === true);
    const actionQuotesComplete = sourceLegs.every(leg => quoteMap.has(legCode(leg)));
    const legs = sourceLegs.map(leg => {
      const tsCode = legCode(leg);
      const q = quoteMap.get(tsCode);
      const briefExecutable = briefAllowsExecution && leg?.executable === true;
      const blockedCheck = !briefAllowsExecution ? 'BRIEF_NOT_ACTIONABLE'
        : blockedByCurrentRiskBasis ? 'RISK_ANCHOR_UNVERIFIED'
        : blockedByAccountEvidence ? 'ACCOUNT_EVIDENCE_BLOCKED'
        : brokerUnverified ? 'BROKER_UNVERIFIED'
        : !briefExecutable ? 'LEG_NOT_EXECUTABLE'
        : !actionExecutable ? 'ACTION_NOT_EXECUTABLE'
        : !q ? 'QUOTE_MISSING'
        : !heldQuotesComplete ? 'ACCOUNT_QUOTES_INCOMPLETE'
        : !anchorQuotesComplete ? 'ANCHOR_QUOTES_INCOMPLETE'
        : !actionQuotesComplete ? 'ACTION_QUOTES_INCOMPLETE'
        : null;
      // 券商可用资金未核验（BROKER_UNVERIFIED）只阻断“直接下单许可”，
      // 不得静默吞掉盘中防追高、溢价红灯或推力反转等实时风控监测。
      const monitoringBlockedCheck = !briefAllowsExecution ? 'BRIEF_NOT_ACTIONABLE'
        : blockedByCurrentRiskBasis ? 'RISK_ANCHOR_UNVERIFIED'
        : blockedByAccountEvidence ? 'ACCOUNT_EVIDENCE_BLOCKED'
        : !briefExecutable ? 'LEG_NOT_EXECUTABLE'
        : !actionExecutable ? 'ACTION_NOT_EXECUTABLE'
        : !q ? 'QUOTE_MISSING'
        : !heldQuotesComplete ? 'ACCOUNT_QUOTES_INCOMPLETE'
        : !anchorQuotesComplete ? 'ANCHOR_QUOTES_INCOMPLETE'
        : !actionQuotesComplete ? 'ACTION_QUOTES_INCOMPLETE'
        : null;
      const refPrice = Number.isFinite(leg?.price_milli) ? roundTo(Number(leg.price_milli) / 1000, 4) : null;
      const livePrice = q?.close ?? null;
      const gapFromRefPct = pctDiff(livePrice, refPrice);
      const openGapPct = pctDiff(q?.open ?? null, q?.pre_close ?? refPrice);
      const side = String(leg?.side ?? '').toUpperCase() === 'BUY' ? 'BUY' : 'SELL';
      const isEtf = isEtfOrFundCode(tsCode);
      const nav = isEtf ? readLatestFundNav(opts.marketDb, tsCode, clock.date_ymd) : null;
      const livePremiumPct = nav ? pctDiff(livePrice, nav.unit_nav) : null;
      // 护栏随腿持久化；旧日报缺字段时按方向与原因码回退 v3.4.1 缺省阈值（向后兼容）。
      const guard = executionGuardForLeg({ side, reason: leg?.reason ?? null, execution_guard: leg?.execution_guard });
      const buyThresholds = guard?.buy ?? DEFAULT_BUY_EXECUTION_GUARD;
      const premiumBlocked = Boolean(
        (livePremiumPct !== null && livePremiumPct > buyThresholds.max_etf_premium_pct)
        || (nav?.lag_trade_days !== null && nav?.lag_trade_days !== undefined && nav.lag_trade_days > buyThresholds.max_nav_lag_trade_days),
      );

      const buyEval = monitoringBlockedCheck === null && side === 'BUY'
        ? evaluateBuyExecutionGuard({
            livePriceCny: livePrice,
            refPriceCny: refPrice,
            isEtf,
            nav: nav ? { unit_nav: nav.unit_nav, lag_trade_days: nav.lag_trade_days } : null,
            guard: guard?.buy ?? buyExecutionGuard(),
          })
        : null;
      let sellMa20Cny: number | null = null;
      let sellPreCloseCny: number | null = null;
      let sellInstrumentPctChg: number | null = null;
      let sellInstrumentCounterattackOk = false;
      const sellEval = monitoringBlockedCheck === null && side === 'SELL' && guard?.sell
        ? (() => {
            const eod = readEodRefMetrics(opts.marketDb, tsCode, clock.date_ymd, false);
            sellMa20Cny = eod.ma20_cny;
            sellPreCloseCny = q?.pre_close ?? eod.last_close_cny;
            sellInstrumentPctChg = q?.pct_chg ?? pctDiff(livePrice, sellPreCloseCny);
            const evaluated = evaluateSuspendSellGuard({
              livePriceCny: livePrice,
              ma20Cny: eod.ma20_cny,
              openCny: q?.open ?? null,
              preCloseCny: sellPreCloseCny,
              instrumentPctChg: sellInstrumentPctChg,
              anchors: anchorSamples,
              guard: guard.sell,
            });
            sellInstrumentCounterattackOk = evaluated.instrument_counterattack_ok;
            return evaluated;
          })()
        : null;

      const monitoringCheck = monitoringBlockedCheck ?? buyEval?.status ?? sellEval?.status ?? 'SELL_CHECK_ORDER';
      const executionCheck = blockedCheck ?? monitoringCheck;

      const sellSuspend = guard?.sell?.suspend_sell_on_reclaim ?? null;
      const guardDistance = side === 'BUY'
        ? {
            headroom_to_chase_limit_pct: gapFromRefPct !== null ? roundTo(buyThresholds.max_ref_gap_pct - gapFromRefPct, 2) : null,
            headroom_to_etf_premium_limit_pct: isEtf && livePremiumPct !== null
              ? roundTo(buyThresholds.max_etf_premium_pct - livePremiumPct, 2)
              : null,
          }
        : (() => {
            const sellEodForDistance = sellEval
              ? { ma20_cny: sellMa20Cny, last_close_cny: sellPreCloseCny }
              : readEodRefMetrics(opts.marketDb, tsCode, clock.date_ymd, false);
            const preCloseForDistance = q?.pre_close ?? sellEodForDistance.last_close_cny;
            const pctChgForDistance = q?.pct_chg ?? pctDiff(livePrice, preCloseForDistance);
            const anchorPcts = anchorSamples.map(a => a.pct_chg).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
            const anchorPaces = anchorSamples.map(a => a.midday_volume_pace_ratio).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
            return {
              mode: sellSuspend?.mode ?? null,
              distance_to_reclaim_ma20_pct: pctDiff(sellEodForDistance.ma20_cny, livePrice),
              distance_to_rebound_trigger_pct: sellSuspend?.mode === 'PORTFOLIO_THRUST_HOLD_UNTIL_CLOSE' && pctChgForDistance !== null
                ? roundTo(sellSuspend.min_intraday_rebound_pct - pctChgForDistance, 2)
                : null,
              is_true_yang_bar: Boolean(
                livePrice !== null && livePrice > 0
                && q?.open != null && q.open > 0
                && preCloseForDistance !== null && preCloseForDistance > 0
                && livePrice >= q.open && livePrice > preCloseForDistance,
              ),
              anchor_max_pct_chg: anchorPcts.length ? roundTo(Math.max(...anchorPcts), 2) : null,
              anchor_max_vol_pace: anchorPaces.length ? roundTo(Math.max(...anchorPaces), 2) : null,
              anchor_min_gain_pct: sellSuspend?.anchor_min_gain_pct ?? null,
              anchor_min_vol_pace: sellSuspend?.anchor_min_vol_pace ?? null,
              strongest_coherent_anchor: (sellEval?.anchor_thrust ?? anchorThrust).strongest_coherent_pair ?? null,
            };
          })();

      return {
        side,
        ts_code: tsCode,
        name: q?.name || leg?.name || tsCode,
        quantity: Number(leg?.quantity ?? 0),
        ref_price_cny: refPrice,
        live_price_cny: livePrice,
        quote_date: q?.trade_date ?? null,
        quote_time: q?.quote_time ?? null,
        gap_from_ref_pct: gapFromRefPct,
        open_gap_pct: openGapPct,
        live_est_amount_cents: livePrice !== null && Number.isFinite(leg?.quantity) ? Math.round(livePrice * Number(leg.quantity) * 100) : null,
        unit_nav: nav?.unit_nav ?? null,
        nav_date: nav?.nav_date ?? null,
        nav_lag_trade_days: nav?.lag_trade_days ?? null,
        live_premium_pct: livePremiumPct,
        premium_blocked: isEtf ? premiumBlocked : false,
        brief_executable: briefExecutable,
        execution_check: executionCheck as string,
        monitoring_check: monitoringCheck as string,
        execution_blocked_by: executionBlockedBy,
        execution_guard: guard ?? null,
        guard_distance: guardDistance,
        technical_context: middayTechByCode[tsCode] ?? null,
        ...(side === 'BUY'
          ? {
              deferred_by_sell_legs: [] as string[],
              defer_reason_zh: null as string | null,
            }
          : {}),
        ...(side === 'SELL'
          ? {
              ma20_cny: sellMa20Cny,
              pre_close_cny: sellPreCloseCny,
              instrument_pct_chg: sellInstrumentPctChg,
              reclaim_ma20: sellEval?.reclaim_ma20 ?? false,
              instrument_counterattack_ok: sellInstrumentCounterattackOk,
              sell_suspend_mode: sellEval?.mode ?? null,
              anchor_thrust: sellEval?.anchor_thrust ?? anchorThrust,
              // 旧字段名保留为“同锚合格观测”的诊断值：只有同一锚点涨幅+量能同时达标才非空，
              // 绝不跨锚各取最大值拼凑。
              anchor_max_gain_pct: (sellEval?.anchor_thrust ?? anchorThrust).qualifying_anchor_gain_pct,
              anchor_max_vol_pace: (sellEval?.anchor_thrust ?? anchorThrust).qualifying_anchor_vol_pace,
              suspend_sell_on_thrust_reversal: sellEval?.suspended ?? false,
              suspend_reason_zh: sellEval?.instruction_zh ?? null,
            }
          : {}),
      };
    });
    return {
      priority: act?.priority ?? null,
      code: act?.code ?? null,
      kind: act?.kind ?? null,
      title: act?.title ?? null,
      legs,
    };
  });

  // B-02：若日报内任一融资/减仓 SELL 腿触发盘中推力反转暂停，依赖卖出的 WITHIN_BUY_ZONE 买入腿同步顺延。
  const suspendedExecutionSellCodes = plannedActionsCheck
    .flatMap(act => act.legs.filter(l => l.side === 'SELL' && l.execution_check === 'SUSPEND_SELL_ON_THRUST_REVERSAL').map(l => l.ts_code));
  const suspendedMonitoringSellCodes = plannedActionsCheck
    .flatMap(act => act.legs.filter(l => l.side === 'SELL' && l.monitoring_check === 'SUSPEND_SELL_ON_THRUST_REVERSAL').map(l => l.ts_code));
  if (suspendedExecutionSellCodes.length > 0 || suspendedMonitoringSellCodes.length > 0) {
    const uniqueExecCodes = [...new Set(suspendedExecutionSellCodes)];
    const uniqueMonCodes = [...new Set(suspendedMonitoringSellCodes)];
    for (const act of plannedActionsCheck) {
      for (const leg of act.legs) {
        if (leg.side !== 'BUY') continue;
        if (uniqueExecCodes.length > 0 && leg.execution_check === 'WITHIN_BUY_ZONE') {
          leg.execution_check = 'DEFER_BUY_PENDING_SELL_EXECUTION';
          leg.deferred_by_sell_legs = uniqueExecCodes;
          leg.defer_reason_zh = `因卖出腿 ${uniqueExecCodes.join('、')} 触发盘中推力反转暂停，依赖买入腿同步顺延至卖出确认后再执行。`;
        }
        if (uniqueMonCodes.length > 0 && leg.monitoring_check === 'WITHIN_BUY_ZONE') {
          leg.monitoring_check = 'DEFER_BUY_PENDING_SELL_EXECUTION';
          if (!leg.deferred_by_sell_legs?.length) leg.deferred_by_sell_legs = uniqueMonCodes;
          if (!leg.defer_reason_zh) {
            leg.defer_reason_zh = `因卖出腿 ${uniqueMonCodes.join('、')} 触发盘中推力反转暂停，依赖买入腿同步顺延至卖出确认后再执行。`;
          }
        }
      }
    }
  }

  // 4. 持仓午间防线巡检
  const pendingTranche = deconcTranches.find(t => t.status === 'PENDING' || t.status === 'TRIGGERED') ?? null;
  const holdingsCheck = holdingValuation.map(({ pos, q, livePrice, mvCents }) => {
    const eod = readEodRefMetrics(opts.marketDb, pos.ts_code, clock.date_ymd, false);
    const isEtf = isEtfOrFundCode(pos.ts_code);
    const nav = isEtf ? readLatestFundNav(opts.marketDb, pos.ts_code, clock.date_ymd) : null;
    const dilutedCost = briefDilutedCost.get(pos.ts_code) ?? roundTo(pos.ref_cost_milli / 1000, 3);
    const liveWeightPct = mvCents === null || navForHwmCents === null
      ? null
      : navForHwmCents > 0 ? roundTo((mvCents / navForHwmCents) * 100, 2) : 0;
    const hardStopMilli = stopMap.get(pos.ts_code) ?? (!isEtf ? Math.round(dilutedCost * 1000 * 0.92) : null);
    const hardStopCny = hardStopMilli ? roundTo(hardStopMilli / 1000, 3) : null;

    const flags: string[] = [];
    if (livePrice !== null && !isEtf && hardStopCny !== null && livePrice <= hardStopCny) {
      flags.push('STOP_BREACHED_INTRADAY_WATCH_CLOSE');
    }
    if (livePrice !== null && !isEtf && eod.ma20_cny !== null && livePrice < eod.ma20_cny) {
      flags.push('BELOW_MA20_WATCH_CLOSE');
    }

    let deconcLevels: Record<string, any> | null = null;
    if (deconcPlan && pos.ts_code === deconcPlan.ts_code) {
      const refMilli = Number(deconcPlan.last_exec_price_milli ?? deconcPlan.anchor_price_milli);
      const supportFloor = deconcPlan.support_floor_milli ? roundTo(Number(deconcPlan.support_floor_milli) / 1000, 3) : null;
      const deepBreak = supportFloor !== null ? roundTo(supportFloor * 0.96, 3) : null;
      const rebound8Pct = roundTo((refMilli * 1.08) / 1000, 3);
      if (livePrice !== null && supportFloor !== null && livePrice < supportFloor) {
        flags.push(deepBreak !== null && livePrice <= deepBreak ? 'DEEP_BELOW_SUPPORT_FLOOR' : 'BELOW_SUPPORT_FLOOR_WATCH_CLOSE');
      }
      if (livePrice !== null && livePrice >= rebound8Pct) flags.push('ABOVE_REBOUND_8PCT_TARGET');
      if (liveWeightPct !== null && liveWeightPct >= 34) flags.push('OVERWEIGHT_DRIFT_34PCT');
      deconcLevels = {
        plan_mode: deconcPlan.plan_mode,
        reference_price_cny: roundTo(refMilli / 1000, 3),
        rebound_8pct_target_cny: rebound8Pct,
        support_floor_cny: supportFloor,
        deep_break_cny: deepBreak,
        drift_harvest_trigger_pct: 34,
        next_tranche: pendingTranche ? {
          tranche_no: pendingTranche.tranche_no,
          status: pendingTranche.status,
          planned_shares: pendingTranche.planned_shares,
          trigger_reason: pendingTranche.trigger_reason ?? null,
        } : null,
      };
    }

    return {
      ts_code: pos.ts_code,
      name: q?.name || pos.name,
      is_etf: isEtf,
      quantity: pos.quantity,
      price_source: q ? 'tencent_live' : null,
      quote_date: q?.trade_date ?? null,
      quote_time: q?.quote_time ?? null,
      live_price_cny: livePrice,
      pct_chg: q?.pct_chg ?? null,
      live_market_value_cents: mvCents,
      live_weight_pct: liveWeightPct,
      diluted_cost_cny: dilutedCost,
      unrealized_pnl_pct: pctDiff(livePrice, dilutedCost),
      ma5_cny: eod.ma5_cny,
      ma20_cny: eod.ma20_cny,
      ma60_cny: eod.ma60_cny,
      dist_to_ma20_pct: pctDiff(livePrice, eod.ma20_cny),
      hard_stop_cny: hardStopCny,
      dist_to_hard_stop_pct: pctDiff(livePrice, hardStopCny),
      unit_nav: nav?.unit_nav ?? null,
      nav_date: nav?.nav_date ?? null,
      etf_live_premium_pct: nav ? pctDiff(livePrice, nav.unit_nav) : null,
      deconcentration_levels: deconcLevels,
      intraday_flags: flags,
      execution_blocked_by: executionBlockedBy,
      technical_regime: middayTechByCode[pos.ts_code]?.eod_technical_regime ?? null,
      technical_summary_zh: middayTechByCode[pos.ts_code]?.summary_zh ?? null,
    };
  });

  // 5. 跨境 ETF 实时溢价监控
  const crossBorderCheck = crossBorderMonitors.map(cb => {
    const tsCode = String(cb?.ts_code ?? '').trim().toUpperCase();
    const q = quoteMap.get(tsCode);
    const nav = readLatestFundNav(opts.marketDb, tsCode, clock.date_ymd);
    const livePrice = q?.close ?? null;
    const livePremiumPct = nav ? pctDiff(livePrice, nav.unit_nav) : null;
    const lagDays = nav?.lag_trade_days ?? null;
    const blocked = Boolean((livePremiumPct !== null && livePremiumPct > 2.5) || (lagDays !== null && lagDays > 3));
    return {
      ts_code: tsCode,
      name: q?.name || cb?.name || tsCode,
      live_price_cny: livePrice,
      quote_date: q?.trade_date ?? null,
      unit_nav: nav?.unit_nav ?? cb?.unit_nav ?? null,
      nav_date: nav?.nav_date ?? cb?.nav_date ?? null,
      nav_lag_trade_days: lagDays,
      live_premium_pct: livePremiumPct,
      premium_blocked: blocked,
    };
  });

  // 6. 额外自选查询标的
  const extraWatch = extraCodes.map(tsCode => {
    const q = quoteMap.get(tsCode);
    const isEtf = isEtfOrFundCode(tsCode);
    const eod = readEodRefMetrics(opts.marketDb, tsCode, clock.date_ymd, false);
    const nav = isEtf ? readLatestFundNav(opts.marketDb, tsCode, clock.date_ymd) : null;
    const livePrice = q?.close ?? null;
    return {
      ts_code: tsCode,
      name: q?.name || tsCode,
      is_etf: isEtf,
      live_price_cny: livePrice,
      pct_chg: q?.pct_chg ?? null,
      quote_date: q?.trade_date ?? null,
      quote_time: q?.quote_time ?? null,
      ma5_cny: eod.ma5_cny,
      ma20_cny: eod.ma20_cny,
      dist_to_ma20_pct: pctDiff(livePrice, eod.ma20_cny),
      unit_nav: nav?.unit_nav ?? null,
      live_premium_pct: nav ? pctDiff(livePrice, nav.unit_nav) : null,
    };
  });

  // 7. 下午重点核对清单
  const checklist: string[] = [];
  if (!quoteFreshForToday) {
    checklist.push(`腾讯行情没有可用的今日（${clock.date_ymd}）报价，不使用旧报价生成盘中核对。`);
  }
  if (!heldQuotesComplete) {
    checklist.push(`持仓今日报价缺失（${heldQuoteCoverage.missing_codes.join('、')}）：实时净值和账户回撤不可用，不提供计划执行核对。`);
  }
  if (referenceHwmCents === null) {
    checklist.push('无法核验本交易日的等价高水位，实时参考回撤及熔断预警不可用。');
  }
  if (!anchorQuotesComplete) {
    checklist.push(`指数锚点今日报价缺失（${anchorQuoteCoverage.missing_codes.join('、')}）：盘中风险观测不完整，不提供计划执行核对。`);
  }
  if (!brief) {
    checklist.push('没有与本账户和本交易日匹配的上一交易日日报，不提供计划执行核对。');
  } else if (!briefAllowsExecution) {
    checklist.push('上一交易日日报不可执行，计划腿仅供参考。');
  } else if (blockedByCurrentRiskBasis || blockedByAccountEvidence) {
    checklist.push('账户或高水位证据待核验，盘中报价仅供观察。');
  } else if (brokerUnverified) {
    checklist.push('策略候选已生成，但券商可用资金和可卖数量未核验；当前仅供观察。');
    if (assumedNoNewTradesAdvisory) {
      const declaredThrough = executionReadiness.account_evidence?.event_completeness?.reported_events_through ?? '未申报';
      checklist.push(`账本完整性提示（已申报至：${declaredThrough}）：默认按期间无新交易生成监控；若有真实成交请先补录，或可选运行 portfolio-confirm-no-trades 完成审计确认。`);
    }
  } else {
    if (plannedQuoteCoverage.missing_codes.length) {
      checklist.push(`部分计划腿缺少今日报价（${plannedQuoteCoverage.missing_codes.join('、')}），相应动作仅供参考。`);
    }
    if (plannedActionsCheck.some(act => act.legs.some(leg => !leg.brief_executable))) {
      checklist.push('日报未标记为可执行的计划腿及其所属动作仅供参考。');
    }
  }
  if (extremeCrashWarning) {
    checklist.push(`⚠️ 大盘触发单日暴跌预警（沪深300 ${hs300Pct ?? '未知'}% / 中证500 ${csi500Pct ?? '未知'}% / 创业板指 ${chinextPct ?? '未知'}%），暂停主动新增风险仓位，尾盘优先控险。`);
  }
  if (rightSideHintZh) {
    checklist.push(`🎯 ${rightSideHintZh}`);
  }
  if (persistedL2Locked) {
    checklist.push('⚠️ 账户已记录 L2 熔断锁；午间只读核对不会解除该锁。');
  }
  if (liveBreakerAlert === 'BREACHED_L2' || liveBreakerAlert === 'NEAR_L2') {
    checklist.push(`⚠️ 实时${useWorkHwmComparison ? '工作高水位' : '动态高水位'}回撤 ${liveReferenceDrawdownPct}%（当前 L2 熔断线 ${l2TriggerPct}%），请紧盯生命线 ¥${lifelineNavCents !== null ? (lifelineNavCents / 100).toFixed(2) : '-'}。`);
  } else if (liveBreakerAlert === 'BREACHED_L1' || liveBreakerAlert === 'NEAR_L1') {
    const stageText = liveDrawdownStage === 'STAGE2_CAP_25'
      ? `已进入第二档渐进压降（权益上限 ${roundTo(policy.drawdown_stage2_cap_bps / 100, 2)}%）`
      : liveDrawdownStage === 'STAGE1_CAP_50'
        ? `已进入第一档渐进压降（权益上限 ${roundTo(policy.drawdown_stage1_cap_bps / 100, 2)}%）`
        : `接近/触及第一级 ${l1TriggerPct}% 警戒线`;
    checklist.push(`⚠️ 实时${useWorkHwmComparison ? '工作高水位' : '动态高水位'}回撤 ${liveReferenceDrawdownPct}%（${stageText}），暂勿新开个股仓位。`);
  }
  const monitoringTagZh = brokerUnverified
    ? '（仅盘中监控提示，执行门控：BROKER_UNVERIFIED）'
    : '';
  for (const act of plannedActionsCheck) {
    for (const leg of act.legs) {
      const checkForAlert = leg.monitoring_check ?? leg.execution_check;
      if (checkForAlert === 'SKIP_CHASE_ABOVE_2PCT') {
        checklist.push(`🚫 昨夜计划买入 ${leg.ts_code}（${leg.name}）实时高开/涨幅达 +${leg.gap_from_ref_pct}%（超过 +${leg.execution_guard?.buy?.max_ref_gap_pct ?? 2}% 阈值），按纪律放弃追高${monitoringTagZh}。`);
      } else if (checkForAlert === 'BLOCKED_ETF_PREMIUM_OR_STALE_NAV') {
        checklist.push(`🚫 计划买入 ${leg.ts_code} 触发溢价/净值滞后红灯（溢价 ${leg.live_premium_pct ?? '未知'}%，滞后 ${leg.nav_lag_trade_days ?? '未知'} 日；上限 +${leg.execution_guard?.buy?.max_etf_premium_pct ?? 2.5}% / ${leg.execution_guard?.buy?.max_nav_lag_trade_days ?? 3} 日），严禁买入${monitoringTagZh}。`);
      } else if (checkForAlert === 'SUSPEND_SELL_ON_THRUST_REVERSAL') {
        checklist.push(`⏸️ 防御性卖出 ${leg.ts_code}（${leg.name}）触发盘中推力反转暂停：${leg.suspend_reason_zh}${monitoringTagZh}`);
      } else if (checkForAlert === 'DEFER_BUY_PENDING_SELL_EXECUTION') {
        checklist.push(`⏸️ 计划买入 ${leg.ts_code}（${leg.name}）因卖出腿 ${(leg.deferred_by_sell_legs ?? []).join('、')} 暂缓而同步顺延${monitoringTagZh}。`);
      }
    }
  }
  // 单标的有效报价仍保留在 holdings_check；账户估值不完整或硬证据阻塞时不生成持仓操作提示（BROKER_UNVERIFIED 仍提示盘中风控警报）。
  for (const h of heldQuotesComplete && !blockedByCurrentRiskBasis && !blockedByAccountEvidence ? holdingsCheck : []) {
    if (h.intraday_flags.includes('STOP_BREACHED_INTRADAY_WATCH_CLOSE')) {
      checklist.push(`🔎 持仓 ${h.ts_code} 盘中跌破 -8% 硬止损参考位（¥${h.hard_stop_cny}），若 14:45–15:00 未收回按规则执行止损/次日离场${monitoringTagZh}。`);
    }
    if (h.intraday_flags.includes('BELOW_MA20_WATCH_CLOSE')) {
      checklist.push(`🔎 持仓个股 ${h.ts_code} 盘中低于 MA20（¥${h.ma20_cny}），以 14:50 收盘确认是否有效跌破，不建议 13:00 盲目市价情绪化割肉${monitoringTagZh}。`);
    }
    if (h.intraday_flags.includes('DEEP_BELOW_SUPPORT_FLOOR')) {
      checklist.push(`⚠️ ${h.ts_code} 盘中深穿 0.780 箱体下方 4% 防守线（<= ¥${h.deconcentration_levels?.deep_break_cny}），尾盘若仍处于该位下方按降浓预案执行减仓${monitoringTagZh}。`);
    } else if (h.intraday_flags.includes('BELOW_SUPPORT_FLOOR_WATCH_CLOSE')) {
      checklist.push(`🔎 ${h.ts_code} 盘中位于箱体防守位 ¥${h.deconcentration_levels?.support_floor_cny} 下方，留意 14:45 能否收回（当前第 ${h.deconcentration_levels?.next_tranche?.tranche_no ?? '-'} 批 ${h.deconcentration_levels?.next_tranche?.planned_shares ?? '-'} 份）${monitoringTagZh}。`);
    }
    if (h.intraday_flags.includes('ABOVE_REBOUND_8PCT_TARGET')) {
      checklist.push(`🎯 ${h.ts_code} 实时价格 ¥${h.live_price_cny} 已触及反弹 +8% 兑现参考位（¥${h.deconcentration_levels?.rebound_8pct_target_cny}），可评估分批高抛降浓${monitoringTagZh}。`);
    }
  }
  if (!checklist.length) {
    checklist.push('当前没有新增盘中预警；请在 14:45 复核收盘确认线。');
  }

  return {
    schema: MIDDAY_CHECK_SCHEMA,
    status: !quoteFreshForToday ? 'QUOTE_UNAVAILABLE'
      : !heldQuotesComplete || !anchorQuotesComplete || plannedQuoteCoverage.missing_codes.length || cal.isOpen !== true
        || referenceHwmCents === null ? 'DEGRADED' : 'OK',
    read_only: true,
    shanghai_date: clock.date_ymd,
    shanghai_time: clock.iso_shanghai,
    is_trade_day: cal.isOpen,
    session_phase: sessionPhase,
    // 兼容旧字段的“至少一条”语义；实际覆盖率以下列分类为准。
    quote_fresh_for_today: quoteFreshForToday,
    quote_coverage: { holdings: heldQuoteCoverage, market_anchors: anchorQuoteCoverage, planned_legs: plannedQuoteCoverage },
    account_id: account.account_id,
    policy_version: policy.version,
    latest_brief_date: brief?.as_of_trade_date ?? null,
    latest_brief_status: brief?.status ?? null,
    latest_brief_actionable: briefAllowsExecution,
    execution_readiness: executionReadiness,
    latest_brief_regime: brief?.v3_cockpit?.market_regime?.regime ?? null,
    latest_brief_regime_label_zh: brief?.v3_cockpit?.market_regime?.regime_label_zh ?? null,
    market_anchors: marketAnchors,
    anchor_thrust: anchorThrust,
    ...(rightSideWatch && referenceHwmCents !== null
      ? {
          right_side_inflection_watch: {
            ...rightSideWatch,
            midday_coherent_thrust: anchorThrust.triggered,
            midday_hint_zh: rightSideHintZh,
          },
        }
      : {}),
    extreme_crash_warning: extremeCrashWarning,
    live_account: {
      live_holdings_value_cents: liveHoldingsCents,
      cash_cents: cashCents,
      wealth_cents: wealthCents,
      treat_wealth_as_cash_equivalent: policy.treat_wealth_as_cash_equivalent,
      live_total_assets_cents: liveTotalAssetsCents,
      live_investable_nav_cents: liveInvestableNavCents,
      risk_measurement_start_trade_date: executionReadiness.account_evidence.risk_measurement_start_trade_date,
      risk_anchor_status: referenceHwmCents === null ? 'UNVERIFIED' : 'VERIFIED',
      hwm_nav_scope: referenceHwmCents === null ? null : hwmNavScope,
      nav_for_hwm_cents: referenceHwmCents === null ? null : navForHwmCents,
      /** 本交易日份额口径下的等价峰值，不是锚点日原始金额。 */
      hwm_nav_cents: hwmNavCents,
      hwm_date: hwmNavCents === null ? null : riskAnchor?.hwm_date ?? null,
      /** 真实峰值回撤（展示口径，永不被工作峰值覆盖）。 */
      live_hwm_drawdown_pct: liveHwmDrawdownPct,
      drawdown_control_mode: policy.drawdown_control_mode,
      drawdown_reference: useWorkHwmComparison ? 'WORK_HWM' : 'TRUE_PEAK',
      live_reference_drawdown_pct: liveReferenceDrawdownPct,
      circuit_breaker_status: persistedL2Locked ? 'L2_LOCKED' : referenceHwmCents === null ? null : riskAnchor?.circuit_breaker_status ?? null,
      locked_until_trade_date: persistedL2Locked ? riskAnchor?.locked_until_trade_date ?? null : null,
      drawdown_control_stage: liveDrawdownStage,
      gradual_drawdown_buffers: gradualBufferView,
      work_hwm_nav_cents: workHwmNavCents,
      work_hwm_date: workHwmNavCents === null ? null : workHwmDate,
      live_work_hwm_drawdown_pct: liveWorkHwmDrawdownPct,
      deconcentration_preemptive_active: deconcPreemptiveActive,
      l1_trigger_pct: l1TriggerPct,
      l2_trigger_pct: l2TriggerPct,
      lifeline_nav_cents: lifelineNavCents,
      distance_to_l1_pct: liveReferenceDrawdownPct !== null ? roundTo(l1TriggerPct - liveReferenceDrawdownPct, 2) : null,
      distance_to_l2_pct: liveReferenceDrawdownPct !== null && l2TriggerPct !== null ? roundTo(l2TriggerPct - liveReferenceDrawdownPct, 2) : null,
      live_breaker_alert: liveBreakerAlert,
      initial_principal_cents: initialPrincipalCents,
      to_principal_gap_cents: toPrincipalGapCents,
      to_principal_return_needed_pct: toPrincipalReturnPct,
    },
    planned_actions_check: plannedActionsCheck,
    planned_actions_source: plannedActionsSource,
    planned_actions_total_count: plannedActions.length,
    holdings_check: holdingsCheck,
    cross_border_check: crossBorderCheck,
    extra_watch: extraWatch,
    technical_context: {
      schema: eodTechnicalAdvisory.schema,
      advisory_only: true as const,
      affects_v341_orders: false as const,
      as_of_trade_date: eodTechnicalAdvisory.as_of_trade_date,
      live_trade_date: clock.date_ymd,
      benchmark_code: eodTechnicalAdvisory.benchmark_code,
      benchmark_ret_20d_pct: eodTechnicalAdvisory.benchmark_ret_20d_pct,
      by_code: middayTechByCode,
    },
    afternoon_checklist_zh: checklist,
    discipline_guardrails_zh: [
      '本工具纯只读且完全隔离：不写账本、不修改快照、不写入盘后前瞻评测账本。',
      policy.deconcentration_plan_enabled
        ? '11:30 午盘只是执行与风控检查窗口；MA20 离场线与 0.780 箱体支撑以 14:45–15:00 收盘确认为准，防止午间诱空误操作。'
        : '11:30 午盘只是执行与风控检查窗口；MA20 离场线与档位回撤检查均以 14:45–15:00 收盘确认为准，防止午间诱空误操作。',
      '拟买入标的实时涨超昨夜参考价 +2% 一律放弃追高；跨境 ETF 实时溢价 > +2.5% 或净值滞后 > 3 日一律拦截。',
      '卖出缓卖按原因码语义正交：均线离场/移动止损仅在窄基同锚放量突刺且标的盘中收复 20 日线时暂缓；回撤压降与目标对齐/非目标清退在同锚放量突刺且标的确认日内真反攻（收复 20 日线或涨 >=2.5% 真阳线）时暂缓 13:00 卖出、留待 14:45–15:00 尾盘与盘后 M2_BREADTH_THRUST 重算；硬止损与熔断清零永不暂停。',
      policy.treat_wealth_as_cash_equivalent
        ? '理财/东财天天宝余额按 T+1 现金等价物并入可投资净值与高水位比较；闲置防御资金不再自动买入国债 ETF。'
        : '理财不计入可投资净值与高水位比较；防御闲置资金按策略蓄水池模式处理。',
    ],
  };
}

function readOnlyMarket(): DatabaseSync | null {
  try {
    if (!existsSync(ashareDbPath())) return null;
    return getAshareDb();
  } catch {
    return null;
  }
}

export async function runMiddayCheckTool(args: Record<string, any> = {}): Promise<{ content: { type: 'text'; text: string }[] }> {
  if (!portfolioEnabled()) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          refused: true,
          reason: 'portfolio_tools_disabled',
          message: '账户工具默认关闭。请通过 /private/mcp 受认证私有端点或显式开启 ASHARE_PORTFOLIO_ENABLED=1 调用。',
        }, null, 2),
      }],
    };
  }
  const path = portfolioDbPath();
  if (!existsSync(path)) throw new Error(`账户数据库不存在（${path}），请先运行 finance-ashare portfolio-import`);
  const portfolioDb = openPortfolioDb(path, { writable: false });
  const marketDb = readOnlyMarket();
  try {
    const extraCodes = Array.isArray(args?.extra_codes)
      ? args.extra_codes.map(String)
      : args?.extra_codes ? String(args.extra_codes).split(',').map(s => s.trim()).filter(Boolean) : undefined;
    const rawStrategy = args?.strategy !== undefined && args?.strategy !== null && args?.strategy !== ''
      ? String(args.strategy).trim().toLowerCase()
      : undefined;
    if (rawStrategy !== undefined && rawStrategy !== 'auto' && rawStrategy !== 's5' && rawStrategy !== 'v3') {
      throw new Error('strategy 需要 auto、s5 或 v3');
    }
    const body = await buildIntradayMiddayCheck({
      portfolioDb,
      marketDb,
      accountId: args?.account_id ? String(args.account_id) : undefined,
      extraCodes,
      strategy: rawStrategy as MiddayCheckStrategy | undefined,
    });
    return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }] };
  } finally {
    // 共享市场连接由进程持有，绝不在此处 close(marketDb)。
    portfolioDb.close();
  }
}
