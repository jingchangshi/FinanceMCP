import { DatabaseSync } from 'node:sqlite';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { ashareDbPath, ashareResearchDbPath, openResearchDb } from '../ashare/db.js';
import { previousTradeDay, shanghaiToday } from '../ashare/ingest.js';
import type { AdmissionAction } from '../ashare/strategyAdmission.js';
import {
  DEMO_SNAPSHOT, DEMO_SNAPSHOT_ID, accountSummary, importDemoSnapshot, importSnapshot,
  latestSnapshot, markSnapshotCurrent, readSnapshot, reconcile, valueCents,
  type AccountSnapshot,
} from './account.js';
import { openPortfolioDb, portfolioDbPath } from './db.js';
import {
  buildNavSeries, confirmRealAccount, importEvents, initBaseline, readAccountCompleteness, recordEvent,
  recordEventBatchAtomic, replayAccount, setAccountCompleteness, settlementCalendarFromDb,
  reconcileAccountVsLedger, validateLedger,
  type BatchCompletenessUpdate, type LedgerEventInput, type PriceTable, type RawLedgerEventInput,
} from './ledger.js';
import { buildScenarioQuotes, openMarketCache, type ScenarioMode } from './quotes.js';
import { buildDilutedCostView } from './dilutedCost.js';
import { buildScenario, type EtfQuoteInput, type ScenarioAction } from './scenario.js';
import { DEFAULT_FEE_RULES, DEFAULT_STRESS_RULES } from './rules.js';
import { runDecisionCommand } from './decisionCli.js';
import { defaultTradeDate, runResearchSummaryCommand } from './researchCli.js';
import { listConfiguredAccounts, resolveAccountId, resolveAccountSnapshot, resolveAccountState } from './accounts.js';
import { evaluateAccountStatus } from './decision.js';
import { buildDailyReport } from './dailyReport.js';
import {
  buildDailyBrief, DAILY_BRIEF_SCHEMA, dailyBriefDir, dailyBriefPath, latestDailyBriefDate,
  readDailyBrief, readPriorDecisionSummary, writeAtomicPrivateFile, writeDailyBrief,
} from './dailyBrief.js';
import { describeBriefReadiness } from './briefReadiness.js';
import { renderDailyReport } from './reportRenderer.js';
import { screenEtfCandidates } from '../ashare/etfUniverse.js';
import { buildLayeredScreen } from '../ashare/layeredScreen.js';
import { buildBenchmarkComparison } from './benchmarks.js';
import { runFeeCommand, FEE_USAGE } from './feeCli.js';
import { runRiskPolicyCommand, RISK_POLICY_USAGE } from './riskPolicyCli.js';
import { restartProspectiveRisk } from './riskRestart.js';
import { parseTradeCsv } from './tradeImport.js';
import { cancelDeconcentrationPlan, calibrateDeconcentrationPlan } from './deconcentrationPlan.js';
import {
  listForwardViewOverlays,
  revokeForwardViewOverlay,
  setForwardViewOverlay,
} from './forwardViewOverlay.js';
import { loadFeeContext } from './fees.js';
import { trustedEvidencePolicy, verifyTrustedRotation } from './trustedEvidence.js';
import {
  EVIDENCE_STATUSES, ensureEvidenceSchema, readEvidenceStatusHistory, recordResearchEvidence,
  revokeResearchEvidence, type EvidenceStatus,
} from './evidence.js';
import { buildS5DomHrpReport, recordS5ShadowObservation, renderS5DomHrpMarkdown } from './s5DomHrpEngine.js';
import {
  defaultClosedS5Date,
  refreshS5BriefAndShadow,
  type RefreshS5BriefAndShadowResult,
} from './s5BriefRefresh.js';
import { loadS5DomHrpPolicy, recordS5AdmissionAction, type S5DefensiveReservoirMode } from './s5Policy.js';
import {
  abortS5Transition,
  accelerateS5Transition,
  advanceS5Transition,
  evaluateActiveS5Transition,
  startS5Transition,
} from './s5TransitionGlide.js';
import type { PortfolioCliHelpers } from './cliTypes.js';

export type { PortfolioCliHelpers } from './cliTypes.js';

/**
 * 账户子命令。输出到 stdout 的永远是 JSON（与 ashare CLI 一致），进度与错误走 stderr。
 * 所有子命令只读写独立的 portfolio.sqlite，不打开市场库，也不写市场库。
 */

export const PORTFOLIO_USAGE = `用法: finance-ashare portfolio-<command> [options]

  portfolio-import [--file PATH] [--dry-run] [--confirm-current] [--db PATH]
                                                      导入账户快照。无 --file 时导入 PRD §3 演示基线；
                                                      --file 读取用户真实快照 JSON（先 --dry-run 对账再确认）
  portfolio-summary [--db PATH] [--snapshot ID]      只读账户汇总：市值、权重、集中度、主题暴露、对账
  portfolio-mark-current --snapshot ID --confirmed-by WHO [--db PATH]
                                                      把用户确认过的快照标记为当前账户（唯一路径；演示基线不可）
  portfolio-scenario --action hold|sell-buy [--db PATH]
        [--sell CODE] [--buy CODE] [--shares N]      静态换仓情景（确定性、只读、不下单）
        [--trade-date YYYYMMDD]                      行情交易日；缺省为快照 as_of
        [--mode server|research]                     缺省 server：价格只来自只读市场缓存
        [--market-db PATH]                          市场缓存路径；缺省 ASHARE_DB_PATH
        [--sell-price X] [--buy-price X]             仅 --mode research 可用（元/份），结果最多 ILLUSTRATIVE
        [--quote-date YYYYMMDD]                      research 模式的报价日期
        [--advantage yes|no] [--basis TEXT]          相对优势声明（布尔本身不是已验证优势）
        [--advantage-source RESEARCH_VERIFIED|UNVERIFIED] [--evidence-id ID] [--evidence-as-of YYYYMMDD]
        [--buy-kind etf|stock] [--buy-board BOARD]   调用方声明，仅用于核对，身份以缓存为准
        [--stress -0.10] [--commission 0.00025] [--slippage 0.0005]
  portfolio-decision --account ID --action hold|reduce|sell-buy|no-action [--db PATH]
        [--snapshot ID] [--trade-date YYYYMMDD] [--market-db PATH]
        [--sell CODE --shares N] [--buy CODE --buy-kind etf|stock]
        [--advantage-source RESEARCH_VERIFIED|UNVERIFIED --advantage-claim TEXT --evidence-id ID]
        [--stock-code CODE --stock-quantity N --stock-invalidation 元]
                                                      条件化配置比较（只读、确定性；候选行情只来自缓存）

  P2 事件账本（同一 portfolio.sqlite；金额整数分，价格整数厘）：
  portfolio-ledger-init --account ID --as-of YYYYMMDD [--snapshot ID] [--cash 分] [--db PATH]
                                                       建立账户重建起点（幂等，起点不可静默改写）
  portfolio-ledger-record --account ID --type TYPE --event-id ID --date YYYYMMDD [--db PATH]
        [--ts-code CODE] [--quantity N] [--price-milli 厘] [--gross-cents 分]
        [--fee-cents 分] [--tax-cents 分] [--cash-delta-cents 分] [--settled-on YYYYMMDD]
        [--ratio 3/1] [--reverses EVENT_ID] [--note TEXT] [--source synthetic|broker_statement]
        [--dry-run]                                  记录一条事件（含 WEALTH_REDEEM/WEALTH_SUBSCRIBE；同 id 同内容幂等，不同内容拒绝覆盖）
  portfolio-ledger-import --account ID --file PATH [--continue-on-conflict] [--dry-run] [--db PATH]
                                                       批量导入 JSON 或券商 CSV（UTF-8）；默认冲突即整批回滚
  portfolio-ledger-batch [--input FILE] [--account ID] [--dry-run|--commit] [--confirm] [--recorded-by WHO]
        [--no-refresh-s5] [--s5-date YYYYMMDD] [--db PATH] [--market-db PATH] [--research-db PATH]
                                                       原子批量入账 + 完整性声明（默认 dry-run，无 --input 时从 stdin 读 JSON；
                                                       提交后默认刷新 S5 简报与影子观察，--no-refresh-s5 跳过）
${FEE_USAGE}
${RISK_POLICY_USAGE}
  portfolio-risk-restart --account ID --date YYYYMMDD --initial-principal-cents N [--confirm] [--db PATH] [--market-db PATH]
                                                       前瞻起点：默认只读预览；明确确认后原子归档未版本化旧锚并建立当日收盘基线
  portfolio-ledger-replay --account ID [--as-of YYYYMMDD] [--db PATH]
                                                       重放持仓/现金/成本/已实现盈亏
  portfolio-diluted-cost --account ID [--as-of YYYYMMDD] [--db PATH]
                                                       摊薄成本估算与账本平均成本法并列对照；只读
  portfolio-ledger-nav --account ID --from YYYYMMDD --to YYYYMMDD [--prices FILE] [--db PATH]
                                                       单位净值序列与基线之后的最大回撤
  portfolio-ledger-validate --account ID [--db PATH]   账本不变量检查（现金/数量/撤销/拆分）
  portfolio-ledger-reconcile --account ID [--snapshot ID] [--db PATH]
                                                       逐项核对现金、证券市值和总资产（未提供字段为UNKNOWN）
  portfolio-ledger-confirm-real --account ID --confirm 用户显式确认为真实账户（无 --confirm 直接拒绝）

  账本完整性声明（跨日重建的产品前提；不改变账本数据）：
  portfolio-completeness-set --account ID --as-of YYYYMMDD --recorded-by WHO --confirm [--db PATH]
        [--last-reconciled-at ISO] [--events-through YYYYMMDD] [--unreported-risk yes|no] [--note TEXT]
        [--refresh-brief] [--market-db PATH] [--output PATH]
                                                       声明"用户已核对到哪个时点"；缺省按存在未上报交易风险处理
  portfolio-confirm-no-trades --recorded-by WHO --confirm [--account ID] [--date YYYYMMDD]
        [--db PATH] [--market-db PATH] [--output PATH] [--note TEXT] [--no-refresh-brief]
                                                       一键确认"截至目标日无未上报新交易"并自动刷新日报简报缓存
  portfolio-completeness --account ID [--db PATH]      只读查看当前完整性声明
  portfolio-account-list [--db PATH]                   只读列出本部署配置的账户及默认解析结果（C1）

  研究证据（唯一写路径；不通过 MCP 暴露）：
  portfolio-evidence-record --id ID --kind ROTATION --buy CODE [--sell CODE]
        --strategy ID --as-of YYYYMMDD [--valid-until YYYYMMDD]
        --status PENDING|VERIFIED|REVOKED --recorded-by WHO [--note TEXT] --confirm [--dry-run] [--db PATH]
                                                       写入一条可复核的研究证据记录；无 --confirm 直接拒绝
  portfolio-evidence-revoke --id ID --recorded-by WHO --confirm [--reason TEXT] [--db PATH]
                                                       受控撤回（VERIFIED→REVOKED，追加审计事件，不改写原记录）
  portfolio-evidence-history --id ID [--db PATH]       查看某条证据的状态变更历史
  portfolio-deconcentration-calibrate --account ID [--ts-code CODE] --confirm [--db PATH]
        [--cancel] [--reason TEXT]
        [--mode STANDARD|BOTTOM_GRIND_25] [--target-keep-bps 2500] [--tactical-slot-bps 1000]
        [--support-floor-milli 厘] [--anchor-price-milli 厘 --anchor-trade-date YYYYMMDD]
        [--trade-date YYYYMMDD] [--market-db PATH] [--reset-triggered]
                                                       校准或取消减仓/磨底降本状态机（--cancel 安全置 CANCELLED 保留历史）；
                                                       修改锚定价必须同时给出价格基准交易日
  portfolio-fvo <set|revoke|list> --account ID [--delta BPS] [--expires YYYYMMDD]
        [--created YYYYMMDD] [--invalidation JSON] [--thesis TEXT] [--overlay-id ID]
        [--active-only] [--market-db PATH] [--db PATH] [--no-refresh-brief]
                                                       录入/撤销/查询 v3.4.0 纯标量前瞻主观叠加层（±1000bps，TTL <= 20 交易日）；
                                                       set/revoke 成功后若已有最新日报简报缓存则原子重算刷新（--no-refresh-brief 跳过）

  收盘日报与研究候选（D1/C2/C6）：
  portfolio-daily-report --account ID [--date YYYYMMDD] [--snapshot ID] [--max-actions 0..3] [--format json|user|technical|both|brief] [--output PATH]
                         [--scenario-sell-fills PATH]  情景 JSON 数组，索引 plan_index / leg_index 均从 0 起；不改变计划
        [--market-db PATH] [--db PATH] [--format json|user|technical|both]
                                                      缺省 json=原始日报 JSON（向后兼容）；user/technical=双层
                                                      渲染正文；both={user,technical} JSON 信封
  portfolio-layered-screen --date YYYYMMDD [--market-db PATH]  股票与 ETF 独立的只读研究分层
  portfolio-etf-candidates --date YYYYMMDD [--categories broad,industry,bond,gold,cross_border]
        [--limit N] [--market-db PATH]                 适格 ETF 动态候选筛选（数据缺失显式 DEGRADED）
  portfolio-benchmarks [--start YYYYMMDD] [--end YYYYMMDD] [--market-db PATH]
                                                       事先固定的对照基准比较
  portfolio-s5-report [--account ID] [--date YYYYMMDD] [--defensive-mode CASH_EQUIVALENT|TREASURY_ETF]
        [--format json|markdown] [--output PATH] [--db PATH] [--market-db PATH] [--admission-db PATH]
                                                       S5 国内 8-ETF Ward HRP 月度调仓报告（只读）
  portfolio-s5-admit <grant|suspend|resume|revoke|status> --account ID [--note TEXT]
        [--valid-from ISO --valid-until ISO] [--operator WHO] [--admission-db PATH]
                                                       S5 实盘准入账本操作（默认 fail-closed SHADOW_ONLY）
  portfolio-s5-shadow-observe [--account ID] [--date YYYYMMDD] [--defensive-mode CASH_EQUIVALENT|TREASURY_ETF]
        [--db PATH] [--market-db PATH] [--research-db PATH] [--admission-db PATH] [--allow-supersede]
                                                       生成 S5 报告并幂等追加写入 research.sqlite 影子观察表
  portfolio-s5-glide <start|status|advance|accelerate|abort> --account ID [--tranches 3]
        [--dates YYYYMMDD,YYYYMMDD,YYYYMMDD] --note TEXT [--db PATH] [--market-db PATH] [--research-db PATH]
                                                       S5 3 批过渡期分批滑道状态机管理（追加写入 research.sqlite）
`;

