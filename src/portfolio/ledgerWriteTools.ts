import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ashareDbPath, ashareResearchDbPath, getAshareDb, openResearchDb } from '../ashare/db.js';
import { ledgerWriteToolEnabled } from '../ashare/definitions.js';
import { shanghaiToday } from '../ashare/ingest.js';
import { openPortfolioDb, portfolioDbPath, portfolioEnabled } from './db.js';
import {
  LEDGER_EVENT_TYPES,
  recordEventBatchAtomic,
  type BatchCompletenessUpdate,
  type RawLedgerEventInput,
} from './ledger.js';
import {
  assertResearchSeparateFromOthers,
  defaultClosedS5Date,
  refreshS5BriefAndShadow,
  type RefreshS5BriefAndShadowResult,
} from './s5BriefRefresh.js';
import {
  abortS5Transition,
  accelerateS5Transition,
  advanceS5Transition,
  evaluateActiveS5Transition,
  type S5TransitionState,
} from './s5TransitionGlide.js';

export { ledgerWriteToolEnabled };

export interface LedgerWriteToolResult {
  content: { type: 'text'; text: string }[];
  isError: boolean;
}

const TOP_LEVEL_KEYS = new Set([
  'account_id',
  'events',
  'completeness',
  'dry_run',
  'confirm',
  'recorded_by',
  'refresh_s5',
  's5_date',
]);

const EVENT_KEYS = new Set([
  'event_id',
  'event_type',
  'occurred_on',
  'ts_code',
  'quantity',
  'price_milli',
  'gross_cents',
  'fee_cents',
  'tax_cents',
  'cash_delta_cents',
  'settled_on',
  'ratio_num',
  'ratio_den',
  'reverses_event_id',
  'source',
  'note',
]);

const COMPLETENESS_KEYS = new Set([
  'as_of',
  'events_through',
  'unreported_trade_risk',
  'recorded_by',
  'note',
]);

const EVENT_TYPE_SET = new Set<string>(LEDGER_EVENT_TYPES);
const EVENT_SOURCE_SET = new Set<string>(['synthetic', 'broker_statement']);
const YMD_RE = /^\d{8}$/;

const EVENT_INT_FIELDS = [
  'quantity',
  'price_milli',
  'gross_cents',
  'fee_cents',
  'tax_cents',
  'cash_delta_cents',
  'ratio_num',
  'ratio_den',
] as const;

const EVENT_OPTIONAL_STRING_FIELDS = [
  'ts_code',
  'settled_on',
  'reverses_event_id',
  'note',
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`invalid_arguments: ${label} contains unsupported field "${key}"`);
    }
  }
}

function optionalBoolean(obj: Record<string, unknown>, key: string, defaultValue: boolean): boolean {
  const val = obj[key];
  if (val === undefined) return defaultValue;
  if (typeof val !== 'boolean') {
    throw new Error(`invalid_arguments: ${key} must be a boolean`);
  }
  return val;
}

function optionalString(obj: Record<string, unknown>, key: string, label = key): string | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'string') {
    throw new Error(`invalid_arguments: ${label} must be a string`);
  }
  return val;
}

function requiredNonEmptyString(obj: Record<string, unknown>, key: string, label = key): string {
  const val = obj[key];
  if (typeof val !== 'string' || val.trim() === '') {
    throw new Error(`invalid_arguments: ${label} must be a non-empty string`);
  }
  return val.trim();
}

interface ParsedLedgerWriteArgs {
  account_id: string;
  events: RawLedgerEventInput[] | undefined;
  completeness: BatchCompletenessUpdate | undefined;
  dry_run: boolean;
  confirm: boolean;
  recorded_by: string | undefined;
  refresh_s5: boolean;
  s5_date: string | undefined;
}

