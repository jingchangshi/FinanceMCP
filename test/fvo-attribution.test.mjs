// RC-4 / RC-5 regressions: FVO P0 drawdown-mode correctness, 60-day attribution,
// fvoChanged alignment idempotency and CLI daily-brief cache refresh.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'ashare-v341-fvo-attr-'));
process.env.ASHARE_DATA_DIR = dir;
process.env.ASHARE_DB_PATH = join(dir, 'ashare.sqlite');
process.env.ASHARE_PORTFOLIO_DB_PATH = join(dir, 'portfolio.sqlite');
delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;
delete process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
delete process.env.ASHARE_V3_ADMISSION_DB;

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const RELEASE_V341_PATH = '/home/jcshi/workspace/AShareInvestor/docs/v3-offensive-system/fee-profiles/v3_offensive_policy_release_v3.4.1.json';
const RELEASE_V341_HASH = '58f5b5acca881d95da364caf6c802efa936e005ce239415483283860b4db4bbe';
const RELEASE_AVAILABLE = existsSync(RELEASE_V341_PATH);
if (!RELEASE_AVAILABLE) {
  // 非本机环境（无跨仓签发件）时，CLI 缓存刷新用例无法加载已签策略，显式跳过而非伪造。
  process.emitWarning(`v3.4.1 signed release missing at ${RELEASE_V341_PATH}; CLI refresh test will skip`);
}

const { openAshareDb, upsertRows } = await import('../build/ashare/db.js');
const { openPortfolioDb } = await import('../build/portfolio/db.js');
const {
  evaluateForwardViewOverlay,
  revokeForwardViewOverlay,
  setForwardViewOverlay,
} = await import('../build/portfolio/forwardViewOverlay.js');
const { computeFvoAttribution60dBps } = await import('../build/portfolio/fvoAttribution.js');
const { runActionEngine, syncAccountV3State } = await import('../build/portfolio/actionEngine.js');
const { loadApprovedV3Policy } = await import('../build/portfolio/v3Policy.js');
const { importSnapshot, markSnapshotCurrent } = await import('../build/portfolio/account.js');
const { initBaseline, confirmRealAccount, setAccountCompleteness } = await import('../build/portfolio/ledger.js');
const { weekdays } = await import('./ashare-fixture.mjs');

const FVO_BASE = {
  overlay_id: 'fvo-fixture',
  account_id: 'real-main',
  created_date: '20261127',
  expires_trade_date: '20261215',
  equity_delta_bps: 1000,
  invalidation_rule_json: '{"rule":"fixture"}',
  thesis_summary: '黄金夹具：历史真峰值深回撤但工作高水位正常',
  status: 'ACTIVE',
};

test('RC-4: true-peak 19.94% drawdown must NOT zero a positive FVO when work-HWM drawdown is 2.00%', () => {
  const out = evaluateForwardViewOverlay({
    accountId: 'real-main',
    asOf: '20261130',
    circuitBreakerStatus: 'NORMAL',
    hwmDrawdownBps: 1994,
    workHwmDrawdownBps: 200,
    b1State: 'NEUTRAL',
    overrideOverlay: FVO_BASE,
  });
  assert.equal(out.effective_delta_bps, 1000, 'v3.4.1 渐进口径只读工作高水位回撤，真实峰值只展示');
  assert.equal(out.zeroed_reason, null);
  assert.equal(out.raw_delta_bps, 1000);

  // 显式 TWO_STAGE_GRADUAL 与未声明口径一致：仍然 +1000
  const gradual = evaluateForwardViewOverlay({
    accountId: 'real-main',
    asOf: '20261130',
    circuitBreakerStatus: 'NORMAL',
    hwmDrawdownBps: 1994,
    workHwmDrawdownBps: 200,
    b1State: 'NEUTRAL',
    drawdownControlMode: 'TWO_STAGE_GRADUAL',
    overrideOverlay: FVO_BASE,
  });
  assert.equal(gradual.effective_delta_bps, 1000);
  assert.equal(gradual.zeroed_reason, null);
});