/** 严格整数参数：拒绝小数、空串与超出安全整数范围的输入。 */
function intArg(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined) return undefined;
  const text = raw.trim();
  if (!/^-?\d+$/.test(text)) throw new Error(`${label} 需要整数（${raw}）`);
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new Error(`${label} 超出安全整数范围`);
  return value;
}

function requireArg(h: PortfolioCliHelpers, name: string): string {
  const value = h.arg(name);
  if (value === undefined || value.trim() === '') throw new Error(`需要 --${name}`);
  return value.trim();
}

/**
 * 价格文件（厘价）。两种写法都接受，统一归一化成"按日期"的 `{日期: {代码: 厘价}}`：
 * - 按日期：`{"20261019": {"159999.SZ": 1000}}`
 * - 按代码：`{"159999.SZ": {"20261019": 1000}}`
 * 也接受外面再包一层 `{"prices": ...}`。空/缺价表示该日无价（停牌），不伪造。
 */
function loadPrices(path: string): PriceTable {
  if (!existsSync(path)) throw new Error(`价格文件不存在：${path}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error: any) {
    throw new Error(`价格文件不是合法 JSON：${error?.message ?? error}`);
  }
  const table = (raw && typeof raw === 'object' && 'prices' in (raw as Record<string, unknown>))
    ? (raw as Record<string, unknown>).prices
    : raw;
  if (!table || typeof table !== 'object' || Array.isArray(table)) {
    throw new Error('价格文件需要形如 {"20261019": {"159999.SZ": 1000}} 或 {"159999.SZ": {"20261019": 1000}} 的对象');
  }
  const outer = Object.entries(table as Record<string, unknown>);
  // 外层键是 8 位日期 → 按日期；否则按代码（内层键必须是日期）。
  const dateMajor = outer.length === 0 || outer.every(([key]) => /^\d{8}$/.test(key));
  const result: PriceTable = {};
  const put = (date: string, code: string, price: unknown) => {
    if (!/^\d{8}$/.test(date)) throw new Error(`价格文件日期 ${date} 需要 YYYYMMDD`);
    if (typeof price !== 'number' || !Number.isSafeInteger(price) || price <= 0) {
      throw new Error(`价格文件 ${code} ${date} 需要正整数厘价`);
    }
    (result[date] ??= {})[code] = price;
  };
  for (const [key, value] of outer) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`价格文件 ${key} 的映射不合法`);
    for (const [inner, price] of Object.entries(value as Record<string, unknown>)) {
      if (dateMajor) put(key, inner, price);
      else put(inner, key, price);
    }
  }
  return result;
}

/** 从 CLI 参数拼一条账本事件；字段齐全与否交给 normalizeEvent 统一校验。 */
function eventFromArgs(h: PortfolioCliHelpers, accountId: string): LedgerEventInput {
  const ratioRaw = h.arg('ratio');
  let ratioNum = intArg(h.arg('ratio-num'), '--ratio-num');
  let ratioDen = intArg(h.arg('ratio-den'), '--ratio-den');
  if (ratioRaw !== undefined) {
    const match = /^(\d+)\s*[:/]\s*(\d+)$/.exec(ratioRaw.trim());
    if (!match) throw new Error('--ratio 需要形如 3/1');
    ratioNum = Number(match[1]);
    ratioDen = Number(match[2]);
  }
  return {
    event_id: requireArg(h, 'event-id'),
    account_id: accountId,
    event_type: requireArg(h, 'type'),
    occurred_on: h.ymd(requireArg(h, 'date'), '--date'),
    settled_on: h.arg('settled-on') ? h.ymd(h.arg('settled-on'), '--settled-on') : null,
    ts_code: h.arg('ts-code') ?? null,
    quantity: intArg(h.arg('quantity'), '--quantity') ?? null,
    price_milli: intArg(h.arg('price-milli'), '--price-milli') ?? null,
    gross_cents: intArg(h.arg('gross-cents'), '--gross-cents') ?? null,
    fee_cents: intArg(h.arg('fee-cents'), '--fee-cents') ?? null,
    tax_cents: intArg(h.arg('tax-cents'), '--tax-cents') ?? null,
    cash_delta_cents: intArg(h.arg('cash-delta-cents'), '--cash-delta-cents') ?? null,
    ratio_num: ratioNum ?? null,
    ratio_den: ratioDen ?? null,
    reverses_event_id: h.arg('reverses') ?? null,
    note: h.arg('note') ?? '',
    source: h.arg('source') ?? 'synthetic',
  };
}


/** 只读打开账户库：库不存在时报错而不是创建空库。 */
function openReadOnly(dbPath: string | undefined, marketPath?: string): DatabaseSync {
  const path = dbPath ?? portfolioDbPath();
  if (!existsSync(path)) throw new Error(`账户数据库不存在（${path}），请先运行 finance-ashare portfolio-import`);
  return openPortfolioDb(path, { writable: false, marketPath });
}

function loadSnapshot(db: DatabaseSync, id: string | undefined) {
  const snapshot = id ? readSnapshot(db, id) : latestSnapshot(db);
  if (!snapshot) throw new Error(id ? `账户快照 ${id} 不存在` : '账户库中没有任何快照，请先运行 portfolio-import');
  return snapshot;
}

/**
 * FVO 录入/撤销后同步最新一份日报简报缓存（RC-5 缓存陈旧陷阱）。
 *
 * `portfolio-fvo set|revoke` 只写叠加层表；若不同步刷新盘后预生成的
 * `YYYYMMDD.json`，次日早盘/午盘的私有 MCP 工具仍会读到旧的目标仓位与买单。
 * 只有“最新缓存存在 + 市场库可读”时才重算；任何失败都不回滚已提交的 FVO，
 * 但必须在 CLI JSON 中显式披露 `daily_brief_refresh_error`，绝不静默吞掉。
 */
function refreshDailyBriefCache(options: {
  portfolioDb: DatabaseSync;
  dbPath: string;
  accountId: string;
  marketDb: DatabaseSync | null;
  targetDate?: string | null;
  briefPath?: string;
}): { refreshedDate: string | null; path: string | null; error: string | null; brief: Record<string, any> | null } {
  const target = options.targetDate ?? latestDailyBriefDate(options.dbPath);
  if (!target) return { refreshedDate: null, path: null, error: null, brief: null };
  const targetPath = options.briefPath ?? dailyBriefPath(target, options.dbPath);
  if (!options.marketDb) return { refreshedDate: null, path: targetPath, error: 'market_db_unavailable', brief: null };
  try {
    const resolved = resolveAccountSnapshot(options.portfolioDb, options.accountId, undefined);
    const defaultPath = dailyBriefPath(target, options.dbPath);
    const priorPaths = options.briefPath && defaultPath !== targetPath
      ? [{ path: targetPath, tradeDate: target }, { path: defaultPath, tradeDate: target }]
      : [{ path: targetPath, tradeDate: target }];
    const report = buildDailyReport({
      portfolioDb: options.portfolioDb,
      marketDb: options.marketDb,
      accountId: options.accountId,
      asOfTradeDate: target,
      snapshotId: resolved.snapshot_id,
      priorDecisionSummary: readPriorDecisionSummary(priorPaths, options.accountId),
      deferRiskState: () => {},
    });
    const brief = buildDailyBrief(report);
    writeDailyBrief(targetPath, brief);
    return { refreshedDate: target, path: targetPath, error: null, brief };
  } catch (err) {
    return { refreshedDate: null, path: targetPath, error: err instanceof Error ? err.message : String(err), brief: null };
  }
}

function latestS5BriefDate(dbPath?: string): string | null {
  try {
    const dir = dailyBriefDir(dbPath);
    if (!existsSync(dir)) return null;
    const dates = readdirSync(dir)
      .filter(name => /^s5-\d{8}\.json$/.test(name))
      .map(name => name.slice(3, 11))
      .sort();
    return dates.at(-1) ?? null;
  } catch {
    return null;
  }
}

function positiveNumber(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} 需要正数`);
  return value;
}

