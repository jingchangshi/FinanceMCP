import type { DatabaseSync } from 'node:sqlite';
import { addDays, isTradeDay, latestTradeDay, shanghaiToday, syncTradeCal, tradeDaysBetween, recentTradeDays } from './ingest.js';
import { syncRange } from './sync.js';
import { generateReport } from './report.js';
import { resetWatchlistFrom } from './watchlist.js';
import { computeEvidence, evaluateWatchlist, loadVerdicts } from './evidence.js';
import { runAshareTool } from './tools.js';
import { ashareResearchDbPath, openResearchDb } from './db.js';
import { withSyncDb } from './fetch.js';
import { acceptance } from './acceptance.js';
import { syncEtfForDaily, type EtfDailySyncSummary } from './etf.js';
import { auditCache, fillGaps, saveAudit } from './audit.js';
import {
  computeAndStoreMarketFundamentalDaily,
  syncMacroYieldCurve,
} from './marketFundamentalDaily.js';
// 热点行业同步只在 `hotspot-sync` 显式命令里调用；import 本身不触网。
import { syncSwClassify, syncSwMembers, syncSwIndexDaily, syncThsIndex, syncThsMembers, syncThsIndexDaily, discoverThsCodes } from './industrySync.js';
import { resolveCalendarSyncEnd } from './freeProviderRouter.js';

export interface CliHelpers {
  arg(name: string): string | undefined;
  flag(name: string): boolean;
  ymd(value: string | undefined, label: string): string;
  print(value: unknown): void;
}

const EVIDENCE_MAX_AGE_DAYS = 7;

function evidenceStart(db: DatabaseSync, end: string): string {
  const first = (db.prepare('SELECT MIN(trade_date) d FROM daily').get() as any).d as string;
  return first ?? addDays(end, -730);
}

/** Latest trade date with a live watchlist; earlier dates belong to the research database. */
function lastLiveDate(db: DatabaseSync): string | undefined {
  return (db.prepare('SELECT MAX(trade_date) d FROM watchlist').get() as any).d ?? undefined;
}

function withResearchDb<T>(fn: (rdb: DatabaseSync) => T): T {
  const rdb = openResearchDb();
  try {
    return fn(rdb);
  } finally {
    rdb.close();
  }
}

function reportSummary(meta: { report_id: string; trade_date: string; status: string; path: string; run_mode?: string | null }, report: any) {
  return {
    report_id: meta.report_id,
    run_mode: report.run_mode,
    trade_date: meta.trade_date,
    status: meta.status,
    path: meta.path,
    regime: report.market?.regime_label,
    watchlist_count: report.watchlist?.count,
    added: report.watchlist?.added?.length,
    removed: report.watchlist?.removed?.length,
    reasons: report.data.quality.reasons,
  };
}

/**
 * ETF 同步的隔离包装：ETF 故障只记录在返回值里，绝不让股票日报失败（任务书 B2.9）。
 * 失败时仍会回读当前缓存状态，便于报告“今天实际缺口是什么”。
 */
async function syncEtfForDailySafe(db: DatabaseSync, start: string, end: string): Promise<EtfDailySyncSummary & { fatal?: string }> {
  try {
    return await syncEtfForDaily(db, end, { refreshFrom: end });
  } catch (error: any) {
    const message = String(error?.stack || error);
    console.error(`[ashare] ETF 同步失败（已隔离，股票日报继续）: ${message}`);
    return {
      dates: [end], fund_daily: {}, holdings: {}, coverage: {},
      fund_basic: { refreshed: false, rows: 0, error: message.slice(0, 300) },
      fund_adj: {}, fund_share: {}, window: { adj_share_start: start, end },
      errors: [`ETF 同步失败（已隔离）: ${message.slice(0, 300)}`], seconds: 0,
      fatal: message.slice(0, 300),
    };
  }
}

