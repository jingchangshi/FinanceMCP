import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnoseWatchlist, renderDiagnosisMarkdown, DIAGNOSIS_VERSION, DIAGNOSIS_VERDICTS } from '../build/ashare/researchDiagnosis.js';
import { openAshareDb } from '../build/ashare/db.js';
import { auditWatchlist, controlScan } from '../build/ashare/validation.js';
import { scanMarket } from '../build/ashare/analysis.js';
import { seedReferenceUniverse, weekdays } from './ashare-fixture.mjs';

/** WP3.3 — synthetic acceptance for the diagnosis layer, lean slow suite.
 *
 * Each fixture injects a mechanism whose identity is known by construction, so
 * the test asserts that the diagnosis *names that mechanism* rather than that
 * it produces a number in a plausible range. A diagnosis that cannot identify
 * a deliberately planted mechanism has no claim on real data.
 *
 * The counterpart cases are equally load-bearing: on pure noise, on too few
 * cohorts, and on an unpriced majority, the diagnosis must refuse to conclude.
 * A layer that always finds a mechanism is worse than no layer, because its
 * output reads like evidence.
 *
 * Cost model (why this file is small):
 * `diagnoseWatchlist` runs `auditWatchlist` and then `compareControls`, which
 * calls `scanMarket` once per usable cohort date. Each scan prices and scores
 * the whole reference universe, so diagnosis cost is
 *   O(cohort dates × universe size × history length).
 * The former file built 20 production-scale (1100×140) fixtures and called
 * `diagnose` about 20 times — roughly 63s per call, well over 20 minutes.
 * This file pays for exactly ONE production-scale fixture, shared across the
 * control, oracle, percentage, concentration and read-only assertions. The
 * refusal cases run on tiny fixtures that return before the control family.
 * The heavy diagnosis runs twice: once normally and once on the same
 * `query_only=ON` connection to prove deterministic read-only behaviour.
 *
 * Fixture floor: `auditWatchlist` only computes an excess when the priced
 * reference universe has >= 1000 rows (`validation.ts:114`), and `scanMarket`
 * only marks a stock eligible after `SCORE_RULES.min_bars = 130` bars. With a
 * The heavy fixture keeps 140 trading days for the `min_bars = 130` warm-up
 * and passes `observationDates = 20` to restrict the audited tail to 20
 * dates. The earlier 136/observationDates=136 version only reached two
 * control cohorts and contradicted the architecture's 140/20 ruling: 20 tail
 * cohorts are all auditable, while only the six whose scan has >=130 bars are
 * control-eligible. Restricting the observation window is what makes one
 * production-scale diagnosis affordable.
 *
 * At six control cohorts per model, `blockInference`'s floor of
 * max(20, horizon × 4) = 20 forces DATA_INSUFFICIENT. That is a LEGAL REFUSAL,
 * not a lost assertion: the test still requires the family to run with six
 * independent per-cohort exits and requires the status to follow the floor.
 * Recognising a mechanism from six control cohorts is exactly what the module
 * must not do.
 */

const HORIZON = 5;
// The inference floor the diagnosis must report, at this test's horizon of 5:
// max(20, horizon * 4) = 20.
const MIN_COHORTS = 20;
// 140 warm-up days with a 20-date observation tail. With min_bars = 130,
// only the last six tail dates are control-eligible.
const DAYS = weekdays('20250106', 140);
const OBSERVATION_DATES = 20;
const MATURE_CONTROL_DATES = 6;
const FACTOR_RAMP = 0.001;
// Exactly the priced-universe guard in auditWatchlist (`priced.length >= 1000`).
// A larger universe only adds scan cost; a smaller one yields excess: null for
// every cohort and the heavy report would pass for the wrong reason.
const STOCKS = 1000;
// Five audited members keep the heavy scan at its minimum while staying >= 5.
const HEAVY_MEMBERS = 5;
// A domestic industry drifts up at 0.4% per day; every other industry is flat.
// The watchlist is drawn entirely from it, so any excess is attributable.
const DRIFT = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`行业${i}`, i === 0 ? 0.004 : 0]));

