import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { ashareDbPath } from '../ashare/db.js';
import type { CliHelpers } from '../ashare/commands.js';
import { assertPortfolioSeparateFromMarket, inPortfolioTransaction, portfolioDbPath, openPortfolioDb } from './db.js';
import { openMarketCache } from './quotes.js';
import { buildInvestmentResearchBundle } from './researchBundle.js';
import { recordResearchJournal, readResearchJournal, canonicalJson, JOURNAL_VERSION, resolveHotspotBinding } from './researchJournal.js';

export function currentSnapshotReadiness(bundle: any): { marketReady: boolean; hotspotReady: boolean } {
  const date = bundle.as_of_trade_date;
  const hotspot = bundle.hotspot_research;
  const marketReady = ['READY', 'DEGRADED'].includes(bundle.data_quality?.market?.status)
    && bundle.data_quality?.market?.as_of_trade_date === date
    && bundle.data_lineage?.market_report_freshness === 'same_day'
    && bundle.market?.reason !== 'target_market_data_unavailable';
  const hotspotReady = hotspot?.status === 'OK' && hotspot.as_of_trade_date === date
    && hotspot.snapshot?.as_of === date && hotspot.snapshot?.market_data_as_of === date
    && ['READY', 'DEGRADED'].includes(hotspot.data_state?.readiness);
  return { marketReady, hotspotReady };
}

/** Explicit scheduled write path. Stores only authentic VPS output in the private account volume. */
export function runBundleRecordCommand(h: CliHelpers): void {
  const path = h.arg('db') ?? portfolioDbPath();
  if (!existsSync(path)) throw new Error('private portfolio database unavailable; refusing to create empty account');
  const marketPath = h.arg('market-db') ?? ashareDbPath();
  assertPortfolioSeparateFromMarket(path, marketPath);
  const portfolio = openPortfolioDb(path, { writable: true });
  const market = openMarketCache(marketPath);
  try {
    const saved = inPortfolioTransaction(portfolio, () => {
      const pending: { applyRiskState?: () => void } = {};
      const bundle = buildInvestmentResearchBundle({ portfolioDb: portfolio, marketDb: market,
        accountId: h.arg('account'), asOfTradeDate: h.arg('date'),
        deferRiskState: apply => { pending.applyRiskState = apply; } });
      if (!bundle.as_of_trade_date || bundle.session.status !== 'READY') {
        h.print({ status: 'NOT_READY', recorded: false, session: bundle.session });
        process.exitCode = 1;
        return null;
      }
      // Check the exact bundle before persisting any risk state, journal row, or file.
      if (h.flag('require-current-snapshots')) {
        const date = bundle.as_of_trade_date;
        const { marketReady, hotspotReady } = currentSnapshotReadiness(bundle);
        if (!marketReady || !hotspotReady) {
          h.print({ status: 'NOT_READY', recorded: false, as_of_trade_date: date,
            reason: 'target_snapshots_not_ready', market_ready: marketReady, hotspot_ready: hotspotReady });
          process.exitCode = 1;
          return null;
        }
      }
      // The bundle ID binds semantic facts and versions, excluding acquisition clocks and prior history.
      const id = `VPS-${bundle.report_id}`;
      // goal-1032: pin the record to the exact hotspot snapshot version it read.
      // Only a snapshot that is actually in the table gets bound; when there is
      // none we write no binding at all and readers report "unbound" — we never
      // guess a version from whatever happens to be current.
      const hotspot = resolveHotspotBinding(market, bundle.as_of_trade_date);
      const existing = readResearchJournal(portfolio, id);
      const record = existing ? { created: false, record: existing } : recordResearchJournal(portfolio, {
        record_id: id, account_id: bundle.account_id, source: 'vps', as_of_trade_date: bundle.as_of_trade_date,
        bundle_id: bundle.report_id, generated_at: bundle.generated_at,
        versions: { journal: JOURNAL_VERSION, bundle: bundle.schema, rules_hash: createHash('sha256').update(canonicalJson(bundle.rules)).digest('hex') },
        judgement: { status: bundle.status, market: bundle.market, decision: bundle.portfolio?.status ?? 'DATA_INSUFFICIENT' },
        candidates: bundle.etf_candidates?.candidates ?? [], evidence: bundle.technical_signals?.current ?? [],
        // Observing existing holdings does not manufacture new trades or a funded strategy.
        observations: (bundle.portfolio?.holdings ?? []).filter((holding: any) => holding.bar_quality === 'READY')
          .map((holding: any) => ({ ts_code: holding.ts_code, quantity: holding.quantity, direction: 'observe' as const, benchmark_code: '510300.SH' })),
        payload: bundle,
      }, hotspot);
      if (record.created) pending.applyRiskState?.();
      return { bundle, id, record };
    });
    if (!saved) return;
    const { bundle, id, record } = saved;
    const folder = h.arg('output-dir') ?? join(dirname(path), 'research-bundles');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    chmodSync(folder, 0o700);
    const target = join(folder, `${id}.json`);
    if (!existsSync(target)) writeFileSync(target, JSON.stringify(record.record, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    h.print({ status: bundle.status, recorded: record.created, record_id: id, bundle_id: bundle.report_id,
      as_of_trade_date: bundle.as_of_trade_date, source: 'vps', private_output: target,
      account_status: bundle.account_status, evidence_status: bundle.evidence_status });
    // Data gaps are recorded honestly, but the scheduler must still expose failure to operators.
    if (bundle.status === 'DATA_INSUFFICIENT') process.exitCode = 1;
  } finally { market?.close(); portfolio.close(); }
}