test('RC-4: legacy HARD_STEP_LOCK still reads the true peak, and work-HWM >= L1 zeroes in gradual mode', () => {
  const legacy = evaluateForwardViewOverlay({
    accountId: 'real-main',
    asOf: '20261130',
    circuitBreakerStatus: 'NORMAL',
    hwmDrawdownBps: 1994,
    workHwmDrawdownBps: 200,
    b1State: 'NEUTRAL',
    drawdownControlMode: 'HARD_STEP_LOCK',
    overrideOverlay: FVO_BASE,
  });
  assert.equal(legacy.effective_delta_bps, 0, '旧版 HARD_STEP_LOCK 语义必须保留');
  assert.equal(legacy.zeroed_reason, 'P0_L1_OR_LOCK');

  const workBreach = evaluateForwardViewOverlay({
    accountId: 'real-main',
    asOf: '20261130',
    circuitBreakerStatus: 'NORMAL',
    hwmDrawdownBps: 100,
    workHwmDrawdownBps: 850,
    b1State: 'NEUTRAL',
    drawdownControlMode: 'TWO_STAGE_GRADUAL',
    overrideOverlay: FVO_BASE,
  });
  assert.equal(workBreach.effective_delta_bps, 0);
  assert.equal(workBreach.zeroed_reason, 'P0_L1_OR_LOCK');

  // l1WarnDrawdownBps 可显式覆盖（缺省 800）
  const customThreshold = evaluateForwardViewOverlay({
    accountId: 'real-main',
    asOf: '20261130',
    circuitBreakerStatus: 'NORMAL',
    hwmDrawdownBps: 100,
    workHwmDrawdownBps: 900,
    b1State: 'NEUTRAL',
    drawdownControlMode: 'TWO_STAGE_GRADUAL',
    l1WarnDrawdownBps: 1000,
    overrideOverlay: FVO_BASE,
  });
  assert.equal(customThreshold.effective_delta_bps, 1000);

  // 熔断状态非 NORMAL 仍然无条件归零正向 FVO
  const l1Warn = evaluateForwardViewOverlay({
    accountId: 'real-main',
    asOf: '20261130',
    circuitBreakerStatus: 'L1_WARN',
    hwmDrawdownBps: 100,
    workHwmDrawdownBps: 100,
    b1State: 'NEUTRAL',
    overrideOverlay: FVO_BASE,
  });
  assert.equal(l1Warn.effective_delta_bps, 0);
  assert.equal(l1Warn.zeroed_reason, 'P0_L1_OR_LOCK');
});

function buildAttributionFixture() {
  const days = weekdays('20260105', 65);
  const marketPath = join(dir, `attr-market-${Math.random().toString(16).slice(2)}.sqlite`);
  const portfolioPath = join(dir, `attr-portfolio-${Math.random().toString(16).slice(2)}.sqlite`);
  const mdb = openAshareDb(marketPath);
  upsertRows(mdb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], days.map((d, i) => ({
    cal_date: d, is_open: 1, pretrade_date: days[i - 1] ?? null,
  })));
  const indexRows = [];
  let hs300 = 100;
  let csi500 = 100;
  for (let i = 0; i < days.length; i += 1) {
    if (i > 0) {
      hs300 = Math.round(hs300 * 1.01 * 1e6) / 1e6;
      csi500 = Math.round(csi500 * 1.01 * 1e6) / 1e6;
    }
    indexRows.push({ ts_code: '000300.SH', trade_date: days[i], close: hs300 });
    indexRows.push({ ts_code: '000905.SH', trade_date: days[i], close: csi500 });
  }
  upsertRows(mdb, 'index_daily', ['ts_code', 'trade_date', 'close'], indexRows);
  const pdb = openPortfolioDb(portfolioPath, { marketPath });
  return { days, mdb, pdb };
}

