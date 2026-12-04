import type { DatabaseSync } from 'node:sqlite';
import { evaluateMarketRegime } from '../ashare/marketRegime.js';
import { resolveResearchDate } from '../ashare/researchDate.js';
import { readSnapshot, valueCents } from './account.js';
import { inPortfolioTransaction } from './db.js';
import { readAccountCompleteness, readBaseline, replayAccount, settlementCalendarFromDb, validateLedger } from './ledger.js';
import { resolveInstrument } from './instrument.js';
import { loadServerQuote } from './quotes.js';
import { investableNavCents } from './riskValuation.js';
import { evaluateStrategyRouter, persistRiskAnchor, readRiskAnchor } from './strategyRouter.js';
import { loadApprovedV3Policy, resolveV3RiskBasisPolicy, V3_POLICY_V3_4_1_HASH } from './v3Policy.js';

function riskRestartKey(accountId: string): string {
  return `v341_prospective_risk_restart:${accountId}`;
}

export function readRiskRestartDate(db: DatabaseSync, accountId: string): string | null {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_meta'").get()) return null;
  const row = db.prepare('SELECT value FROM account_meta WHERE key = ?').get(riskRestartKey(accountId)) as { value: string } | undefined;
  return row ? JSON.parse(row.value).receipt.trade_date : null;
}

