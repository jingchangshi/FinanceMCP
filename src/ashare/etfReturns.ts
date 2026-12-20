import type { DatabaseSync } from 'node:sqlite';

export type IneligibleAssetReason =
  | 'INSUFFICIENT_HISTORY'
  | 'MISSING_ASOF_BAR'
  | 'MISSING_ADJ_FACTOR';

export interface IneligibleEtfAsset {
  ts_code: string;
  reason: IneligibleAssetReason;
  reasons: IneligibleAssetReason[];
  valid_return_days: number;
  has_asof_bar: boolean;
  has_asof_adj: boolean;
}

export interface LatestEtfPrice {
  close: number;
  pre_close: number | null;
  adj_factor: number | null;
  trade_date: string;
}

export interface CausalEtfReturnPanel {
  as_of: string;
  lookback_trade_days: number;
  min_eligible_assets: number;
  status: 'OK' | 'DEGRADED' | 'NOT_READY';
  eligibleAssets: string[];
  ineligibleAssets: IneligibleEtfAsset[];
  dates: string[];
  /** Row-major [dates.length][eligibleAssets.length] aligned finite returns. */
  returnsMatrix: number[][];
  latestPrices: Record<string, LatestEtfPrice | null>;
  reasons: string[];
}

interface DailyBarRow {
  ts_code: string;
  trade_date: string;
  close: number | null;
  pre_close: number | null;
  vol: number | null;
}

interface AdjRow {
  ts_code: string;
  trade_date: string;
  adj_factor: number | null;
}