test('RC-5: 60-day FVO attribution replays previous-day effective delta x 50/50 anchor return', () => {
  const { days, mdb, pdb } = buildAttributionFixture();
  try {
    // 单行 FVO 受 20 交易日 TTL 约束：days[45..60] 生效，恰好贡献 16 个回放日。
    setForwardViewOverlay(pdb, {
      accountId: 'real-main',
      createdDate: days[45],
      expiresTradeDate: days[60],
      equityDeltaBps: 1000,
      invalidationRuleJson: '{"rule":"fixture"}',
      thesisSummary: '单行 20 日 TTL 夹具',
    }, mdb);

    // 双锚每日 +1%，50/50 基准日收益 +1%；+1000bps × 1% × 16 日 = +160bps。
    const attr = computeFvoAttribution60dBps({
      portfolioDb: pdb, marketDb: mdb, accountId: 'real-main', asOf: days[64],
    });
    assert.equal(attr, 160);

    // 市场指数库不可用 => null，绝不臆造 0。
    assert.equal(computeFvoAttribution60dBps({
      portfolioDb: pdb, marketDb: null, accountId: 'real-main', asOf: days[64],
    }), null);

    const barePath = join(dir, `bare-market-${Math.random().toString(16).slice(2)}.sqlite`);
    const bare = new DatabaseSync(barePath);
    bare.exec('CREATE TABLE trade_cal (cal_date TEXT PRIMARY KEY, is_open INTEGER, pretrade_date TEXT)');
    bare.close();
    const bareRead = new DatabaseSync(barePath, { readOnly: true });
    try {
      assert.equal(computeFvoAttribution60dBps({
        portfolioDb: pdb, marketDb: bareRead, accountId: 'real-main', asOf: days[64],
      }), null, '缺少 index_daily 视为市场库不可用');
    } finally {
      bareRead.close();
    }

    // 撤销后没有生效记录 => 0（状态约束）。
    revokeForwardViewOverlay(pdb, { accountId: 'real-main' });
    assert.equal(computeFvoAttribution60dBps({
      portfolioDb: pdb, marketDb: mdb, accountId: 'real-main', asOf: days[64],
    }), 0);

    // 从未录入 FVO 的账户 => 0，即使市场库缺失也返回 0（没有可回放记录）。
    assert.equal(computeFvoAttribution60dBps({
      portfolioDb: pdb, marketDb: null, accountId: 'no-such-account', asOf: days[64],
    }), 0);
  } finally {
    pdb.close();
    mdb.close();
  }
});

test('RC-5: attribution <= -150bps halves the FVO band through the evaluated overlay state', () => {
  const out = evaluateForwardViewOverlay({
    accountId: 'real-main',
    asOf: '20261130',
    circuitBreakerStatus: 'NORMAL',
    hwmDrawdownBps: 100,
    workHwmDrawdownBps: 100,
    b1State: 'NEUTRAL',
    attribution60dBps: -160,
    drawdownControlMode: 'TWO_STAGE_GRADUAL',
    overrideOverlay: { ...FVO_BASE, equity_delta_bps: 800 },
  });
  assert.equal(out.band_halved, true);
  assert.equal(out.max_abs_delta_bps, 500);
  assert.equal(out.effective_delta_bps, 500);
});

function makeRegime(asOf, tier, style) {
  return {
    schema: 'ashare-market-regime/1.0',
    as_of_trade_date: asOf,
    available: true,
    regime: tier,
    raw_regime: tier,
    target_equity_bps: 6000,
    target_equity_pct: 60,
    hysteresis_held: false,
    crash_override: false,
    style,
    style_spread_20d_pct: null,
    value_anchor: {},
    growth_anchor: {},
    breadth: { amount_ma20_yi: 8000 },
    history: [],
    regime_label_zh: '震荡结构档',
    style_label_zh: '均衡',
    summary_zh: '',
    notes: [],
  };
}

function loadV341Policy(asOf) {
  process.env.ASHARE_V3_POLICY_RELEASE_PATH = RELEASE_V341_PATH;
  process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES = RELEASE_V341_HASH;
  try {
    return loadApprovedV3Policy({ accountId: 'real-main', asOf });
  } finally {
    delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;
    delete process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
  }
}