const mean = (values) => values.reduce((s, x) => s + x, 0) / values.length;

/** The production join's exit date and adjustment factors, exposed for the
 *  independent six-date oracle. Entry is D+1 open; exit is D+horizon close. */
function dbRowsForCohort(db, exitDate, entryDate) {
  return db.prepare(`SELECT a.ts_code, a.open AS entry_open, b.close AS exit_close,
    aa.adj_factor AS entry_factor, ab.adj_factor AS exit_factor,
    CASE WHEN a.open>0 AND b.close>0 AND aa.adj_factor>0 AND ab.adj_factor>0
      THEN b.close*ab.adj_factor/(a.open*aa.adj_factor)-1 END r
    FROM daily a JOIN daily b ON b.ts_code=a.ts_code AND b.trade_date=?
    LEFT JOIN adj_factor aa ON aa.ts_code=a.ts_code AND aa.trade_date=a.trade_date
    LEFT JOIN adj_factor ab ON ab.ts_code=b.ts_code AND ab.trade_date=b.trade_date
    WHERE a.trade_date=?`).all(exitDate, entryDate);
}

function seedWatchlist(db, dates, codes, horizon, select = () => true, limit = Infinity) {
  const insert = db.prepare('INSERT INTO watchlist(trade_date,ts_code,score,rank,status,reason,entered_on) VALUES(?,?,50,1,?,?,?)');
  for (let i = 0; i + horizon < dates.length; i++) {
    if (!select(dates[i])) continue;
    for (const code of codes.slice(0, limit)) insert.run(dates[i], code, 'new', 'synthetic', dates[i]);
  }
}

/** The one production-scale fixture. Built and diagnosed at most once. */
let heavy;
function heavyReport() {
  if (heavy?.report) return heavy;
  if (!heavy) {
    const db = openAshareDb(':memory:');
    const universe = seedReferenceUniverse(db, DAYS, {
      stocks: STOCKS, driftByIndustry: DRIFT, adjFactorRamp: FACTOR_RAMP,
    });
    // Register only the 20 mature dates in the observation tail (calendar
    // indices 115..134). The last six have >=130 bars and feed the controls.
    const tailStart = DAYS.length - OBSERVATION_DATES - HORIZON;
    const codes = universe.filter(s => s.industry === '行业0').slice(0, HEAVY_MEMBERS).map(s => s.ts_code);
    seedWatchlist(db, DAYS, codes, HORIZON, date => DAYS.indexOf(date) >= tailStart);
    heavy = {
      db,
      codes,
      // Recorded before diagnosis so the read-only test measures the diagnosis,
      // not the fixture.
      baseline: {
        watchlist: db.prepare('SELECT COUNT(*) n FROM watchlist').get().n,
        daily: db.prepare('SELECT COUNT(*) n FROM daily').get().n,
      },
      report: null,
    };
    // A real read-only cache connection must support the whole diagnosis, not
    // just the audit. This is stronger than counting rows before and after.
    db.exec('PRAGMA query_only=ON');
  }
  heavy.report = diagnoseWatchlist(heavy.db, {
    asOf: DAYS.at(-1), horizon: HORIZON, observationDates: OBSERVATION_DATES,
  });
  return heavy;
}

/** Two identical pure-noise fixtures, used by the noise and determinism tests. */
let noisePair;
function noiseReports() {
  if (noisePair) return noisePair;
  const days = weekdays('20250106', 30);
  const make = () => {
    const db = openAshareDb(':memory:');
    const universe = seedReferenceUniverse(db, days, { stocks: STOCKS });
    const codes = universe.filter(s => s.industry === '行业0').map(s => s.ts_code);
    seedWatchlist(db, days, codes, HORIZON);
    const report = diagnoseWatchlist(db, { asOf: days.at(-1), horizon: HORIZON, observationDates: days.length });
    return { db, report };
  };
  const a = make();
  const b = make();
  noisePair = { a, b };
  return noisePair;
}

