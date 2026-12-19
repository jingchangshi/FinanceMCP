import {
  fetchHithinkFuturesBasisLatest,
  fetchHithinkFuturesVarieties,
  fetchHithinkFuturesVarietyDaily,
  fetchHithinkLimitBreakPool,
  fetchHithinkLimitDownPool,
  fetchHithinkLimitUpLadder,
  fetchHithinkLimitUpStatistics,
  HithinkApiError,
  hithinkEnabled,
  redactHithinkSecret,
  type HithinkFuturesBasisItem,
  type HithinkFuturesVarietyDailyItem,
  type HithinkFuturesVarietyItem,
  type HithinkLimitUpLadderItem,
  type HithinkLimitUpStatistics,
  type HithinkPoolResponse,
} from '../ashare/providers/hithinkClient.js';
import { finiteOrNull, normalizeYmd, shanghaiTodayYmd } from '../ashare/providers/types.js';

export const MARKET_SENTIMENT_FUTURES_TOOL_NAME = 'ashare_market_sentiment_and_futures';
export const MARKET_SENTIMENT_FUTURES_SCHEMA = 'ashare-market-sentiment-and-futures/1.0';
export const DEFAULT_COMMODITY_VARIETIES = ['AU', 'CU', 'AL', 'M'] as const;

const ALLOWED_ARG_KEYS = new Set(['date', 'varieties', 'include_sentiment', 'include_futures']);
const POOL_SAMPLE_LIMIT = 10;
const LADDER_STOCKS_PER_TIER = 10;

const LADDER_TIERS: ReadonlyArray<{ key: string; minBoards: number }> = [
  { key: 'seven_over', minBoards: 7 },
  { key: 'six_board', minBoards: 6 },
  { key: 'five_board', minBoards: 5 },
  { key: 'four_board', minBoards: 4 },
  { key: 'three_board', minBoards: 3 },
  { key: 'two_board', minBoards: 2 },
];

export interface MarketSentimentAndFuturesArgs {
  date?: string;
  varieties?: string[];
  include_sentiment?: boolean;
  include_futures?: boolean;
}

export interface PartialEndpointError {
  endpoint: string;
  kind: string;
  message: string;
}

type ToolResult = { content: { type: 'text'; text: string }[] };

function shanghaiIsoNow(nowMs = Date.now()): string {
  return `${new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 19)}+08:00`;
}