/** 依赖已签 v3.4.1 策略的用例在无跨仓签发件的环境下显式跳过，绝不伪造策略夹具。 */
function skipUnlessRelease(t) {
  if (!RELEASE_AVAILABLE) {
    t.skip(`v3.4.1 signed release missing at ${RELEASE_V341_PATH}`);
    return true;
  }
  return false;
}

function runEngine(pdb, policy, asOf, { fvoOverride, regimeOrStyleChanged = false } = {}) {
  return runActionEngine({
    portfolioDb: pdb,
    marketDb: null,
    accountId: 'real-main',
    asOf,
    holdings: [],
    cashCents: 10_000_000,
    totalAssetsCents: 10_000_000,
    marketRegime: makeRegime(asOf, 'STRUCTURAL', 'BALANCED'),
    policy,
    regimeOrStyleChanged,
    fvoOverride,
  });
}

test('RC-5: fvoChanged fires for a same-day newly created FVO and stays idempotent on same-day reruns', t => {
  if (skipUnlessRelease(t)) return;
  const pdb = openPortfolioDb(join(dir, 'fvo-changed-portfolio.sqlite'), { marketPath: join(dir, 'fvo-changed-market.sqlite') });
  try {
    const day1 = '20261127';
    const day2 = '20261130';
    const policy = loadV341Policy(day2);
    assert.equal(policy.fvo_enabled, true);

    // 基线：无 FVO、波段与风格未变、空仓无漂移 => 不对齐。
    const baseline = runEngine(pdb, policy, day1);
    assert.equal(baseline.align_summary?.align_due, false, '基线不应因 FVO 之外的原因触发对齐');
    syncAccountV3State(pdb, baseline);

    // account_meta 尚无 FVO 前值但当日存在生效非零 FVO => fvoChanged=true。
    const fvoToday = {
      overlay_id: 'fvo-today', created_date: day2, expires_trade_date: '20261215',
      equity_delta_bps: 800, status: 'ACTIVE',
    };
    const day2Run1 = runEngine(pdb, policy, day2, { fvoOverride: fvoToday });
    assert.equal(day2Run1.router.fvo.effective_delta_bps, 800);
    assert.equal(day2Run1.align_summary?.align_due, true, '当日新录入的生效 FVO 必须触发对齐');
    syncAccountV3State(pdb, day2Run1);

    const readMeta = () => JSON.parse(String(
      pdb.prepare('SELECT value FROM account_meta WHERE key = ?').get('v3_last_regime_style:real-main')?.value ?? '{}',
    ));
    const metaAfter1 = readMeta();
    assert.equal(metaAfter1.curr.date, day2);
    assert.equal(metaAfter1.curr.fvo_eff_bps, 800, 'fvo_eff_bps 必须持久化');
    assert.equal(metaAfter1.prev.date, day1);
    assert.equal(metaAfter1.prev.fvo_eff_bps, 0);

    // 同日重跑：prev 不得被当日记录覆盖；对齐结果必须幂等保持 true。
    const day2Run2 = runEngine(pdb, policy, day2, { fvoOverride: fvoToday });
    assert.equal(day2Run2.align_summary?.align_due, true, '同日重跑必须保持对齐幂等');
    syncAccountV3State(pdb, day2Run2);
    const metaAfter2 = readMeta();
    assert.equal(metaAfter2.prev.date, day1, '同日重跑必须保留上一交易日的 prev 快照');
    assert.equal(metaAfter2.prev.fvo_eff_bps, 0);
    assert.equal(metaAfter2.curr.fvo_eff_bps, 800);

    // 次日撤销（有效偏移 800 -> 0）同样属于 FVO 变化，必须触发对齐。
    const day3 = '20261201';
    const day3Run = runEngine(pdb, policy, day3);
    assert.equal(day3Run.router.fvo.effective_delta_bps, 0);
    assert.equal(day3Run.align_summary?.align_due, true, '前值 800 -> 0 的变化必须触发对齐');
  } finally {
    pdb.close();
  }
});

