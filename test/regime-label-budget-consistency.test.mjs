// P1-1 回归：技术面档位名称不得再写死仓位百分比。
// v3.4.0/v3.4.1 起常态空头防守为 25%（ICE_10 窗口 35%），若标签仍携带
// “目标总仓位 15%”，Feishu 同一段会同时出现 15% 标签与 35% 实际目标。
// 预算口径的唯一真值是 strategyRouter 从签发参数解析出的 target_equity_bps。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'ashare-regime-label-'));
process.env.ASHARE_DATA_DIR = dir;
process.env.ASHARE_DB_PATH = join(dir, 'ashare.sqlite');
process.env.ASHARE_PORTFOLIO_DB_PATH = join(dir, 'portfolio.sqlite');
delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;
delete process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
delete process.env.ASHARE_V3_ADMISSION_DB;

const RELEASE_V341_PATH = '/home/jcshi/workspace/AShareInvestor/docs/v3-offensive-system/fee-profiles/v3_offensive_policy_release_v3.4.1.json';
const RELEASE_V341_HASH = '58f5b5acca881d95da364caf6c802efa936e005ce239415483283860b4db4bbe';
const RELEASE_AVAILABLE = existsSync(RELEASE_V341_PATH);

const { REGIME_LABELS_ZH } = await import('../build/ashare/marketRegime.js');
const { openPortfolioDb } = await import('../build/portfolio/db.js');
const { loadApprovedV3Policy } = await import('../build/portfolio/v3Policy.js');
const { evaluateStrategyRouter } = await import('../build/portfolio/strategyRouter.js');

function makeRegime(asOf, tier, extra = {}) {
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
    style: 'BALANCED',
    style_spread_20d_pct: 0,
    value_anchor: {},
    growth_anchor: {},
    breadth: {},
    history: [],
    regime_label_zh: REGIME_LABELS_ZH[tier],
    style_label_zh: '大小盘均衡',
    summary_zh: '',
    notes: [],
    ...extra,
  };
}

test('P1-1: regime labels carry no hardcoded position percentage', () => {
  for (const [tier, label] of Object.entries(REGIME_LABELS_ZH)) {
    assert.doesNotMatch(label, /\d+\s*%/, `${tier} 标签不得再携带写死百分比：${label}`);
    assert.doesNotMatch(label, /目标总仓位/, `${tier} 标签不得再携带“目标总仓位”：${label}`);
  }
  assert.equal(REGIME_LABELS_ZH.DEFENSIVE, '空头防守档');
  assert.equal(REGIME_LABELS_ZH.ICE_10, '冰点阻尼防守档');
});

test('P1-1: DEFENSIVE/ICE_10 budgets come from the signed v3.4.1 policy, not the stale 15% constant', t => {
  if (!RELEASE_AVAILABLE) {
    t.skip(`v3.4.1 signed release missing at ${RELEASE_V341_PATH}`);
    return;
  }
  process.env.ASHARE_V3_POLICY_RELEASE_PATH = RELEASE_V341_PATH;
  process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES = RELEASE_V341_HASH;
  const pdb = openPortfolioDb(join(dir, 'label-budget-portfolio.sqlite'), {
    marketPath: join(dir, 'label-budget-market.sqlite'),
  });
  try {
    const asOf = '20261127';
    const policy = loadApprovedV3Policy({ accountId: 'real-main', asOf });
    assert.equal(policy.version, 'v3.4.1');
    assert.equal(policy.lowvol_core_mode, 'CORE_40');

    const defensive = evaluateStrategyRouter({
      portfolioDb: pdb, marketDb: null, accountId: 'real-main', asOf,
      currentNavCents: 10_000_000, marketRegime: makeRegime(asOf, 'DEFENSIVE'), policy,
    });
    assert.equal(defensive.effective_regime, 'DEFENSIVE');
    assert.equal(defensive.targets.target_equity_bps, 2500, '空头防守预算必须为签发 25%，而非旧常量 15%');

    const iceRegime = makeRegime(asOf, 'DEFENSIVE', { ice10_active: true, ice10_remaining_days: 14 });
    const ice10 = evaluateStrategyRouter({
      portfolioDb: pdb, marketDb: null, accountId: 'real-main', asOf,
      currentNavCents: 10_000_000, marketRegime: iceRegime, policy,
    });
    assert.equal(ice10.effective_regime, 'ICE_10');
    assert.equal(ice10.targets.target_equity_bps, 3500, '冰点阻尼档预算必须为签发 35%');
  } finally {
    pdb.close();
    delete process.env.ASHARE_V3_POLICY_RELEASE_PATH;
    delete process.env.ASHARE_V3_POLICY_RELEASE_ALLOWED_HASHES;
  }
});