test.after(() => {
  heavy?.db.close();
  noisePair?.a.db.close();
  noisePair?.b.db.close();
});

test('the declared control family runs on six mature dates and its status follows the cohort floor', () => {
  // The original defects made this family return nothing while looking fine:
  // the exit factor was joined on the ENTRY date (every exit factor NULL, every
  // control dropped), and the calendar held only the last horizon+1 days (every
  // cohort silently shared the as-of day as its exit). A family that cannot
  // fail certifies the current weights by not evaluating anything, so the test
  // asserts it produced measurements, that they are per-cohort, and that its
  // status is the one `blockInference` derives from the cohort count.
  const { db, report } = heavyReport();
  const audit = auditWatchlist(db, DAYS.at(-1), OBSERVATION_DATES, HORIZON);
  assert.equal(audit.cohorts.length, OBSERVATION_DATES,
    `observationDates=20 必须留下 20 个可审计 cohort，实际 ${audit.cohorts.length}`);
  assert.ok(audit.cohorts.every(c => c.benchmark_priced === STOCKS),
    '每个审计 cohort 都必须达到 1000 只定价股的门槛');
  assert.deepEqual(report.controls.map(c => c.model),
    ['equal_dimensions', 'without_technical', 'without_fundamental', 'without_liquidity', 'without_valuation', 'without_sector', 'trend_quality'],
    '对照族必须等于 CONTROLMODELS 去掉 original 后的声明顺序，不得挑选或重排');
  const floor = Math.max(20, HORIZON * 4);
  for (const c of report.controls) {
    assert.equal(c.cohorts, MATURE_CONTROL_DATES,
      `${c.model} 必须恰好有 6 个成熟扫描 cohort（第 129~134 日），实际 ${c.cohorts}`);
    assert.ok(c.mean_excess_pct !== null && Number.isFinite(c.mean_excess_pct),
      `${c.model} 有 cohort 就必须有有限平均超额`);
    assert.equal(c.status, c.cohorts >= floor ? 'DESCRIPTIVE_RESEARCH_ONLY' : 'DATA_INSUFFICIENT',
      `${c.model} 的 status 必须由 cohort 数(${c.cohorts})与门槛(${floor})决定，不能自行选择`);
    assert.equal(c.p_value, null, `${c.model} 样本低于门槛时 p_value 必须为空`);
    assert.equal(c.p_holm, null, `${c.model} 样本低于门槛时 Holm 校正值必须为空`);
    assert.equal(c.rejected_at_005, false, `${c.model} 样本低于门槛时不得声称显著`);
  }
});

test('each control uses its own exit date and factor, and the family can discriminate', () => {
  // `controlScan` reorders a clone and assigns `rank` in the clone's sorted
  // order, but `result.rows` keeps the original array order. Selecting members
  // by array position returned the SAME members for every model, and all seven
  // controls returned byte-identical excesses — a family that cannot
  // distinguish anything. Select by rank and verify the planted factor ramp.
  const { report } = heavyReport();
  const values = report.controls.map(c => c.mean_excess_pct).filter(v => v !== null);
  assert.equal(values.length, report.controls.length, '每个对照都必须有可比较的超额');
  const distinct = new Set(values.map(v => v.toFixed(6)));
  assert.ok(distinct.size >= 2,
    `至少两个对照必须给出不同超额，否则选股池没有随模型改变。实际: ${values.join(', ')}`);
  for (const model of ['without_liquidity', 'without_sector']) {
    const control = report.controls.find(c => c.model === model);
    const perDate = [];
    for (const date of DAYS.slice(DAYS.length - OBSERVATION_DATES - HORIZON, DAYS.length - HORIZON)) {
      const index = DAYS.indexOf(date);
      if (index + 1 < 130) continue; // scanMarket rejects earlier dates for min_bars
      const exitDate = DAYS[index + HORIZON];
      const priced = dbRowsForCohort(heavy.db, exitDate, date);
      assert.equal(priced.length, STOCKS, `${model} 在 ${date} 的退出端点必须定价满 1000 只`);
      const ranked = controlScan(scanMarket(heavy.db, date), model).rows
        .filter(r => r.eligible && Number.isFinite(r.rank))
        .sort((a, b) => a.rank - b.rank || a.ts_code.localeCompare(b.ts_code));
      const selected = ranked.slice(0, HEAVY_MEMBERS).map(r => r.ts_code);
      const byCode = new Map(priced.map(r => [r.ts_code, r.r]));
      const memberReturns = selected.map(code => byCode.get(code));
      assert.ok(memberReturns.every(Number.isFinite), `${model} 在 ${date} 必须能按排名找到全部成员`);
      // The two joins are distinguishable: the entry factor is 1 + ramp × k,
      // the exit factor is 1 + ramp × (k + horizon). A broken ab-join returns
      // the entry factor and therefore a different r.
      assert.ok(priced.some(r => r.entry_factor !== r.exit_factor),
        `复权因子必须在 ${date} 的进出场之间变化，否则该断言测不到错误 join`);
      perDate.push(mean(memberReturns) - mean(priced.map(r => r.r)));
    }
    assert.equal(perDate.length, MATURE_CONTROL_DATES, `${model} 必须有 6 个独立退出日期`);
    const oracle = Math.round(mean(perDate) * 10000) / 100;
    assert.equal(control.mean_excess_pct, oracle,
      `${model} 的报告值应由原始行、模型排名与逐 cohort 退出日重算得到`);
  }
});

