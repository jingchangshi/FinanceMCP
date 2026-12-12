import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  S5_DOM_HRP_DEFENSIVE_CODES,
  S5_DOM_HRP_RISK_CODES,
} from '../ashare/etfDeclarations.js';
import {
  S5_EXECUTION_SUBSTITUTES,
  S5_TRANSITION_FACTOR_PROXIES,
} from '../contracts/s5ExecutionOverlay.js';

export type S5TransitionAction = 'START' | 'ADVANCE' | 'ACCELERATE' | 'ABORT';
export type S5TransitionStatus = 'ACTIVE' | 'COMPLETED' | 'ABORTED';

export interface S5TransitionState {
  transition_id: string;
  account_id: string;
  status: S5TransitionStatus;
  tranche_index: number;
  total_tranches: number;
  is_tranche_due: boolean;
  scheduled_date: string | null;
  next_tranche_date: string | null;
  is_tranche_overdue: boolean;
  dates: string[];
  proxy_map: Record<string, string>;
  legacy_schedule: Record<string, string[]>;
  legacy_exits_this_tranche: string[];
  deferred_legacy_codes: string[];
  last_action: S5TransitionAction;
  recorded_at: string;
  note: string;
}

export interface S5TransitionEventResult {
  event_id: string;
  transition_id: string;
  account_id: string;
  action: S5TransitionAction;
  tranche_index: number;
  total_tranches: number;
  dates: string[];
  proxy_map: Record<string, string>;
  legacy_schedule: Record<string, string[]>;
  recorded_at: string;
  state: S5TransitionState;
}

const S5_TRANSITION_SCHEMA = `
CREATE TABLE IF NOT EXISTS s5_transition_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  transition_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('START','ADVANCE','ACCELERATE','ABORT')),
  tranche_index INTEGER NOT NULL,
  total_tranches INTEGER NOT NULL,
  dates_json TEXT NOT NULL,
  proxies_json TEXT NOT NULL,
  legacy_schedule_json TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  recorded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_s5_transition_account_seq
  ON s5_transition_events (account_id, seq);

CREATE TRIGGER IF NOT EXISTS s5_transition_no_update
  BEFORE UPDATE ON s5_transition_events
  BEGIN SELECT RAISE(ABORT, 'append_only'); END;

CREATE TRIGGER IF NOT EXISTS s5_transition_no_delete
  BEFORE DELETE ON s5_transition_events
  BEGIN SELECT RAISE(ABORT, 'append_only'); END;
`;

export function ensureS5TransitionSchema(researchDb: DatabaseSync): void {
  researchDb.exec(S5_TRANSITION_SCHEMA);
}

function hasTransitionTable(researchDb: DatabaseSync | null | undefined): boolean {
  if (!researchDb) return false;
  try {
    return !!researchDb
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 's5_transition_events'")
      .get();
  } catch {
    return false;
  }
}

function assertYmd(ymd: string, label: string): string {
  const cleaned = ymd.trim();
  if (!/^\d{8}$/.test(cleaned)) {
    throw new Error(`s5TransitionGlide: ${label} must be YYYYMMDD, got ${ymd}`);
  }
  return cleaned;
}

function validateDates(dates: readonly string[], tranches: number): string[] {
  if (!Array.isArray(dates) || dates.length !== tranches) {
    throw new Error(`s5TransitionGlide: expected ${tranches} scheduled dates, got ${dates?.length ?? 0}`);
  }
  const normalized = dates.map((d, i) => assertYmd(d, `dates[${i}]`));
  for (let i = 1; i < normalized.length; i++) {
    if (normalized[i] <= normalized[i - 1]) {
      throw new Error(`s5TransitionGlide: dates must be strictly ascending (${normalized[i - 1]} >= ${normalized[i]})`);
    }
  }
  return normalized;
}

function requireNote(note: string): string {
  const trimmed = String(note ?? '').trim();
  if (!trimmed) throw new Error('s5TransitionGlide: --note is required');
  return trimmed;
}

function requireAccount(accountId: string): string {
  const trimmed = String(accountId ?? '').trim();
  if (!trimmed) throw new Error('s5TransitionGlide: accountId is required');
  return trimmed;
}