function parseEvent(raw: unknown, index: number): RawLedgerEventInput {
  const label = `events[${index}]`;
  if (!isPlainObject(raw)) {
    throw new Error(`invalid_arguments: ${label} must be an object`);
  }
  assertAllowedKeys(raw, EVENT_KEYS, label);

  const event_id = requiredNonEmptyString(raw, 'event_id', `${label}.event_id`);
  const event_type = requiredNonEmptyString(raw, 'event_type', `${label}.event_type`);
  if (!EVENT_TYPE_SET.has(event_type)) {
    throw new Error(`invalid_arguments: ${label}.event_type "${event_type}" is not supported`);
  }
  const occurred_on = requiredNonEmptyString(raw, 'occurred_on', `${label}.occurred_on`);
  if (!YMD_RE.test(occurred_on)) {
    throw new Error(`invalid_arguments: ${label}.occurred_on must be YYYYMMDD`);
  }

  const parsed: RawLedgerEventInput = {
    event_id,
    event_type,
    occurred_on,
  };

  for (const field of EVENT_OPTIONAL_STRING_FIELDS) {
    const val = optionalString(raw, field, `${label}.${field}`);
    if (val !== undefined) {
      if (field === 'settled_on' && val.trim() !== '' && !YMD_RE.test(val.trim())) {
        throw new Error(`invalid_arguments: ${label}.settled_on must be YYYYMMDD`);
      }
      parsed[field] = val;
    }
  }

  const source = optionalString(raw, 'source', `${label}.source`);
  if (source !== undefined) {
    if (!EVENT_SOURCE_SET.has(source)) {
      throw new Error(`invalid_arguments: ${label}.source must be "synthetic" or "broker_statement"`);
    }
    parsed.source = source;
  }

  for (const field of EVENT_INT_FIELDS) {
    const val = raw[field];
    if (val === undefined) continue;
    if (typeof val !== 'number' || !Number.isInteger(val)) {
      throw new Error(`invalid_arguments: ${label}.${field} must be an integer`);
    }
    parsed[field] = val;
  }

  return parsed;
}