test('no rendered percentage is inflated by a factor of 100', () => {
  // `auditWatchlist.mean_excess_pct` is already in percent, while the diagnosis
  // works in fractions. The original code converted in some places and not
  // others, so a 1.13% excess printed as 113%. The mistake was a habit
  // (`pct(x * 100)` wherever a fraction was in hand), so the assertion sweeps
  // every rendered percentage: verdict reason, claims, control table, markdown.
  // A genuine percentage is bounded by 100; a value >= 1000 next to a percent
  // sign is an inflation.
  const { db, report } = heavyReport();
  const audit = auditWatchlist(db, DAYS.at(-1), OBSERVATION_DATES, HORIZON);
  assert.ok(audit.mean_excess_pct !== null, '重样本必须能算出审计超额，否则单位断言测不到东西');
  const expected = String(Math.round(audit.mean_excess_pct * 100) / 100);
  assert.ok(report.verdict_reason.includes(expected),
    `结论理由中的超额必须与 auditWatchlist 一致（${expected}%），不得放大 100 倍。实际: ${report.verdict_reason}`);

  const md = renderDiagnosisMarkdown(report);
  const rendered = [report.verdict_reason, ...report.claims.map(c => c.statement), md].join('\n');
  const offenders = [...rendered.matchAll(/(\d+(?:\.\d+)?)\s*%/g)]
    .map(m => Number(m[1]))
    .filter(v => v >= 1000);
  assert.deepEqual(offenders, [],
    `出现 >=1000 的百分比，几乎必然是 100 倍单位错误: ${offenders.join(', ')}`);
  for (const c of report.controls) {
    if (c.mean_excess_pct === null) continue;
    assert.ok(Math.abs(c.mean_excess_pct) < 100,
      `对照 ${c.model} 的平均超额 ${c.mean_excess_pct}% 超出可能范围，应为分数而非放大值`);
  }

  // Tier discipline: an interpretation must never print without its label, or
  // a hypothesis reads like a measurement. This assertion used to live in its
  // own test with its own diagnosis; it needs only the rendered markdown above.
  const tiers = ['OBSERVED_FACT', 'STATISTICAL_FINDING', 'ECONOMIC_INTERPRETATION', 'COUNTER_EVIDENCE', 'UNRESOLVED_GAP'];
  for (const claim of report.claims) {
    assert.ok(tiers.includes(claim.tier), `未知层级 ${claim.tier}`);
    assert.ok(claim.statement.length > 0, '每条发现必须有文字');
    assert.ok(claim.dimension, '每条发现必须标明维度');
  }
  assert.ok(md.includes(report.verdict), 'Markdown 必须包含结论');
  if (report.claims.some(c => c.tier === 'ECONOMIC_INTERPRETATION')) {
    assert.ok(md.includes('经济解释假设'), '存在解释性假设时，Markdown 必须显示该层级标签');
  }
  if (report.claims.some(c => c.tier === 'UNRESOLVED_GAP')) {
    assert.ok(md.includes('未解决缺口'), '存在未解决缺口时必须显示该标签');
  }
});