/**
 * Whole-lot descending-MV bin-packing of pure theme legacy ETFs across tranches `1..K-1`
 * without splitting positions (preserving `< ¥20,000` whole positions).
 * Persists ONLY `ts_code` assignments per tranche — zero derived balances stored.
 */
export function buildLegacyExitSchedule(
  legacyPositions: ReadonlyArray<{ ts_code: string; market_value_cents: number }>,
  tranches: number,
  options: {
    proxies?: Readonly<Record<string, string>>;
    unmanagedCodes?: readonly string[];
  } = {},
): Record<string, string[]> {
  const K = Math.max(1, Math.trunc(tranches));
  const numExitTranches = Math.max(1, K - 1);
  const s5RiskSet = new Set<string>(S5_DOM_HRP_RISK_CODES);
  const substituteSet = new Set<string>(Object.values(S5_EXECUTION_SUBSTITUTES));
  const defensiveSet = new Set<string>(S5_DOM_HRP_DEFENSIVE_CODES);
  const proxySet = new Set<string>(Object.keys(options.proxies ?? S5_TRANSITION_FACTOR_PROXIES));
  const unmanagedSet = new Set<string>((options.unmanagedCodes ?? []).map(c => c.trim().toUpperCase()));

  const mvByCode = new Map<string, number>();
  for (const pos of legacyPositions) {
    const code = pos.ts_code.trim().toUpperCase();
    if (!code || !(pos.market_value_cents > 0)) continue;
    if (
      s5RiskSet.has(code)
      || substituteSet.has(code)
      || defensiveSet.has(code)
      || proxySet.has(code)
      || unmanagedSet.has(code)
    ) {
      continue;
    }
    mvByCode.set(code, (mvByCode.get(code) ?? 0) + Math.round(pos.market_value_cents));
  }

  const sorted = [...mvByCode.entries()]
    .map(([ts_code, mv]) => ({ ts_code, mv }))
    .sort((a, b) => b.mv - a.mv || a.ts_code.localeCompare(b.ts_code));

  const bins = Array.from({ length: numExitTranches }, (_, i) => ({
    tranche: i + 1,
    totalMv: 0,
    codes: [] as string[],
  }));

  for (const item of sorted) {
    let best = bins[0];
    for (let i = 1; i < bins.length; i++) {
      if (bins[i].totalMv < best.totalMv) {
        best = bins[i];
      }
    }
    best.codes.push(item.ts_code);
    best.totalMv += item.mv;
  }

  const schedule: Record<string, string[]> = {};
  for (let t = 1; t <= K; t++) {
    const bin = bins.find(b => b.tranche === t);
    schedule[String(t)] = bin ? [...bin.codes] : [];
  }
  return schedule;
}

interface RawTransitionRow {
  seq: number;
  event_id: string;
  transition_id: string;
  account_id: string;
  action: S5TransitionAction;
  tranche_index: number;
  total_tranches: number;
  dates_json: string;
  proxies_json: string;
  legacy_schedule_json: string;
  note: string;
  recorded_at: string;
}

