import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ashareDbPath, ashareResearchDbPath, openResearchDb } from '../ashare/db.js';
import { isFinalAshareClose } from '../ashare/freeProviderRouter.js';
import { addDays, latestTradeDay, shanghaiToday } from '../ashare/ingest.js';
import { resolveResearchDate } from '../ashare/researchDate.js';
import { dailyBriefDir, writeAtomicPrivateFile } from './dailyBrief.js';
import { portfolioDbPath } from './db.js';
import { buildS5DomHrpReport, recordS5ShadowObservation } from './s5DomHrpEngine.js';
import type { S5DefensiveReservoirMode } from './s5Policy.js';

export interface RefreshS5BriefAndShadowOptions {
  accountId?: string;
  asOf?: string;
  marketDb: DatabaseSync | null;
  portfolioDb: DatabaseSync | null;
  marketDbPath?: string;
  portfolioDbPath?: string;
  researchDb?: DatabaseSync | null;
  researchDbPath?: string;
  admissionDbPath?: string;
  briefDir?: string;
  defensiveModeOverride?: S5DefensiveReservoirMode;
  allowSupersede?: boolean;
  createIfMissing?: boolean;
  recordShadow?: boolean;
}

export interface RefreshS5BriefAndShadowResult {
  refreshed: boolean;
  date: string | null;
  brief_path: string | null;
  report_id: string | null;
  shadow_recorded: boolean;
  shadow_duplicate: boolean;
  shadow_superseded: boolean;
  error: string | null;
}

/**
 * 推导 S5 最近一个已收盘的交易日（绝不在盘中把尚未收盘的当日当作 S5 报告基准日）。
 */
export function defaultClosedS5Date(marketDb: DatabaseSync): string {
  const candidate =
    resolveResearchDate(marketDb).latest_closed_trade_date
    ?? latestTradeDay(marketDb, shanghaiToday())
    ?? shanghaiToday();
  if (isFinalAshareClose(candidate)) return candidate;
  return latestTradeDay(marketDb, addDays(candidate, -1)) ?? addDays(candidate, -1);
}

function realPathOfNearestAncestor(path: string): string {
  const absolute = resolve(path);
  const tail: string[] = [];
  let current = absolute;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return absolute;
    tail.unshift(basename(current));
    current = parent;
  }
  let base: string;
  try {
    base = realpathSync.native(current);
  } catch {
    base = current;
  }
  return tail.length ? join(base, ...tail) : base;
}

function fileIdentity(path: string): string | null {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return null;
  }
}

function sqliteMainFilePath(db: DatabaseSync | null | undefined): string | null {
  if (!db) return null;
  try {
    const rows = db.prepare('PRAGMA database_list').all() as Array<{ name?: string; file?: string }>;
    const main = rows.find(r => r.name === 'main');
    return main?.file && main.file.trim() !== '' ? main.file : null;
  } catch {
    return null;
  }
}

/**
 * 强约束三库物理隔离：`research.sqlite`、`ashare.sqlite`、`portfolio.sqlite` 必须
 * 在真实路径（含符号链接祖先）与文件 inode（含硬链接）上三方互异。
 */
export function assertResearchSeparateFromOthers(
  researchPath: string,
  marketPath: string = ashareDbPath(),
  portfolioPath: string = portfolioDbPath(),
): string {
  const entries: Array<[string, string]> = [
    ['research', researchPath],
    ['ashare', marketPath],
    ['portfolio', portfolioPath],
  ];
  const resolved = entries.map(([role, raw]) => ({
    role,
    real: realPathOfNearestAncestor(raw),
    id: fileIdentity(realPathOfNearestAncestor(raw)),
  }));
  for (let i = 0; i < resolved.length; i += 1) {
    for (let j = i + 1; j < resolved.length; j += 1) {
      const a = resolved[i];
      const b = resolved[j];
      if (a.real === b.real || (a.id !== null && b.id !== null && a.id === b.id)) {
        throw new Error(`三库路径冲突: ${a.role} 与 ${b.role} 指向同一文件 (${a.real})`);
      }
    }
  }
  return resolved[0].real;
}