function parseCompleteness(raw: unknown): BatchCompletenessUpdate {
  if (!isPlainObject(raw)) {
    throw new Error('invalid_arguments: completeness must be an object');
  }
  assertAllowedKeys(raw, COMPLETENESS_KEYS, 'completeness');

  const as_of = requiredNonEmptyString(raw, 'as_of', 'completeness.as_of');
  if (!YMD_RE.test(as_of)) {
    throw new Error('invalid_arguments: completeness.as_of must be YYYYMMDD');
  }

  const events_through = optionalString(raw, 'events_through', 'completeness.events_through');
  if (events_through !== undefined && events_through.trim() !== '' && !YMD_RE.test(events_through.trim())) {
    throw new Error('invalid_arguments: completeness.events_through must be YYYYMMDD');
  }

  const unreported_trade_risk = raw.unreported_trade_risk === undefined
    ? undefined
    : (() => {
        if (typeof raw.unreported_trade_risk !== 'boolean') {
          throw new Error('invalid_arguments: completeness.unreported_trade_risk must be a boolean');
        }
        return raw.unreported_trade_risk;
      })();

  const recorded_by = optionalString(raw, 'recorded_by', 'completeness.recorded_by');
  const note = optionalString(raw, 'note', 'completeness.note');

  return {
    as_of,
    ...(events_through !== undefined ? { events_through: events_through.trim() } : {}),
    ...(unreported_trade_risk !== undefined ? { unreported_trade_risk } : {}),
    ...(recorded_by !== undefined ? { recorded_by } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

function parseArgs(rawArgs: unknown): ParsedLedgerWriteArgs {
  if (!isPlainObject(rawArgs)) {
    throw new Error('invalid_arguments: arguments must be a JSON object');
  }
  assertAllowedKeys(rawArgs, TOP_LEVEL_KEYS, 'arguments');

  const account_id = requiredNonEmptyString(rawArgs, 'account_id');
  const dry_run = optionalBoolean(rawArgs, 'dry_run', true);
  const confirm = optionalBoolean(rawArgs, 'confirm', false);
  const refresh_s5 = optionalBoolean(rawArgs, 'refresh_s5', true);
  const recorded_by = optionalString(rawArgs, 'recorded_by');
  const s5DateRaw = optionalString(rawArgs, 's5_date');
  let s5_date: string | undefined;
  if (s5DateRaw !== undefined && s5DateRaw.trim() !== '') {
    const cleaned = s5DateRaw.trim();
    if (!YMD_RE.test(cleaned)) {
      throw new Error('invalid_arguments: s5_date must be YYYYMMDD');
    }
    s5_date = cleaned;
  }

  let events: RawLedgerEventInput[] | undefined;
  if (rawArgs.events !== undefined) {
    if (!Array.isArray(rawArgs.events)) {
      throw new Error('invalid_arguments: events must be an array');
    }
    events = rawArgs.events.map((ev, idx) => parseEvent(ev, idx));
  }

  const completeness = rawArgs.completeness !== undefined
    ? parseCompleteness(rawArgs.completeness)
    : undefined;

  return {
    account_id,
    events,
    completeness,
    dry_run,
    confirm,
    recorded_by,
    refresh_s5,
    s5_date,
  };
}

function optionalReadOnlyMarket(): DatabaseSync | null {
  try {
    if (!existsSync(ashareDbPath())) return null;
    return getAshareDb();
  } catch {
    return null;
  }
}

function makeToolResult(payload: Record<string, unknown>, isError: boolean): LedgerWriteToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

function extractErrorCode(message: string): string {
  const match = message.match(/^([a-z0-9_]+):/i);
  return match ? match[1] : 'ledger_write_failed';
}

export async function runLedgerRecordEventsTool(rawArgs: unknown): Promise<LedgerWriteToolResult> {
  if (!ledgerWriteToolEnabled()) {
    return makeToolResult({
      ok: false,
      committed: false,
      error: 'ledger_write_tool_disabled',
      message: '受控账本写入工具默认关闭，需显式设置 ASHARE_ENABLE_LEDGER_WRITE_TOOL=1 后启用。',
    }, true);
  }

  if (!portfolioEnabled()) {
    return makeToolResult({
      ok: false,
      committed: false,
      error: 'portfolio_disabled',
      message: '账户工具未启用，拒绝访问私有账本。',
    }, true);
  }

  const pPath = portfolioDbPath();
  if (!existsSync(pPath)) {
    return makeToolResult({
      ok: false,
      committed: false,
      error: 'portfolio_db_missing',
      message: '私有账户账本文件不存在；本工具禁止自动新建 portfolio.sqlite。',
    }, true);
  }

  let parsed: ParsedLedgerWriteArgs;
  try {
    parsed = parseArgs(rawArgs);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return makeToolResult({
      ok: false,
      committed: false,
      error: extractErrorCode(message),
      message,
    }, true);
  }

  // Read-only singleton market DB: NEVER close it!
  const marketDb = optionalReadOnlyMarket();
  const portfolioDb = openPortfolioDb(pPath, { writable: true, marketPath: ashareDbPath() });
  try {
    const result = recordEventBatchAtomic(
      portfolioDb,
      {
        account_id: parsed.account_id,
        events: parsed.events,
        completeness: parsed.completeness,
        dry_run: parsed.dry_run,
        confirm: parsed.confirm,
        recorded_by: parsed.recorded_by,
      },
      { marketDb },
    );

    let s5Refresh: RefreshS5BriefAndShadowResult | undefined;
    if (result.committed && parsed.refresh_s5) {
      s5Refresh = refreshS5BriefAndShadow({
        accountId: parsed.account_id,
        asOf: parsed.s5_date,
        marketDb,
        portfolioDb,
        marketDbPath: ashareDbPath(),
        portfolioDbPath: pPath,
        allowSupersede: true,
      });
    }

    const output = s5Refresh !== undefined
      ? { ...result, s5_refresh: s5Refresh }
      : { ...result };

    return makeToolResult(output, !result.ok);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return makeToolResult({
      ok: false,
      committed: false,
      error: extractErrorCode(message),
      message,
    }, true);
  } finally {
    portfolioDb.close();
  }
}

type GlideManageAction = 'status' | 'advance' | 'accelerate' | 'cancel';

const GLIDE_MANAGE_KEYS = new Set([
  'account_id',
  'action',
  'expected_from_tranche',
  'dry_run',
  'confirm',
  'recorded_by',
  'note',
  'refresh_s5',
  's5_date',
]);

const GLIDE_ACTION_SET = new Set<string>(['status', 'advance', 'accelerate', 'cancel']);

interface ParsedGlideManageArgs {
  account_id: string;
  action: GlideManageAction;
  expected_from_tranche: number | undefined;
  dry_run: boolean;
  confirm: boolean;
  recorded_by: string | undefined;
  note: string | undefined;
  refresh_s5: boolean;
  s5_date: string | undefined;
}

function parseGlideManageArgs(rawArgs: unknown): ParsedGlideManageArgs {
  if (!isPlainObject(rawArgs)) {
    throw new Error('invalid_arguments: arguments must be a JSON object');
  }
  assertAllowedKeys(rawArgs, GLIDE_MANAGE_KEYS, 'arguments');

  const account_id = requiredNonEmptyString(rawArgs, 'account_id');
  const actionRaw = requiredNonEmptyString(rawArgs, 'action');
  if (!GLIDE_ACTION_SET.has(actionRaw)) {
    throw new Error(`invalid_arguments: action "${actionRaw}" must be one of status, advance, accelerate, cancel`);
  }
  const action = actionRaw as GlideManageAction;

  let expected_from_tranche: number | undefined;
  if (rawArgs.expected_from_tranche !== undefined) {
    const v = rawArgs.expected_from_tranche;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 10) {
      throw new Error('invalid_arguments: expected_from_tranche must be an integer between 1 and 10');
    }
    expected_from_tranche = v;
  }

  const dry_run = optionalBoolean(rawArgs, 'dry_run', true);
  const confirm = optionalBoolean(rawArgs, 'confirm', false);
  const recorded_by = optionalString(rawArgs, 'recorded_by');
  const note = optionalString(rawArgs, 'note');
  const refresh_s5 = optionalBoolean(rawArgs, 'refresh_s5', true);

  const s5DateRaw = optionalString(rawArgs, 's5_date');
  let s5_date: string | undefined;
  if (s5DateRaw !== undefined && s5DateRaw.trim() !== '') {
    const cleaned = s5DateRaw.trim();
    if (!YMD_RE.test(cleaned)) {
      throw new Error('invalid_arguments: s5_date must be YYYYMMDD');
    }
    s5_date = cleaned;
  }

  return {
    account_id,
    action,
    expected_from_tranche,
    dry_run,
    confirm,
    recorded_by,
    note,
    refresh_s5,
    s5_date,
  };
}

function computeLegacyExitsForTranche(
  legacySchedule: Readonly<Record<string, string[]>>,
  trancheIndex: number,
  totalTranches: number,
): { legacy_exits_this_tranche: string[]; deferred_legacy_codes: string[] } {
  const thisTrancheSet = new Set<string>();
  if (trancheIndex < totalTranches) {
    for (const c of legacySchedule[String(trancheIndex)] ?? []) thisTrancheSet.add(c);
  } else {
    for (let t = trancheIndex; t <= totalTranches; t += 1) {
      for (const c of legacySchedule[String(t)] ?? []) thisTrancheSet.add(c);
    }
  }
  const deferredSet = new Set<string>();
  for (let t = trancheIndex + 1; t <= totalTranches; t += 1) {
    for (const c of legacySchedule[String(t)] ?? []) {
      if (!thisTrancheSet.has(c)) deferredSet.add(c);
    }
  }
  return {
    legacy_exits_this_tranche: [...thisTrancheSet].sort(),
    deferred_legacy_codes: [...deferredSet].sort(),
  };
}

function previewGlideAfter(
  before: S5TransitionState,
  action: Exclude<GlideManageAction, 'status'>,
  asOf: string,
): Record<string, unknown> {
  const K = before.total_tranches;

  if (action === 'cancel') {
    return {
      transition_id: before.transition_id,
      account_id: before.account_id,
      status: 'ABORTED',
      tranche_index: before.tranche_index,
      total_tranches: K,
      is_tranche_due: false,
      scheduled_date: null,
      next_tranche_date: null,
      is_tranche_overdue: false,
      dates: [...before.dates],
      proxy_map: { ...before.proxy_map },
      legacy_schedule: before.legacy_schedule,
      legacy_exits_this_tranche: [],
      deferred_legacy_codes: [],
      last_action: 'ABORT',
    };
  }

  if (action === 'accelerate') {
    const nextDates = [...before.dates];
    if (nextDates[K - 1] && nextDates[K - 1] > asOf) {
      nextDates[K - 1] = asOf;
    }
    const nextSchedule: Record<string, string[]> = {};
    const consolidated = new Set<string>();
    for (let t = 1; t <= K; t += 1) {
      const key = String(t);
      if (t < before.tranche_index) {
        nextSchedule[key] = [...(before.legacy_schedule[key] ?? [])];
      } else {
        for (const c of before.legacy_schedule[key] ?? []) consolidated.add(c);
        nextSchedule[key] = [];
      }
    }
    nextSchedule[String(K)] = [...consolidated].sort();
    const scheduledDate = nextDates[K - 1] ?? null;
    const isTrancheDue = scheduledDate !== null && asOf >= scheduledDate;
    return {
      transition_id: before.transition_id,
      account_id: before.account_id,
      status: 'ACTIVE',
      tranche_index: K,
      total_tranches: K,
      is_tranche_due: isTrancheDue,
      scheduled_date: scheduledDate,
      next_tranche_date: null,
      is_tranche_overdue: false,
      dates: nextDates,
      proxy_map: { ...before.proxy_map },
      legacy_schedule: nextSchedule,
      legacy_exits_this_tranche: [...nextSchedule[String(K)]],
      deferred_legacy_codes: [],
      last_action: 'ACCELERATE',
    };
  }

  // action === 'advance'
  const nextIndex = before.tranche_index < K ? before.tranche_index + 1 : K + 1;
  if (nextIndex > K) {
    return {
      transition_id: before.transition_id,
      account_id: before.account_id,
      status: 'COMPLETED',
      tranche_index: K,
      total_tranches: K,
      is_tranche_due: false,
      scheduled_date: null,
      next_tranche_date: null,
      is_tranche_overdue: false,
      dates: [...before.dates],
      proxy_map: { ...before.proxy_map },
      legacy_schedule: before.legacy_schedule,
      legacy_exits_this_tranche: [],
      deferred_legacy_codes: [],
      last_action: 'ADVANCE',
    };
  }

  const scheduledDate = before.dates[nextIndex - 1] ?? null;
  const nextTrancheDate = nextIndex < K ? (before.dates[nextIndex] ?? null) : null;
  const isTrancheDue = scheduledDate !== null && asOf >= scheduledDate;
  const isTrancheOverdue = nextTrancheDate !== null && asOf >= nextTrancheDate;
  const exits = computeLegacyExitsForTranche(before.legacy_schedule, nextIndex, K);
  return {
    transition_id: before.transition_id,
    account_id: before.account_id,
    status: 'ACTIVE',
    tranche_index: nextIndex,
    total_tranches: K,
    is_tranche_due: isTrancheDue,
    scheduled_date: scheduledDate,
    next_tranche_date: nextTrancheDate,
    is_tranche_overdue: isTrancheOverdue,
    dates: [...before.dates],
    proxy_map: { ...before.proxy_map },
    legacy_schedule: before.legacy_schedule,
    legacy_exits_this_tranche: exits.legacy_exits_this_tranche,
    deferred_legacy_codes: exits.deferred_legacy_codes,
    last_action: 'ADVANCE',
  };
}

export async function runS5GlideManageTool(rawArgs: unknown): Promise<LedgerWriteToolResult> {
  if (!ledgerWriteToolEnabled()) {
    return makeToolResult({
      ok: false,
      committed: false,
      error: 'ledger_write_tool_disabled',
      message: '受控账本/滑道写入工具默认关闭，需显式设置 ASHARE_ENABLE_LEDGER_WRITE_TOOL=1 后启用。',
    }, true);
  }

  if (!portfolioEnabled()) {
    return makeToolResult({
      ok: false,
      committed: false,
      error: 'portfolio_disabled',
      message: '账户工具未启用，拒绝访问私有账本与过渡滑道。',
    }, true);
  }

  const pPath = portfolioDbPath();
  if (!existsSync(pPath)) {
    return makeToolResult({
      ok: false,
      committed: false,
      error: 'portfolio_db_missing',
      message: '私有账户账本文件不存在；本工具禁止自动新建 portfolio.sqlite。',
    }, true);
  }

  let parsed: ParsedGlideManageArgs;
  try {
    parsed = parseGlideManageArgs(rawArgs);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return makeToolResult({
      ok: false,
      committed: false,
      error: extractErrorCode(message),
      message,
    }, true);
  }

  const mPath = ashareDbPath();
  const rPath = ashareResearchDbPath();
  let resolvedRPath: string;
  try {
    resolvedRPath = assertResearchSeparateFromOthers(rPath, mPath, pPath);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return makeToolResult({
      ok: false,
      committed: false,
      error: 'db_isolation_violation',
      message,
    }, true);
  }

  // Read-only singleton market DB: NEVER close it!
  const marketDb = optionalReadOnlyMarket();
  const portfolioDb = openPortfolioDb(pPath, { writable: false, marketPath: mPath });
  let researchDb: DatabaseSync | null = null;

  try {
    const needsWrite = parsed.action !== 'status' && parsed.dry_run === false;
    if (needsWrite) {
      if (existsSync(resolvedRPath)) {
        researchDb = openResearchDb(resolvedRPath, mPath);
      }
    } else if (existsSync(resolvedRPath)) {
      researchDb = new DatabaseSync(resolvedRPath, { readOnly: true });
      researchDb.exec('PRAGMA busy_timeout = 15000;');
    }

    const asOf = parsed.s5_date ?? (marketDb ? defaultClosedS5Date(marketDb) : shanghaiToday());
    const before = evaluateActiveS5Transition(researchDb, parsed.account_id, asOf);

    if (parsed.action === 'status') {
      return makeToolResult({
        ok: true,
        action: 'status',
        account_id: parsed.account_id,
        as_of: asOf,
        committed: false,
        dry_run: true,
        state: before,
      }, false);
    }

    const trimmedNote = (parsed.note ?? '').trim();
    if (!trimmedNote) {
      return makeToolResult({
        ok: false,
        action: parsed.action,
        account_id: parsed.account_id,
        as_of: asOf,
        committed: false,
        dry_run: parsed.dry_run,
        error: 'glide_note_required',
        message: `滑道操作 ${parsed.action} 必须提供非空 note 说明。`,
      }, true);
    }

    if (!before || before.status !== 'ACTIVE') {
      return makeToolResult({
        ok: false,
        action: parsed.action,
        account_id: parsed.account_id,
        as_of: asOf,
        committed: false,
        dry_run: parsed.dry_run,
        error: 'glide_not_active',
        state: before,
        message: `账户 ${parsed.account_id} 当前不存在处于 ACTIVE 状态的 S5 过渡滑道。`,
      }, true);
    }

    if (parsed.expected_from_tranche !== undefined && before.tranche_index !== parsed.expected_from_tranche) {
      return makeToolResult({
        ok: false,
        action: parsed.action,
        account_id: parsed.account_id,
        as_of: asOf,
        committed: false,
        dry_run: parsed.dry_run,
        error: 'glide_tranche_mismatch',
        expected_from_tranche: parsed.expected_from_tranche,
        actual: before.tranche_index,
        actual_tranche_index: before.tranche_index,
        before,
        message: `幂等守卫拦截：期望当前批次为 ${parsed.expected_from_tranche}，实际为 ${before.tranche_index}，未做任何写入。`,
      }, true);
    }

    const confirmationDigest = createHash('sha256')
      .update(
        JSON.stringify({
          account_id: parsed.account_id,
          action: parsed.action,
          from_tranche: before.tranche_index,
          transition_id: before.transition_id,
          note: trimmedNote,
        }),
        'utf8',
      )
      .digest('hex');

    const previewAfter = previewGlideAfter(before, parsed.action, asOf);

    if (parsed.dry_run !== false) {
      return makeToolResult({
        ok: true,
        action: parsed.action,
        committed: false,
        dry_run: true,
        account_id: parsed.account_id,
        as_of: asOf,
        before,
        preview_after: previewAfter,
        confirmation_digest: confirmationDigest,
      }, false);
    }

    if (parsed.confirm !== true) {
      return makeToolResult({
        ok: false,
        action: parsed.action,
        account_id: parsed.account_id,
        as_of: asOf,
        committed: false,
        dry_run: false,
        error: 'glide_confirmation_required',
        before,
        preview_after: previewAfter,
        confirmation_digest: confirmationDigest,
        message: '提交滑道变更时必须显式传入 confirm=true。',
      }, true);
    }

    const recordedBy = (parsed.recorded_by ?? '').trim();
    if (!recordedBy) {
      return makeToolResult({
        ok: false,
        action: parsed.action,
        account_id: parsed.account_id,
        as_of: asOf,
        committed: false,
        dry_run: false,
        error: 'glide_recorded_by_required',
        before,
        preview_after: previewAfter,
        confirmation_digest: confirmationDigest,
        message: '提交滑道变更时必须提供非空 recorded_by 操作人标识。',
      }, true);
    }

    const provenancedNote = `[${recordedBy}] ${trimmedNote}`;
    let eventResult;
    if (parsed.action === 'advance') {
      eventResult = advanceS5Transition(researchDb!, {
        accountId: parsed.account_id,
        note: provenancedNote,
        asOf,
      });
    } else if (parsed.action === 'accelerate') {
      eventResult = accelerateS5Transition(researchDb!, {
        accountId: parsed.account_id,
        note: provenancedNote,
        asOf,
      });
    } else {
      eventResult = abortS5Transition(researchDb!, {
        accountId: parsed.account_id,
        note: provenancedNote,
      });
    }

    const after = evaluateActiveS5Transition(researchDb, parsed.account_id, asOf);

    let s5Refresh: RefreshS5BriefAndShadowResult | undefined;
    if (parsed.refresh_s5 !== false) {
      s5Refresh = refreshS5BriefAndShadow({
        accountId: parsed.account_id,
        asOf: parsed.s5_date,
        marketDb,
        portfolioDb,
        researchDb,
        marketDbPath: mPath,
        portfolioDbPath: pPath,
        researchDbPath: resolvedRPath,
        allowSupersede: true,
      });
    }

    const output: Record<string, unknown> = {
      ok: true,
      action: parsed.action,
      committed: true,
      dry_run: false,
      account_id: parsed.account_id,
      as_of: asOf,
      event_id: eventResult.event_id,
      before,
      after,
      confirmation_digest: confirmationDigest,
    };
    if (s5Refresh !== undefined) {
      output.s5_refresh = s5Refresh;
    }
    return makeToolResult(output, false);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return makeToolResult({
      ok: false,
      committed: false,
      error: extractErrorCode(message),
      message,
    }, true);
  } finally {
    try {
      researchDb?.close();
    } catch {
      /* ignore close errors */
    }
    portfolioDb.close();
  }
}