function toIsoDate(ymd: string): string {
  return `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
}

function validateAndNormalizeArgs(raw: Record<string, any> = {}): {
  dateYmd: string | null;
  varieties: string[];
  includeSentiment: boolean;
  includeFutures: boolean;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('入参必须是 JSON 对象');
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_ARG_KEYS.has(key)) {
      throw new Error(`不支持的参数字段: ${key}`);
    }
  }

  let dateYmd: string | null = null;
  if (raw.date !== undefined && raw.date !== null && raw.date !== '') {
    if (typeof raw.date !== 'string') {
      throw new Error('date 需要 YYYYMMDD 格式字符串');
    }
    const cleaned = raw.date.trim().replace(/-/g, '');
    if (!/^\d{8}$/.test(cleaned)) {
      throw new Error('date 需要 YYYYMMDD 格式');
    }
    dateYmd = cleaned;
  }

  let varieties: string[] = [...DEFAULT_COMMODITY_VARIETIES];
  if (raw.varieties !== undefined) {
    if (!Array.isArray(raw.varieties)) {
      throw new Error('varieties 需要字符串数组');
    }
    const parsed: string[] = [];
    const seen = new Set<string>();
    for (const item of raw.varieties) {
      if (typeof item !== 'string') continue;
      const code = item.trim().toUpperCase();
      if (!/^[A-Z0-9]{1,8}$/.test(code) || seen.has(code)) continue;
      seen.add(code);
      parsed.push(code);
      if (parsed.length >= 20) break;
    }
    if (parsed.length === 0) {
      throw new Error('varieties 至少需要一个合法期货品种代码（如 AU、CU、AL、M）');
    }
    varieties = parsed;
  }

  const includeSentiment = raw.include_sentiment === undefined ? true : Boolean(raw.include_sentiment);
  const includeFutures = raw.include_futures === undefined ? true : Boolean(raw.include_futures);
  if (raw.include_sentiment !== undefined && typeof raw.include_sentiment !== 'boolean') {
    throw new Error('include_sentiment 需要布尔值');
  }
  if (raw.include_futures !== undefined && typeof raw.include_futures !== 'boolean') {
    throw new Error('include_futures 需要布尔值');
  }

  return { dateYmd, varieties, includeSentiment, includeFutures };
}

function recordError(errors: PartialEndpointError[], endpoint: string, err: unknown): void {
  if (err instanceof HithinkApiError) {
    errors.push({
      endpoint,
      kind: err.kind,
      message: redactHithinkSecret(err.message),
    });
    return;
  }
  errors.push({
    endpoint,
    kind: 'error',
    message: redactHithinkSecret(String((err as any)?.message ?? err)),
  });
}

function extractBoardCountFromItem(item: any, fallback: number): number {
  if (!item || typeof item !== 'object') return fallback;
  for (const key of ['boards', 'board_num', 'continuous_boards', 'limit_up_days', 'days', 'lb_num']) {
    const n = finiteOrNull(item[key]);
    if (n !== null && n >= 1) return Math.floor(n);
  }
  return fallback;
}

function summarizeLadderStock(item: any, fallbackBoards: number): Record<string, any> {
  if (!item || typeof item !== 'object') {
    return { raw: item, boards: fallbackBoards };
  }
  return {
    thscode: item.thscode ?? item.ts_code ?? item.code ?? null,
    name: item.name ?? item.stock_name ?? null,
    boards: extractBoardCountFromItem(item, fallbackBoards),
    industry: item.industry ?? item.sector ?? item.theme ?? null,
    reason: item.reason ?? item.limit_up_reason ?? null,
  };
}

function maxBoardsFromStatsBuckets(buckets: unknown): number | null {
  if (!buckets) return null;
  let maxN: number | null = null;
  if (Array.isArray(buckets)) {
    for (const row of buckets) {
      if (!row || typeof row !== 'object') continue;
      const count = finiteOrNull((row as any).count ?? (row as any).stock_count ?? (row as any).num ?? 1);
      if (count !== null && count <= 0) continue;
      const b = finiteOrNull((row as any).boards ?? (row as any).board_num ?? (row as any).level ?? (row as any).key);
      if (b !== null && b >= 1) maxN = maxN === null ? Math.floor(b) : Math.max(maxN, Math.floor(b));
    }
    return maxN;
  }
  if (typeof buckets === 'object') {
    for (const [k, v] of Object.entries(buckets as Record<string, any>)) {
      const count = Array.isArray(v) ? v.length : finiteOrNull(v);
      if (count === null || count <= 0) continue;
      const m = k.match(/(\d+)/);
      if (!m) continue;
      const b = Number(m[1]);
      if (Number.isFinite(b) && b >= 1) maxN = maxN === null ? b : Math.max(maxN, b);
    }
  }
  return maxN;
}

function buildSentimentSection(
  stats: HithinkLimitUpStatistics | null,
  ladderItems: HithinkLimitUpLadderItem[] | null,
  limitDown: HithinkPoolResponse | null,
  limitBreak: HithinkPoolResponse | null,
  requestedDateYmd: string | null,
): Record<string, any> {
  // 从连板天梯中选定目标日（或最新一日）
  let pickedLadder: HithinkLimitUpLadderItem | null = null;
  if (ladderItems && ladderItems.length > 0) {
    if (requestedDateYmd) {
      pickedLadder = ladderItems.find(it => normalizeYmd(it.date) === requestedDateYmd) ?? null;
    }
    if (!pickedLadder) {
      pickedLadder = [...ladderItems].sort((a, b) =>
        (normalizeYmd(b.date) ?? '').localeCompare(normalizeYmd(a.date) ?? ''),
      )[0] ?? null;
    }
  }

  let maxBoardNum: number | null = null;
  const topLadder: Array<{ tier: string; min_boards: number; count: number; stocks: Record<string, any>[] }> = [];
  const boardsObj = pickedLadder?.boards;
  if (boardsObj && typeof boardsObj === 'object') {
    for (const tier of LADDER_TIERS) {
      const rawTier = boardsObj[tier.key];
      if (Array.isArray(rawTier) && rawTier.length > 0) {
        const stocks = rawTier.slice(0, LADDER_STOCKS_PER_TIER).map(it => summarizeLadderStock(it, tier.minBoards));
        for (const it of rawTier) {
          const b = extractBoardCountFromItem(it, tier.minBoards);
          maxBoardNum = maxBoardNum === null ? b : Math.max(maxBoardNum, b);
        }
        topLadder.push({
          tier: tier.key,
          min_boards: tier.minBoards,
          count: rawTier.length,
          stocks,
        });
      } else {
        const countNum = finiteOrNull(rawTier);
        if (countNum !== null && countNum > 0) {
          maxBoardNum = maxBoardNum === null ? tier.minBoards : Math.max(maxBoardNum, tier.minBoards);
          topLadder.push({
            tier: tier.key,
            min_boards: tier.minBoards,
            count: Math.floor(countNum),
            stocks: [],
          });
        }
      }
    }
  }

  // 与统计接口中的 exact_boards / page_boards 交叉兜底最高连板数
  for (const candidate of [maxBoardsFromStatsBuckets(stats?.exact_boards), maxBoardsFromStatsBuckets(stats?.page_boards)]) {
    if (candidate !== null) {
      maxBoardNum = maxBoardNum === null ? candidate : Math.max(maxBoardNum, candidate);
    }
  }
  const limitUpCount = finiteOrNull(stats?.limit_up_stock_count);
  if (maxBoardNum === null && limitUpCount !== null) {
    maxBoardNum = limitUpCount > 0 ? 1 : 0;
  }

  const limitDownItems = Array.isArray(limitDown?.item) ? limitDown.item : [];
  const limitDownTotal = finiteOrNull(limitDown?.pagination?.total) ?? (limitDown ? limitDownItems.length : null);
  const limitBreakItems = Array.isArray(limitBreak?.item) ? limitBreak.item : [];
  const limitBreakTotal = finiteOrNull(limitBreak?.pagination?.total) ?? (limitBreak ? limitBreakItems.length : null);

  return {
    trade_date: normalizeYmd(stats?.trade_date) ?? normalizeYmd(pickedLadder?.date) ?? requestedDateYmd ?? null,
    seal_rate: finiteOrNull(stats?.seal_rate),
    limit_up_stock_count: limitUpCount,
    touched_limit_up_stock_count: finiteOrNull(stats?.touched_limit_up_stock_count),
    open_stock_count: finiteOrNull(stats?.open_stock_count),
    limit_down_total: limitDownTotal,
    limit_break_total: limitBreakTotal,
    max_board_num: maxBoardNum,
    top_ladder: topLadder,
    page_boards: stats?.page_boards ?? null,
    exact_boards: stats?.exact_boards ?? null,
    ladder_date: normalizeYmd(pickedLadder?.date) ?? null,
    limit_down_sample: limitDownItems.slice(0, POOL_SAMPLE_LIMIT),
    limit_break_sample: limitBreakItems.slice(0, POOL_SAMPLE_LIMIT),
  };
}

export function normalizeVarietyKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return null;
  let base = trimmed.split('.')[0] ?? '';
  if (!base) return null;
  // 处理主连 ticker 形态：如 "au9999" -> "AU"、"pp9999F" -> "PP"
  base = base.replace(/9999[A-Z]*$/, '');
  // 处理主连 thscode 形态：如 "AUZL" -> "AU"、"MZL" -> "M"
  if (/^[A-Z]{1,4}ZL$/.test(base)) {
    base = base.slice(0, -2);
  }
  // 处理具体合约月份形态：如 "CU2601" -> "CU"、"M2705" -> "M"
  base = base.replace(/\d+$/, '');
  return base || null;
}

function isDefaultBasisItem(item: HithinkFuturesBasisItem | undefined): boolean {
  return typeof item?.default_value === 'string' && item.default_value.trim().toUpperCase() === 'Y';
}

function latestBasisSpotPublishDateYmd(basisItems: HithinkFuturesBasisItem[] | null): string | null {
  let latest: string | null = null;
  for (const item of basisItems ?? []) {
    const ymd = normalizeYmd(item?.spot_publish_date);
    if (ymd && (latest === null || ymd > latest)) {
      latest = ymd;
    }
  }
  return latest;
}

function isVarietyDailyNoDataError(err: unknown): boolean {
  return err instanceof HithinkApiError && err.code === 5003;
}

function buildCommodityFuturesSection(
  varieties: string[],
  basisItems: HithinkFuturesBasisItem[] | null,
  varietyItems: HithinkFuturesVarietyItem[] | null,
  dailyItems: HithinkFuturesVarietyDailyItem[] | null,
): Record<string, any> {
  const basisMap = new Map<string, HithinkFuturesBasisItem>();
  for (const item of basisItems ?? []) {
    const key = normalizeVarietyKey(item.ticker) ?? normalizeVarietyKey(item.thscode);
    if (!key) continue;
    const existing = basisMap.get(key);
    if (!existing || (!isDefaultBasisItem(existing) && isDefaultBasisItem(item))) {
      basisMap.set(key, item);
    }
  }
  const varietyMap = new Map<string, HithinkFuturesVarietyItem>();
  for (const item of varietyItems ?? []) {
    const key = normalizeVarietyKey(item.variety_code);
    if (key && !varietyMap.has(key)) varietyMap.set(key, item);
  }
  const dailyMap = new Map<string, HithinkFuturesVarietyDailyItem>();
  for (const item of dailyItems ?? []) {
    const key = normalizeVarietyKey(item.variety_code);
    if (key && !dailyMap.has(key)) dailyMap.set(key, item);
  }

  const items = varieties.map(code => {
    const basis = basisMap.get(code);
    const variety = varietyMap.get(code);
    const daily = dailyMap.get(code);
    return {
      variety_code: code,
      name: basis?.variety_name ?? basis?.name ?? variety?.name ?? daily?.variety_name ?? null,
      exchange_code: variety?.exchange_code ?? null,
      main_contract_thscode: variety?.main_contract_thscode ?? basis?.thscode ?? null,
      continuous_thscode: basis?.thscode ?? null,
      trade_date: normalizeYmd(daily?.date) ?? normalizeYmd(basis?.spot_publish_date) ?? null,
      spot_publish_date: normalizeYmd(basis?.spot_publish_date) ?? null,
      close_price: finiteOrNull(basis?.close_price ?? daily?.main_close_price),
      settle_price: finiteOrNull(basis?.settle_price ?? daily?.main_settle_price),
      spot_price: finiteOrNull(basis?.spot_price),
      converted_spot_price: finiteOrNull(basis?.converted_spot_price),
      close_basis: finiteOrNull(basis?.close_basis),
      settle_basis: finiteOrNull(basis?.settle_basis),
      close_basis_rate: finiteOrNull(basis?.close_basis_rate),
      settle_basis_rate: finiteOrNull(basis?.settle_basis_rate),
      main_change_ratio: finiteOrNull(daily?.main_change_ratio),
      volume: finiteOrNull(daily?.volume),
      contract_multiplier: finiteOrNull(variety?.trade_amount),
      capital_flow: finiteOrNull(daily?.capital_flow ?? variety?.capital_flow),
      long_short_ratio: finiteOrNull(variety?.long_short_ratio),
      net_position: finiteOrNull(daily?.net_position),
    };
  });

  return {
    requested_varieties: varieties,
    items,
  };
}

/**
 * 纯只读 A 股市场情绪与商品期货基差/资金流快照（零数据库读写）。
 */
export async function buildMarketSentimentAndFutures(
  rawArgs: MarketSentimentAndFuturesArgs = {},
): Promise<Record<string, any>> {
  const { dateYmd, varieties, includeSentiment, includeFutures } = validateAndNormalizeArgs(rawArgs as Record<string, any>);
  const fetchedAt = shanghaiIsoNow();

  if (!hithinkEnabled()) {
    return {
      schema: MARKET_SENTIMENT_FUTURES_SCHEMA,
      available: false,
      reason: 'hithink_api_key_not_configured',
      read_only: true,
      source: 'hithink_fuyao_readonly',
      fetched_at: fetchedAt,
      sentiment: null,
      commodity_futures: null,
      partial_errors: [],
    };
  }

  const partialErrors: PartialEndpointError[] = [];
  const dateIso = dateYmd ? toIsoDate(dateYmd) : undefined;

  let stats: HithinkLimitUpStatistics | null = null;
  let ladderItems: HithinkLimitUpLadderItem[] | null = null;
  let limitDown: HithinkPoolResponse | null = null;
  let limitBreak: HithinkPoolResponse | null = null;
  let basisItems: HithinkFuturesBasisItem[] | null = null;
  let varietyItems: HithinkFuturesVarietyItem[] | null = null;
  let dailyItems: HithinkFuturesVarietyDailyItem[] | null = null;

  const tasks: Promise<void>[] = [];

  if (includeSentiment) {
    tasks.push(
      fetchHithinkLimitUpStatistics(dateIso)
        .then(r => { stats = r; })
        .catch(err => recordError(partialErrors, '/api/a-share/special-data/limit-up-statistics', err)),
      fetchHithinkLimitUpLadder()
        .then(r => { ladderItems = r; })
        .catch(err => recordError(partialErrors, '/api/a-share/special-data/limit-up-ladder', err)),
      fetchHithinkLimitDownPool(POOL_SAMPLE_LIMIT)
        .then(r => { limitDown = r; })
        .catch(err => recordError(partialErrors, '/api/a-share/special-data/limit-down-pool', err)),
      fetchHithinkLimitBreakPool(POOL_SAMPLE_LIMIT)
        .then(r => { limitBreak = r; })
        .catch(err => recordError(partialErrors, '/api/a-share/special-data/limit-break-pool', err)),
    );
  }

  if (includeFutures) {
    tasks.push(
      fetchHithinkFuturesBasisLatest()
        .then(r => { basisItems = r; })
        .catch(err => recordError(partialErrors, '/api/futures/basis/main-continuous-latest', err)),
      fetchHithinkFuturesVarieties()
        .then(r => { varietyItems = r; })
        .catch(err => recordError(partialErrors, '/api/futures/varieties/list', err)),
    );
    if (dateYmd) {
      tasks.push(
        fetchHithinkFuturesVarietyDaily(toIsoDate(dateYmd))
          .then(r => { dailyItems = r; })
          .catch(err => recordError(partialErrors, '/api/futures/positions/variety-daily', err)),
      );
    }
  }

  await Promise.all(tasks);

  const sentiment = includeSentiment
    ? buildSentimentSection(stats, ladderItems, limitDown, limitBreak, dateYmd)
    : null;

  if (includeFutures && !dateYmd) {
    const sentimentTradeDateYmd = normalizeYmd(sentiment?.trade_date);
    const maxBasisDateYmd = latestBasisSpotPublishDateYmd(basisItems);
    const primaryDailyYmd = sentimentTradeDateYmd ?? maxBasisDateYmd ?? shanghaiTodayYmd();
    try {
      dailyItems = await fetchHithinkFuturesVarietyDaily(toIsoDate(primaryDailyYmd));
    } catch (err) {
      if (isVarietyDailyNoDataError(err) && maxBasisDateYmd && maxBasisDateYmd !== primaryDailyYmd) {
        try {
          dailyItems = await fetchHithinkFuturesVarietyDaily(toIsoDate(maxBasisDateYmd));
        } catch (fallbackErr) {
          recordError(partialErrors, '/api/futures/positions/variety-daily', fallbackErr);
        }
      } else {
        recordError(partialErrors, '/api/futures/positions/variety-daily', err);
      }
    }
  }

  const commodityFutures = includeFutures
    ? buildCommodityFuturesSection(varieties, basisItems, varietyItems, dailyItems)
    : null;

  return {
    schema: MARKET_SENTIMENT_FUTURES_SCHEMA,
    available: true,
    read_only: true,
    source: 'hithink_fuyao_readonly',
    fetched_at: fetchedAt,
    sentiment,
    commodity_futures: commodityFutures,
    partial_errors: partialErrors,
  };
}

export async function runMarketSentimentAndFuturesTool(args: Record<string, any> = {}): Promise<ToolResult> {
  const payload = await buildMarketSentimentAndFutures(args as MarketSentimentAndFuturesArgs);
  return {
    content: [{
      type: 'text',
      text: JSON.stringify(payload, null, 2),
    }],
  };
}
