import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { ashareDbPath, getAshareDb } from '../ashare/db.js';
import { ledgerWriteToolEnabled } from '../ashare/definitions.js';
import { openPortfolioDb, portfolioDbPath, portfolioEnabled } from './db.js';
import {
  LEDGER_EVENT_TYPES,
  recordEventBatchAtomic,
  type BatchCompletenessUpdate,
  type RawLedgerEventInput,
} from './ledger.js';
import { refreshS5BriefAndShadow, type RefreshS5BriefAndShadowResult } from './s5BriefRefresh.js';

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