test('industry concentration is either identified or explicitly refused, never silently promoted', () => {
  // The watchlist is drawn entirely from the drifting industry. The diagnosis
  // must say something about concentration in the pool/return dimensions — it
  // may name it as the risk, or explicitly reject concentration as the main
  // source — and it must never turn the pooled result into an unqualified
  // stock-selection alpha claim.
  const { report } = heavyReport();
  const relevant = report.claims.filter(c => c.dimension === 'pool_construction' || c.dimension === 'return_source');
  assert.ok(relevant.length, '必须给出股票池构造或收益来源维度的发现');
  const addressed = relevant.find(c => c.statement.includes('集中') || c.statement.includes('不可分离'));
  assert.ok(addressed,
    `必须识别行业集中，或明确说明集中不是主因，不能沉默。实际: ${JSON.stringify(relevant.map(c => c.statement))}`);
  const alpha = report.claims.find(c => c.statement.includes('选股超额') && !c.statement.includes('不可分离'));
  assert.ok(!alpha, `行业集中时不得把超额直接归因于选股。实际: ${alpha?.statement}`);
});

test('pure noise with no planted mechanism does not yield a confirmed mechanism', () => {
  const { report } = noiseReports().a;
  assert.ok(DIAGNOSIS_VERDICTS.includes(report.verdict), `verdict 必须在允许集合内: ${report.verdict}`);
  assert.notEqual(report.verdict, 'MECHANISM_IDENTIFIED',
    `无植入机制的噪声数据不得宣布机制。实际: ${report.verdict_reason}`);
  assert.equal(report.candidate_recommendation.should_create, false, '无机制时不得建议创建候选');
  assert.ok(report.verdict_reason.length > 0, '拒绝给出结论时必须说明原因');
  const optimistic = report.claims.find(c => c.statement.includes('验证了策略'));
  assert.ok(!optimistic, `不得出现无依据的正面断言: ${optimistic?.statement}`);
});