test('RC-5: an old FVO without a persisted prior value does not fabricate a same-day change', t => {
  if (skipUnlessRelease(t)) return;
  const pdb = openPortfolioDb(join(dir, 'fvo-legacy-portfolio.sqlite'), { marketPath: join(dir, 'fvo-legacy-market.sqlite') });
  try {
    const day1 = '20261127';
    const policy = loadV341Policy(day1);
    const baseline = runEngine(pdb, policy, day1);
    syncAccountV3State(pdb, baseline);
    // 旧格式账本：无 fvo_eff_bps 前值；FVO 在昨天创建、今天仍生效 —— 无法证明变化，不得凭空对齐。
    pdb.prepare('UPDATE account_meta SET value = ? WHERE key = ?').run(
      JSON.stringify({
        prev: { date: '20261126', regime: 'STRUCTURAL', style: 'BALANCED', eff_budget_bps: 6000 },
        curr: { date: '20261127', regime: 'STRUCTURAL', style: 'BALANCED', eff_budget_bps: 6000 },
      }),
      'v3_last_regime_style:real-main',
    );
    const oldFvo = {
      overlay_id: 'fvo-old', created_date: '20261126', expires_trade_date: '20261215',
      equity_delta_bps: 800, status: 'ACTIVE',
    };
    const out = runEngine(pdb, policy, day1, { fvoOverride: oldFvo });
    assert.equal(out.router.fvo.effective_delta_bps, 800);
    assert.equal(out.align_summary?.align_due, false, '旧格式账本缺少前值时不得把旧 FVO 当作当日变化');
  } finally {
    pdb.close();
  }
});

test('RC-5: no prior FVO value plus a same-day newly created nonzero FVO sets fvoChanged=true', t => {
  if (skipUnlessRelease(t)) return;
  const pdb = openPortfolioDb(join(dir, 'fvo-fresh-portfolio.sqlite'), { marketPath: join(dir, 'fvo-fresh-market.sqlite') });
  try {
    const day = '20261127';
    const policy = loadV341Policy(day);
    assert.equal(
      pdb.prepare('SELECT value FROM account_meta WHERE key = ?').get('v3_last_regime_style:real-main'),
      undefined,
      '本用例必须从没有任何历史前值的账本开始',
    );
    const fvoToday = {
      overlay_id: 'fvo-fresh', created_date: day, expires_trade_date: '20261215',
      equity_delta_bps: 600, status: 'ACTIVE',
    };
    const out = runEngine(pdb, policy, day, { fvoOverride: fvoToday });
    assert.equal(out.router.fvo.effective_delta_bps, 600);
    assert.equal(out.align_summary?.align_due, true, '无历史前值但当日新录入生效 FVO 必须触发对齐');
  } finally {
    pdb.close();
  }
});

test('RC-5: 同一创建日多条 ACTIVE 时按插入序（rowid）取最后写入者', () => {
  const { days, mdb, pdb } = buildAttributionFixture();
  try {
    // 绕过 setForwardViewOverlay 的正常 REVOKE 路径，构造同日两条 ACTIVE 脏数据：
    // 旧行 +1000bps、新行 +200bps，回放必须取 rowid 更大的 +200bps，
    // 而不是 created_date 相等时先遇到的旧行（否则归因会用被覆盖的旧值）。
    const insert = pdb.prepare(`
      INSERT INTO forward_view_overlay (
        overlay_id, account_id, created_date, expires_trade_date,
        equity_delta_bps, invalidation_rule_json, thesis_summary, status
      ) VALUES (?,?,?,?,?,?,?,?)
    `);
    insert.run('fvo-dirty-old', 'real-main', days[45], days[60], 1000, '{"rule":"fixture"}', '同日旧行', 'ACTIVE');
    insert.run('fvo-dirty-new', 'real-main', days[45], days[60], 200, '{"rule":"fixture"}', '同日新行', 'ACTIVE');

    // 双锚每日 +1%，50/50 基准 +1%；取 +200bps 时：200bps × 1% × 16 日 ≈ 32bps。
    const attr = computeFvoAttribution60dBps({
      portfolioDb: pdb, marketDb: mdb, accountId: 'real-main', asOf: days[64],
    });
    assert.equal(attr, 32, '同日多行必须按插入序取最后写入的 +200bps，而不是旧行 +1000bps');
  } finally {
    pdb.close();
    mdb.close();
  }
});

