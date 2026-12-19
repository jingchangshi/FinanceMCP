import type { EastmoneyFundNavRow } from './eastmoneyClient.js';
import type { TencentQuoteRow } from './tencentClient.js';
import {
  finiteOrNull,
  normalizeYmd,
  parseTsCode,
  positiveOrNull,
  roundTo,
  shanghaiTodayYmd,
} from './types.js';

const DEFAULT_HITHINK_BASE_URL = 'https://fuyao.aicubes.cn';
const DEFAULT_TIMEOUT_MS = 8_000;
const RATE_LIMIT_BACKOFF_MS = 250;
const MAX_SNAPSHOT_BATCH = 50;

/** 仅允许场内 ETF / LOF 代码走 HiThink 基金行情快照兜底。 */
export const HITHINK_FUND_CODE_RE = /^(51|56|58|15|16)\d{4}\.(SH|SZ)$/;

export type HithinkErrorKind =
  | 'not_configured'
  | 'rate_limited'
  | 'daily_limited'
  | 'http_error'
  | 'api_error'
  | 'network_error';

export class HithinkApiError extends Error {
  readonly kind: HithinkErrorKind;
  readonly status?: number;
  readonly code?: number;

  constructor(kind: HithinkErrorKind, message: string, opts: { status?: number; code?: number } = {}) {
    super(message);
    this.name = 'HithinkApiError';
    this.kind = kind;
    this.status = opts.status;
    this.code = opts.code;
  }
}

/** 同一上海自然日触发日限额（daily_limited）后的进程内熔断日期。 */
let dailyLimitedYmd: string | null = null;

function readHithinkApiKey(): string {
  return (process.env.HITHINK_FINANCE_API_KEY ?? '').trim();
}

export function hithinkBaseUrl(): string {
  const raw = (process.env.HITHINK_FINANCE_BASE_URL ?? '').trim();
  const base = raw || DEFAULT_HITHINK_BASE_URL;
  return base.replace(/\/+$/, '');
}

/** 是否已配置只读 HiThink API Key（绝不返回或打印密钥明文）。 */
export function hithinkEnabled(): boolean {
  return readHithinkApiKey().length > 0;
}

/** 当日是否已触发 HiThink 日配额熔断。 */
export function isHithinkDailyLimited(nowMs = Date.now()): boolean {
  if (!dailyLimitedYmd) return false;
  const today = shanghaiTodayYmd(nowMs);
  if (dailyLimitedYmd !== today) {
    dailyLimitedYmd = null;
    return false;
  }
  return true;
}

/** 测试辅助：清除进程内日配额熔断状态。 */
export function resetHithinkCircuitBreaker(): void {
  dailyLimitedYmd = null;
}

export function isHithinkFundCode(tsCode: string): boolean {
  return HITHINK_FUND_CODE_RE.test(tsCode.trim().toUpperCase());
}

/** 强制脱敏：确保任何错误信息或上游回显都不会泄露 API Key。 */
export function redactHithinkSecret(text: string): string {
  const key = readHithinkApiKey();
  if (!key || !text) return text;
  return text.split(key).join('[REDACTED]');
}

export function shanghaiDateFromEpochMs(epochMs: number): string | null {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return null;
  return new Date(epochMs + 8 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
}

export function shanghaiDateTimeFromEpochMs(epochMs: number): { tradeDate: string; quoteTime: string } | null {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return null;
  const iso = new Date(epochMs + 8 * 3600_000).toISOString();
  return {
    tradeDate: iso.slice(0, 10).replace(/-/g, ''),
    quoteTime: iso.slice(11, 19),
  };
}

function parseNavDateYmd(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw >= 1e11 ? shanghaiDateFromEpochMs(raw) : shanghaiDateFromEpochMs(raw * 1000);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{10,13}$/.test(trimmed)) {
      const n = Number(trimmed);
      return n >= 1e11 ? shanghaiDateFromEpochMs(n) : shanghaiDateFromEpochMs(n * 1000);
    }
    return normalizeYmd(trimmed);
  }
  return null;
}

function isDailyLimitMessage(message: string): boolean {
  return /daily[_ -]?limit|per[_ -]?day|day[_ -]?quota|daily[_ -]?quota|今日|当日|日配额|日限额|每日|当天.*上限|次数已用完/i.test(message);
}