export async function runCommand(db: DatabaseSync, command: string, h: CliHelpers): Promise<boolean> {
  return withSyncDb(db, async () => {
    switch (command) {
    case 'daily': {
      const date = h.arg('date') ? h.ymd(h.arg('date'), '--date') : shanghaiToday();
      // The live pipeline only moves forward: rebuilding an older day would break the
      // continuity of every later watchlist. Use `report` or `replay` (research database) instead.
      const last = lastLiveDate(db);
      if (last && last > date) throw new Error(`正式股票池已到 ${last}，daily 不能回写更早的 ${date}；历史日期请用 report --date ${date}（研究库）或 replay`);
      await syncTradeCal(db, addDays(date, -420), resolveCalendarSyncEnd(date));
      if (!isTradeDay(db, date)) {
        h.print({ trade_date: date, skipped: true, reason: '非交易日' });
        return true;
      }
      // Fill in any of the last 5 trading days that are missing, and always re-query the
      // as-of day itself: the 21:10 run must re-check what the 18:40 run stored.
      const start = recentTradeDays(db, date, 5)[0];
      const sync = await syncRange(db, start, date, { refreshFrom: date, skipCalendar: true });
      // ETF（持仓 + 已声明候选池）与股票同步在同一入口内完成，保证 21:40 之前
      // ChatGPT 读到的是当日的 ETF 收盘行情。整个 ETF 段落被隔离：任何失败只写入
      // 返回值，不中断股票日报（任务书 B2.9）。
      const etf = await syncEtfForDailySafe(db, start, date);
      let macroYield: unknown;
      let fundamentalDaily: unknown;
      try {
        macroYield = await syncMacroYieldCurve(db, date);
      } catch (err: any) {
        macroYield = { trade_date: date, status: 'failed', warning: String(err?.message ?? err).slice(0, 200) };
      }
      try {
        fundamentalDaily = computeAndStoreMarketFundamentalDaily(db, date);
      } catch (err: any) {
        fundamentalDaily = { trade_date: date, status: 'failed', warning: String(err?.message ?? err).slice(0, 200) };
      }
      const evidence = loadVerdicts(db).meta;
      const ageDays = evidence.computed_at ? (Date.now() - Date.parse(evidence.computed_at)) / 86400_000 : Infinity;
      let evidenceRefreshed = false;
      if (ageDays > EVIDENCE_MAX_AGE_DAYS) {
        computeEvidence(db, evidenceStart(db, date), date);
        evidenceRefreshed = true;
      }
      const { meta, report } = generateReport(db, date, 'live');
      const { datasets, ...rest } = sync;
      h.print({
        sync: { ...rest, quality: sync.quality.slice(-3), as_of_datasets: datasets[date] },
        etf: { ...etf, fund_daily: etf.fund_daily, holdings: etf.holdings, coverage: etf.coverage },
        macro_yield: macroYield,
        market_fundamental_daily: fundamentalDaily,
        evidence_refreshed: evidenceRefreshed,
        report: reportSummary(meta, report),
      });
      return true;
    }
    case 'report': {
      // Manual reports always go to the research database: only `daily` writes live
      // reports and watchlists, even for the latest live date itself.
      const date = h.ymd(h.arg('date'), '--date');
      const summary = withResearchDb(rdb => { const { meta, report } = generateReport(rdb, date, 'manual'); return reportSummary(meta, report); });
      h.print({ space: 'research', research_db: ashareResearchDbPath(), live_latest: lastLiveDate(db) ?? null, ...summary });
      return true;
    }
    case 'replay': {
      // Replays always run in the research database: live watchlists and reports are read-only to them.
      const start = h.ymd(h.arg('start'), '--start');
      const end = h.ymd(h.arg('end'), '--end');
      const out = withResearchDb(rdb => {
        resetWatchlistFrom(rdb, start);
        return tradeDaysBetween(rdb, start, end).map(day => {
          const t0 = Date.now();
          const { meta, report } = generateReport(rdb, day, 'replay');
          const summary = reportSummary(meta, report);
          console.error(`[ashare] replay ${day} ${meta.status} 股票池 ${summary.watchlist_count ?? '-'} (+${summary.added ?? 0}/-${summary.removed ?? 0}) ${Date.now() - t0}ms`);
          return summary;
        });
      });
      h.print({ space: 'research', research_db: ashareResearchDbPath(), reports: out });
      return true;
    }
    case 'evidence': {
      const end = h.arg('end') ? h.ymd(h.arg('end'), '--end') : latestTradeDay(db, shanghaiToday())!;
      const start = h.arg('start') ? h.ymd(h.arg('start'), '--start') : evidenceStart(db, end);
      const result = computeEvidence(db, start, end);
      h.print({ ...result, rows: result.rows.filter(r => r.horizon === 10) });
      return true;
    }
    case 'pool-eval': {
      const start = h.ymd(h.arg('start'), '--start');
      const end = h.ymd(h.arg('end'), '--end');
      const run = (d: DatabaseSync) => evaluateWatchlist(d, start, end, Number(h.arg('horizon') || 5));
      h.print({ space: h.flag('research') ? 'research' : 'live', ...(h.flag('research') ? withResearchDb(run) : run(db)) });
      return true;
    }
    case 'acceptance': {
      const days = Number(h.arg('days') || 3);
      const end = h.arg('end') ? h.ymd(h.arg('end'), '--end') : latestTradeDay(db, shanghaiToday())!;
      h.print(acceptance(db, end, days, {
        strictReady: h.flag('strict-ready'),
        // Compatibility alias only: the default already allows DEGRADED.
        allowDegraded: h.flag('allow-degraded') || undefined,
      }));
      return true;
    }
    case 'audit': {
      // Data-module check of stored history; --fix re-fetches only what is missing.
      const end = h.arg('end') ? h.ymd(h.arg('end'), '--end') : latestTradeDay(db, shanghaiToday())!;
      const start = h.arg('start') ? h.ymd(h.arg('start'), '--start') : evidenceStart(db, end);
      const t0 = Date.now();
      const before = auditCache(db, start, end);
      const summary = (a: typeof before) => ({
        audit_id: a.audit_id, status: a.status, trade_days: a.trade_days, counts: a.counts, totals: a.totals,
        gap_days: a.days.filter(d => d.status === 'GAP').map(d => ({ trade_date: d.trade_date, issues: d.issues, unexplained_sample: d.unexplained_sample })),
        warn_issue_kinds: [...new Set(a.days.filter(d => d.status === 'WARN').flatMap(d => d.issues.map(i => i.replace(/^\d+ ?(只|条)?/, '#'))))].slice(0, 20),
        global: a.global,
      });
      if (!h.flag('fix')) {
        const path = saveAudit(db, before);
        h.print({ ...summary(before), path, seconds: Math.round((Date.now() - t0) / 1000) });
        return true;
      }
      const actions = await fillGaps(db, before);
      const after = auditCache(db, start, end);
      const beforePath = saveAudit(db, before, { followed_by: after.audit_id });
      const afterPath = saveAudit(db, after, { fixed_from: before.audit_id, actions });
      h.print({ before: { ...summary(before), path: beforePath }, actions_count: actions.length, actions: actions.slice(0, 100), after: { ...summary(after), path: afterPath }, seconds: Math.round((Date.now() - t0) / 1000) });
      return true;
    }
    case 'research-snapshot': {
      // Reads the live cache read-only and writes only to the separate snapshot database.
      const { runResearchSnapshot } = await import('./snapshot.js');
      h.print(runResearchSnapshot({
        date: h.ymd(h.arg('date'), '--date'),
        dbPath: h.arg('db'),
        revise: h.flag('revise'),
        horizon: h.arg('horizon') ? Number(h.arg('horizon')) : undefined,
      }));
      return true;
    }
    case 'research-evaluate': {
      const { runResearchEvaluate } = await import('./snapshot.js');
      h.print(runResearchEvaluate({
        date: h.ymd(h.arg('date'), '--date'),
        dbPath: h.arg('db'),
        asOf: h.arg('as-of') ? h.ymd(h.arg('as-of'), '--as-of') : undefined,
        horizon: h.arg('horizon') ? Number(h.arg('horizon')) : undefined,
      }));
      return true;
    }
    case 'research-seed': {
      // One-time common starting state for V1/V2, read from the formal live watchlist.
      const { runResearchSeed } = await import('./snapshot.js');
      h.print(runResearchSeed({
        date: h.ymd(h.arg('date'), '--date'),
        dbPath: h.arg('db'),
      }));
      return true;
    }
    case 'etf-sync': {
      const { syncEtf } = await import('./etf.js');
      const start = h.ymd(h.arg('start'), '--start');
      const end = h.arg('end') ? h.ymd(h.arg('end'), '--end') : shanghaiToday();
      h.print(await syncEtf(db, start, end, { refresh: h.flag('refresh') }));
      return true;
    }
    case 'etf-backfill-s5': {
      const { backfillS5EtfHistory } = await import('./etf.js');
      const endDate = h.arg('end') ? h.ymd(h.arg('end'), '--end') : undefined;
      const startDate = h.arg('start') ? h.ymd(h.arg('start'), '--start') : undefined;
      const codes = h.arg('codes')?.split(',').map(c => c.trim().toUpperCase()).filter(Boolean);
      h.print(await backfillS5EtfHistory(db, {
        ...(startDate ? { startDate } : {}),
        ...(endDate ? { endDate } : {}),
        ...(codes?.length ? { codes } : {}),
      }));
      return true;
    }
    case 'etf-status': {
      const { etfStatus } = await import('./etf.js');
      h.print(etfStatus(db, { date: h.arg('date') }));
      return true;
    }
    case 'etf-quotes': {
      const { etfQuotes } = await import('./etf.js');
      h.print(etfQuotes(db, h.arg('codes')?.split(',').map(c => c.trim()).filter(Boolean), {
        start: h.arg('start'), end: h.arg('end'), adjust: h.arg('adjust'),
      }));
      return true;
    }
    case 'status': {
      const result = await runAshareTool('ashare_data_status', { date: h.arg('date') });
      process.stdout.write(result.content[0].text + '\n');
      return true;
    }
    case 'cal-sync': {
      const today = shanghaiToday();
      const start = h.arg('start') ? h.ymd(h.arg('start'), '--start') : addDays(today, -30);
      const end = h.arg('end') ? h.ymd(h.arg('end'), '--end') : resolveCalendarSyncEnd(today);
      const rows = await syncTradeCal(db, start, end);
      const bounds = db.prepare(
        'SELECT MIN(cal_date) min_date, MAX(cal_date) max_date, COUNT(*) count FROM trade_cal',
      ).get() as { min_date: string | null; max_date: string | null; count: number };
      h.print({ command: 'cal-sync', start, end, upserted_rows: rows, ...bounds });
      return true;
    }
    case 'hotspot-sync': {
      // 申万 2021 目录与成分（legulegu）+ THS 行业指数目录（10jqka）走免费公开源并失败保留缓存；
      // THS 成分受限于翻页 401 鉴权显式返回 CATALOG_UNAVAILABLE（保留缓存）；
      // 指数日线（sw_daily / ths_daily）通过免费多源刷新，空目录时不崩溃。
      const start = h.arg('start') ? h.ymd(h.arg('start'), '--start') : addDays(shanghaiToday(), -400);
      const end = h.arg('end') ? h.ymd(h.arg('end'), '--end') : shanghaiToday();
      const explicitThsCodes = h.arg('ths-codes')?.split(',').map(c => c.trim()).filter(Boolean);
      const results: Array<{ dataset: string; rows: number; status: string }> = [];
      const swClassify = await syncSwClassify(db);
      const swMembers = await syncSwMembers(db, { force: h.flag('force-members') });
      const swDaily = await syncSwIndexDaily(db, { start, end });
      const thsIndex = await syncThsIndex(db);
      results.push(swClassify, swMembers, swDaily, thsIndex);
      const thsCodes = explicitThsCodes ?? discoverThsCodes(db);
      if (thsCodes.length) {
        results.push(await syncThsMembers(db, { codes: thsCodes }));
        results.push(await syncThsIndexDaily(db, { start, end, codes: thsCodes }));
      } else {
        results.push({ dataset: 'ths_index_daily', rows: 0, status: 'CATALOG_UNAVAILABLE' });
      }
      const catalogStatuses = [swClassify.status, swMembers.status, thsIndex.status];
      const catalogStatus = catalogStatuses.every(s => s === 'OK')
        ? 'OK'
        : catalogStatuses.some(s => s === 'OK')
          ? 'PARTIAL'
          : 'CATALOG_UNAVAILABLE';
      h.print({ command: 'hotspot-sync', catalog_status: catalogStatus, start, end, ths_codes: thsCodes.length, results });
      return true;
    }
    case 'hotspot-snapshot': {
      // 生成当日热点行业 + V2 五族技术视图 + 股票唯一研究状态，写入 hotspot_* 表。
      // 只写新建的热点研究表；不动 watchlist、研究日志或正式研究快照。
      // V2 is the only production path: the snapshot carries the framework
      // version and the compiled-module fingerprint, so "which code wrote this
      // view" is a read fact without a separate entry-identity hash.
      const { runHotspotPipeline } = await import('./hotspotPipeline.js');
      const latestAsOf = (d: DatabaseSync): string =>
        lastLiveDate(d) ?? latestTradeDay(d, shanghaiToday()) ?? (() => { throw new Error('trade_cal 无交易日，无法确定 as-of'); })();
      const asOf = h.arg('date') ? h.ymd(h.arg('date'), '--date') : latestAsOf(db);
      const result = runHotspotPipeline(db, asOf, { persist: !h.flag('dry-run') });
      if (h.flag('full')) {
        h.print(result);
        return true;
      }
      // goal-1106: default output is only a summary. The full snapshot body
      // (~90MB) used to be printed to stdout, which run-hotspot-daily.sh
      // redirected into logs/hotspot-snapshot-*.json on every run. The
      // summary keeps the field paths the deploy script's jq summary reads
      // (.snapshot.as_of, .saved.content_hash/version_no/state,
      // .snapshot.technical_view.research_universe.counts).
      const counts = (result.snapshot.technical_view as any)?.research_universe?.counts ?? {};
      h.print({
        snapshot: {
          as_of: result.snapshot.as_of,
          version_no: result.saved?.version_no ?? null,
          content_hash: result.saved?.content_hash ?? result.snapshot.content_hash,
          state: result.saved?.state ?? 'DRY_RUN',
          technical_view: { research_universe: { counts } },
        },
        saved: result.saved,
        seconds: result.seconds,
        timings: result.timings,
        readiness: result.readiness,
      });
      return true;
    }
    case 'hotspot-versions': {
      // 快照版本账本（append-only）：某日曾经发布过的每一份内容及其状态。
      const { listHotspotVersions } = await import('./hotspotSnapshots.js');
      const latestAsOf = (d: DatabaseSync): string =>
        lastLiveDate(d) ?? latestTradeDay(d, shanghaiToday()) ?? (() => { throw new Error('trade_cal 无交易日，无法确定 as-of'); })();
      const asOf = h.arg('date') ? h.ymd(h.arg('date'), '--date') : latestAsOf(db);
      h.print({ command: 'hotspot-versions', as_of: asOf, versions: listHotspotVersions(db, asOf) });
      return true;
    }
    default:
      return false;
    }
  });
}