function openOptionalReadOnlyResearch(
  researchPath: string,
  marketPath: string,
  portfolioPath: string,
): DatabaseSync | null {
  if (!existsSync(researchPath)) return null;
  try {
    const resolved = assertResearchSeparateFromOthers(researchPath, marketPath, portfolioPath);
    const db = new DatabaseSync(resolved, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 15000;');
    return db;
  } catch {
    return null;
  }
}

/**
 * 共享 L3 刷新器：重算 S5 报告、原子写入 `s5-<date>.json` 简报缓存，并在启用时
 * 幂等追加写入 `research.sqlite` 影子观察记录（默认 `allowSupersede: true`）。
 *
 * 绝不在账本提交后抛出未捕获异常；所有失败均显式返回在 `error` 字段中。
 */
export function refreshS5BriefAndShadow(
  options: RefreshS5BriefAndShadowOptions,
): RefreshS5BriefAndShadowResult {
  const createIfMissing = options.createIfMissing !== false;
  const recordShadow = options.recordShadow !== false;
  const allowSupersede = options.allowSupersede !== false;

  const effectivePortfolioPath =
    options.portfolioDbPath ?? sqliteMainFilePath(options.portfolioDb) ?? portfolioDbPath();
  const effectiveMarketPath =
    options.marketDbPath ?? sqliteMainFilePath(options.marketDb) ?? ashareDbPath();
  const effectiveResearchPath = options.researchDbPath ?? ashareResearchDbPath();
  const effectiveBriefDir = options.briefDir ?? dailyBriefDir(effectivePortfolioPath);

  let date: string | null = options.asOf ?? null;
  if (!date && options.marketDb) {
    try {
      date = defaultClosedS5Date(options.marketDb);
    } catch (err) {
      return {
        refreshed: false,
        date: null,
        brief_path: null,
        report_id: null,
        shadow_recorded: false,
        shadow_duplicate: false,
        shadow_superseded: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const briefPath = date ? join(effectiveBriefDir, `s5-${date}.json`) : null;

  if (!createIfMissing && briefPath && !existsSync(briefPath)) {
    return {
      refreshed: false,
      date,
      brief_path: briefPath,
      report_id: null,
      shadow_recorded: false,
      shadow_duplicate: false,
      shadow_superseded: false,
      error: null,
    };
  }

  if (!options.marketDb || !options.portfolioDb || !date || !briefPath) {
    return {
      refreshed: false,
      date,
      brief_path: briefPath,
      report_id: null,
      shadow_recorded: false,
      shadow_duplicate: false,
      shadow_superseded: false,
      error: !options.marketDb
        ? 'market_db_unavailable'
        : !options.portfolioDb
          ? 'portfolio_db_unavailable'
          : 's5_as_of_date_unavailable',
    };
  }

  let ownedResearchDb: DatabaseSync | null = null;
  let refreshed = false;
  let reportId: string | null = null;
  let shadowRecorded = false;
  let shadowDuplicate = false;
  let shadowSuperseded = false;

  try {
    let activeResearchDb: DatabaseSync | null = null;
    if (options.researchDb !== undefined) {
      activeResearchDb = options.researchDb;
    } else if (recordShadow) {
      const resolvedResearchPath = assertResearchSeparateFromOthers(
        effectiveResearchPath,
        effectiveMarketPath,
        effectivePortfolioPath,
      );
      ownedResearchDb = openResearchDb(resolvedResearchPath, effectiveMarketPath);
      activeResearchDb = ownedResearchDb;
    } else {
      ownedResearchDb = openOptionalReadOnlyResearch(
        effectiveResearchPath,
        effectiveMarketPath,
        effectivePortfolioPath,
      );
      activeResearchDb = ownedResearchDb;
    }

    const report = buildS5DomHrpReport({
      portfolioDb: options.portfolioDb,
      ashareDb: options.marketDb,
      researchDb: activeResearchDb,
      accountId: options.accountId,
      asOf: date,
      admissionDbPath: options.admissionDbPath,
      defensiveModeOverride: options.defensiveModeOverride,
    });

    writeAtomicPrivateFile(briefPath, `${JSON.stringify(report, null, 2)}\n`);
    refreshed = true;
    reportId = report.report_id;

    if (recordShadow && activeResearchDb && report.account_id) {
      const obs = recordS5ShadowObservation(activeResearchDb, report, { allowSupersede });
      shadowRecorded = obs.inserted;
      shadowDuplicate = obs.duplicate;
      shadowSuperseded = obs.superseded;
    }

    return {
      refreshed,
      date,
      brief_path: briefPath,
      report_id: reportId,
      shadow_recorded: shadowRecorded,
      shadow_duplicate: shadowDuplicate,
      shadow_superseded: shadowSuperseded,
      error: null,
    };
  } catch (err) {
    return {
      refreshed,
      date,
      brief_path: briefPath,
      report_id: reportId,
      shadow_recorded: shadowRecorded,
      shadow_duplicate: shadowDuplicate,
      shadow_superseded: shadowSuperseded,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      ownedResearchDb?.close();
    } catch {
      /* ignore close errors */
    }
  }
}
