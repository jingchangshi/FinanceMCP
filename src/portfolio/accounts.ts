import type { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { openPortfolioDb, portfolioDbPath, portfolioEnabled } from './db.js';
import { DEMO_SNAPSHOT_ID, readSnapshot, valueCents, type AccountSnapshot } from './account.js';
import { readBaseline, replayAccount, type SettlementCalendar } from './ledger.js';

/**
 * 真实账户解析（V1.0 C1）。
 *
 * 修复的真实缺陷：私有工具的 `account_id` 缺省值曾是字符串 `'default'`。
 * 生产上唯一的真实账户是 `real-main`，因此"不传 account_id"会静默落到一个
 * 不存在的 `default` 账户，返回 `REAL_ACCOUNT_PENDING`；显式传
 * `account_id="real-main"` 才返回 `REAL_ACCOUNT_VERIFIED`。同一个查询因是否
 * 传参数得到相反的账户身份结论，这是错误的默认值。
 *
 * 规则（与任务书 C1 一致）：
 * - 显式 account_id 必须是本部署实际配置的账户（有基线/完整性声明/真实账户
 *   确认/事件），否则拒绝 —— 不允许拿一个不存在的 ID 去读别人的快照。
 * - 省略 account_id 时：若只有一个已确认真实账户，就用它；若有多个，要求调用方
 *   显式选择（绝不猜）；若没有已确认账户但恰好只有一个配置账户，就用它（它会
 *   如实报告 PENDING）。
 * - 绝不静默落到演示快照或不相关的 `default`。演示账户只能被显式点名。
 */

export interface ConfiguredAccount {
  account_id: string;
  /** 用户显式确认过 `real_account_verified:<id>=1`。 */
  verified: boolean;
  verified_at: string | null;
  /** 账本重建起点；没有基线的账户无法用于跨日重建。 */
  baseline_as_of: string | null;
  baseline_snapshot_id: string | null;
}

/** 本部署实际配置的账户集合（并集，按 account_id 排序）。 */
export function listConfiguredAccounts(db: DatabaseSync): ConfiguredAccount[] {
  const accounts = new Map<string, ConfiguredAccount>();
  const ensure = (id: string): ConfiguredAccount => {
    let row = accounts.get(id);
    if (!row) {
      row = { account_id: id, verified: false, verified_at: null, baseline_as_of: null, baseline_snapshot_id: null };
      accounts.set(id, row);
    }
    return row;
  };
  const tableExists = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

  if (tableExists('account_baseline')) {
    for (const row of db.prepare('SELECT account_id, as_of, snapshot_id FROM account_baseline').all() as any[]) {
      const entry = ensure(String(row.account_id));
      entry.baseline_as_of = String(row.as_of);
      entry.baseline_snapshot_id = String(row.snapshot_id);
    }
  }
  if (tableExists('account_meta')) {
    for (const row of db.prepare("SELECT key, value FROM account_meta WHERE key LIKE 'real_account_verified:%'").all() as any[]) {
      if (row.value !== '1') continue;
      const id = String(row.key).slice('real_account_verified:'.length);
      const entry = ensure(id);
      entry.verified = true;
      const at = db.prepare('SELECT value FROM account_meta WHERE key = ?').get(`real_account_verified_at:${id}`) as any;
      entry.verified_at = at?.value ? String(at.value) : null;
    }
  }
  if (tableExists('account_completeness')) {
    for (const row of db.prepare('SELECT account_id FROM account_completeness').all() as any[]) ensure(String(row.account_id));
  }
  if (tableExists('account_event')) {
    for (const row of db.prepare('SELECT DISTINCT account_id FROM account_event').all() as any[]) ensure(String(row.account_id));
  }
  return [...accounts.values()].sort((a, b) => a.account_id.localeCompare(b.account_id));
}

export class AccountResolutionError extends Error {
  code: 'account_not_configured' | 'account_selection_required' | 'no_default_account';
  configured: string[];
  constructor(code: AccountResolutionError['code'], message: string, configured: string[] = []) {
    super(`${code}: ${message}`);
    this.code = code;
    this.configured = configured;
  }
}

/**
 * 把调用方的 account_id（可能缺省）解析为实际账户。
 * 返回值带 `source`，便于调用方在输出里说明"这是默认解析"还是"调用方显式指定"。
 */
export function resolveAccountId(
  db: DatabaseSync, requested?: unknown,
): { account_id: string; source: 'explicit' | 'default' } {
  const configured = listConfiguredAccounts(db);
  const ids = configured.map(account => account.account_id);
  const tablePresent = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  const raw = requested === undefined || requested === null ? '' : String(requested).trim();

  if (raw !== '') {
    // 演示快照是 PRD §3 的样例账户（snapshot_id = demo-2026-10-18），按名字查询必须
    // 允许；它永远不是真实账户，门控会如实返回 PENDING。
    // 演示快照是 PRD §3 的样例账户（snapshot_id = demo-2026-10-18），按名字查询必须
    // 允许；它永远不是真实账户，门控会如实返回 PENDING。演示账户的常见别名也接受，
    // 因为旧版工具契约里示例就是 account_id="demo"。
    const isDemoAccount = (raw === DEMO_SNAPSHOT_ID || raw === 'demo' || raw === 'default')
      && !ids.includes(raw)
      && tablePresent('account_snapshot')
      && !!db.prepare('SELECT 1 FROM account_snapshot WHERE snapshot_id = ?').get(DEMO_SNAPSHOT_ID);
    if (!isDemoAccount && !ids.includes(raw)) {
      throw new AccountResolutionError(
        'account_not_configured',
        `账户 ${raw} 不在本部署配置的账户中（已配置：${ids.join('、') || '无'}）。`
        + '私有端点只提供本部署账本内的账户，不会用其他账户的快照代替。',
        ids,
      );
    }
    return { account_id: isDemoAccount ? DEMO_SNAPSHOT_ID : raw, source: 'explicit' };
  }

  const verified = configured.filter(account => account.verified);
  if (verified.length === 1) return { account_id: verified[0].account_id, source: 'default' };
  if (verified.length > 1) {
    throw new AccountResolutionError(
      'account_selection_required',
      `本部署有多个已确认真实账户（${verified.map(a => a.account_id).join('、')}），请显式提供 account_id。`
      + '不会猜测调用方指的是哪一个。',
      ids,
    );
  }
  if (configured.length === 1) return { account_id: configured[0].account_id, source: 'default' };
  if (configured.length > 1) {
    throw new AccountResolutionError(
      'account_selection_required',
      `本部署有多个账户（${ids.join('、')}），但没有唯一的已确认真实账户，请显式提供 account_id。`,
      ids,
    );
  }
  throw new AccountResolutionError(
    'no_default_account',
    '本部署没有配置任何真实账户（没有账本基线或真实账户确认）。请先用 finance-ashare 导入账户并确认；'
    + '不会回落到演示账户或名为 default 的账户。',
    [],
  );
}

/** Bind the snapshot to the requested account before reading its positions. */
export function resolveAccountSnapshot(
  db: DatabaseSync, accountId: string, explicitSnapshotId?: unknown,
): { snapshot: AccountSnapshot; snapshot_id: string; source: 'ledger_baseline' | 'single_snapshot' | 'explicit' | 'demo' } {
  accountId = resolveAccountId(db, accountId).account_id;
  const explicit = String(explicitSnapshotId ?? '').trim();
  const demo = accountId === DEMO_SNAPSHOT_ID;
  const baseline = demo ? null : baselineSnapshotId(db, accountId);
  let owned = demo ? DEMO_SNAPSHOT_ID : baseline;
  if (!owned) {
    const configured = listConfiguredAccounts(db);
    // Legacy compatibility: the single non-demo snapshot is unambiguous only
    // when this is also the only configured account in the entire database.
    if (configured.length === 1 && configured[0].account_id === accountId) {
      const candidates = db.prepare('SELECT snapshot_id FROM account_snapshot WHERE snapshot_id != ? LIMIT 2')
        .all(DEMO_SNAPSHOT_ID) as { snapshot_id: string }[];
      if (candidates.length === 1) owned = candidates[0].snapshot_id;
    }
  }

  if (explicit && explicit !== owned) {
    throw new AccountResolutionError('account_not_configured', 'Explicit snapshot is not associated with the requested account');
  }
  if (!owned) {
    throw new AccountResolutionError(
      'account_selection_required',
      `无法核验账户 ${accountId} 的快照归属；请先为该账户建立账本基线（portfolio-ledger-init）。`,
    );
  }
  const snapshot = readSnapshot(db, owned);
  if (!snapshot) throw new Error(`账户所属快照 ${owned} 不存在`);
  return {
    snapshot,
    snapshot_id: owned,
    source: demo ? 'demo' : explicit ? 'explicit' : baseline ? 'ledger_baseline' : 'single_snapshot',
  };
}

/** Derive quantities and cash from events; prices only value the derived quantities. No writes. */
export function resolveAccountState(
  db: DatabaseSync, accountId: string, asOf: string, snapshotId?: unknown,
  options: { calendar?: SettlementCalendar } = {},
) {
  const resolved = resolveAccountSnapshot(db, accountId, snapshotId);
  const baseline = readBaseline(db, accountId);
  if (!baseline) return { ...resolved, reconstruction: null };
  if (!/^\d{8}$/.test(asOf) || asOf < baseline.as_of) throw new Error('Account reconstruction date precedes baseline');
  const replay = replayAccount(db, accountId, { asOf, calendar: options.calendar });
  const prices = new Map(resolved.snapshot.positions.map(p => [p.ts_code, p]));
  const positions = replay.positions.filter(p => p.quantity !== 0).map(p => {
    const old = prices.get(p.ts_code);
    const cost = Math.round(p.cost_milli_avg);
    const price = old?.ref_price_milli ?? cost;
    return { ts_code: p.ts_code, name: old?.name ?? p.ts_code, quantity: p.quantity,
      ref_price_milli: price, ref_cost_milli: cost, market_value_cents: valueCents(p.quantity, price) };
  });
  const securities = positions.reduce((sum, p) => sum + p.market_value_cents, 0);
  const snapshot: AccountSnapshot = {
    ...resolved.snapshot,
    positions,
    source: 'ledger_reconstruction',
    warnings: [...new Set([...resolved.snapshot.warnings, 'event_derived_quantities_and_cash',
      ...(positions.some(p => !prices.has(p.ts_code)) ? ['new_position_price_cost_fallback'] : [])])],
    totals: { ...resolved.snapshot.totals, cash_cents: replay.cash.balance_cents, wealth_cents: replay.cash.wealth_cents, securities_mv_cents: securities,
      total_assets_cents: securities + replay.cash.balance_cents + replay.cash.wealth_cents,
      unrealized_pnl_cents: securities - replay.totals.securities_cost_cents },
  };
  return { ...resolved, snapshot, reconstruction: replay.reconstruction, cash: replay.cash };
}

/** 账户所属的基线快照；没有基线时返回 null。 */
export function baselineSnapshotId(db: DatabaseSync, accountId: string): string | null {
  const tableExists = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'account_baseline'").get();
  if (!tableExists) return null;
  const row = db.prepare('SELECT snapshot_id FROM account_baseline WHERE account_id = ?').get(accountId) as any;
  return row?.snapshot_id ? String(row.snapshot_id) : null;
}

/**
 * 私有端点可读的账户库句柄。与各工具里既有实现一致：未授权或库不存在时报错，
 * 只读打开，绝不创建或写入。
 */
export function openReadOnlyPortfolioDb(): DatabaseSync {
  if (!portfolioEnabled()) {
    throw new Error('账户工具默认关闭。请设置 ASHARE_PRIVATE_PORTFOLIO_TOKEN 后再启动服务；公网 /mcp 端点永远不暴露账户数据。');
  }
  const path = portfolioDbPath();
  if (!existsSync(path)) throw new Error(`账户数据库不存在（${path}），请先运行 finance-ashare portfolio-import`);
  return openPortfolioDb(path, { writable: false });
}