/** S5 requires a real, positive traded volume for every executable bar. */
export function hasStrictS5Volume(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/**
 * Load strictly causal (`trade_date <= asOf`) total-return panel for ETFs from
 * `fund_daily` joined with `fund_adj`. Never forward-fills or zero-fills missing bars.
 */
export function loadCausalEtfAdjustedReturns(
  db: DatabaseSync,
  options: {
    codes: readonly string[];
    asOf: string;
    lookbackTradeDays: number;
    minEligibleAssets: number;
  },
): CausalEtfReturnPanel {
  const asOf = options.asOf.trim();
  if (!/^\d{8}$/.test(asOf)) {
    throw new Error(`loadCausalEtfAdjustedReturns: asOf must be YYYYMMDD, got ${options.asOf}`);
  }
  const codes = [...new Set(options.codes.map(c => c.trim().toUpperCase()).filter(Boolean))];
  const lookbackTradeDays = Math.max(2, Math.trunc(options.lookbackTradeDays));
  const minEligibleAssets = Math.max(1, Math.trunc(options.minEligibleAssets));

  const latestPrices: Record<string, LatestEtfPrice | null> = {};
  for (const code of codes) latestPrices[code] = null;

  if (!codes.length) {
    return {
      as_of: asOf,
      lookback_trade_days: lookbackTradeDays,
      min_eligible_assets: minEligibleAssets,
      status: 'NOT_READY',
      eligibleAssets: [],
      ineligibleAssets: [],
      dates: [],
      returnsMatrix: [],
      latestPrices,
      reasons: ['empty_codes'],
    };
  }

  if (!hasTable(db, 'fund_daily') || !hasTable(db, 'fund_adj')) {
    return {
      as_of: asOf,
      lookback_trade_days: lookbackTradeDays,
      min_eligible_assets: minEligibleAssets,
      status: 'NOT_READY',
      eligibleAssets: [],
      ineligibleAssets: codes.map(ts_code => ({
        ts_code,
        reason: 'MISSING_ASOF_BAR',
        reasons: ['MISSING_ASOF_BAR', 'MISSING_ADJ_FACTOR', 'INSUFFICIENT_HISTORY'],
        valid_return_days: 0,
        has_asof_bar: false,
        has_asof_adj: false,
      })),
      dates: [],
      returnsMatrix: [],
      latestPrices,
      reasons: ['etf_schema_missing'],
    };
  }

  const placeholders = codes.map(() => '?').join(',');
  const barRows = db.prepare(
    `SELECT ts_code, trade_date, close, pre_close, vol
     FROM fund_daily
     WHERE ts_code IN (${placeholders}) AND trade_date <= ?
     ORDER BY trade_date ASC`,
  ).all(...codes, asOf) as unknown as DailyBarRow[];

  const adjRows = db.prepare(
    `SELECT ts_code, trade_date, adj_factor
     FROM fund_adj
     WHERE ts_code IN (${placeholders}) AND trade_date <= ?
     ORDER BY trade_date ASC`,
  ).all(...codes, asOf) as unknown as AdjRow[];

  const barsByCode = new Map<string, Map<string, DailyBarRow>>();
  const adjByCode = new Map<string, Map<string, number>>();
  const observedDates = new Set<string>();
  let minBarDate: string | null = null;

  for (const row of barRows) {
    if (
      row.close === null
      || !Number.isFinite(row.close)
      || !(row.close > 0)
      || !hasStrictS5Volume(row.vol)
    ) {
      continue;
    }
    let m = barsByCode.get(row.ts_code);
    if (!m) {
      m = new Map();
      barsByCode.set(row.ts_code, m);
    }
    m.set(row.trade_date, row);
    observedDates.add(row.trade_date);
    if (minBarDate === null || row.trade_date < minBarDate) minBarDate = row.trade_date;
  }

  for (const row of adjRows) {
    if (row.adj_factor === null || !Number.isFinite(row.adj_factor) || !(row.adj_factor > 0)) {
      continue;
    }
    let m = adjByCode.get(row.ts_code);
    if (!m) {
      m = new Map();
      adjByCode.set(row.ts_code, m);
    }
    m.set(row.trade_date, row.adj_factor);
  }

  if (minBarDate !== null && hasTable(db, 'trade_cal')) {
    const calRows = db.prepare(
      'SELECT cal_date FROM trade_cal WHERE is_open = 1 AND cal_date >= ? AND cal_date <= ? ORDER BY cal_date ASC',
    ).all(minBarDate, asOf) as Array<{ cal_date: string }>;
    for (const row of calRows) observedDates.add(row.cal_date);
  }

  const spine = [...observedDates].sort();
  const returnsByCode = new Map<string, Map<string, number>>();
  const eligibleAssets: string[] = [];
  const ineligibleAssets: IneligibleEtfAsset[] = [];

  for (const code of codes) {
    const codeBars = barsByCode.get(code);
    const codeAdj = adjByCode.get(code);
    const asOfBar = codeBars?.get(asOf);
    const asOfAdj = codeAdj?.get(asOf) ?? null;
    const hasAsofBar = !!asOfBar;
    const hasAsofAdj = asOfAdj !== null;
    if (asOfBar && asOfBar.close !== null) {
      latestPrices[code] = {
        close: asOfBar.close,
        pre_close: asOfBar.pre_close ?? null,
        adj_factor: asOfAdj,
        trade_date: asOf,
      };
    }

    const retMap = new Map<string, number>();
    let prevAdjPrice: number | null = null;
    for (const date of spine) {
      const b = codeBars?.get(date);
      const a = codeAdj?.get(date);
      const curAdjPrice = b && b.close !== null && a !== undefined ? b.close * a : null;
      if (curAdjPrice !== null && prevAdjPrice !== null && prevAdjPrice > 0) {
        const ret = curAdjPrice / prevAdjPrice - 1;
        if (Number.isFinite(ret)) retMap.set(date, ret);
      }
      prevAdjPrice = curAdjPrice;
    }
    returnsByCode.set(code, retMap);

    const reasons: IneligibleAssetReason[] = [];
    if (!hasAsofBar) reasons.push('MISSING_ASOF_BAR');
    if (!hasAsofAdj) reasons.push('MISSING_ADJ_FACTOR');
    if (retMap.size < lookbackTradeDays) reasons.push('INSUFFICIENT_HISTORY');

    if (reasons.length === 0) {
      eligibleAssets.push(code);
    } else {
      ineligibleAssets.push({
        ts_code: code,
        reason: reasons[0],
        reasons,
        valid_return_days: retMap.size,
        has_asof_bar: hasAsofBar,
        has_asof_adj: hasAsofAdj,
      });
    }
  }

  eligibleAssets.sort((a, b) => a.localeCompare(b));
  const panelReasons: string[] = [];

  if (eligibleAssets.length < minEligibleAssets) {
    panelReasons.push(
      `eligible_assets_${eligibleAssets.length}_below_min_${minEligibleAssets}`,
    );
    return {
      as_of: asOf,
      lookback_trade_days: lookbackTradeDays,
      min_eligible_assets: minEligibleAssets,
      status: 'NOT_READY',
      eligibleAssets,
      ineligibleAssets,
      dates: [],
      returnsMatrix: [],
      latestPrices,
      reasons: panelReasons,
    };
  }

  const alignedDatesAll: string[] = [];
  for (const date of spine) {
    let allPresent = true;
    for (const code of eligibleAssets) {
      if (!returnsByCode.get(code)!.has(date)) {
        allPresent = false;
        break;
      }
    }
    if (allPresent) alignedDatesAll.push(date);
  }

  const dates = alignedDatesAll.slice(-lookbackTradeDays);
  const returnsMatrix = dates.map(date =>
    eligibleAssets.map(code => returnsByCode.get(code)!.get(date)!),
  );

  if (dates.length < lookbackTradeDays) {
    panelReasons.push(
      `aligned_return_days_${dates.length}_below_${lookbackTradeDays}`,
    );
    return {
      as_of: asOf,
      lookback_trade_days: lookbackTradeDays,
      min_eligible_assets: minEligibleAssets,
      status: 'NOT_READY',
      eligibleAssets,
      ineligibleAssets,
      dates,
      returnsMatrix,
      latestPrices,
      reasons: panelReasons,
    };
  }

  if (ineligibleAssets.length > 0) {
    for (const item of ineligibleAssets) {
      panelReasons.push(`${item.ts_code}:${item.reasons.join('+')}`);
    }
  }

  return {
    as_of: asOf,
    lookback_trade_days: lookbackTradeDays,
    min_eligible_assets: minEligibleAssets,
    status: ineligibleAssets.length === 0 ? 'OK' : 'DEGRADED',
    eligibleAssets,
    ineligibleAssets,
    dates,
    returnsMatrix,
    latestPrices,
    reasons: panelReasons,
  };
}