function rowToState(row: RawTransitionRow, asOf: string): S5TransitionState {
  const dates = JSON.parse(row.dates_json) as string[];
  const proxyMap = JSON.parse(row.proxies_json) as Record<string, string>;
  const legacySchedule = JSON.parse(row.legacy_schedule_json) as Record<string, string[]>;
  const K = row.total_tranches;

  if (row.action === 'ABORT') {
    return {
      transition_id: row.transition_id,
      account_id: row.account_id,
      status: 'ABORTED',
      tranche_index: row.tranche_index,
      total_tranches: K,
      is_tranche_due: false,
      scheduled_date: null,
      next_tranche_date: null,
      is_tranche_overdue: false,
      dates,
      proxy_map: proxyMap,
      legacy_schedule: legacySchedule,
      legacy_exits_this_tranche: [],
      deferred_legacy_codes: [],
      last_action: row.action,
      recorded_at: row.recorded_at,
      note: row.note,
    };
  }

  if (row.tranche_index > K) {
    return {
      transition_id: row.transition_id,
      account_id: row.account_id,
      status: 'COMPLETED',
      tranche_index: K,
      total_tranches: K,
      is_tranche_due: false,
      scheduled_date: null,
      next_tranche_date: null,
      is_tranche_overdue: false,
      dates,
      proxy_map: proxyMap,
      legacy_schedule: legacySchedule,
      legacy_exits_this_tranche: [],
      deferred_legacy_codes: [],
      last_action: row.action,
      recorded_at: row.recorded_at,
      note: row.note,
    };
  }

  const k = row.tranche_index;
  const scheduledDate = dates[k - 1] ?? null;
  const isTrancheDue = scheduledDate !== null && asOf >= scheduledDate;
  const nextTrancheDate = k < K ? (dates[k] ?? null) : null;
  const isTrancheOverdue = nextTrancheDate !== null && asOf >= nextTrancheDate;

  const thisTrancheSet = new Set<string>();
  if (k < K) {
    for (const c of legacySchedule[String(k)] ?? []) thisTrancheSet.add(c);
  } else {
    for (let t = k; t <= K; t++) {
      for (const c of legacySchedule[String(t)] ?? []) thisTrancheSet.add(c);
    }
  }

  const deferredSet = new Set<string>();
  for (let t = k + 1; t <= K; t++) {
    for (const c of legacySchedule[String(t)] ?? []) {
      if (!thisTrancheSet.has(c)) deferredSet.add(c);
    }
  }

  return {
    transition_id: row.transition_id,
    account_id: row.account_id,
    status: 'ACTIVE',
    tranche_index: k,
    total_tranches: K,
    is_tranche_due: isTrancheDue,
    scheduled_date: scheduledDate,
    next_tranche_date: nextTrancheDate,
    is_tranche_overdue: isTrancheOverdue,
    dates,
    proxy_map: proxyMap,
    legacy_schedule: legacySchedule,
    legacy_exits_this_tranche: [...thisTrancheSet].sort(),
    deferred_legacy_codes: [...deferredSet].sort(),
    last_action: row.action,
    recorded_at: row.recorded_at,
    note: row.note,
  };
}

/**
 * Pure read-only evaluation of the latest S5 transition glide state for `accountId` on `asOf`.
 * Returns `null` if `researchDb` is unavailable, schema is uninitialized, or no transition exists.
 */
export function evaluateActiveS5Transition(
  researchDb: DatabaseSync | null | undefined,
  accountId: string,
  asOf: string,
): S5TransitionState | null {
  if (!researchDb || !accountId.trim()) return null;
  const cleanAsOf = assertYmd(asOf, 'asOf');
  if (!hasTransitionTable(researchDb)) return null;

  const latest = researchDb.prepare(
    `SELECT seq, event_id, transition_id, account_id, action, tranche_index, total_tranches,
            dates_json, proxies_json, legacy_schedule_json, note, recorded_at
     FROM s5_transition_events
     WHERE account_id = ?
     ORDER BY seq DESC
     LIMIT 1`,
  ).get(accountId.trim()) as RawTransitionRow | undefined;

  if (!latest) return null;
  return rowToState(latest, cleanAsOf);
}

/**
 * Shanghai calendar date (YYYYMMDD) of the START event of `transitionId`, used only as the
 * fallback glide anchor when the trade calendar cannot resolve the scheduled date.
 */
export function lookupS5TransitionStartDate(
  researchDb: DatabaseSync | null | undefined,
  accountId: string,
  transitionId: string,
): string | null {
  if (!researchDb || !hasTransitionTable(researchDb)) return null;
  const row = researchDb.prepare(
    `SELECT recorded_at FROM s5_transition_events
     WHERE account_id = ? AND transition_id = ? AND action = 'START'
     ORDER BY seq ASC LIMIT 1`,
  ).get(accountId.trim(), transitionId) as { recorded_at?: string } | undefined;
  const ms = row?.recorded_at ? Date.parse(row.recorded_at) : NaN;
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
}