test('RC-5: CLI portfolio-fvo set/revoke refreshes the latest cached daily brief atomically', t => {
  if (skipUnlessRelease(t)) return;
  const base = join(dir, 'cli-refresh');
  const marketPath = join(base, 'ashare.sqlite');
  const portfolioPath = join(base, 'portfolio.sqlite');
  const briefDir = join(base, 'daily-briefs');
  const days = weekdays('20260901', 45);
  const asOf = days[days.length - 1];

  const mdb = openAshareDb(marketPath);
  upsertRows(mdb, 'trade_cal', ['cal_date', 'is_open', 'pretrade_date'], days.map((d, i) => ({
    cal_date: d, is_open: 1, pretrade_date: days[i - 1] ?? null,
  })));
  for (const idxCode of ['000300.SH', '000905.SH', '399006.SZ']) {
    upsertRows(mdb, 'index_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'],
      days.map(d => ({ ts_code: idxCode, trade_date: d, open: 100, high: 101, low: 99, close: 100, pre_close: 100, pct_chg: 0, vol: 1e6, amount: 1e7 })),
    );
  }
  upsertRows(mdb, 'fund_basic', ['ts_code', 'name', 'fund_type', 'invest_type', 'benchmark', 'type', 'market', 'status'], [
    { ts_code: '159549.SZ', name: '红利低波100ETF', fund_type: '股票型', invest_type: '被动指数型', benchmark: '红利低波', type: 'E', market: 'E', status: 'L' },
  ]);
  upsertRows(mdb, 'fund_daily', ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'pct_chg', 'vol', 'amount'],
    days.map(d => ({ ts_code: '159549.SZ', trade_date: d, open: 10, high: 10, low: 10, close: 10, pre_close: 10, pct_chg: 0, vol: 1e5, amount: 1e6 })));
  upsertRows(mdb, 'fund_adj', ['ts_code', 'trade_date', 'adj_factor'],
    days.map(d => ({ ts_code: '159549.SZ', trade_date: d, adj_factor: 1 })));
  upsertRows(mdb, 'fund_share', ['ts_code', 'trade_date', 'fd_share', 'fund_type', 'market'],
    days.map(d => ({ ts_code: '159549.SZ', trade_date: d, fd_share: 1e7, fund_type: 'ETF', market: 'E' })));
  upsertRows(mdb, 'fund_nav', ['ts_code', 'ann_date', 'nav_date', 'unit_nav', 'accum_nav', 'adj_nav'],
    days.map(d => ({ ts_code: '159549.SZ', ann_date: d, nav_date: d, unit_nav: 10, accum_nav: 10, adj_nav: 10 })));
  mdb.close();

  const pdb = openPortfolioDb(portfolioPath, { marketPath });
  importSnapshot(pdb, {
    snapshot_id: 'snap-cli-fvo',
    as_of: asOf,
    source: 'test',
    note: 'fvo cli cache refresh',
    warnings: [],
    is_current: false,
    positions: [{ ts_code: '159549.SZ', name: '红利低波100ETF', quantity: 1000, ref_price_milli: 10_000, ref_cost_milli: 10_000, market_value_cents: 1_000_000 }],
    totals: {
      total_assets_cents: 10_000_000,
      securities_mv_cents: 1_000_000,
      cash_cents: 9_000_000,
      wealth_cents: 0,
      unrealized_pnl_cents: 0,
    },
  });
  initBaseline(pdb, 'main', { asOf, snapshotId: 'snap-cli-fvo' });
  markSnapshotCurrent(pdb, 'snap-cli-fvo', { confirmedBy: 'test' });
  confirmRealAccount(pdb, 'main', { confirm: true, note: 'test' });
  setAccountCompleteness(pdb, 'main', { as_of: asOf, reported_events_through: asOf, unreported_trade_risk: false }, { confirm: true, recordedBy: 'test' });
  pdb.close();

  // 预生成一份“陈旧”缓存：内容故意是 0 偏移占位。
  mkdirSync(briefDir, { recursive: true });
  const briefPath = join(briefDir, `${asOf}.json`);
  writeFileSync(briefPath, JSON.stringify({ schema: 'ashare-daily-brief/1.0', as_of_trade_date: asOf, stale_marker: true }));

  const cliEnv = {
    ...process.env,
    ASHARE_PORTFOLIO_DB_PATH: portfolioPath,
    ASHARE_DB_PATH: marketPath,
    ASHARE_DAILY_BRIEF_DIR: briefDir,
    ASHARE_V3_POLICY_RELEASE_PATH: RELEASE_V341_PATH,
    ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES: RELEASE_V341_HASH,
  };
  const expiresTradeDate = days[days.length - 1];
  const createdDate = days[days.length - 3];
  const setOut = JSON.parse(execFileSync(process.execPath, [
    'build/ashare/cli.js', 'portfolio-fvo', 'set',
    '--account', 'main', '--delta', '500', '--created', createdDate, '--expires', expiresTradeDate,
    '--invalidation', '{"rule":"fixture"}', '--thesis', '缓存刷新夹具',
    '--market-db', marketPath, '--db', portfolioPath,
  ], { cwd: REPO_ROOT, env: cliEnv, encoding: 'utf8' }));
  assert.equal(setOut.refreshed_daily_brief_date, asOf, 'set 后必须刷新最新缓存');
  assert.equal(setOut.daily_brief_refresh_error, undefined);
  const refreshed = JSON.parse(readFileSync(briefPath, 'utf8'));
  assert.equal(refreshed.schema, 'ashare-daily-brief/1.0');
  assert.notEqual(refreshed.stale_marker, true, '陈旧缓存必须被原子重建');
  assert.equal(refreshed.v3_cockpit?.fvo?.effective_delta_bps, 500);

  // --no-refresh-brief：不重建，返回 null。
  writeFileSync(briefPath, JSON.stringify({ schema: 'ashare-daily-brief/1.0', as_of_trade_date: asOf, stale_marker: true }));
  const revokeOut = JSON.parse(execFileSync(process.execPath, [
    'build/ashare/cli.js', 'portfolio-fvo', 'revoke',
    '--account', 'main', '--no-refresh-brief', '--market-db', marketPath, '--db', portfolioPath,
  ], { cwd: REPO_ROOT, env: cliEnv, encoding: 'utf8' }));
  assert.equal(revokeOut.refreshed_daily_brief_date, null);
  assert.equal(JSON.parse(readFileSync(briefPath, 'utf8')).stale_marker, true, '--no-refresh-brief 不得改写缓存');

  // 正常 revoke：刷新并写入 0 偏移。
  const revokeOut2 = JSON.parse(execFileSync(process.execPath, [
    'build/ashare/cli.js', 'portfolio-fvo', 'revoke',
    '--account', 'main', '--market-db', marketPath, '--db', portfolioPath,
  ], { cwd: REPO_ROOT, env: cliEnv, encoding: 'utf8' }));
  assert.equal(revokeOut2.refreshed_daily_brief_date, asOf);
  const revokedBrief = JSON.parse(readFileSync(briefPath, 'utf8'));
  assert.equal(revokedBrief.stale_marker, undefined);
  assert.equal(revokedBrief.v3_cockpit?.fvo?.effective_delta_bps, 0);
  t.diagnostic(`brief refreshed for ${asOf} after fvo set/revoke`);
});