/**
 * 读取用户提供的真实账户快照 JSON。字段口径与 `AccountSnapshot` 完全一致
 * （金额整数分、价格整数厘、数量整数份/股），因此不引入第二套格式。
 * 只做结构校验：任何缺字段/类型不符/负数一律拒绝，绝不替调用方补默认值。
 */
function parseSnapshotFile(path: string): AccountSnapshot {
  if (!existsSync(path)) throw new Error(`账户快照文件不存在：${path}`);
  let raw: any;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error: any) {
    throw new Error(`账户快照文件不是合法 JSON：${error?.message ?? error}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('账户快照文件需要是一个 JSON 对象');
  const snapshot = raw as Record<string, any>;

  const text = (value: unknown, label: string): string => {
    if (typeof value !== 'string' || value.trim() === '') throw new Error(`账户快照缺少 ${label}（需要非空字符串）`);
    return value.trim();
  };
  const int = (value: unknown, label: string, allowNegative = false): number => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error(`账户快照 ${label} 必须是整数`);
    if (!allowNegative && value < 0) throw new Error(`账户快照 ${label} 不能为负数`);
    return value;
  };

  const snapshotId = text(snapshot.snapshot_id, 'snapshot_id');
  const asOfRaw = text(snapshot.as_of, 'as_of');
  // 只接受两种明确写法；不做"去掉所有短横线"的宽松归一化，避免 16-10-2026 被
  // 误当成 16102026 这样的合法日期。
  let asOfDigits: string;
  if (/^\d{4}-\d{2}-\d{2}$/.test(asOfRaw)) asOfDigits = asOfRaw.replace(/-/g, '');
  else if (/^\d{8}$/.test(asOfRaw)) asOfDigits = asOfRaw;
  else throw new Error(`账户快照 as_of 需要 YYYYMMDD 或 YYYY-MM-DD，收到 ${asOfRaw}`);
  if (!/^\d{8}$/.test(asOfDigits)) throw new Error(`账户快照 as_of 需要 YYYYMMDD 或 YYYY-MM-DD，收到 ${asOfRaw}`);
  const asOf = `${asOfDigits.slice(0, 4)}-${asOfDigits.slice(4, 6)}-${asOfDigits.slice(6, 8)}`;

  if (!Array.isArray(snapshot.positions) || snapshot.positions.length === 0) {
    throw new Error('账户快照 positions 需要是非空数组');
  }
  const positions = snapshot.positions.map((p: any, i: number) => {
    if (!p || typeof p !== 'object') throw new Error(`账户快照 positions[${i}] 不是对象`);
    const quantity = int(p.quantity, `positions[${i}].quantity`);
    const refPrice = int(p.ref_price_milli, `positions[${i}].ref_price_milli`);
    const refCost = int(p.ref_cost_milli, `positions[${i}].ref_cost_milli`);
    if (quantity <= 0) throw new Error(`账户快照 positions[${i}].quantity 必须为正整数`);
    if (refPrice <= 0) throw new Error(`账户快照 positions[${i}].ref_price_milli 必须为正整数（厘）`);
    return {
      ts_code: text(p.ts_code, `positions[${i}].ts_code`),
      name: text(p.name, `positions[${i}].name`),
      quantity,
      ref_price_milli: refPrice,
      ref_cost_milli: refCost,
      market_value_cents: int(p.market_value_cents, `positions[${i}].market_value_cents`),
    };
  });

  const totalsRaw = snapshot.totals;
  if (!totalsRaw || typeof totalsRaw !== 'object') throw new Error('账户快照缺少 totals');
  const totals = {
    total_assets_cents: int(totalsRaw.total_assets_cents, 'totals.total_assets_cents'),
    securities_mv_cents: int(totalsRaw.securities_mv_cents, 'totals.securities_mv_cents'),
    cash_cents: int(totalsRaw.cash_cents, 'totals.cash_cents'),
    wealth_cents: int(totalsRaw.wealth_cents, 'totals.wealth_cents'),
    // 截图浮亏与按成本复算可能有差额（三位小数舍入），允许为负，也允许缺省。
    unrealized_pnl_cents: totalsRaw.unrealized_pnl_cents === undefined || totalsRaw.unrealized_pnl_cents === null
      ? 0 : int(totalsRaw.unrealized_pnl_cents, 'totals.unrealized_pnl_cents', true),
  };

  const warnings = Array.isArray(snapshot.warnings) ? snapshot.warnings.map((w: unknown) => String(w)) : [];
  return {
    snapshot_id: snapshotId,
    as_of: asOf,
    source: text(snapshot.source, 'source'),
    note: typeof snapshot.note === 'string' ? snapshot.note : '',
    warnings,
    // 真实快照的 is_current 由文件声明，但真正写入仍必须经 --confirm-current（见 CLI）。
    is_current: snapshot.is_current === true,
    positions,
    totals,
  };
}

export function runPortfolioCommand(command: string, h: PortfolioCliHelpers): boolean {
  if (runFeeCommand(command, h)) return true;
  if (runRiskPolicyCommand(command, h)) return true;
  switch (command) {
    case 'portfolio-import': {
      const file = h.arg('file');
      const dryRun = h.flag('dry-run');
      const confirmCurrent = h.flag('confirm-current');
      // 无 --file：保留既有演示基线导入（幂等）。
      if (!file) {
        const db = openPortfolioDb(h.arg('db'));
        try {
          const result = importDemoSnapshot(db);
          const reload = readSnapshot(db, DEMO_SNAPSHOT_ID)!;
          h.print({
            ...result,
            db: portfolioDbPath(),
            source: DEMO_SNAPSHOT.source,
            warnings: DEMO_SNAPSHOT.warnings,
            reconciliation: reconcile(reload),
            note: '只导入 PRD §3 截图基线；不写入历史成交、出入金或收益。真实账户请用 --file。',
          });
        } finally {
          db.close();
        }
        return true;
      }

      // 真实快照导入：解析 → （dry-run 只校验/对账）→ 用户确认 → 写入。
      const snapshot = parseSnapshotFile(file);
      if (snapshot.is_current && !confirmCurrent) {
        // 文件声明当前账户，但没有显式确认：拒绝，避免"自认当前"。
        throw new Error(`快照 ${snapshot.snapshot_id} 声明 is_current=true，但缺少 --confirm-current（只能由用户本人确认）`);
      }
      const effective: AccountSnapshot = confirmCurrent ? { ...snapshot, is_current: true } : { ...snapshot, is_current: false };
      const recon = reconcile(effective);

      if (dryRun) {
        h.print({
          dry_run: true,
          file,
          db: portfolioDbPath(),
          snapshot_id: effective.snapshot_id,
          as_of: effective.as_of,
          source: effective.source,
          is_current: effective.is_current,
          positions: effective.positions.length,
          securities_mv: effective.totals.securities_mv_cents / 100,
          cash: effective.totals.cash_cents / 100,
          wealth: effective.totals.wealth_cents / 100,
          total_assets: effective.totals.total_assets_cents / 100,
          reconciliation: recon,
          note: 'dry-run：只解析并逐项对账，未写入任何数据。确认无误后去掉 --dry-run 重新执行。',
        });
        return true;
      }

      const db = openPortfolioDb(h.arg('db'));
      try {
        const before = latestSnapshot(db);
        const result = importSnapshot(db, effective, { confirmCurrent });
        const reload = readSnapshot(db, effective.snapshot_id)!;
        h.print({
          ...result,
          file,
          db: portfolioDbPath(),
          source: effective.source,
          as_of: effective.as_of,
          is_current: effective.is_current,
          warnings: effective.warnings,
          reconciliation: reconcile(reload),
          previous_snapshot: before ? before.snapshot_id : null,
          note: '真实账户快照只落在本地私有账户库；不要把它提交到公开仓库。历史净值/回撤仍需基线之后的账本事件。',
        });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-summary': {
      const db = openReadOnly(h.arg('db'));
      try {
        const snapshot = loadSnapshot(db, h.arg('snapshot'));
        h.print({ summary: accountSummary(snapshot), reconciliation: reconcile(snapshot) });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-mark-current': {
      // 唯一能把快照标记为"当前账户"的路径：必须显式给出确认人；演示基线永远不能。
      const snapshotId = h.arg('snapshot');
      if (!snapshotId) throw new Error('portfolio-mark-current 需要 --snapshot ID');
      const confirmedBy = h.arg('confirmed-by');
      if (!confirmedBy) throw new Error('portfolio-mark-current 需要 --confirmed-by（谁确认的）');
      const db = openPortfolioDb(h.arg('db'));
      try {
        const result = markSnapshotCurrent(db, snapshotId, { confirmedBy });
        h.print({
          ...result,
          db: portfolioDbPath(),
          note: '只有用户确认过的真实快照才能标记为当前账户；此前 is_current=false 的快照只能产出演示（ILLUSTRATIVE）预案。',
        });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-scenario': {
      const action = h.arg('action') ?? 'hold';
      if (action !== 'hold' && action !== 'sell-buy') throw new Error('--action 需要 hold 或 sell-buy');
      const db = openReadOnly(h.arg('db'));
      try {
        h.print(runScenario(db, action, h));
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-decision':
      // 条件化配置比较：候选行情只从只读市场缓存读取（见 decisionCli.ts）。
      return runDecisionCommand(h);
    case 'portfolio-research-summary':
      // 研究模式晚间摘要：只读账户库与市场缓存，输出永远不是 ACTIONABLE。
      return runResearchSummaryCommand(h);
    case 'portfolio-risk-restart': {
      const accountId = requireArg(h, 'account');
      const tradeDate = h.ymd(requireArg(h, 'date'), '--date');
      const expectedPrincipalCents = Number(requireArg(h, 'initial-principal-cents'));
      const apply = h.flag('confirm');
      const dbPath = h.arg('db') ?? portfolioDbPath();
      const marketPath = h.arg('market-db') ?? ashareDbPath();
      if (!existsSync(dbPath)) throw new Error('账户库不存在');
      const db = openPortfolioDb(dbPath, { writable: false, marketPath });
      const market = openMarketCache(marketPath);
      try {
        if (!market) throw new Error('无法只读打开市场库');
        const preview = restartProspectiveRisk({ db, market, accountId, tradeDate, expectedPrincipalCents, apply: false });
        if (!apply || preview.status === 'ALREADY_APPLIED') h.print(preview);
        else {
          const writer = openPortfolioDb(dbPath, { marketPath });
          try { h.print(restartProspectiveRisk({ db: writer, market, accountId, tradeDate, expectedPrincipalCents, apply: true })); }
          finally { writer.close(); }
        }
      } finally {
        db.close();
        market?.close();
      }
      return true;
    }
    case 'portfolio-completeness-set': {
      const accountId = requireArg(h, 'account');
      if (!h.flag('confirm')) throw new Error('声明账本完整性需要显式 --confirm（该动作只能由用户本人执行）');
      const dbPath = h.arg('db') ?? portfolioDbPath();
      const db = openPortfolioDb(dbPath);
      try {
        const asOf = h.ymd(requireArg(h, 'as-of'), '--as-of');
        const unreportedRisk = (h.arg('unreported-risk') ?? 'yes').toLowerCase() !== 'no';
        const result = setAccountCompleteness(db, accountId, {
          as_of: asOf,
          last_user_reconciled_at: h.arg('last-reconciled-at') ?? (unreportedRisk ? null : new Date().toISOString()),
          reported_events_through: h.arg('events-through') ? h.ymd(h.arg('events-through')!, '--events-through') : null,
          // --unreported-risk yes|no：缺省保守为「存在未上报交易风险」。
          unreported_trade_risk: unreportedRisk,
          note: h.arg('note') ?? '',
        }, { confirm: true, recordedBy: requireArg(h, 'recorded-by') });
        let dailyBriefRefresh: Record<string, unknown> | undefined;
        if (h.flag('refresh-brief')) {
          const market = openMarketCache(h.arg('market-db') ?? ashareDbPath());
          try {
            const targetDate = latestDailyBriefDate(dbPath) ?? asOf;
            const refresh = refreshDailyBriefCache({
              portfolioDb: db,
              dbPath,
              accountId,
              marketDb: market,
              targetDate,
              briefPath: h.arg('output'),
            });
            dailyBriefRefresh = {
              refreshed: refresh.error === null && refresh.refreshedDate !== null,
              date: refresh.refreshedDate,
              path: refresh.path,
              error: refresh.error,
            };
          } finally {
            market?.close();
          }
        }
        h.print({
          ...result,
          ...(dailyBriefRefresh ? { daily_brief_refresh: dailyBriefRefresh } : {}),
          db: portfolioDbPath(),
          note: '完整性声明只描述"用户已核对到哪个时点"，不代表券商实时余额。',
        });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-confirm-no-trades': {
      if (!h.flag('confirm')) throw new Error('确认无新交易并声明账本完整性需要显式 --confirm（该动作只能由用户本人执行）');
      const recordedBy = requireArg(h, 'recorded-by');
      const dbPath = h.arg('db') ?? portfolioDbPath();
      const marketPath = h.arg('market-db') ?? ashareDbPath();
      const researchPath = h.arg('research-db') ?? ashareResearchDbPath();
      const db = openPortfolioDb(dbPath);
      const market = openMarketCache(marketPath);
      try {
        const account = resolveAccountId(db, h.arg('account'));
        const resolved = resolveAccountSnapshot(db, account.account_id);
        const s5Primary = (process.env.ASHARE_PRIMARY_STRATEGY ?? '').trim().toLowerCase() === 's5';
        const targetDate = h.arg('date')
          ? h.ymd(h.arg('date'), '--date')
          : ((s5Primary
            ? (latestS5BriefDate(dbPath) ?? latestDailyBriefDate(dbPath))
            : (latestDailyBriefDate(dbPath) ?? latestS5BriefDate(dbPath)))
            ?? defaultTradeDate(market, resolved.snapshot));
        const nowIso = new Date().toISOString();
        const note = h.arg('note') ?? 'confirmed no new trades';
        const result = setAccountCompleteness(db, account.account_id, {
          as_of: targetDate,
          reported_events_through: targetDate,
          unreported_trade_risk: false,
          last_user_reconciled_at: nowIso,
          note,
        }, { confirm: true, recordedBy });
        const skipRefresh = h.flag('no-refresh-brief');
        const outputPath = h.arg('output');
        const legacyBriefPath = outputPath ?? dailyBriefPath(targetDate, dbPath);
        const skipLegacyForS5 = !skipRefresh && s5Primary && !outputPath && !existsSync(legacyBriefPath);
        const skipLegacyRefresh = skipRefresh || skipLegacyForS5;
        const refresh = skipLegacyRefresh
          ? { refreshedDate: null, path: legacyBriefPath, error: null, brief: null }
          : refreshDailyBriefCache({
              portfolioDb: db,
              dbPath,
              accountId: account.account_id,
              marketDb: market,
              targetDate,
              briefPath: outputPath,
            });
        const s5BriefPath = join(dailyBriefDir(dbPath), `s5-${targetDate}.json`);
        const shouldRefreshS5 = !skipRefresh && (existsSync(s5BriefPath) || s5Primary);
        let s5Refresh: RefreshS5BriefAndShadowResult = {
          refreshed: false,
          date: null,
          brief_path: s5BriefPath,
          report_id: null,
          shadow_recorded: false,
          shadow_duplicate: false,
          shadow_superseded: false,
          error: null,
        };
        if (shouldRefreshS5) {
          s5Refresh = refreshS5BriefAndShadow({
            accountId: account.account_id,
            asOf: targetDate,
            marketDb: market,
            portfolioDb: db,
            marketDbPath: marketPath,
            portfolioDbPath: dbPath,
            researchDbPath: researchPath,
            admissionDbPath: h.arg('admission-db'),
            createIfMissing: s5Primary,
            recordShadow: false,
          });
        }
        const effectiveBrief = refresh.brief ?? readDailyBrief(legacyBriefPath);
        const executionReadiness = describeBriefReadiness({
          db,
          market,
          accountId: account.account_id,
          tradeDate: targetDate,
          brief: effectiveBrief,
        });
        h.print({
          account_id: account.account_id,
          date: targetDate,
          completeness: result.completeness,
          daily_brief_refresh: {
            refreshed: !skipLegacyRefresh && refresh.error === null && refresh.refreshedDate !== null,
            skipped: skipLegacyRefresh,
            ...(skipLegacyForS5 ? { reason: 's5_primary_no_v3_brief' } : {}),
            date: refresh.refreshedDate,
            path: refresh.path,
            error: refresh.error,
          },
          s5_brief_refresh: {
            refreshed: s5Refresh.refreshed,
            skipped: skipRefresh || !shouldRefreshS5,
            date: s5Refresh.refreshed ? targetDate : null,
            path: s5Refresh.brief_path,
            report_id: s5Refresh.report_id,
            error: s5Refresh.error,
          },
          execution_readiness: executionReadiness,
          db: dbPath,
        });
      } finally {
        market?.close();
        db.close();
      }
      return true;
    }
    case 'portfolio-account-list': {
      // C1：私有端点/日报省略 account_id 时使用的默认账户必须是“实际配置的唯一真实账户”。
      // 这里显式列出配置来源，供部署核对与验收使用；只读。
      const db = openReadOnly(h.arg('db'));
      try {
        const accounts = listConfiguredAccounts(db);
        const defaultResolution = (() => {
          try { return resolveAccountId(db, undefined); } catch (error: any) { return { error: error?.message ?? String(error) }; }
        })();
        h.print({
          accounts,
          default_resolution: defaultResolution,
          note: '默认账户解析规则：唯一已确认真实账户 → 用它；多个 → 要求显式 account_id；未知账户 → 拒绝。演示快照只能被显式点名。',
          db: portfolioDbPath(),
        });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-completeness': {
      const accountId = requireArg(h, 'account');
      const db = openReadOnly(h.arg('db'));
      try {
        h.print({ account_id: accountId, completeness: readAccountCompleteness(db, accountId), db: portfolioDbPath() });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-evidence-record': {
      const input = {
        evidence_id: requireArg(h, 'id'),
        kind: h.arg('kind') ?? 'ROTATION',
        buy_code: requireArg(h, 'buy'),
        sell_code: h.arg('sell')?.trim() || null,
        strategy_id: requireArg(h, 'strategy'),
        as_of: h.ymd(requireArg(h, 'as-of'), '--as-of'),
        valid_until: h.arg('valid-until') ? h.ymd(h.arg('valid-until'), '--valid-until') : null,
        status: (h.arg('status') ?? 'PENDING').toUpperCase() as EvidenceStatus,
        recorded_by: requireArg(h, 'recorded-by'),
      };
      if (!EVIDENCE_STATUSES.includes(input.status)) {
        throw new Error(`--status 需要 ${EVIDENCE_STATUSES.join(' / ')}`);
      }
      if (!h.flag('confirm') || h.flag('dry-run')) {
        // dry-run 只打印将要写入的内容，不建表、不写库；confirm 是唯一的写入门。
        h.print({ dry_run: true, would_record: input, note: '未加 --confirm：不写入。确认后由用户本人重新执行并加 --confirm。' });
        return true;
      }
      const db = openPortfolioDb(h.arg('db'));
      try {
        ensureEvidenceSchema(db);
        const result = recordResearchEvidence(db, input, { confirm: true });
        h.print({ ...result, db: portfolioDbPath(), note: '研究证据不代表收益保证；只有状态 VERIFIED 且代码/日期匹配时才可能支持条件化预案。' });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-evidence-revoke': {
      // 受控撤回：不删除、不改写原记录的经济字段，只追加状态变更事件。
      const evidenceId = requireArg(h, 'id');
      const recordedBy = requireArg(h, 'recorded-by');
      if (!h.flag('confirm') || h.flag('dry-run')) {
        h.print({
          dry_run: true,
          would_revoke: evidenceId,
          recorded_by: recordedBy,
          note: '未加 --confirm：不写入。撤回会让该证据立刻不再支持可执行预案，请确认后由用户本人重新执行。',
        });
        return true;
      }
      const db = openPortfolioDb(h.arg('db'));
      try {
        const result = revokeResearchEvidence(db, evidenceId, {
          confirm: true, recordedBy, reason: h.arg('reason') ?? '',
        });
        h.print({ ...result, db: portfolioDbPath(), note: '撤回只改变证据状态；原始记录与历史状态变更均可审计。' });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-evidence-history': {
      const evidenceId = requireArg(h, 'id');
      const db = openReadOnly(h.arg('db'));
      try {
        h.print({ evidence_id: evidenceId, history: readEvidenceStatusHistory(db, evidenceId), db: portfolioDbPath() });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-daily-report': {
      // D1 收盘日报：首屏就是"下一交易日最值得做的 0–3 个动作"。
      // --account 可选：缺省与私有 MCP 同一口径（本部署唯一真实账户），不再落到 'default'。
      // --format（goal-1026 双层输出）：缺省/json 保持原始 DailyReportResult JSON（向后兼容，
      // 现有调用方与回放脚本不受影响）；user/technical 输出对应层的 markdown 正文；
      // both 输出 {user, technical} 的 JSON 信封。渲染只消费 buildDailyReport 的同一份结果。
      const format = h.arg('format') ?? 'json';
      if (format !== 'json' && format !== 'user' && format !== 'technical' && format !== 'both' && format !== 'brief') {
        throw new Error('--format 需要 user|technical|both|brief|json 之一');
      }
      const dbPath = h.arg('db') ?? portfolioDbPath();
      if (!existsSync(dbPath)) throw new Error(`账户数据库不存在（${dbPath}），请先运行 finance-ashare portfolio-import`);
      const db = openPortfolioDb(dbPath, { writable: false });
      const market = openMarketCache(h.arg('market-db') ?? ashareDbPath());
      try {
        const account = resolveAccountId(db, h.arg('account'));
        const resolved = resolveAccountSnapshot(db, account.account_id, h.arg('snapshot'));
        const asOf = h.arg('date') ? h.ymd(h.arg('date'), '--date') : defaultTradeDate(market, resolved.snapshot);
        const maxActions = intArg(h.arg('max-actions'), '--max-actions');
        let previous: string | undefined;
        try { if (market) previous = previousTradeDay(market, asOf); } catch { /* No comparison without a usable calendar. */ }
        const output = format === 'brief' ? h.arg('output') : undefined;
        const priorDecisionSummary = readPriorDecisionSummary([
          ...(output ? [{ path: output, tradeDate: asOf }] : []),
          { path: dailyBriefPath(asOf, dbPath), tradeDate: asOf },
          ...(previous ? [{ path: dailyBriefPath(previous, dbPath), tradeDate: previous }] : []),
        ], account.account_id);
        const selected = h.arg('scenario-sell-fills');
        const selectedSellQuantities: unknown = selected ? JSON.parse(readFileSync(selected, 'utf8')) : undefined;
        if (selected && (!Array.isArray(selectedSellQuantities) || !selectedSellQuantities.every(row => row && typeof row === 'object'
          && ['plan_index', 'leg_index', 'quantity'].every(key => Number.isSafeInteger(row[key]) && row[key] >= 0)))) {
          throw new Error('--scenario-sell-fills 需要 plan_index、leg_index、quantity 均为非负整数的 JSON 数组');
        }
        const report = buildDailyReport({
          portfolioDb: db,
          marketDb: market,
          accountId: account.account_id,
          accountIdSource: account.source,
          asOfTradeDate: asOf,
          snapshotId: resolved.snapshot_id,
          ...(maxActions === undefined ? {} : { maxActions }),
          priorDecisionSummary,
          ...(Array.isArray(selectedSellQuantities) ? { selectedSellQuantities } : {}),
        });
        if (format === 'json') {
          h.print(report);
        } else if (format === 'brief') {
          // 每日流水线用 --output 预生成缓存；私有 MCP 只读该缓存，避免聊天请求重算全市场。
          const brief = buildDailyBrief(report);
          const output = h.arg('output');
          if (output) {
            writeDailyBrief(output, brief);
            h.print({
              ok: true, schema: DAILY_BRIEF_SCHEMA, output,
              as_of_trade_date: brief.as_of_trade_date, report_id: brief.report_id,
              status: brief.status, actionable: brief.actionable,
            });
          } else {
            h.print(brief);
          }
        } else {
          const rendered = renderDailyReport(report);
          if (format === 'user') process.stdout.write(rendered.user + '\n');
          else if (format === 'technical') process.stdout.write(rendered.technical + '\n');
          else h.print({ schema: 'daily-report-rendered/1.0', user: rendered.user, technical: rendered.technical });
        }
      } finally {
        market?.close();
        db.close();
      }
      return true;
    }
    case 'portfolio-layered-screen': {
      const asOf = h.ymd(requireArg(h, 'date'), '--date');
      const market = openMarketCache(h.arg('market-db') ?? ashareDbPath());
      if (!market) throw new Error(`市场缓存不存在（${h.arg('market-db') ?? ashareDbPath()}）`);
      try {
        h.print(buildLayeredScreen(market, asOf));
      } finally {
        market.close();
      }
      return true;
    }
    case 'portfolio-etf-candidates': {
      // C2 适格 ETF 候选筛选：只读市场缓存，数据缺失时显式 DEGRADED。
      const asOf = h.ymd(requireArg(h, 'date'), '--date');
      const market = openMarketCache(h.arg('market-db') ?? ashareDbPath());
      if (!market) throw new Error(`市场缓存不存在（${h.arg('market-db') ?? ashareDbPath()}）`);
      try {
        const categories = h.arg('categories')?.split(',').map(c => c.trim()).filter(Boolean);
        h.print(screenEtfCandidates(market, {
          asOf,
          categories: categories?.length ? categories : undefined,
          limit: intArg(h.arg('limit'), '--limit'),
        }));
      } finally {
        market.close();
      }
      return true;
    }
    case 'portfolio-benchmarks': {
      // C6 事先固定的对照基准（沪深300 ETF / 固定多资产篮子 / 原五只不动）。
      const market = openMarketCache(h.arg('market-db') ?? ashareDbPath());
      if (!market) throw new Error(`市场缓存不存在（${h.arg('market-db') ?? ashareDbPath()}）`);
      try {
        let feeContext;
        if (h.arg('account')) {
          const portfolio = openReadOnly(h.arg('db'));
          try {
            const accountId = resolveAccountId(portfolio, h.arg('account')).account_id;
            feeContext = loadFeeContext(portfolio, accountId, h.arg('end') ? h.ymd(h.arg('end'), '--end') : '99991231', h.arg('broker'));
          } finally { portfolio.close(); }
        }
        h.print(buildBenchmarkComparison({
          marketDb: market,
          start: h.arg('start') ? h.ymd(h.arg('start'), '--start') : undefined,
          end: h.arg('end') ? h.ymd(h.arg('end'), '--end') : undefined,
          fee_context: feeContext,
        }));
      } finally {
        market.close();
      }
      return true;
    }
    case 'portfolio-ledger-init': {
      const accountId = requireArg(h, 'account');
      const asOf = h.ymd(requireArg(h, 'as-of'), '--as-of');
      const db = openPortfolioDb(h.arg('db'));
      try {
        const result = initBaseline(db, accountId, {
          asOf,
          snapshotId: h.arg('snapshot'),
          cashCents: intArg(h.arg('cash'), '--cash'),
          note: h.arg('note') ?? '',
        });
        h.print({
          ...result,
          db: portfolioDbPath(),
          note: '基线是重放起点：此后只追加成交/出入金/分红/费用/公司行动，基线之前的持仓已包含在内，不要再重复录入。',
        });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-ledger-record': {
      const accountId = requireArg(h, 'account');
      const db = openPortfolioDb(h.arg('db'));
      try {
        resolveAccountId(db, accountId);
        const market = openMarketCache(h.arg('market-db') ?? ashareDbPath());
        let result;
        try { result = recordEvent(db, eventFromArgs(h, accountId), { mode: h.flag('dry-run') ? 'dry_run' : 'live', calendar: market ? settlementCalendarFromDb(market) : undefined }); }
        finally { market?.close(); }
        h.print({ ...result, db: portfolioDbPath(), dry_run: h.flag('dry-run') });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-ledger-import': {
      const accountId = requireArg(h, 'account');
      const file = requireArg(h, 'file');
      if (!existsSync(file)) throw new Error(`事件文件不存在：${file}`);
      let parsed: unknown;
      const text = readFileSync(file, 'utf8');
      const fromCsv = h.arg('format') === 'csv' || /\.csv$/i.test(file);
      if (fromCsv) {
        parsed = parseTradeCsv(text, { accountId, brokerId: h.arg('broker') }).events;
      } else {
        try { parsed = JSON.parse(text); }
        catch (error: any) { throw new Error(`事件文件不是合法 JSON：${error?.message ?? error}`); }
      }
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as any)?.events) ? (parsed as any).events : null;
      if (!list) throw new Error('事件文件需要 JSON events 或券商 CSV');
      const db = openPortfolioDb(h.arg('db'));
      try {
        resolveAccountId(db, accountId);
        const market = openMarketCache(h.arg('market-db') ?? ashareDbPath());
        let result;
        try {
          result = importEvents(db, accountId, list as LedgerEventInput[], {
            continueOnConflict: h.flag('continue-on-conflict'),
            mode: h.flag('dry-run') ? 'dry_run' : 'live',
            calendar: market ? settlementCalendarFromDb(market) : undefined,
            // CSV: v1->v2 id migration compatibility. JSON event imports keep
            // strict event_id semantics; only broker statements need content
            // dedupe for rows imported before the id scheme changed.
            dedupeByContent: fromCsv,
          });
        } finally { market?.close(); }
        h.print({
          ...result,
          file,
          db: portfolioDbPath(),
          note: result.aborted
            ? '冲突导致整批回滚：账本事件零部分写入；冲突本身已单独留痕。'
            : '重复导入同 id 同内容为 DUPLICATE（不新增行）；券商 CSV 还会按成交事实与历史行去重（含 v1 id / 带不带 --broker）；同 id 不同内容只写冲突表，不覆盖原记录。',
        });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-ledger-batch': {
      const inputPath = h.arg('input') ?? h.arg('file');
      let rawText: string;
      if (inputPath) {
        if (!existsSync(inputPath)) throw new Error(`批量事件文件不存在：${inputPath}`);
        rawText = readFileSync(inputPath, 'utf8');
      } else {
        rawText = readFileSync(0, 'utf8');
      }
      if (!rawText.trim()) throw new Error('portfolio-ledger-batch 需要 --input FILE 或 stdin JSON 输入');
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch (error: any) {
        throw new Error(`批量事件输入不是合法 JSON：${error?.message ?? error}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('portfolio-ledger-batch JSON 顶层必须是对象');
      }
      const payload = parsed as {
        account_id?: string;
        events?: RawLedgerEventInput[];
        completeness?: BatchCompletenessUpdate | null;
        dry_run?: boolean;
        confirm?: boolean;
        recorded_by?: string;
      };

      const flagDryRun = h.flag('dry-run');
      const flagCommit = h.flag('commit');
      if (flagDryRun && flagCommit) {
        throw new Error('不能同时指定 --dry-run 和 --commit');
      }
      const dryRun = flagDryRun ? true : flagCommit ? false : payload.dry_run === false ? false : true;
      const confirm = h.flag('confirm') || payload.confirm === true;
      const recordedBy = h.arg('recorded-by') ?? (typeof payload.recorded_by === 'string' ? payload.recorded_by : undefined);

      const cliAccount = h.arg('account')?.trim();
      const payloadAccount = typeof payload.account_id === 'string' && payload.account_id.trim() !== ''
        ? payload.account_id.trim()
        : undefined;
      if (cliAccount && payloadAccount && cliAccount !== payloadAccount) {
        throw new Error(`--account (${cliAccount}) 与 JSON 中的 account_id (${payloadAccount}) 不一致`);
      }

      const dbPath = h.arg('db') ?? portfolioDbPath();
      const marketPath = h.arg('market-db') ?? ashareDbPath();
      const researchPath = h.arg('research-db') ?? ashareResearchDbPath();
      const db = openPortfolioDb(dbPath, { marketPath });
      const market = openMarketCache(marketPath);
      try {
        const accountId = resolveAccountId(db, cliAccount ?? payloadAccount).account_id;
        const result = recordEventBatchAtomic(db, {
          account_id: accountId,
          events: payload.events,
          completeness: payload.completeness,
          dry_run: dryRun,
          confirm,
          recorded_by: recordedBy,
        }, { marketDb: market });

        let s5BriefRefresh: RefreshS5BriefAndShadowResult | null = null;
        if (result.ok && result.committed && !h.flag('no-refresh-s5')) {
          s5BriefRefresh = refreshS5BriefAndShadow({
            accountId,
            asOf: h.arg('s5-date') ? h.ymd(h.arg('s5-date'), '--s5-date') : undefined,
            marketDb: market,
            portfolioDb: db,
            marketDbPath: marketPath,
            portfolioDbPath: dbPath,
            researchDbPath: researchPath,
            admissionDbPath: h.arg('admission-db'),
            briefDir: h.arg('brief-dir'),
            allowSupersede: true,
          });
        }

        h.print({
          ...result,
          ...(s5BriefRefresh ? { s5_brief_refresh: s5BriefRefresh } : {}),
          db: dbPath,
        });
      } finally {
        market?.close();
        db.close();
      }
      return true;
    }
    case 'portfolio-ledger-reconcile': {
      const db = openReadOnly(h.arg('db'));
      try {
        const accountId = resolveAccountId(db, h.arg('account')).account_id;
        const snapshot = resolveAccountSnapshot(db, accountId, h.arg('snapshot')).snapshot;
        h.print(reconcileAccountVsLedger(db, accountId, snapshot));
      } finally { db.close(); }
      return true;
    }
    case 'portfolio-ledger-replay': {
      const accountId = requireArg(h, 'account');
      const db = openReadOnly(h.arg('db'));
      try {
        h.print({ ...replayAccount(db, accountId, { asOf: h.arg('as-of') ? h.ymd(h.arg('as-of'), '--as-of') : undefined }), db: portfolioDbPath() });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-diluted-cost': {
      // 摊薄成本估算；只读，不改账本。
      const accountId = requireArg(h, 'account');
      const db = openReadOnly(h.arg('db'));
      try {
        h.print({
          ...buildDilutedCostView(db, accountId, {
            asOf: h.arg('as-of') ? h.ymd(h.arg('as-of'), '--as-of') : undefined,
          }),
          db: portfolioDbPath(),
        });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-ledger-nav': {
      const accountId = requireArg(h, 'account');
      const from = h.arg('from') ? h.ymd(h.arg('from'), '--from') : undefined;
      const to = h.ymd(requireArg(h, 'to'), '--to');
      const prices = h.arg('prices') ? loadPrices(h.arg('prices')!) : {};
      const db = openReadOnly(h.arg('db'));
      try {
        h.print({ ...buildNavSeries(db, accountId, { from, to, prices }), db: portfolioDbPath() });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-ledger-validate': {
      const accountId = requireArg(h, 'account');
      const db = openReadOnly(h.arg('db'));
      try {
        h.print({ ...validateLedger(db, accountId), db: portfolioDbPath() });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-ledger-confirm-real': {
      const accountId = requireArg(h, 'account');
      if (!h.flag('confirm')) {
        throw new Error('确认真实账户必须显式给出 --confirm；该动作只能由用户本人执行');
      }
      const db = openPortfolioDb(h.arg('db'));
      try {
        h.print({ ...confirmRealAccount(db, accountId, { confirm: true, note: h.arg('note') ?? '' }), db: portfolioDbPath() });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-deconcentration-calibrate': {
      const accountId = requireArg(h, 'account');
      if (!h.flag('confirm')) {
        throw new Error('校准减仓状态机必须显式给出 --confirm');
      }
      const modeArgRaw = h.arg('mode')?.trim().toUpperCase();
      if (modeArgRaw !== undefined && modeArgRaw !== 'STANDARD' && modeArgRaw !== 'BOTTOM_GRIND_25') {
        throw new Error(`--mode 仅支持 STANDARD 或 BOTTOM_GRIND_25（收到 ${modeArgRaw}）`);
      }
      const planMode = modeArgRaw as ('STANDARD' | 'BOTTOM_GRIND_25' | undefined);
      const targetKeepBps = intArg(h.arg('target-keep-bps'), '--target-keep-bps');
      const tacticalSlotBps = intArg(h.arg('tactical-slot-bps'), '--tactical-slot-bps');
      const rawFloor = intArg(h.arg('support-floor-milli'), '--support-floor-milli');
      const supportFloorMilli = rawFloor === undefined ? undefined : rawFloor === 0 ? null : rawFloor;
      const anchorPriceMilli = intArg(h.arg('anchor-price-milli'), '--anchor-price-milli');
      const anchorTradeDate = h.arg('anchor-trade-date')?.trim();
      if (anchorPriceMilli !== undefined && !anchorTradeDate) {
        throw new Error('修改锚定价必须同时给出价格基准交易日 --anchor-trade-date YYYYMMDD');
      }
      const tsCode = h.arg('ts-code') ?? '159558.SZ';
      const db = openPortfolioDb(h.arg('db'));
      try {
        const resolvedAcc = resolveAccountId(db, accountId).account_id;
        if (h.flag('cancel')) {
          const cancelled = cancelDeconcentrationPlan(
            db,
            resolvedAcc,
            tsCode,
            h.arg('reason') ?? 'operator_cancelled',
          );
          h.print({ ...cancelled, db: portfolioDbPath() });
          return true;
        }
        let currentShares: number | undefined;
        let currentPriceMilli: number | undefined;
        let navCents: number | undefined;
        if (planMode !== undefined || targetKeepBps !== undefined || tacticalSlotBps !== undefined) {
          const original = resolveAccountSnapshot(db, resolvedAcc).snapshot;
          const market = openMarketCache(h.arg('market-db') ?? ashareDbPath());
          try {
            let latestMarketDate: string | undefined;
            if (market) {
              const row = market.prepare('SELECT MAX(trade_date) AS d FROM fund_daily').get() as { d?: string } | undefined;
              if (row?.d) latestMarketDate = String(row.d);
            }
            const tradeDate = h.arg('trade-date') ?? latestMarketDate ?? original.as_of.replace(/-/g, '');
            const calendar = market ? settlementCalendarFromDb(market) : undefined;
            const state = resolveAccountState(db, resolvedAcc, tradeDate, undefined, { calendar }).snapshot;
            let securitiesMvCents = 0;
            for (const pos of state.positions) {
              if (!(pos.quantity > 0)) continue;
              let pxMilli = pos.ref_price_milli ?? 0;
              if (market) {
                const fundBar = market.prepare(
                  'SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date <= ? AND close > 0 ORDER BY trade_date DESC LIMIT 1',
                ).get(pos.ts_code, tradeDate) as { close?: number } | undefined;
                if (fundBar?.close) {
                  pxMilli = Math.round(Number(fundBar.close) * 1000);
                } else {
                  const stockBar = market.prepare(
                    'SELECT close FROM daily WHERE ts_code = ? AND trade_date <= ? AND close > 0 ORDER BY trade_date DESC LIMIT 1',
                  ).get(pos.ts_code, tradeDate) as { close?: number } | undefined;
                  if (stockBar?.close) pxMilli = Math.round(Number(stockBar.close) * 1000);
                }
              }
              if (pos.ts_code === tsCode) {
                currentShares = pos.quantity;
                if (pxMilli > 0) currentPriceMilli = pxMilli;
              }
              securitiesMvCents += pxMilli > 0 ? Math.round(pos.quantity * (pxMilli / 10)) : (pos.market_value_cents ?? 0);
            }
            if (currentShares === undefined) currentShares = 0;
            navCents = (state.totals.cash_cents ?? 0) + (state.totals.wealth_cents ?? 0) + securitiesMvCents;
          } finally {
            market?.close();
          }
        }
        const result = calibrateDeconcentrationPlan(db, {
          account_id: resolvedAcc,
          ts_code: tsCode,
          plan_mode: planMode,
          target_keep_bps: targetKeepBps,
          tactical_slot_bps: tacticalSlotBps,
          current_shares: currentShares,
          current_price_milli: currentPriceMilli,
          nav_cents: navCents,
          support_floor_milli: supportFloorMilli,
          anchor_price_milli: anchorPriceMilli,
          anchor_trade_date: anchorTradeDate,
          reset_triggered: h.flag('reset-triggered'),
        });
        h.print({ ...result, nav_cents: navCents, current_shares: currentShares, current_price_milli: currentPriceMilli, db: portfolioDbPath() });
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-fvo': {
      const rawSub = h.arg('action') ?? process.argv[3];
      const sub = rawSub?.trim().toLowerCase();
      if (sub !== 'set' && sub !== 'revoke' && sub !== 'list') {
        throw new Error('用法: portfolio-fvo <set|revoke|list> --account ID ...');
      }
      const accountId = requireArg(h, 'account');
      if (sub === 'list') {
        const db = openReadOnly(h.arg('db'));
        try {
          const resolvedAcc = resolveAccountId(db, accountId).account_id;
          h.print({
            account_id: resolvedAcc,
            overlays: listForwardViewOverlays(db, resolvedAcc, { activeOnly: h.flag('active-only') }),
            db: portfolioDbPath(),
          });
        } finally {
          db.close();
        }
        return true;
      }
      const db = openPortfolioDb(h.arg('db'));
      const dbPath = h.arg('db') ?? portfolioDbPath();
      try {
        const resolvedAcc = resolveAccountId(db, accountId).account_id;
        if (sub === 'revoke') {
          const res = revokeForwardViewOverlay(db, { accountId: resolvedAcc, overlayId: h.arg('overlay-id') });
          const market = h.flag('no-refresh-brief') ? null : openMarketCache(h.arg('market-db') ?? ashareDbPath());
          try {
            const refresh = h.flag('no-refresh-brief')
              ? { refreshedDate: null, error: null }
              : refreshDailyBriefCache({
                  portfolioDb: db, dbPath, accountId: resolvedAcc, marketDb: market,
                });
            h.print({
              ...res,
              account_id: resolvedAcc,
              refreshed_daily_brief_date: refresh.refreshedDate,
              ...(refresh.error ? { daily_brief_refresh_error: refresh.error } : {}),
              db: portfolioDbPath(),
            });
          } finally {
            market?.close();
          }
          return true;
        }
        const deltaBps = intArg(requireArg(h, 'delta'), '--delta')!;
        const expiresTradeDate = h.ymd(requireArg(h, 'expires'), '--expires');
        const createdDate = h.arg('created')
          ? h.ymd(h.arg('created'), '--created')
          : new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
        const invalidationRuleJson = requireArg(h, 'invalidation');
        const thesisSummary = requireArg(h, 'thesis');
        const market = openMarketCache(h.arg('market-db') ?? ashareDbPath());
        try {
          const created = setForwardViewOverlay(db, {
            overlayId: h.arg('overlay-id'),
            accountId: resolvedAcc,
            createdDate,
            expiresTradeDate,
            equityDeltaBps: deltaBps,
            invalidationRuleJson,
            thesisSummary,
          }, market);
          const refresh = h.flag('no-refresh-brief')
            ? { refreshedDate: null, error: null }
            : refreshDailyBriefCache({
                portfolioDb: db, dbPath, accountId: resolvedAcc, marketDb: market,
              });
          h.print({
            ...created,
            account_id: resolvedAcc,
            refreshed_daily_brief_date: refresh.refreshedDate,
            ...(refresh.error ? { daily_brief_refresh_error: refresh.error } : {}),
            db: portfolioDbPath(),
          });
        } finally {
          market?.close();
        }
      } finally {
        db.close();
      }
      return true;
    }
    case 'portfolio-s5-report': {
      const marketPath = h.arg('market-db') ?? ashareDbPath();
      const dbPath = h.arg('db') ?? portfolioDbPath();
      const researchPath = h.arg('research-db') ?? ashareResearchDbPath();
      const db = openReadOnly(dbPath, marketPath);
      const market = openMarketCache(marketPath);
      if (!market) {
        db.close();
        throw new Error(`市场缓存不存在（${marketPath}）`);
      }
      let researchDb: DatabaseSync | null = null;
      if (existsSync(researchPath)) {
        try {
          const rReal = realpathSync(researchPath);
          const mReal = existsSync(marketPath) ? realpathSync(marketPath) : marketPath;
          const pReal = existsSync(dbPath) ? realpathSync(dbPath) : dbPath;
          if (rReal !== mReal && rReal !== pReal) {
            researchDb = new DatabaseSync(researchPath, { readOnly: true });
            researchDb.exec('PRAGMA busy_timeout = 15000;');
          }
        } catch {
          researchDb = null;
        }
      }
      try {
        const asOf = h.arg('date')
          ? h.ymd(h.arg('date'), '--date')
          : defaultClosedS5Date(market);
        const rawMode = h.arg('defensive-mode')?.trim().toUpperCase();
        let defensiveModeOverride: S5DefensiveReservoirMode | undefined;
        if (rawMode !== undefined) {
          if (rawMode !== 'CASH_EQUIVALENT' && rawMode !== 'TREASURY_ETF') {
            throw new Error('--defensive-mode 需要 CASH_EQUIVALENT 或 TREASURY_ETF');
          }
          defensiveModeOverride = rawMode;
        }
        const format = (h.arg('format') ?? 'json').trim().toLowerCase();
        if (format !== 'json' && format !== 'markdown') {
          throw new Error('--format 需要 json 或 markdown');
        }
        const report = buildS5DomHrpReport({
          portfolioDb: db,
          ashareDb: market,
          researchDb,
          accountId: h.arg('account'),
          asOf,
          admissionDbPath: h.arg('admission-db'),
          defensiveModeOverride,
        });
        const output = h.arg('output');
        if (output) {
          const content = format === 'markdown'
            ? renderS5DomHrpMarkdown(report) + '\n'
            : `${JSON.stringify(report, null, 2)}\n`;
          writeAtomicPrivateFile(output, content);
          h.print({
            ok: true,
            output,
            as_of: report.as_of,
            account_id: report.account_id,
            admission_status: report.admission_status,
            rebalance_decision: report.cadence.rebalance_decision,
          });
        } else if (format === 'markdown') {
          process.stdout.write(renderS5DomHrpMarkdown(report) + '\n');
        } else {
          h.print(report);
        }
      } finally {
        researchDb?.close();
        market.close();
        db.close();
      }
      return true;
    }
    case 'portfolio-s5-admit': {
      const sub = (h.arg('action') ?? process.argv[3] ?? '').trim().toLowerCase();
      const accountId = requireArg(h, 'account');
      const admissionDbPath = h.arg('admission-db');
      if (sub === 'status') {
        const asOf = h.arg('date') ? h.ymd(h.arg('date'), '--date') : undefined;
        const policy = loadS5DomHrpPolicy({ accountId, asOf, admissionDbPath });
        h.print({
          account_id: accountId,
          strategy_id: policy.strategyId,
          version: policy.version,
          content_hash: policy.contentHash,
          admission_status: policy.admissionStatus,
          can_execute_live: policy.canExecuteLive,
          admission_reason: policy.admissionReason,
          latest_action: policy.latestAdmissionAction,
          valid_from: policy.latestAdmissionValidFrom,
          valid_until: policy.latestAdmissionValidUntil,
          admission_db_path: policy.admissionDbPath,
        });
        return true;
      }
      const actionMap: Record<string, AdmissionAction> = {
        grant: 'GRANT',
        suspend: 'SUSPEND',
        pause: 'SUSPEND',
        resume: 'RESUME',
        revoke: 'REVOKE',
      };
      const action = actionMap[sub];
      if (!action) {
        throw new Error('用法: portfolio-s5-admit <grant|suspend|resume|revoke|status> --account ID [--note TEXT] [--valid-from ISO --valid-until ISO] [--operator WHO]');
      }
      const reason = requireArg(h, 'note');
      const res = recordS5AdmissionAction({
        action,
        accountId,
        reason,
        operator: h.arg('operator'),
        validFrom: h.arg('valid-from'),
        validUntil: h.arg('valid-until'),
        admissionDbPath,
      });
      h.print({
        recorded: res.recorded,
        account_id: res.account_id,
        strategy_id: res.strategy_id,
        version: res.version,
        content_hash: res.content_hash,
        admission_status: res.policy.admissionStatus,
        can_execute_live: res.policy.canExecuteLive,
        admission_db_path: res.admission_db_path,
      });
      return true;
    }
    case 'portfolio-s5-shadow-observe': {
      const marketPath = h.arg('market-db') ?? ashareDbPath();
      const researchPath = h.arg('research-db') ?? ashareResearchDbPath();
      const portfolioPath = h.arg('db') ?? portfolioDbPath();
      const realPaths = new Map<string, string>();
      for (const [role, p] of [['ashare', marketPath], ['research', researchPath], ['portfolio', portfolioPath]] as const) {
        let key = p;
        try { key = realpathSync(p); } catch { /* file may not exist yet */ }
        const prev = realPaths.get(key);
        if (prev) throw new Error(`S5 影子观察拒绝共享库路径: ${role} 与 ${prev} 指向同一文件 (${key})`);
        realPaths.set(key, role);
      }
      const db = openReadOnly(portfolioPath, marketPath);
      const market = openMarketCache(marketPath);
      if (!market) {
        db.close();
        throw new Error(`市场缓存不存在（${marketPath}）`);
      }
      const researchDb = openResearchDb(researchPath, marketPath);
      try {
        const asOf = h.arg('date')
          ? h.ymd(h.arg('date'), '--date')
          : defaultClosedS5Date(market);
        const allowSupersede = Boolean(h.flag('allow-supersede'));
        const rawMode = h.arg('defensive-mode')?.trim().toUpperCase();
        let defensiveModeOverride: S5DefensiveReservoirMode | undefined;
        if (rawMode !== undefined) {
          if (rawMode !== 'CASH_EQUIVALENT' && rawMode !== 'TREASURY_ETF') {
            throw new Error('--defensive-mode 需要 CASH_EQUIVALENT 或 TREASURY_ETF');
          }
          defensiveModeOverride = rawMode;
        }
        const report = buildS5DomHrpReport({
          portfolioDb: db,
          ashareDb: market,
          researchDb,
          accountId: h.arg('account'),
          asOf,
          admissionDbPath: h.arg('admission-db'),
          defensiveModeOverride,
        });
        const observation = recordS5ShadowObservation(researchDb, report, { allowSupersede });
        h.print({
          observation,
          report_summary: {
            as_of: report.as_of,
            account_id: report.account_id,
            status: report.status,
            admission_status: report.admission_status,
            can_present_as_executable: report.can_present_as_executable,
            rebalance_decision: report.cadence.rebalance_decision,
            l1_distance: report.allocation.l1_distance,
            legs_count: report.legs.length,
          },
          research_db: researchPath,
        });
      } finally {
        researchDb.close();
        market.close();
        db.close();
      }
      return true;
    }
    case 'portfolio-s5-glide': {
      const sub = (h.arg('action') ?? process.argv[3] ?? '').trim().toLowerCase();
      if (!['start', 'status', 'advance', 'accelerate', 'abort'].includes(sub)) {
        throw new Error(
          '用法: portfolio-s5-glide <start|status|advance|accelerate|abort> --account ID [--tranches 3] [--dates YYYYMMDD,YYYYMMDD,YYYYMMDD] --note TEXT [--db PATH] [--market-db PATH] [--research-db PATH]',
        );
      }
      const accountId = requireArg(h, 'account');
      const marketPath = h.arg('market-db') ?? ashareDbPath();
      const researchPath = h.arg('research-db') ?? ashareResearchDbPath();
      const portfolioPath = h.arg('db') ?? portfolioDbPath();
      const realPaths = new Map<string, string>();
      for (const [role, p] of [['ashare', marketPath], ['research', researchPath], ['portfolio', portfolioPath]] as const) {
        let key = p;
        try { key = realpathSync(p); } catch { /* file may not exist yet */ }
        const prev = realPaths.get(key);
        if (prev) throw new Error(`S5 过渡滑道拒绝共享库路径: ${role} 与 ${prev} 指向同一文件 (${key})`);
        realPaths.set(key, role);
      }

      const market = existsSync(marketPath) ? openMarketCache(marketPath) : null;
      try {
        const asOf = h.arg('date')
          ? h.ymd(h.arg('date'), '--date')
          : market
            ? defaultClosedS5Date(market)
            : shanghaiToday();

        if (sub === 'status') {
          let rdb: DatabaseSync | null = null;
          if (existsSync(researchPath)) {
            rdb = new DatabaseSync(researchPath, { readOnly: true });
            rdb.exec('PRAGMA busy_timeout = 15000;');
          }
          try {
            const transition = evaluateActiveS5Transition(rdb, accountId, asOf);
            h.print({
              account_id: accountId,
              as_of: asOf,
              research_db: researchPath,
              transition,
            });
          } finally {
            rdb?.close();
          }
          return true;
        }

        const note = requireArg(h, 'note');
        const admissionDbPath = h.arg('admission-db');
        const researchDb = openResearchDb(researchPath, marketPath);
        const pDb = existsSync(portfolioPath) ? openReadOnly(portfolioPath, marketPath) : null;
        try {
          let result;
          if (sub === 'start') {
            const tranches = intArg(h.arg('tranches'), '--tranches') ?? 3;
            const datesRaw = requireArg(h, 'dates');
            const dates = datesRaw.split(',').map(s => h.ymd(s.trim(), '--dates')).filter(Boolean);
            const unmanagedCodes = h.arg('unmanaged-codes')
              ? h.arg('unmanaged-codes')!.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
              : undefined;

            const legacyPositions: Array<{ ts_code: string; market_value_cents: number }> = [];
            if (pDb) {
              const resolvedAcc = resolveAccountId(pDb, accountId).account_id;
              const resolvedSnap = resolveAccountSnapshot(pDb, resolvedAcc);
              const calendar = market ? settlementCalendarFromDb(market) : undefined;
              const replay = replayAccount(pDb, resolvedAcc, { asOf, calendar });
              const snapPriceByCode = new Map(resolvedSnap.snapshot.positions.map(p => [p.ts_code, p.ref_price_milli]));
              for (const pos of replay.positions) {
                if (pos.quantity <= 0) continue;
                let priceMilli = snapPriceByCode.get(pos.ts_code) ?? Math.round(pos.cost_milli_avg);
                if (market) {
                  const fundRow = market.prepare(
                    'SELECT close FROM fund_daily WHERE ts_code = ? AND trade_date <= ? AND close > 0 ORDER BY trade_date DESC LIMIT 1',
                  ).get(pos.ts_code, asOf) as { close?: number } | undefined;
                  if (fundRow?.close) {
                    priceMilli = Math.round(Number(fundRow.close) * 1000);
                  } else {
                    const stockRow = market.prepare(
                      'SELECT close FROM daily WHERE ts_code = ? AND trade_date <= ? AND close > 0 ORDER BY trade_date DESC LIMIT 1',
                    ).get(pos.ts_code, asOf) as { close?: number } | undefined;
                    if (stockRow?.close) priceMilli = Math.round(Number(stockRow.close) * 1000);
                  }
                }
                if (priceMilli > 0) {
                  legacyPositions.push({
                    ts_code: pos.ts_code,
                    market_value_cents: valueCents(pos.quantity, priceMilli),
                  });
                }
              }
            }

            result = startS5Transition(researchDb, {
              accountId,
              tranches,
              dates,
              legacyPositions,
              unmanagedCodes,
              note,
            });
          } else if (sub === 'advance') {
            result = advanceS5Transition(researchDb, {
              accountId,
              note,
              asOf: h.arg('date') ? asOf : undefined,
            });
          } else if (sub === 'accelerate') {
            result = accelerateS5Transition(researchDb, {
              accountId,
              note,
              asOf: h.arg('date') ? asOf : undefined,
            });
          } else {
            result = abortS5Transition(researchDb, { accountId, note });
          }

          const briefRefresh = refreshS5BriefAndShadow({
            accountId,
            asOf,
            marketDb: market,
            portfolioDb: pDb,
            marketDbPath: marketPath,
            portfolioDbPath: portfolioPath,
            researchDb,
            admissionDbPath,
            createIfMissing: false,
            recordShadow: false,
          });
          h.print({
            ...result,
            research_db: researchPath,
            brief_cache_refreshed: briefRefresh.refreshed,
            refreshed_brief_date: asOf,
          });
          return true;
        } finally {
          pDb?.close();
          researchDb.close();
        }
      } finally {
        market?.close();
      }
    }
    default:
      return false;
  }
}

/** 供 CLI 与 MCP 共用；所有参数都显式，不读 process.argv。 */
export function runScenario(db: DatabaseSync, action: string, h: PortfolioCliHelpers) {
  const accountId = resolveAccountId(db, h.arg('account')).account_id;
  const original = resolveAccountSnapshot(db, accountId, h.arg('snapshot')).snapshot;
  const tradeDate = h.arg('trade-date') ?? original.as_of.replace(/-/g, '');
  const snapshot = resolveAccountState(db, accountId, tradeDate, h.arg('snapshot')).snapshot;
  const summary = accountSummary(snapshot);
  const accountGate = evaluateAccountStatus(db, original, accountId, tradeDate);

  // 默认只信任服务端只读缓存（--market-db，缺省 ASHARE_DB_PATH）；
  // 只有显式 --mode research 才接受 --sell-price/--buy-price 的自填价格。
  const mode: ScenarioMode = (h.arg('mode') ?? 'server').toLowerCase() === 'research' ? 'research' : 'server';
  const marketPath = h.arg('market-db');
  const market = openMarketCache(marketPath ?? ashareDbPath());

  let bundle;
  try {
    const callerQuotes = new Map<string, EtfQuoteInput>();
    if (mode === 'research') {
      const quoteDate = h.arg('quote-date') ?? tradeDate;
      const sellCode = h.arg('sell');
      const buyCode = h.arg('buy');
      const sellPrice = positiveNumber(h.arg('sell-price'), '--sell-price');
      const buyPrice = positiveNumber(h.arg('buy-price'), '--buy-price');
      if (sellCode && sellPrice !== undefined) callerQuotes.set(sellCode, { trade_date: quoteDate, close: sellPrice, quality: 'READY' });
      if (buyCode && buyPrice !== undefined) callerQuotes.set(buyCode, { trade_date: quoteDate, close: buyPrice, quality: 'READY' });
    }
    bundle = buildScenarioQuotes({
      marketDb: market, asOf: tradeDate,
      sellCode: h.arg('sell'), buyCode: h.arg('buy'), mode, callerQuotes,
    });
  } finally {
    market?.close();
  }

  let scenarioAction: ScenarioAction;
  if (action === 'hold') {
    scenarioAction = { type: 'HOLD' };
  } else {
    const sellCode = h.arg('sell');
    const buyCode = h.arg('buy');
    if (!sellCode || !buyCode) throw new Error('sell-buy 需要 --sell 与 --buy');
    const sharesRaw = h.arg('shares');
    if (!sharesRaw) throw new Error('sell-buy 需要 --shares');
    const sellShares = Number(sharesRaw);
    const kind = (h.arg('buy-kind') ?? 'etf').toUpperCase();
    if (kind !== 'ETF' && kind !== 'STOCK') throw new Error('--buy-kind 需要 etf 或 stock');
    scenarioAction = {
      type: 'SELL_AND_BUY', sell_code: sellCode, sell_shares: sellShares, buy_code: buyCode,
      buy_instrument: { kind, board: h.arg('buy-board') },
    };
  }

  const sourceRaw = (h.arg('advantage-source') ?? '').toUpperCase();
  const advantageRaw = h.arg('advantage');
  const evidence = sourceRaw === '' && advantageRaw === undefined && !h.arg('basis') && !h.arg('evidence-id')
    ? null
    : {
        advantage: advantageRaw === undefined ? true : advantageRaw === 'yes',
        basis: h.arg('basis') ?? '',
        source: sourceRaw === 'RESEARCH_VERIFIED' ? 'RESEARCH_VERIFIED' as const : 'UNVERIFIED' as const,
        evidence_id: h.arg('evidence-id'),
        as_of: h.arg('evidence-as-of'),
      };

  // 只覆盖显式给出的假设值，其余沿用 rules.ts 的默认假设。
  const fees = {
    ...DEFAULT_FEE_RULES,
    ...(h.arg('commission') ? { commission_rate: Number(h.arg('commission')) } : {}),
    ...(h.arg('slippage') ? { slippage_rate_per_side: Number(h.arg('slippage')) } : {}),
  };
  const stress = h.arg('stress')
    ? { ...DEFAULT_STRESS_RULES, shock_pct: Number(h.arg('stress')) }
    : DEFAULT_STRESS_RULES;
  if (!Number.isFinite(fees.commission_rate) || fees.commission_rate < 0) throw new Error('--commission 需要非负数');
  if (!Number.isFinite(fees.slippage_rate_per_side) || fees.slippage_rate_per_side < 0) throw new Error('--slippage 需要非负数');
  if (!Number.isFinite(stress.shock_pct) || stress.shock_pct > 0) throw new Error('--stress 需要非正数（如 -0.10）');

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
  const scenario = buildScenario({
      snapshot: summary,
      as_of_trade_date: tradeDate,
      quotes: bundle.quotes,
      action: scenarioAction,
      evidence: evidence ? { ...evidence, source: scenarioAction.type === 'SELL_AND_BUY' && evidence.source === 'RESEARCH_VERIFIED'
        && verifyTrustedRotation(db, { evidence_id: evidence.evidence_id, claim: evidence.basis, buyCode: scenarioAction.buy_code,
          sellCode: scenarioAction.sell_code, asOf: tradeDate }, trustedEvidencePolicy()).verified ? 'RESEARCH_VERIFIED' : 'UNVERIFIED' } : null,
      resolved: bundle.resolved,
      preconditions: [...bundle.preconditions, ...accountPreconditions],
      ...(!h.arg('commission') && !h.arg('slippage') ? { fee_context: loadFeeContext(db, accountId, tradeDate) } : {}),
      rules: { fees, stress },
    });
  return {
    ...scenario,
    warnings: [...new Set([...scenario.warnings, ...declaration.warnings.map(w => w.code)])],
    quote_mode: bundle.mode,
  };
}
