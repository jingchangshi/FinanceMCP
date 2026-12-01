import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join as joinPath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

// goal-1109 A08 / A09 / A12 / A19, on the same fixture style as
// research-snapshot-identity.test.mjs (deterministic synthetic market + portfolio DB).

const dir = mkdtempSync(join(tmpdir(), 'ashare-1109-bundle-'));
process.env.ASHARE_DATA_DIR = dir;
process.env.ASHARE_DB_PATH = join(dir, 'market-default.sqlite');
const { openAshareDb, upsertRows } = await import('../build/ashare/db.js');
const { seedMarket, weekdays } = await import('./ashare-fixture.mjs');
const { openPortfolioDb } = await import('../build/portfolio/db.js');
const { DEMO_SNAPSHOT, importSnapshot, markSnapshotCurrent } = await import('../build/portfolio/account.js');
const { initBaseline, confirmRealAccount } = await import('../build/portfolio/ledger.js');
const { buildInvestmentResearchBundle, persistedSnapshotStatus } = await import('../build/portfolio/researchBundle.js');
const { runBundleRecordCommand } = await import('../build/portfolio/bundleRecordCli.js');
const { readResearchJournal, recordResearchJournal } = await import('../build/portfolio/researchJournal.js');

const ACCOUNT = 'synthetic-1109-bundle';
const AS_OF = '20261020';
let seq = 0;