interface HithinkEnvelope<T = any> {
  code?: number;
  message?: string;
  request_id?: string;
  data?: T;
}

export interface HithinkRequestOptions {
  timeoutMs?: number;
  rateLimitBackoffMs?: number;
  nowMs?: number;
}

/**
 * HiThink 只读 GET 请求封装：
 * - 通过 `X-api-key` 头鉴权（绝不进入 URL、日志或异常文本）；
 * - 默认 8 秒超时；
 * - 区分 HTTP 429 / code=4001 的短时限流（单次短暂退避重试）与日配额耗尽（当日熔断）。
 */
export async function hithinkGet<T = any>(
  path: string,
  query?: Record<string, string | number | undefined | null>,
  opts: HithinkRequestOptions = {},
): Promise<T> {
  const apiKey = readHithinkApiKey();
  if (!apiKey) {
    throw new HithinkApiError('not_configured', 'HiThink API key is not configured');
  }
  const nowMs = opts.nowMs ?? Date.now();
  if (isHithinkDailyLimited(nowMs)) {
    throw new HithinkApiError('daily_limited', 'HiThink daily quota circuit breaker active for today', {
      status: 429,
      code: 4001,
    });
  }

  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const url = new URL(`${hithinkBaseUrl()}${normalizedPath}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, String(v));
    }
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const backoffMs = opts.rateLimitBackoffMs ?? RATE_LIMIT_BACKOFF_MS;

  for (let attempt = 0; attempt <= 1; attempt++) {
    let res: Response;
    try {
      res = await fetch(url.toString(), {
        method: 'GET',
        headers: {
          'X-api-key': apiKey,
          Accept: 'application/json',
          'User-Agent': 'FinanceMCP/readonly',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err: any) {
      const msg = redactHithinkSecret(String(err?.message ?? err));
      throw new HithinkApiError('network_error', `HiThink request failed (${normalizedPath}): ${msg}`);
    }

    let payload: HithinkEnvelope<T> | null = null;
    let rawText = '';
    try {
      rawText = await res.text();
      payload = rawText ? (JSON.parse(rawText) as HithinkEnvelope<T>) : null;
    } catch {
      payload = null;
    }

    const apiCode = typeof payload?.code === 'number' ? payload.code : undefined;
    const rawMsg = typeof payload?.message === 'string' && payload.message.trim()
      ? payload.message.trim()
      : rawText.slice(0, 200).trim();
    const safeMsg = redactHithinkSecret(rawMsg);

    const isThrottle = res.status === 429 || apiCode === 4001;
    if (isThrottle) {
      if (isDailyLimitMessage(safeMsg)) {
        dailyLimitedYmd = shanghaiTodayYmd(nowMs);
        throw new HithinkApiError(
          'daily_limited',
          `HiThink daily quota exhausted (${normalizedPath}): ${safeMsg || 'daily_limited'}`,
          { status: res.status, code: apiCode ?? 4001 },
        );
      }
      if (attempt === 0) {
        if (backoffMs > 0) await new Promise(r => setTimeout(r, backoffMs));
        continue;
      }
      throw new HithinkApiError(
        'rate_limited',
        `HiThink rate limited (${normalizedPath}): ${safeMsg || 'rate_limited'}`,
        { status: res.status, code: apiCode ?? 4001 },
      );
    }

    if (!res.ok) {
      throw new HithinkApiError(
        'http_error',
        `HiThink HTTP ${res.status} (${normalizedPath})${safeMsg ? `: ${safeMsg}` : ''}`,
        { status: res.status, code: apiCode },
      );
    }

    if (!payload || typeof payload !== 'object') {
      throw new HithinkApiError('api_error', `HiThink invalid JSON response (${normalizedPath})`);
    }
    if (apiCode !== undefined && apiCode !== 0) {
      throw new HithinkApiError(
        'api_error',
        `HiThink API code ${apiCode} (${normalizedPath})${safeMsg ? `: ${safeMsg}` : ''}`,
        { status: res.status, code: apiCode },
      );
    }
    return payload.data as T;
  }

  throw new HithinkApiError('rate_limited', `HiThink rate limited (${normalizedPath})`);
}

export type HithinkNavRange =
  | 'week'
  | 'month'
  | 'tmonth'
  | 'hyear'
  | 'year'
  | 'twoyear'
  | 'tyear'
  | 'fyear';

const NAV_RANGE_CAL_DAYS: ReadonlyArray<{ range: HithinkNavRange; days: number }> = [
  { range: 'week', days: 7 },
  { range: 'month', days: 31 },
  { range: 'tmonth', days: 92 },
  { range: 'hyear', days: 184 },
  { range: 'year', days: 366 },
  { range: 'twoyear', days: 731 },
  { range: 'tyear', days: 1096 },
  { range: 'fyear', days: 1827 },
];

function utcDayMs(ymd: string): number {
  return Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8));
}

function diffCalDays(laterYmd: string, earlierYmd: string): number {
  return Math.max(0, Math.round((utcDayMs(laterYmd) - utcDayMs(earlierYmd)) / 86_400_000));
}

/**
 * 为 `/api/fund/performance/nav` 选择覆盖 `startDate` 或 `limit` 的最小 `range`。
 * 当 `limit === 1` 且未指定 `startDate`（且 `endDate` 非历史日期）时省略 `range`。
 */
export function selectHithinkNavRange(opts: {
  limit?: number;
  startDate?: string | null;
  endDate?: string | null;
  todayYmd?: string;
}): HithinkNavRange | undefined {
  const limit = Math.max(1, Math.floor(Number.isFinite(opts.limit ?? 20) ? (opts.limit ?? 20) : 20));
  const today = opts.todayYmd ?? shanghaiTodayYmd();
  const startDate = opts.startDate && /^\d{8}$/.test(opts.startDate) ? opts.startDate : null;
  const endDate = opts.endDate && /^\d{8}$/.test(opts.endDate) ? opts.endDate : null;
  const lagDays = endDate && endDate < today ? diffCalDays(today, endDate) : 0;

  if (limit === 1 && !startDate && lagDays === 0) {
    return undefined;
  }

  let neededDays = 0;
  if (startDate) {
    neededDays = Math.max(neededDays, diffCalDays(today, startDate) + 1);
  }
  // 将交易日条数换算为覆盖节假日的自然日跨度（约 1.55 倍 + 滞后自然日）。
  const daysForLimit = limit <= 1 ? lagDays + 7 : Math.ceil(limit * 1.55) + lagDays;
  neededDays = Math.max(neededDays, daysForLimit);

  for (const entry of NAV_RANGE_CAL_DAYS) {
    if (neededDays <= entry.days) return entry.range;
  }
  return 'fyear';
}

export interface FetchHithinkFundNavOptions {
  startDate?: string;
  endDate?: string;
  timeoutMs?: number;
  nowMs?: number;
}

/**
 * 拉取基金历史单位/复权净值（末级兜底用，返回与 `EastmoneyFundNavRow` 完全兼容的结构）。
 */
export async function fetchHithinkFundNav(
  tsCode: string,
  limit = 20,
  options: FetchHithinkFundNavOptions = {},
): Promise<EastmoneyFundNavRow[]> {
  const normalizedCode = tsCode.trim().toUpperCase();
  const { code } = parseTsCode(normalizedCode);
  if (!/^\d{6}$/.test(code)) return [];

  const targetRows = Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 20));
  const startDate = options.startDate && /^\d{8}$/.test(options.startDate) ? options.startDate : null;
  const endDate = options.endDate && /^\d{8}$/.test(options.endDate) ? options.endDate : null;
  const todayYmd = shanghaiTodayYmd(options.nowMs ?? Date.now());
  const range = selectHithinkNavRange({ limit: targetRows, startDate, endDate, todayYmd });

  const data = await hithinkGet<{ item?: Record<string, any>[] }>(
    '/api/fund/performance/nav',
    {
      thscode: normalizedCode,
      nav_type: 'unit,adj',
      ...(range ? { range } : {}),
    },
    { timeoutMs: options.timeoutMs, nowMs: options.nowMs },
  );

  const items = Array.isArray(data?.item) ? data.item : [];
  const byDate = new Map<string, EastmoneyFundNavRow>();
  for (const item of items) {
    const navDate = parseNavDateYmd(item?.nav_date);
    const unitNav = positiveOrNull(item?.unit_nav);
    if (!navDate || unitNav === null) continue;
    if (startDate && navDate < startDate) continue;
    if (endDate && navDate > endDate) continue;
    const adjNav = positiveOrNull(item?.adj_nav);
    const accumNav = positiveOrNull(item?.accum_nav);
    byDate.set(navDate, {
      ts_code: normalizedCode,
      ann_date: null,
      nav_date: navDate,
      unit_nav: unitNav,
      accum_nav: accumNav,
      adj_nav: adjNav ?? accumNav ?? unitNav,
    });
  }

  const sorted = [...byDate.values()].sort((a, b) => b.nav_date.localeCompare(a.nav_date));
  return sorted.slice(0, targetRows);
}

/**
 * 拉取场内 ETF/LOF 实时快照（末级兜底用，适配 `TencentQuoteRow` 单位口径）：
 * - 仅请求符合 `^(51|56|58|15|16)\d{4}\.(SH|SZ)$` 的代码，跳过指数与股票代码；
 * - `volume`（份）÷ 100 -> `vol`（手）；`turnover`（元）÷ 1000 -> `amount`（千元）；
 * - `timestamp`（毫秒）按 `Asia/Shanghai` 转换为 `trade_date` 与 `quote_time`。
 */
export async function fetchHithinkFundSnapshot(
  tsCodes: readonly string[],
  opts: HithinkRequestOptions = {},
): Promise<Map<string, TencentQuoteRow>> {
  const fundCodes = [...new Set(
    tsCodes
      .map(c => String(c ?? '').trim().toUpperCase())
      .filter(c => HITHINK_FUND_CODE_RE.test(c)),
  )];
  const out = new Map<string, TencentQuoteRow>();
  if (fundCodes.length === 0) return out;

  for (let i = 0; i < fundCodes.length; i += MAX_SNAPSHOT_BATCH) {
    const batch = fundCodes.slice(i, i + MAX_SNAPSHOT_BATCH);
    const data = await hithinkGet<{ timestamp?: number | string; item?: Record<string, any>[] }>(
      '/api/fund/market/snapshot',
      { thscode: batch.join(',') },
      opts,
    );
    const topTs = finiteOrNull(data?.timestamp);
    const topDt = topTs !== null
      ? shanghaiDateTimeFromEpochMs(topTs >= 1e11 ? topTs : topTs * 1000)
      : null;

    const items = Array.isArray(data?.item) ? data.item : [];
    for (const item of items) {
      const rawCode = String(item?.thscode ?? '').trim().toUpperCase();
      if (!HITHINK_FUND_CODE_RE.test(rawCode)) continue;
      const itemTs = finiteOrNull(item?.timestamp);
      const dt = itemTs !== null
        ? shanghaiDateTimeFromEpochMs(itemTs >= 1e11 ? itemTs : itemTs * 1000)
        : topDt;
      if (!dt) continue;

      const close = positiveOrNull(item?.last_price);
      const open = positiveOrNull(item?.open_price);
      const high = positiveOrNull(item?.high_price);
      const low = positiveOrNull(item?.low_price);
      const preClose = positiveOrNull(item?.prev_price);
      const change = finiteOrNull(item?.price_change);
      const pctChg = finiteOrNull(item?.price_change_ratio_pct);
      const volumeShares = finiteOrNull(item?.volume);
      const turnoverYuan = finiteOrNull(item?.turnover);
      const turnoverRate = finiteOrNull(item?.turnover_ratio_pct);
      const symbol = String(item?.ticker ?? '').trim() || parseTsCode(rawCode).code;
      const name = String(item?.name ?? item?.fund_name ?? '').trim();

      out.set(rawCode, {
        ts_code: rawCode,
        symbol,
        name,
        trade_date: dt.tradeDate,
        quote_time: dt.quoteTime,
        open,
        high,
        low,
        close,
        pre_close: preClose,
        change,
        pct_chg: pctChg,
        vol: volumeShares !== null ? roundTo(volumeShares / 100, 4) : null,
        amount: turnoverYuan !== null ? roundTo(turnoverYuan / 1000, 4) : null,
        turnover_rate: turnoverRate,
        pe_ttm: null,
        pb: null,
        volume_ratio: null,
        circ_mv: null,
        total_mv: null,
        up_limit: null,
        down_limit: null,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// A 股市场情绪与商品期货只读接口（供 L3 hithinkTools 消费）
// ---------------------------------------------------------------------------

export interface HithinkLimitUpStatistics {
  trade_date?: string;
  seal_rate?: number | null;
  open_stock_count?: number | null;
  limit_up_stock_count?: number | null;
  touched_limit_up_stock_count?: number | null;
  page_boards?: Record<string, any> | any[];
  exact_boards?: Record<string, any> | any[];
}

export interface HithinkLimitUpLadderItem {
  date?: string;
  boards?: Record<string, any>;
}

export interface HithinkPoolResponse {
  pagination?: { total?: number; page?: number; size?: number };
  item?: Record<string, any>[];
}

export interface HithinkFuturesBasisItem {
  thscode?: string;
  ticker?: string;
  name?: string;
  variety_name?: string;
  default_value?: string | null;
  spot_price?: number | null;
  converted_spot_price?: number | null;
  close_price?: number | null;
  settle_price?: number | null;
  close_basis?: number | null;
  settle_basis?: number | null;
  close_basis_rate?: number | null;
  settle_basis_rate?: number | null;
  spot_publish_date?: string | null;
}

export interface HithinkFuturesVarietyItem {
  variety_code?: string;
  name?: string;
  exchange_code?: string;
  main_contract_thscode?: string;
  trade_amount?: number | null;
  capital_flow?: number | null;
  long_short_ratio?: number | null;
}

export interface HithinkFuturesVarietyDailyItem {
  date?: string;
  variety_code?: string;
  variety_name?: string;
  volume?: number | null;
  main_close_price?: number | null;
  main_settle_price?: number | null;
  main_change_ratio?: number | null;
  capital_flow?: number | null;
  net_position?: number | null;
}

export async function fetchHithinkLimitUpStatistics(
  dateIso?: string,
  opts: HithinkRequestOptions = {},
): Promise<HithinkLimitUpStatistics> {
  const data = await hithinkGet<HithinkLimitUpStatistics>(
    '/api/a-share/special-data/limit-up-statistics',
    dateIso ? { date: dateIso } : undefined,
    opts,
  );
  return data && typeof data === 'object' ? data : {};
}

export async function fetchHithinkLimitUpLadder(
  opts: HithinkRequestOptions = {},
): Promise<HithinkLimitUpLadderItem[]> {
  const data = await hithinkGet<{ item?: HithinkLimitUpLadderItem[] }>(
    '/api/a-share/special-data/limit-up-ladder',
    undefined,
    opts,
  );
  return Array.isArray(data?.item) ? data.item : [];
}

export async function fetchHithinkLimitDownPool(
  size = 10,
  opts: HithinkRequestOptions = {},
): Promise<HithinkPoolResponse> {
  const data = await hithinkGet<HithinkPoolResponse>(
    '/api/a-share/special-data/limit-down-pool',
    { size },
    opts,
  );
  return data && typeof data === 'object' ? data : {};
}

export async function fetchHithinkLimitBreakPool(
  size = 10,
  opts: HithinkRequestOptions = {},
): Promise<HithinkPoolResponse> {
  const data = await hithinkGet<HithinkPoolResponse>(
    '/api/a-share/special-data/limit-break-pool',
    { size },
    opts,
  );
  return data && typeof data === 'object' ? data : {};
}

export async function fetchHithinkFuturesBasisLatest(
  opts: HithinkRequestOptions = {},
): Promise<HithinkFuturesBasisItem[]> {
  const data = await hithinkGet<{ item?: HithinkFuturesBasisItem[] }>(
    '/api/futures/basis/main-continuous-latest',
    undefined,
    opts,
  );
  return Array.isArray(data?.item) ? data.item : [];
}

export async function fetchHithinkFuturesVarieties(
  opts: HithinkRequestOptions = {},
): Promise<HithinkFuturesVarietyItem[]> {
  const data = await hithinkGet<{ item?: HithinkFuturesVarietyItem[] }>(
    '/api/futures/varieties/list',
    undefined,
    opts,
  );
  return Array.isArray(data?.item) ? data.item : [];
}

export async function fetchHithinkFuturesVarietyDaily(
  dateIso: string,
  opts: HithinkRequestOptions = {},
): Promise<HithinkFuturesVarietyDailyItem[]> {
  const data = await hithinkGet<{ item?: HithinkFuturesVarietyDailyItem[] }>(
    '/api/futures/positions/variety-daily',
    { date: dateIso },
    opts,
  );
  return Array.isArray(data?.item) ? data.item : [];
}