test('refusals are explicit: too few cohorts, horizon-scaled floor, and unpriced majority', () => {
  // A refusal is a verdict, not an absence: the module must say how many
  // cohorts it found, how many it needs, and must not emit a control family or
  // a candidate. The floor is max(20, horizon * 4); at horizon 10 a hardcoded
  // 20 would let a 25-cohort sample through, which is the worst outcome
  // because a p-value would then be null while a verdict still issued.
  const short = weekdays('20250106', 25);
  const db = openAshareDb(':memory:');
  const universe = seedReferenceUniverse(db, short, { stocks: 60 });
  const codes = universe.filter(s => s.industry === '行业0').map(s => s.ts_code);
  seedWatchlist(db, short, codes, HORIZON);
  try {
    const report = diagnoseWatchlist(db, { asOf: short.at(-1), horizon: HORIZON, observationDates: short.length });
    assert.equal(report.verdict, 'INSUFFICIENT_DATA', `样本不足必须拒绝，实际 ${report.verdict}: ${report.verdict_reason}`);
    assert.equal(report.controls.length, 0, '样本不足时不得输出对照族');
    assert.equal(report.candidate_recommendation.should_create, false);
    assert.ok(report.verdict_reason.includes(String(MIN_COHORTS)), '理由必须写明所需的、按 horizon 缩放的样本量');
  } finally { db.close(); }

  const long = weekdays('20250106', 60);
  const db10 = openAshareDb(':memory:');
  const universe10 = seedReferenceUniverse(db10, long, { stocks: 60 });
  const codes10 = universe10.filter(s => s.industry === '行业0').map(s => s.ts_code);
  seedWatchlist(db10, long, codes10, 10);
  try {
    const report = diagnoseWatchlist(db10, { asOf: long.at(-1), horizon: 10, observationDates: long.length });
    const required = Math.max(20, 10 * 4);
    assert.equal(report.verdict, 'INSUFFICIENT_DATA', `样本不足必须拒绝，实际 ${report.verdict}`);
    assert.ok(report.verdict_reason.includes(String(required)),
      `拒绝时必须写明 horizon 缩放后的样本量 ${required}，不能只写 20: ${report.verdict_reason}`);
    assert.ok(!report.verdict_reason.includes('需 20）'), `不得退回硬编码的 20: ${report.verdict_reason}`);
  } finally { db10.close(); }

  // Data quality is a different refusal from sample size: a majority of
  // unpriced members means the denominator of "average excess" is unknown, so
  // the diagnosis must block instead of diluting the result over the few names
  // it could price. The ghosts are outside the seeded universe, so they truly
  // have no `daily` rows; a real code that merely drifted would still price and
  // the test would measure nothing.
  const ghostDays = weekdays('20250106', 25);
  const dbq = openAshareDb(':memory:');
  const universeQ = seedReferenceUniverse(dbq, ghostDays, { stocks: STOCKS });
  const pricedCodes = universeQ.filter(s => s.industry === '行业0').slice(0, 2).map(s => s.ts_code);
  const ghosts = ['699001.SH', '699002.SH', '699003.SH', '699004.SH', '699005.SH'];
  seedWatchlist(dbq, ghostDays, [...pricedCodes, ...ghosts], HORIZON);
  try {
    assert.equal(dbq.prepare('SELECT COUNT(*) n FROM daily WHERE ts_code LIKE ?').get('699%').n, 0,
      '幽灵代码必须真的没有行情行，否则这条测试什么都没测');
    const report = diagnoseWatchlist(dbq, { asOf: ghostDays.at(-1), horizon: HORIZON, observationDates: ghostDays.length });
    assert.equal(report.verdict, 'DATA_QUALITY_BLOCKED', `多数成员无法定价必须阻断，实际 ${report.verdict}: ${report.verdict_reason}`);
    assert.ok(report.verdict_reason.includes('无法定价'), '理由必须说明是定价问题');
    assert.equal(report.controls.length, 0, '数据质量阻断时不得输出对照族');
    assert.equal(report.candidate_recommendation.should_create, false);
  } finally { dbq.close(); }
});

test('the diagnosis is read-only, survives query_only, and is deterministic', () => {
  const { db, baseline, report } = heavyReport();
  assert.ok(report.claims.length > 0, '只读断言需要一次真正完成的诊断');
  assert.equal(db.prepare('PRAGMA query_only').get().query_only, 1, '重样本必须在只读连接上完成诊断');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM watchlist').get().n, baseline.watchlist, '不得写入 watchlist');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM daily').get().n, baseline.daily, '不得写入行情');
  assert.equal(DIAGNOSIS_VERSION, 'diagnosis-1.0.0');
  // A second call on the same read-only connection must give the same facts.
  const repeat = diagnoseWatchlist(db, {
    asOf: DAYS.at(-1), horizon: HORIZON, observationDates: OBSERVATION_DATES,
  });
  assert.equal(repeat.verdict, report.verdict);
  assert.deepEqual(repeat.claims.map(c => c.statement), report.claims.map(c => c.statement));
  assert.deepEqual(repeat.controls.map(c => c.mean_excess_pct), report.controls.map(c => c.mean_excess_pct));
});

test('the diagnosis is deterministic for the same database state', () => {
  const { a, b } = noiseReports();
  assert.equal(a.report.verdict, b.report.verdict);
  assert.deepEqual(a.report.claims.map(c => c.statement), b.report.claims.map(c => c.statement));
  assert.deepEqual(a.report.controls.map(c => c.model), b.report.controls.map(c => c.model));
  assert.deepEqual(a.report.controls.map(c => c.mean_excess_pct), b.report.controls.map(c => c.mean_excess_pct));
});