function fixture({ confirmed = true, asOf = AS_OF } = {}) {
  seq += 1;
  const marketPath = join(dir, `market-${seq}.sqlite`);
  const market = openAshareDb(marketPath);
  const dates = weekdays('20260701', 100).filter(d => d <= asOf);
  seedMarket(market, dates);
  for (const [d, o] of [['20261020', 1], ['20261021', 1], ['20261024', 0], ['20261025', 0]]) market.prepare('INSERT OR REPLACE INTO trade_cal(cal_date,is_open) VALUES(?,?)').run(d, o);
  for (const position of DEMO_SNAPSHOT.positions) {
    upsertRows(market, 'fund_basic', ['ts_code', 'name', 'market', 'status', 'fund_type', 'invest_type'],
      [{ ts_code: position.ts_code, name: 'Synthetic ETF', market: 'E', status: 'L', fund_type: '股票型', invest_type: '被动指数型' }]);
    for (const date of dates) {
      const code = position.ts_code;
      upsertRows(market, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'],
        [{ ts_code: code, trade_date: date, open: 1, high: 1, low: 1, close: 1, pre_close: 1, pct_chg: 0, vol: 1000, amount: 10000 }]);
      upsertRows(market, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'], [{ ts_code: code, trade_date: date, adj_factor: 1 }]);
      upsertRows(market, 'fund_share', ['ts_code', 'trade_date', 'fd_share'], [{ ts_code: code, trade_date: date, fd_share: 100000 }]);
    }
  }
  const portfolioPath = join(dir, `portfolio-${seq}.sqlite`);
  const p = openPortfolioDb(portfolioPath, { marketPath: join(dir, `unrelated-${seq}.sqlite`) });
  const id = `synthetic-baseline-${seq}`;
  importSnapshot(p, { ...DEMO_SNAPSHOT, snapshot_id: id, as_of: '2026-10-16', source: 'synthetic-test' });
  initBaseline(p, ACCOUNT, { asOf: '20261016', snapshotId: id });
  markSnapshotCurrent(p, id, { confirmedBy: 'fixture' });
  if (confirmed) confirmRealAccount(p, ACCOUNT, { confirm: true });
  const reportPath = join(dir, `report-${seq}.json`);
  const writeReport = watchlistCount => writeFileSync(reportPath, JSON.stringify({ report_id: `synthetic-market-report-${seq}`, as_of_trade_date: asOf, status: 'READY', versions: { score: 'frozen-test' },
    market: { regime: 'range', regime_label: 'synthetic', breadth: {}, indices: [], judgement: [] }, sectors: { top: [], bottom: [], all: [] },
    watchlist: { count: watchlistCount, members: [], added: [], removed: [], track_record: { mean_excess_pct: -1.68, hit_rate: 0.217 } }, signals: { market_summary: [] } }));
  writeReport(40);
  market.prepare('INSERT INTO report(report_id,trade_date,status,generated_at,path,run_mode) VALUES(?,?,?,?,?,?)').run(`synthetic-market-report-${seq}`, asOf, 'READY', '2026-10-20T13:10:00Z', reportPath, 'live');
  return { market, p, marketPath, portfolioPath, writeReport };
}

function build(f, extra = {}) {
  return buildInvestmentResearchBundle({ portfolioDb: f.p, marketDb: f.market, now: new Date('2026-10-21T01:00:00Z'), asOfTradeDate: AS_OF, ...extra });
}

function withLegacyV320Policy(fn) {
  const savedPath = process.env.ASHARE_V3_POLICY_RELEASE_PATH;
  const savedAllowed = process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
  const legacyPath = joinPath(dir, 'legacy-v320.json');
  writeFileSync(legacyPath, readFileSync(joinPath(fileURLToPath(new URL('..', import.meta.url)), 'submodules/TactiCore/research/ashare/releases/v3_offensive_policy_release_v3.2.0.json')));
  process.env.ASHARE_V3_POLICY_RELEASE_PATH = legacyPath;
  process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES = '05346a961e01f746055143e0bb5790caa9d6460aa579bb26c085cca20d77b55f';
  try {
    return fn();
  } finally {
    if (savedPath === undefined) delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;
    else process.env.ASHARE_V3_POLICY_RELEASE_PATH = savedPath;
    if (savedAllowed === undefined) delete process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
    else process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES = savedAllowed;
  }
}

function persist(f) {
  const out = [];
  const args = { db: f.portfolioPath, 'market-db': f.marketPath, date: AS_OF, 'output-dir': mkdtempSync(join(dir, 'vps-out-')) };
  runBundleRecordCommand({ arg: key => args[key], flag: () => false, ymd: () => undefined, print: value => out.push(value) });
  assert.equal(out.length, 1);
  return out[0];
}

const isV2State = v => ['FOCUS', 'WATCH', 'EXTENDED', 'DETERIORATING', 'BLOCKED', 'INVALIDATED'].includes(v);
function fullError() { const e = new Error('database or disk is full'); e.code = 'SQLITE_FULL'; e.errcode = 28; e.errno = 28; return e; }
const badDb = { prepare() { throw fullError(); } };

test('A08: identity consistent across modules (as-of, snapshot identity, hash)', () => {
  const f = fixture({ confirmed: true });
  try {
    const saved = persist(f);
    const bundle = build(f, { accountId: ACCOUNT });
    // live bundle identity == persisted identity
    assert.equal(bundle.report_id, saved.bundle_id);
    assert.equal(bundle.as_of_trade_date, AS_OF);
    assert.equal(saved.as_of_trade_date, AS_OF);
    const snapId = bundle.data_lineage?.ledger_cutoff?.snapshot_id;
    assert.ok(snapId, 'bundle pins account snapshot id via data_lineage');
    const record = readResearchJournal(f.p, saved.record_id);
    assert.equal(record.bundle_id, saved.bundle_id);
    assert.equal(record.as_of_trade_date, AS_OF);
    // persisted payload is the bundle: its pinned snapshot id matches the live bundle's
    assert.equal(record.payload.data_lineage.ledger_cutoff.snapshot_id, snapId);
    assert.equal(record.payload.report_id, bundle.report_id);
    // persisted_snapshot status is PERSISTED with a real hash
    assert.equal(bundle.persisted_snapshot.status, 'PERSISTED');
    assert.match(bundle.persisted_snapshot.content_hash, /^[0-9a-f]{64}$/);
    // research_tracking is outside identity: two builds with different journal history
    // (here: same state) share report_id; the field exists in the return but not in facts.
    const again = build(f);
    assert.equal(again.report_id, bundle.report_id);
    assert.ok('research_tracking' in bundle);
    // WP6：前瞻样本状态必须显式披露，且四类账本分开列名，不混业绩。
    const forward = bundle.research_tracking?.forward_status;
    assert.ok(forward, 'research_tracking must disclose forward sample state');
    assert.ok(['MATURED_SAMPLE', 'OBSERVING_NOT_MATURED', 'PROSPECTIVE_UNAVAILABLE', 'NO_PROSPECTIVE_RECORD'].includes(forward.sample_state));
    assert.deepEqual(forward.separate_ledgers, ['actual_account', 'shadow', 'fixed_benchmark', 'research_thesis']);
    assert.ok(forward.note.length > 0);
    // 状态必须与计数自洽，而不是可以填任意枚举值。
    assert.equal(forward.evaluated + forward.pending + forward.unavailable + forward.excluded_evaluations, bundle.research_tracking.evaluations.length);
    if (forward.sample_state === 'MATURED_SAMPLE') assert.ok(forward.evaluated > 0);
    if (forward.sample_state === 'OBSERVING_NOT_MATURED') assert.ok(forward.pending > 0 && forward.evaluated === 0);
    if (forward.sample_state === 'PROSPECTIVE_UNAVAILABLE') assert.ok(forward.unavailable > 0 && forward.pending === 0 && forward.evaluated === 0);
    if (forward.sample_state === 'NO_PROSPECTIVE_RECORD') assert.equal(forward.evaluated + forward.pending + forward.unavailable, 0);
    assert.ok('research_stance' in bundle);
    assert.ok('execution_eligibility' in bundle);
    // persistedSnapshotStatus READ_ERROR on DB fault (P0-3 tie-in)
    const bad = persistedSnapshotStatus(badDb, ACCOUNT, AS_OF, bundle.report_id);
    assert.equal(bad.status, 'READ_ERROR');
    assert.equal(bad.error_code, 'SQLITE_FULL');
  } finally { f.market.close(); f.p.close(); }
});

test('前瞻状态只统计冻结后及时记录，历史与补录评价仍保留', () => {
  const f = fixture({ asOf: '20261102' });
  const asOf = '20261102';
  const render = () => build(f, { asOfTradeDate: asOf, now: new Date('2026-11-03T01:00:00Z') }).research_tracking;
  const record = (id, date, recordedAt) => {
    const ActualDate = globalThis.Date;
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [recordedAt])); }
      static now() { return ActualDate.parse(recordedAt); }
    };
    try {
      recordResearchJournal(f.p, {
        record_id: id, account_id: ACCOUNT, source: 'vps', as_of_trade_date: date, bundle_id: `bundle-${id}`,
        generated_at: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T21:00:00+08:00`,
        versions: { rules: 'v1' }, judgement: {}, candidates: [], evidence: [],
        observations: [{ ts_code: DEMO_SNAPSHOT.positions[0].ts_code, quantity: 10000, direction: 'observe', benchmark_code: DEMO_SNAPSHOT.positions[0].ts_code }],
      });
    } finally { globalThis.Date = ActualDate; }
  };
  try {
    record('historical', '20261019', '2026-10-19T21:10:00+08:00');
    record('backfilled', '20261022', '2026-10-30T21:10:00+08:00');
    let tracking = render();
    assert.ok(tracking.evaluations.some(e => e.record_id === 'historical' && e.status === 'EVALUATED'), JSON.stringify(tracking.evaluations));
    assert.equal(tracking.forward_status.sample_state, 'NO_PROSPECTIVE_RECORD');
    assert.equal(tracking.forward_status.excluded_evaluations, tracking.evaluations.length);
    record('pending', '20261030', '2026-10-30T21:10:00+08:00');
    tracking = render();
    assert.equal(tracking.forward_status.sample_state, 'OBSERVING_NOT_MATURED');
    assert.ok(tracking.forward_status.pending > 0);
    record('forward', '20261022', '2026-10-22T21:10:00+08:00');
    tracking = render();
    assert.equal(tracking.forward_status.sample_state, 'MATURED_SAMPLE');
    assert.ok(tracking.forward_status.evaluated > 0);
    assert.ok(tracking.forward_status.excluded_evaluations > 0);
    assert.equal(tracking.records.length, 4);
  } finally { f.market.close(); f.p.close(); }
});

test('真实前瞻记录的评价全部不可用时不称作没有记录', () => {
  const f = fixture({ asOf: '20261102' });
  const ActualDate = globalThis.Date;
  try {
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : ['2026-10-24T21:10:00+08:00'])); }
      static now() { return ActualDate.parse('2026-10-24T21:10:00+08:00'); }
    };
    recordResearchJournal(f.p, {
      record_id: 'unavailable-forward', account_id: ACCOUNT, source: 'vps', as_of_trade_date: '20261024',
      bundle_id: 'bundle-unavailable', generated_at: '2026-10-24T21:00:00+08:00',
      versions: { rules: 'v1' }, judgement: {}, candidates: [], evidence: [], observations: [],
    });
    globalThis.Date = ActualDate;
    const tracking = build(f, { asOfTradeDate: '20261102', now: new Date('2026-11-03T01:00:00Z') }).research_tracking;
    assert.ok(tracking.evaluations.length > 0);
    assert.ok(tracking.evaluations.every(e => e.status === 'UNAVAILABLE' && e.reason === 'research_date_not_open_in_calendar'));
    assert.equal(tracking.forward_status.sample_state, 'PROSPECTIVE_UNAVAILABLE');
    assert.equal(tracking.forward_status.unavailable, tracking.evaluations.length);
    assert.equal(tracking.forward_status.excluded_evaluations, 0);
    assert.match(tracking.forward_status.note, /存在真实前瞻记录/);
  } finally { globalThis.Date = ActualDate; f.market.close(); f.p.close(); }
});

test('A09: unreconciled (unconfirmed) account: reference conclusions only, can_quote_quantity false', () => {
  const f = fixture({ confirmed: false });
  try {
    const bundle = build(f, { accountId: ACCOUNT });
    assert.equal(bundle.account_status, 'REAL_ACCOUNT_PENDING');
    assert.equal(bundle.execution_eligibility.can_quote_quantity, false);
    assert.ok(bundle.execution_eligibility.blocked_by.length > 0, 'unverified account must name blockers');
    // all decision options are non-executable (research comparison, never order quantities)
    const opts = bundle.portfolio?.decision_comparison?.options ?? bundle.portfolio?.options ?? [];
    for (const o of opts) assert.equal(o.executable, false, `option ${o.action} must not be executable`);
    // research conclusion is still produced and labelled as stand-alone judgement
    assert.ok(['HOLD_OBSERVE', 'INSUFFICIENT_EVIDENCE', 'RELATIVE_ADVANTAGE'].includes(bundle.research_stance));
    // derivation is reproducible from the bundle's own fields
    const recomputed = bundle.portfolio?.decision_tracks?.risk_track?.gates_satisfied === true
      && bundle.account_verification?.summary_status === 'VERIFIED';
    assert.equal(bundle.execution_eligibility.can_quote_quantity, recomputed);
  } finally { f.market.close(); f.p.close(); }
});

test('A12: V2-only — no V1 fields, no score stacking, no research_state on ETF holdings', () => withLegacyV320Policy(() => {
  const f = fixture({ confirmed: true });
  try {
    const bundle = build(f, { accountId: ACCOUNT });
    const json = JSON.stringify(bundle);
    for (const v1 of ['entry_score', 'v1_pool', '"priority"', 'top10']) {
      assert.ok(!json.includes(v1), `V1 field present: ${v1}`);
    }
    const etfCodes = new Set(DEMO_SNAPSHOT.positions.map(p => p.ts_code));
    const hs = bundle.hotspot_research ?? {};
    if (hs.research_state_counts != null) {
      const six = new Set(['FOCUS', 'WATCH', 'EXTENDED', 'DETERIORATING', 'BLOCKED', 'INVALIDATED']);
      for (const k of Object.keys(hs.research_state_counts)) assert.ok(six.has(k), `unknown state ${k}`);
    }
    for (const row of [...(hs.daily_highlights ?? []), ...(hs.watch ?? []), ...(hs.deteriorating ?? [])]) {
      assert.ok(!etfCodes.has(row.ts_code), `ETF ${row.ts_code} carries stock research_state`);
      assert.ok(isV2State(row.research_state), `non-V2 state on ${row.ts_code}`);
    }
    // ETF candidates carry no research_state either
    for (const c of bundle.etf_candidates?.candidates ?? []) assert.ok(!('research_state' in c), 'ETF candidate must not carry research_state');
  } finally { f.market.close(); f.p.close(); }
}));

test('A19: claims traceable to bundle facts; counter-evidence / gaps present', () => {
  const f = fixture({ confirmed: true });
  try {
    const bundle = build(f, { accountId: ACCOUNT });
    // markdown summary references the bundle's own identity fields (no free-floating numbers)
    assert.ok(bundle.markdown_summary.includes(bundle.report_id), 'summary must cite report_id');
    assert.ok(bundle.markdown_summary.includes(bundle.status) || (bundle.status === 'DEGRADED' && bundle.markdown_summary.includes('DEGRADED')), 'summary must cite status');
    // every gap is a structured, checkable claim (module + reason)
    assert.ok(Array.isArray(bundle.evidence_gaps));
    for (const g of bundle.evidence_gaps) {
      assert.ok(g.module && g.reason, `gap missing module/reason: ${JSON.stringify(g)}`);
    }
    // counter-evidence must be visible somewhere: gaps or deteriorating stocks or account narrative risk
    const hasCounter = bundle.evidence_gaps.length > 0
      || (bundle.hotspot_research?.deteriorating?.length ?? 0) > 0
      || /风险|回撤|UNCONFIRMED/.test(bundle.account_narrative ?? '');
    assert.ok(hasCounter, 'bundle must surface counter-evidence or gaps, not only positives');
    // stance derivation reproducible: INSUFFICIENT_EVIDENCE iff core not ready or gaps >= 2
    assert.ok(bundle.research_stance, 'stance present');
    if (bundle.research_stance === 'INSUFFICIENT_EVIDENCE') {
      assert.ok(bundle.status === 'DATA_INSUFFICIENT' || bundle.evidence_gaps.length >= 2, 'INSUFFICIENT_EVIDENCE needs a real evidence-gap cause');
    }
    assert.ok(['HOLD_OBSERVE', 'INSUFFICIENT_EVIDENCE', 'RELATIVE_ADVANTAGE'].includes(bundle.research_stance));
    // no fabricated win-rate / target language in markdown
    assert.doesNotMatch(bundle.markdown_summary, /胜率|目标收益|必然/);
  } finally { f.market.close(); f.p.close(); }
});

test('W3/W5 research_cases 与唯一 report_model：持仓全覆盖，限制不被合并', () => {
  const f = fixture({ confirmed: true });
  try {
    const bundle = build(f, { accountId: ACCOUNT });
    const cases = bundle.research_cases.cases;
    const holdingCases = cases.filter(item => item.role === 'HOLDING');
    assert.equal(holdingCases.length, DEMO_SNAPSHOT.positions.length, '每个当前持仓必须有一个 ResearchCase');
    for (const item of holdingCases) {
      assert.ok(item.case_id.includes(item.ts_code));
      assert.ok(['AVAILABLE', 'UNAVAILABLE'].includes(item.technical.status));
      // 反证或缺失证据至少有一项显式存在，且缺失证据不能被写成负面证据。
      assert.ok(item.counter_thesis.length > 0 || item.evidence_gaps.length > 0, '必须显式列出反证或证据缺口');
      for (const gap of item.evidence_gaps) assert.doesNotMatch(gap, /^(利空|负面|看空)/);
      assert.ok(item.invalidation_conditions.length > 0);
    }
    const model = bundle.report_model;
    assert.equal(model.schema, 'ashare-investor-report-model/1.0');
    assert.equal(model.sections.length, 6);
    assert.ok(model.conclusion.length > 0);
    assert.equal(model.account_version.last_user_reconciled_at, null);
    assert.match(model.account_version.reconciliation_note, /券商实际对账/);
    assert.ok(model.limitations.some(text => /不提供下单授权/.test(text)));
    // 展示层可直接渲染的逐持仓判断与首选/备选
    assert.equal(model.holdings_rows.length, DEMO_SNAPSHOT.positions.length);
    assert.ok(model.preferred, 'report_model 必须给出首选方案');
    assert.ok(['HOLD', 'REDUCE', 'ADD', 'ROTATE', 'NO_ACTION'].includes(model.preferred.action));
    assert.ok(model.backup, 'report_model 必须给出备选方案');
    // 首选/备选是研究倾向，执行永远不是下单授权。
    for (const plan of bundle.portfolio.decision_comparison.decision_plans) {
      assert.ok(['BLOCKED', 'NOT_AUTHORIZED'].includes(plan.execution_feasibility));
      assert.equal(plan.strategy_evidence, 'UNVERIFIED');
    }
  } finally { f.market.close(); f.p.close(); }
});