function insertTransitionEvent(
  researchDb: DatabaseSync,
  payload: {
    transition_id: string;
    account_id: string;
    action: S5TransitionAction;
    tranche_index: number;
    total_tranches: number;
    dates: string[];
    proxy_map: Record<string, string>;
    legacy_schedule: Record<string, string[]>;
    note: string;
    evalAsOf: string;
  },
): S5TransitionEventResult {
  const recordedAt = new Date().toISOString();
  const datesJson = JSON.stringify(payload.dates);
  const proxiesJson = JSON.stringify(payload.proxy_map);
  const legacyScheduleJson = JSON.stringify(payload.legacy_schedule);
  const digest = createHash('sha256')
    .update(JSON.stringify({
      transition_id: payload.transition_id,
      account_id: payload.account_id,
      action: payload.action,
      tranche_index: payload.tranche_index,
      total_tranches: payload.total_tranches,
      dates_json: datesJson,
      proxies_json: proxiesJson,
      legacy_schedule_json: legacyScheduleJson,
      note: payload.note,
      recorded_at: recordedAt,
    }), 'utf8')
    .digest('hex')
    .slice(0, 16);
  const eventId = `S5GLIDE-${payload.account_id}-${payload.action}-${digest}`;

  researchDb.prepare(
    `INSERT INTO s5_transition_events (
       event_id, transition_id, account_id, action, tranche_index, total_tranches,
       dates_json, proxies_json, legacy_schedule_json, note, recorded_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    eventId,
    payload.transition_id,
    payload.account_id,
    payload.action,
    payload.tranche_index,
    payload.total_tranches,
    datesJson,
    proxiesJson,
    legacyScheduleJson,
    payload.note,
    recordedAt,
  );

  const state = evaluateActiveS5Transition(researchDb, payload.account_id, payload.evalAsOf)!;
  return {
    event_id: eventId,
    transition_id: payload.transition_id,
    account_id: payload.account_id,
    action: payload.action,
    tranche_index: payload.tranche_index,
    total_tranches: payload.total_tranches,
    dates: payload.dates,
    proxy_map: payload.proxy_map,
    legacy_schedule: payload.legacy_schedule,
    recorded_at: recordedAt,
    state,
  };
}

export function startS5Transition(
  researchDb: DatabaseSync,
  input: {
    accountId: string;
    tranches?: number;
    dates: readonly string[];
    legacyPositions?: ReadonlyArray<{ ts_code: string; market_value_cents: number }>;
    proxies?: Readonly<Record<string, string>>;
    unmanagedCodes?: readonly string[];
    note: string;
  },
): S5TransitionEventResult {
  const accountId = requireAccount(input.accountId);
  const note = requireNote(input.note);
  const tranches = input.tranches === undefined ? 3 : Math.trunc(input.tranches);
  if (!Number.isSafeInteger(tranches) || tranches < 1) {
    throw new Error(`s5TransitionGlide: tranches must be integer >= 1, got ${input.tranches}`);
  }
  const dates = validateDates(input.dates, tranches);

  ensureS5TransitionSchema(researchDb);
  const existing = evaluateActiveS5Transition(researchDb, accountId, dates[0]);
  if (existing && existing.status === 'ACTIVE') {
    throw new Error(`s5_transition_already_active:${existing.transition_id}`);
  }

  const proxyMap: Record<string, string> = { ...(input.proxies ?? S5_TRANSITION_FACTOR_PROXIES) };
  const legacySchedule = buildLegacyExitSchedule(input.legacyPositions ?? [], tranches, {
    proxies: proxyMap,
    unmanagedCodes: input.unmanagedCodes,
  });

  const transitionIdHash = createHash('sha256')
    .update(JSON.stringify({ accountId, tranches, dates, legacySchedule, at: Date.now() }), 'utf8')
    .digest('hex')
    .slice(0, 12);
  const transitionId = `S5TR-${accountId}-${dates[0]}-${transitionIdHash}`;

  return insertTransitionEvent(researchDb, {
    transition_id: transitionId,
    account_id: accountId,
    action: 'START',
    tranche_index: 1,
    total_tranches: tranches,
    dates,
    proxy_map: proxyMap,
    legacy_schedule: legacySchedule,
    note,
    evalAsOf: dates[0],
  });
}

export function advanceS5Transition(
  researchDb: DatabaseSync,
  input: { accountId: string; note: string; asOf?: string },
): S5TransitionEventResult {
  const accountId = requireAccount(input.accountId);
  const note = requireNote(input.note);
  ensureS5TransitionSchema(researchDb);

  const probeDate = input.asOf ? assertYmd(input.asOf, 'asOf') : '99991231';
  const active = evaluateActiveS5Transition(researchDb, accountId, probeDate);
  if (!active || active.status !== 'ACTIVE') {
    throw new Error(`s5_transition_not_active:${accountId}`);
  }

  const nextTranche = active.tranche_index < active.total_tranches
    ? active.tranche_index + 1
    : active.total_tranches + 1;
  const evalAsOf = input.asOf ? probeDate : (active.dates[Math.min(nextTranche, active.total_tranches) - 1] ?? '99991231');

  return insertTransitionEvent(researchDb, {
    transition_id: active.transition_id,
    account_id: accountId,
    action: 'ADVANCE',
    tranche_index: nextTranche,
    total_tranches: active.total_tranches,
    dates: active.dates,
    proxy_map: active.proxy_map,
    legacy_schedule: active.legacy_schedule,
    note,
    evalAsOf,
  });
}

export function accelerateS5Transition(
  researchDb: DatabaseSync,
  input: { accountId: string; note: string; asOf?: string },
): S5TransitionEventResult {
  const accountId = requireAccount(input.accountId);
  const note = requireNote(input.note);
  ensureS5TransitionSchema(researchDb);

  const effectiveAsOf = input.asOf ? assertYmd(input.asOf, 'asOf') : '00000000';
  const active = evaluateActiveS5Transition(researchDb, accountId, effectiveAsOf);
  if (!active || active.status !== 'ACTIVE') {
    throw new Error(`s5_transition_not_active:${accountId}`);
  }

  const K = active.total_tranches;
  const nextDates = [...active.dates];
  if (input.asOf) {
    if (nextDates[K - 1] > effectiveAsOf) nextDates[K - 1] = effectiveAsOf;
  } else {
    // When no explicit asOf is supplied, keep scheduled date <= current tranche date so final tranche is due immediately.
    nextDates[K - 1] = active.dates[active.tranche_index - 1] ?? nextDates[K - 1];
  }

  // Consolidate all unexecuted legacy exits from tranche >= current tranche into tranche K.
  const nextSchedule: Record<string, string[]> = {};
  const consolidated = new Set<string>();
  for (let t = 1; t <= K; t++) {
    const key = String(t);
    if (t < active.tranche_index) {
      nextSchedule[key] = [...(active.legacy_schedule[key] ?? [])];
    } else {
      for (const c of active.legacy_schedule[key] ?? []) consolidated.add(c);
      nextSchedule[key] = [];
    }
  }
  nextSchedule[String(K)] = [...consolidated].sort();

  return insertTransitionEvent(researchDb, {
    transition_id: active.transition_id,
    account_id: accountId,
    action: 'ACCELERATE',
    tranche_index: K,
    total_tranches: K,
    dates: nextDates,
    proxy_map: active.proxy_map,
    legacy_schedule: nextSchedule,
    note,
    evalAsOf: nextDates[K - 1],
  });
}

export function abortS5Transition(
  researchDb: DatabaseSync,
  input: { accountId: string; note: string },
): S5TransitionEventResult {
  const accountId = requireAccount(input.accountId);
  const note = requireNote(input.note);
  ensureS5TransitionSchema(researchDb);

  const active = evaluateActiveS5Transition(researchDb, accountId, '99991231');
  if (!active || active.status !== 'ACTIVE') {
    throw new Error(`s5_transition_not_active:${accountId}`);
  }

  return insertTransitionEvent(researchDb, {
    transition_id: active.transition_id,
    account_id: accountId,
    action: 'ABORT',
    tranche_index: active.tranche_index,
    total_tranches: active.total_tranches,
    dates: active.dates,
    proxy_map: active.proxy_map,
    legacy_schedule: active.legacy_schedule,
    note,
    evalAsOf: '99991231',
  });
}