/** A one-time, account-local restart; never a historical peak reconstruction. */
export function restartProspectiveRisk(options: {
  db: DatabaseSync;
  market: DatabaseSync;
  accountId: string;
  tradeDate: string;
  expectedPrincipalCents: number;
  apply: boolean;
  now?: Date;
}) {
  const { db, market, accountId, tradeDate, expectedPrincipalCents, apply, now = new Date() } = options;
  if (!Number.isSafeInteger(expectedPrincipalCents) || expectedPrincipalCents <= 0) throw new Error('须明确核对初始本金（正整数分）');
  const archiveKey = riskRestartKey(accountId);
  const run = () => {
    const session = resolveResearchDate(market, tradeDate, now);
    if (session.status !== 'READY' || session.phase === 'CALENDAR_UNAVAILABLE' || tradeDate !== session.latest_closed_trade_date) {
      throw new Error('只能从交易日历确认的最近已收盘交易日建立前瞻基线');
    }
    const policy = loadApprovedV3Policy({ accountId, asOf: tradeDate });
    if (policy.version !== 'v3.4.1' || policy.content_hash !== V3_POLICY_V3_4_1_HASH || resolveV3RiskBasisPolicy(policy) !== 'PROVENANCE_V1') {
      throw new Error('签发 V3.4.1 策略版本不匹配');
    }
    const old = readRiskAnchor(db, accountId);
    const prior = db.prepare('SELECT value FROM account_meta WHERE key = ?').get(archiveKey) as { value: string } | undefined;
    if (prior) {
      const receipt = JSON.parse(prior.value).receipt;
      if (receipt.trade_date !== tradeDate || old?.hwm_basis_version == null || receipt.initial_principal_cents !== expectedPrincipalCents) {
        throw new Error('账户已有前瞻基线归档；拒绝再次重置');
      }
      return { ...receipt, status: 'ALREADY_APPLIED' as const };
    }
    if (!old || old.hwm_basis_version != null || old.circuit_breaker_status !== 'NORMAL'
      || old.locked_until_trade_date != null || old.ramp_until_trade_date != null) {
      throw new Error('旧锚不是可归档的正常状态；不覆盖已有风险保护或已版本化的锚');
    }
    if (tradeDate <= old.updated_at || tradeDate <= old.hwm_date || (old.work_hwm_date && tradeDate <= old.work_hwm_date)) {
      throw new Error('新基线必须晚于旧锚及其峰日');
    }
    const principalMeta = db.prepare('SELECT value FROM account_meta WHERE key = ?').get(`initial_principal_cents:${accountId}`) as { value: string } | undefined;
    if (old.initial_principal_cents !== expectedPrincipalCents || (principalMeta && Number(principalMeta.value) !== expectedPrincipalCents)) {
      throw new Error('现有本金记录不一致；拒绝改动');
    }
    const declaration = readAccountCompleteness(db, accountId);
    if (!declaration || declaration.unreported_trade_risk || !declaration.reported_events_through
      || declaration.reported_events_through < tradeDate) throw new Error('尚未有用户声明覆盖该收盘日的账户事件；不推定无新增操作');
    const closeTime = Date.parse(`${tradeDate.slice(0, 4)}-${tradeDate.slice(4, 6)}-${tradeDate.slice(6)}T15:00:00+08:00`);
    const declaredAt = Date.parse(declaration.updated_at);
    if (!Number.isFinite(declaredAt) || declaredAt < closeTime || declaredAt > now.getTime()) throw new Error('该日声明未在收盘后如实录入');
    if (!market.prepare('SELECT 1 FROM report WHERE trade_date = ? LIMIT 1').get(tradeDate)) throw new Error('当日正式盘后市场报告尚未生成');
    const baseline = readBaseline(db, accountId);
    const snapshot = baseline?.snapshot_id ? readSnapshot(db, baseline.snapshot_id) : null;
    if (!baseline || baseline.as_of > tradeDate || (baseline.snapshot_id && !snapshot)) throw new Error('账本基线不可用');
    const replay = replayAccount(db, accountId, { asOf: tradeDate, calendar: settlementCalendarFromDb(market) });
    if (replay.real_account_status !== 'REAL_ACCOUNT_VERIFIED' || !validateLedger(db, accountId).ok) throw new Error('真实账户账本未确认或未通过校验');
    const closes = replay.positions.map(p => {
      const instrument = resolveInstrument(market, p.ts_code);
      const q = loadServerQuote(market, p.ts_code, tradeDate, instrument.kind);
      if (q.quality !== 'READY' || q.trade_date !== tradeDate || q.price === null) throw new Error(`持仓 ${p.ts_code} 缺少可核验的当日收盘价`);
      return { ts_code: p.ts_code, quantity: p.quantity, price_milli: Math.round(q.price * 1000) };
    });
    const wealth = snapshot?.totals.wealth_cents ?? 0;
    const total = replay.cash.balance_cents + wealth + closes.reduce((sum, p) => sum + valueCents(p.quantity, p.price_milli), 0);
    const nav = investableNavCents({ totalAssetsCents: total, wealthCents: wealth, treatWealthAsCashEquivalent: policy.treat_wealth_as_cash_equivalent });
    if (!Number.isSafeInteger(nav) || nav <= 0) throw new Error('收盘可投资净值必须为正整数分');
    const receipt = { account_id: accountId, trade_date: tradeDate, initial_principal_cents: expectedPrincipalCents,
      prospective_nav_cents: nav, holdings_priced: replay.positions.length, policy_hash: policy.content_hash, archive_key: archiveKey };
    if (!apply) return { ...receipt, status: 'PREVIEW' as const };

    const oldRow = db.prepare('SELECT * FROM account_risk_anchor WHERE account_id = ?').get(accountId);
    db.prepare('INSERT INTO account_meta (key, value) VALUES (?, ?)').run(archiveKey, JSON.stringify({
      reason: 'owner_approved_prospective_restart_legacy_risk_evidence_unverified', restart_at: now.toISOString(), receipt, prior_anchor: oldRow,
      close_evidence: { baseline_snapshot_id: baseline.snapshot_id, events_applied: replay.events_applied,
        last_event_date: replay.last_event_date, cash_cents: replay.cash.balance_cents, wealth_cents: wealth, holdings: closes },
    }));
    db.prepare('DELETE FROM account_risk_anchor WHERE account_id = ?').run(accountId);
    const input = { portfolioDb: db, marketDb: market, accountId, asOf: tradeDate, currentNavCents: nav,
      displayNavCents: total, fallbackBaselineNavCents: expectedPrincipalCents, policy, marketRegime: evaluateMarketRegime(market, tradeDate) };
    const seed = evaluateStrategyRouter(input);
    if (!persistRiskAnchor(db, seed)) throw new Error('风险基线未写入；归档和替换已撤销');
    const persisted = readRiskAnchor(db, accountId);
    const verified = evaluateStrategyRouter(input);
    if (persisted?.hwm_date !== tradeDate || persisted.work_hwm_date !== tradeDate || persisted.hwm_nav_cents !== nav
      || persisted.work_hwm_nav_cents !== nav || persisted.initial_principal_cents !== expectedPrincipalCents
      || persisted.circuit_breaker_status !== 'NORMAL' || persisted.locked_until_trade_date !== null
      || verified.risk_anchor_unverified || verified.anchor_snapshot.work_hwm_drawdown_bps !== 0) {
      throw new Error('写后风险基线校验失败；归档和替换已撤销');
    }
    return { ...receipt, status: 'APPLIED' as const };
  };
  return apply ? inPortfolioTransaction(db, run) : run();
}
