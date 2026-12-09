# FinanceMCP × TactiCore V3.4.1 策略全链路统一规范（SSOT）

> **文档性质**：已签发生产基线 `V3_OFFENSIVE_LOW_FREQ_SYSTEM v3.4.1` 的唯一端到端技术与策略规范（Single Source of Truth）。  
> **生效与冻结窗口**：`2026-11-30` 生效；参数冻结观察期 **`2026-11-30 .. 2027-02-28`**（冻结期内仅允许纯工程缺陷修复与对齐验收，严禁改动策略参数或新增交易因子）。  
> **适用范围**：中国 A 股沪深主板及场内 ETF（`CN_ASHARE_MAINBOARD_AND_EXCHANGE_ETF`），东方财富 10 万级低频账户（`EASTMONEY_100K_LOW_FREQ_ACCOUNT`）。

---

## §1 版本身份与真源索引

### 1.1 当前已签发版本指纹（`v3.4.1`）

| 字段 | 权威值（`submodules/TactiCore` 与 `src/contracts/generated/v3ActiveBundle.ts` 同源） |
|---|---|
| `schema_version` | `strategy-release-1` |
| `strategy.id` | `V3_OFFENSIVE_LOW_FREQ_SYSTEM` |
| `strategy.version` | `3.4.1` |
| `research_status` | `RESEARCH_PUBLISHED` |
| `production_admission` | `APPROVED_FOR_ACCOUNT` |
| **Canonical `content_hash`** | `58f5b5acca881d95da364caf6c802efa936e005ce239415483283860b4db4bbe` |
| **Release 文件 SHA-256** | `e6ce50d85fe75959f0a0467aae308e94acdaa019e04fb28a3d175e2b120548b1` |
| **`strategy.implementation_sha256`** | `0b8655c6f09fff49a8c8af10b0780c98477e2a4cc4095390e354fac8525ffd6e` |
| **超级 ETF 白名单 SHA-256** | `d0c30ecc2c4f18de21827b02bff1db78cc29b853fe40481a17ad8d9facbb07c0` |
| **取代基线（`supersedes`）** | `3.4.0`（`content_hash = de6879a2ea178453a7772bd51dbf0e4418380ff7d4f8f4bfd4d4904c9f128ebb`） |
| **参数冻结 / 观察期** | `2026-11-30` .. `2027-02-28` |
| **PIT 输入快照** | `v3_snapshot_20261126` (`93cfb3e05e49d11e121b687930dc9e5040493e3dbaf23294325040ac468947ec`) + `v3_aux_20261126` (`aux_manifest` SHA-256 `56fe920abb7c5b74c5078b3671386b68a4eecc63c5a02e922b399eb911b1b410`) + `RQAlpha bundle_202611`（`2018-01-02 .. 2026-11-26`） |

> 区分口径：`content_hash` 是去除 `content_hash` 键后按字典序紧凑 JSON 序列化（`canonicalJson`）的 SHA-256；文件 SHA-256 是磁盘上 `v3_offensive_policy_release_v3.4.1.json` 的原始字节 SHA-256。`scripts/sync_tacticore_contracts.mjs --check` 同时校验 Release 文件、Canonical Hash 与白名单文件三者一致。

### 1.2 历史签发版本与 5 份政策修订链

已签发历史版本保持只读不可变，并通过 `src/portfolio/v3Policy.ts` 中的 `legacyRiskHashes` 与 `validatedArchiveOverrides` 支持隔离回放兼容：

| 版本 | Canonical `content_hash` | Release 文件 SHA-256 | 风险口径分类（`V3RiskBasisPolicy`） |
|---|---|---|---|
| `v3.1.0` | `eeacd72de68d463a045a1be1159bede7b3dbae13da92f9b05e68983995e4e008` | `d714c5d86662d14aa34bc8bf9e14b6a07a1d3656168a2c28c2a32584fe65fc1e` | `LEGACY` |
| `v3.2.0` | `05346a961e01f746055143e0bb5790caa9d6460aa579bb26c085cca20d77b55f` | `f5837f16686b0f152beb739ea5be1b999d0db3bb90d312c0869901a8be7e4104` | `LEGACY` |
| `v3.2.1` | `9869bd0b0ef02336c09fbaab921f5545d069a60039957c6f58b3fa1736e7eb9a` | `9b979fc69817103a84956bc06bf9deb2c500a2d8cfc482168cf8fbe6815a810` | `LEGACY` |
| `v3.3.0` | `e192ffc764f2bcf5ccd020e62254d1e1b518a6ab7a9074acd1d91c74a5462051` | `0e98a9169863745c4f990197552d448f8b45a09e051c42cc786eda3ebcf04999` | `LEGACY` |
| `v3.3.1` | `29ad8fa8e2123df838f0c53630d77e9351dd60ee0ba8ac323e77480da2f9bb50` | `6e5b5cec9096342f6c064d6e323a0fee26344d02a312871ff985b7608751147d` | `LEGACY` |
| `v3.4.0` | `de6879a2ea178453a7772bd51dbf0e4418380ff7d4f8f4bfd4d4904c9f128ebb` | `c6f0dd8b2c9ee32ace41cfdfd9159c40307dde164d5537fa090cf961f0f17328` | `LEGACY` |
| **`v3.4.1`** | **`58f5b5acca881d95da364caf6c802efa936e005ce239415483283860b4db4bbe`** | **`e6ce50d85fe75959f0a0467aae308e94acdaa019e04fb28a3d175e2b120548b1`** | **`PROVENANCE_V1`** |

5 份政策修订链（`submodules/TactiCore/docs/policy_amendments/`，哈希登记于 `amendment_hashes.json`）：

| 序号 | 修订文件 | 字节 SHA-256 | 生效日 | 核心变更 |
|---|---|---|---|---|
| 1 | `POLICY_AMENDMENT_20261124.md` | `c9b1fc19e40f4d21eb1b1b4d81ab07904b3c5ea235369a29dfbf0ad0c01f8ff9` | `2026-11-24` | `requireIndustryTop30` 生产默认关闭；个股跌破 `MA20` 无条件次日离场，`+15%` 仅将止损上移至保本；ETF 移动止盈维持 `+15%` 武装前提 |
| 2 | `POLICY_AMENDMENT_20261126_V330.md` | `f25e48279a59d1c71978cd239d5de4d4d7d142b18f8d4a7ff7de5411a606e034` | `2026-11-26` | 启用五机制集成：`M2` 宽度推力 `RECOVERY`（40%）、底盘常驻红利低波、`159649.SZ` 低门槛蓄水池、`20/60` 行业先导、两段渐进控撤 + 双口径峰（`true_peak` vs `work_hwm`） |
| 3 | `POLICY_AMENDMENT_20261127_V331.md` | `c1f5f0a466046a51da98ff6b0c28ab37b5652e3e2c06377e2151411c3a9e4888` | `2026-11-27` | 执行架构 2.0：关闭行业先导与 `BOTTOM_GRIND_25` 降浓状态机；无条件 `1+1+2` 底盘 + 只向高优先级粘性；双向目标对齐 + 无状态 35%/日两日滑行；`-8%` 硬止损仅限个股；移除 `l2_lock_allow_m2_early_release`；修正 `159558.SZ` 免五与 `159649.SZ` 非免五口径 |
| 4 | `POLICY_AMENDMENT_20261128_V340.md` | `1264a119cdb50bc6ae9e231f9e6e13aff6b9bed4a071d09e09c51a40581f3219` | `2026-11-28` | Tri-Pillar：`CORE_40`（15% 低波 + 10% 黄金 `±4%` + 15% 债券）+ 60% 卫星、`ICE_10`（35% 15 日阻尼地板）、`B1` 756 日 `ERP+B/P` 双极值包络（剔除 `B2`）、`REGIME_ONLY` 10% 卫星漂移带、`QualityCore v2`（`>= 95k` 重检）、纯标量 `FVO`、3 个月冻结期 |
| 5 | `POLICY_AMENDMENT_20261130_V341.md` | `871b66e0cf489925ce2c63ee92b843a7f26bf9aea597eb54da8266d7476a83d2` | `2026-11-30` | 仅切换防守蓄水池执行路由为 `defensive_reservoir_mode = CASH_EQUIVALENT`（东财天天宝，0 佣金 0 滑点，`treat_wealth_as_cash_equivalent = true`）；关闭 `159649.SZ` 自动买入，无 `BOND_RESERVOIR` 槽位；输出逐分现金勾稽 |

### 1.3 双仓代码 SSOT 映射表

| 模块职责 | TactiCore 真源（只读上游） | FinanceMCP 实现（五层下三角消费） |
|---|---|---|
| 已签发 Release 与白名单 | `submodules/TactiCore/research/ashare/releases/v3_offensive_policy_release_v3.4.1.json`<br>`submodules/TactiCore/tacticore/resources/fee_profiles/super_etf_whitelist_20261115.json` | `scripts/sync_tacticore_contracts.mjs`（校验后生成）<br>`src/contracts/generated/v3ActiveBundle.ts`（L0）<br>`src/portfolio/v3ActivePolicy.ts`（L3 桥接） |
| Release Schema 与严格参数校验 | `submodules/TactiCore/tacticore/strategy_release.py`<br>`submodules/TactiCore/tacticore/v34/policy.py` | `src/ashare/strategyRelease.ts`（L2）<br>`src/portfolio/v3Policy.ts`（L3：`validateV331Parameters` / `validateV340Parameters` / `validateV341Parameters` / `findForbiddenB2Keys`） |
| 双锚市场环境 / `M2` / `ICE_10` | `submodules/TactiCore/tacticore/v34/decision.py` | `src/ashare/marketRegime.ts`（L2：`evaluateMarketRegime`, `buildRightSideInflectionWatch`） |
| `B1` 756 日基本面极值包络 | `submodules/TactiCore/tacticore/v34/policy.py` (`evaluate_b1_state`, `B1_BUDGET_MATRIX`) | `src/ashare/fundamentalRegime.ts`（L2：`computeB1EnvelopeSeries`, `evaluateB1EnvelopeStep`, `evaluateFundamentalRegime`） |
| `QualityCore v2` 与 `BP1_PULLBACK` | `submodules/TactiCore/tacticore/v34/policy.py`<br>`submodules/TactiCore/research/ashare/experiments/exp_v3_02_stock_swing_rqalpha.py` | `src/ashare/qualityCore.ts`（L2：`evaluateQualityCoreV2`）<br>`src/ashare/stockSwingScreener.ts`（L2：`screenStockSwingCandidates`） |
| 纯标量 `FVO` 与 `P0` 路由 / 双高水位 | `submodules/TactiCore/tacticore/v34/policy.py`<br>`submodules/TactiCore/tacticore/v34/decision.py` | `src/portfolio/forwardViewOverlay.ts`（L3）<br>`src/portfolio/strategyRouter.ts`（L3：`evaluateStrategyRouter`, `resolveIntradayHwm`, `persistRiskAnchor`） |
| 声明式标的池与目标槽位 | `submodules/TactiCore/tacticore/v34/constants.py`<br>`submodules/TactiCore/tacticore/v34/decision.py` | `src/ashare/etfDeclarations.ts`（L2）<br>`src/portfolio/targetPortfolio.ts`（L3：`buildTargetPortfolio`） |
| 双向对齐引擎 / 费率 / 现金勾稽 | `submodules/TactiCore/tacticore/v34/decision.py` | `src/portfolio/actionEngine.ts`（L3）<br>`src/portfolio/fees.ts`, `src/portfolio/rules.ts`（L3） |
| 盘中执行护栏与午间巡检 | —（运行期执行层属 FinanceMCP） | `src/portfolio/executionGuard.ts`, `src/portfolio/middayCheck.ts`（L3） |
| 简报就绪 / 账本完整性 / 研究事实包 / 只读技术面 | `submodules/TactiCore/tacticore/ledger/schema.py`（前瞻台账摄入端） | `src/portfolio/briefReadiness.ts`, `src/portfolio/ledger.ts`, `src/portfolio/accountEvidence.ts`, `src/portfolio/decision.ts`, `src/portfolio/researchBundle.ts`, `src/portfolio/technicalContext.ts`（L3） |

---

## §2 资产架构与标的路由

### 2.1 `CORE_40` 全天候战略核心 + 最高 60% 动态风格卫星

在 `lowvol_core_mode = CORE_40` 下，账户资产划分为 **40% 战略核心** 与 **最高 60% 动态风险卫星**（`satellite_max_share_bps = 6000`）：

1. **15% 免五红利低波核心（`CHASSIS_LOWVOL`，`lowvol_core_permanent_share_bps = 1500`）**：
   - 生产选标：`159549.SZ`（天弘中证红利低波动 100 ETF）+ `159207.SZ`（广发中证智选高股息策略 ETF），最多 `2` 个槽位桶内等权。
   - 回测上市前 PIT 替补链：`159549.SZ > 159207.SZ > 512890.SH > 510880.SH`。
   - 两只生产标的均在东财 33 只免五超级 ETF 白名单内，免 5 元最低佣金。
2. **10% 被动实物黄金核心（`CHASSIS_GOLD`，`gold_core_share_bps = 1000`）**：
   - 唯一标的：`518880.SH`（华安黄金易 ETF，**非免五普通 ETF**，T+0 回转）。
   - **宽容忍带与单腿门槛**：启用 **`±400 bps` 宽容忍带**（即目标 10% 对应 `[6%, 14%]` 区间，`gold_core_drift_band_bps = 400`）与 **`>= ¥5,000` 主动调仓单腿门槛**（`gold_core_min_trade_cny = 5000`）。当未处于 `L2_LOCKED`、未触发 `P0` 压降（`!p0ReduceApplied`）、已持有黄金且未超出权益余量上限时，若偏差同时未越出宽带或未达到 ¥5,000 单腿门槛，则 `holdGoldSilently = true`（静默按现持仓值锁定 `goldEffectiveCents`，不触发调仓）。
   - **身份隔离铁律**：严格区分实物黄金 ETF 与黄金产业股票 ETF，**严禁**以 `159321.SZ`（黄金产业股票 ETF）替代 `518880.SH`。
   - **总量缩放保护**：若当前有效总权益预算低于 `15% + 10% = 25%`（例如 `L2_LOCKED` 10% 或减仓上限压低），`coreLvNominal + goldNominal` 按比例缩放至 `totalEqCents`（但常态下风险权益预算下限为 `25%`，即 `15% LOW_VOL + 10% GOLD`）。
3. **15% 防御蓄水池（`defensive_reservoir_mode`）**：
   - **`CASH_EQUIVALENT`（`v3.4.1` 生产默认）**：
     - 防守剩余权重（`10000 - target_equity_bps`，如 `OFFENSIVE 85%` 时 15%、`DEFENSIVE 25%` 时 75%）统一留在可用现金 / 东财天天宝自动货基停泊（`treat_wealth_as_cash_equivalent = true`）。
     - `159649.SZ` 自动买入关闭，**不生成 `BOND_RESERVOIR` 目标槽位**，零国债持仓永不触发 `align_due`；已持国债 ETF 不强制卖出亦不补仓。
     - 天天宝本身 **佣金 0、滑点 0**，计入可投资总资产（`investableNavCents`）、T+1 购买力及工作/真实高水位比较基数。
   - **`TREASURY_ETF`（向后兼容切换开关，`v3.1.0–v3.4.0` 默认）**：
     - 目标防御预算扣除 `¥100`（`10,000` 分）日常现金缓冲后投入场内国债 ETF 优先链：`159649.SZ -> 511260.SH -> 511010.SH`，漂移带 `±1000 bps`（`±10%`），主动买入单腿门槛 `>= ¥5,000`（`defensive_bond_reservoir_min_trade_cny = 5000`）。

### 2.2 动态风格卫星路由（`1 VALUE + 1 GROWTH` 向上粘性）

在扣除 `CORE_40` 权益核心（`15% LOW_VOL + 10% GOLD`）及可能启用的 `STOCK_BP1` / `SECTOR_PIONEER` 占用后，剩余权益预算全部分配给动态卫星桶（`OFFENSIVE 85%` 无个股时卫星占 `60%`）：

1. **无条件 `1+1+2` 桶结构**（`chassis_single_etf_per_style_bucket = true`）：取消资金阈值分叉，全资金规模统一每个风格桶最多选 **1 只** ETF（加上 2 只 `LOW_VOL` 最多 4 只底盘权益 ETF）。
2. **风格优先序链（仅选 1 只）**：
   - **`CHASSIS_VALUE`**：`159330.SZ`（东财沪深 300）`>` `530050.SH`（东财上证 50）`>` `510140.SH`（华夏上证综合）；回测 PIT 含 `510300.SH`。
   - **`CHASSIS_GROWTH`**：`159205.SZ`（东财创业板）`>` `159337.SZ`（东财中证 500）`>` `589850.SH`（东财科创 50）`>` `159290.SZ`（创业板综增强）`>` `589060.SH`（科创综指）`>` `589330.SH`（科创 200）；回测 PIT 含 `510500.SH`、`159915.SZ`。
3. **只向高优先级粘性规则（Upward-Only Sticky）**：
   - `selectChassisBucketMembers` 按上述优先级从高到低遍历，选取第 1 只满足 **`(已持有且 bar_quality === 'READY' && price_milli > 0)` 或 `(included && !buy_blocked && latest_close_milli > 0)`** 的成员。
   - 若已持高优先级标的仅暂时买入受阻（如涨停/溢价拦截），**保持持有不轮出**；若此前因上市/流动性原因持有低优先级备选，当更高优先级主选恢复可买时，**单向升级一次**，消除同级别换手振荡。
4. **风格剪刀差与切分比例**：
   - 定义 20 日风格剪刀差：`style_spread_20d_pct = growth_ret20_pct - value_ret20_pct`（其中 `growth_ret20_pct` 为 `000905.SH` 与 `399006.SZ` 20 日涨幅的有限值均值，`value_ret20_pct` 为 `000300.SH` 20 日涨幅）。
   - `style_spread_20d_pct > +3%` → `GROWTH_LEADING`：成长 **`65%`** / 价值 **`35%`**；
   - `style_spread_20d_pct < -3%` → `VALUE_LEADING`：成长 **`35%`** / 价值 **`65%`**；
   - `[-3%, +3%]`（或数据缺失）→ `BALANCED`：成长 **`50%`** / 价值 **`50%`**。

### 2.3 关闭模块与主板个股 `STOCK_BP1` 解锁条件

| 模块 | `v3.4.1` 状态 | 核心约束与口径 |
|---|---|---|
| **行业先导（`SECTOR_PIONEER`）** | **关闭**（`sector_pioneer_enabled = false`） | 20% 预算回并底盘宽基核心；保留 `BLEND_20_60` / `top_k = 1` / `Close > MA60` 声明字段但不分配预算 |
| **重仓降浓状态机（`BOTTOM_GRIND_25`）** | **关闭**（`deconcentration_plan_enabled = false`） | `159558.SZ` 不再启用四批/磨底状态机与前置 `-12%` 悬崖；所有持仓统一由 `P3` 双向对齐与 `TWO_STAGE_GRADUAL` 控撤管理 |
| **平台突破个股（`BP2_BREAKOUT`）** | **永久淘汰**（`DROPPED_NEGATIVE_OOS`） | OOS 净期望为负（100k `-0.187%`、70k `-0.001%`），代码层硬禁用 |
| **主板回调个股（`STOCK_BP1` / `BP1_PULLBACK`）** | **有条件启用**（当前小资金休眠） | 必须同时满足资金、风控、治理与基本面/技术面全套硬门槛（见下） |

**主板个股 `STOCK_BP1` 完整解锁与约束清单**：
- **环境与账户前置**：仅在 `OFFENSIVE`（个股预算上限 `35%` = `3500 bps`，扣减 `CORE_40` 25% 留足底盘余量）与 `STRUCTURAL`（上限 `20%` = `2000 bps`）开放；`DEFENSIVE` / `ICE_10` / `RECOVERY` 及任何 `L1_WARN` / `L2_LOCKED` 期间强制 `STOP_ONLY`；未处于降浓期（`stock_bp1_block_during_deconcentration = true`，非目标遗留权重 `<= 30%`）。
- **资金门槛与解锁前复核门控**：可投资净值 **`>= ¥100,000`**（`stock_bp1_min_investable_nav_cny = 100000`）；当净值回升至 **`>= ¥95,000`**（`stock_bp1_reverify_nav_cny = 95000`）时，在下达首笔 `BP1` 主板个股委托前**必须**使用最新前瞻样本复核 `QualityCore v2` 期望与胜率。
- **标的池与流动性硬滤网**：沪深主板（排除科创 `688/689`、创业 `300/301`、北交 `8/4/920`、ST/退），上市 `> 250` 日、有效行 `>= 130` 根、`asOf` 非涨跌停且正常成交、股价 **`<= ¥90.00`**（`stock_price_cap_cny = 90`）、20 日均成交额 `>= 1.5` 亿元、流通市值 `>= 50` 亿元、`max(RPS60, RPS120) >= 80`。默认关闭行业前 30% 硬过滤（`requireIndustryTop30 = false`）。
- **40 季 PIT `QualityCore v2`（`evaluateQualityCoreV2`）**：严格满足 `end_date <= ann_date <= T` 且财报账龄 `0 <= (T - end_date) <= 550` 日；年化扣非 `roe_dt > 6%`（Q1 `×4`、H1 `×2`、Q3 `×4/3`、FY `×1`）；`basic_eps > 0`；`ocf_to_profit >= 50%`；`bps > 0`；非金融行业资产负债率 `<= 80%`。
- **`BP1_PULLBACK` 形态条件**：均线多头（`close > MA20 > MA60` 且 `MA20 > MA20[t-5]`、`MA60 > MA60[t-5]`）；防追高（`ret5 < 12%`, `(close - MA20)/MA20 <= 8%`, `RSI14 < 75`）；前第 `3..8` 交易日内曾触及 `20` 日新高且高点高于今日收盘；近 `5` 日最低价落在 `[0.985*MA20, 1.025*MA20]`；近 `3` 日最小成交量 `<= 0.8 * volMa20`；今日收真阳线站上 `MA5` 与 `MA20`（`rawClose > rawOpen && close > close[t-1] && close > MA5 && close > MA20`）。
- **持仓上限与下单粒**：最多 **`2`** 只（`stock_max_positions = 2`），单只权重上限 **`18%`**（`stock_max_single_weight_bps = 1800`），单笔止损风险预算 **`1.30%`**（`stock_risk_budget_per_trade_bps = 130`），单笔买单金额下限 **`>= ¥8,000`**（`stock_min_order_cny = 8000`），整手 `100` 股。未占用的个股预算自动回流卫星 ETF 桶。

---

## §3 双锚行情档位与 `B1` 估值预算矩阵

### 3.1 双锚趋势定义、滞回状态机与 `crash_override`

1. **指数趋势状态（`evaluateIndexAnchor`）**：
   - 价值锚：`000300.SH`（沪深 300）；成长弹性锚：`000905.SH`（中证 500）与 `399006.SZ`（创业板指）。
   - 单指数判定（须至少 `65` 根有效 K 线，否则退化中性 `RANGE`）：
     - **`BULL`**：`close > ma60 && ma20 > ma60 && ma20 > ma20_prev5`
     - **`BEAR`**：`close < ma60 && ma20 <= ma20_prev5`
     - **`RANGE`**：其余情况
   - 成长锚合成（`synthesizeGrowthState`）：在 `bars_available >= 65` 的有效成员中，全为 `BEAR` → `BEAR`；任一为 `BULL` 且无 `BEAR` → `BULL`；否则 `RANGE`。
2. **原始环境档位（`classifyRawRegime`）**：
   - **`OFFENSIVE`**：`(valueState === 'BULL' || growthState === 'BULL') && valueState !== 'BEAR' && growthState !== 'BEAR' && pct_above_ma60 >= 0.45 && amount_vs_ma20 >= 0.85`
   - **`DEFENSIVE`**：`(valueState === 'BEAR' && growthState === 'BEAR') || ((valueState === 'BEAR' || growthState === 'BEAR') && pct_above_ma60 < 0.30)`
   - **`STRUCTURAL`**：其余全部情况（含数据缺口兜底）。
3. **2 日滞回确认与单日极端暴跌覆盖（`crash_override`）**：
   - **`crash_override`**：当 `000300.SH` 单日跌幅 `< -3.5%` **且** 成长锚平均单日跌幅 `< -3.5%` **且** 全市场跌停家数 `> 80` 时触发，**当日无视滞回直接切为 `DEFENSIVE`**。
   - **常规滞回**：非 `crash_override` 时，须连续两个交易日 `raw_regime` 一致才更新 `confirmed_regime`，否则维持前一确认档位（防抖回溯上限 60 日市场扫描 + 250 日已发布 report 广度）。

### 3.2 `ICE_10` 阻尼地板与 `M2_BREADTH_THRUST` 复苏叠加

| 叠加机制 | 触发条件 | 目标权益预算（`NEUTRAL`） | 失效 / 禁用条件 |
|---|---|---|---|
| **`ICE_10`**<br>（冰点阻尼地板） | 全市场站上 `MA60` 占比 `< 10%`（`1000 bps`）起开启 **`15` 个交易日窗口**；当主确认档为 `DEFENSIVE` 且处于该窗口内时生效 | **`35%`**（`3500 bps`） | **铁律**：一旦 `P0` 触发 `L2_LOCKED`，`ICE_10` 立即禁用（`ice10_disable_on_p0_lock = true`），退回 `DEFENSIVE` 严守 `10%` 硬生命线 |
| **`M2_BREADTH_THRUST`**<br>（`RECOVERY` 试探档） | 仅当 `confirmed_regime === 'DEFENSIVE'`、近 `10` 个交易日内同时出现 `pct_above_ma60 < 15%` 与 `pct_above_ma20 < 15%`、不在 `10` 日冷却期、非 `crash_override`，且当日同时满足：<br>1. `pct_above_ma20 >= 40%`；<br>2. `pct_above_ma20 >= 45%` **或** `pct_above_ma20 - pct_above_ma20[t-5] >= 30%`；<br>3. `amount_vs_ma20 >= 1.15` | **`40%`**（`4000 bps`）<br>纯配置底盘 ETF，不开个股/行业先导 | 触发时锁定前 5 日 `000300.SH` 与 `000905.SH` 最低收盘价；若发生 `crash_override` 或两指数同日收盘跌破该 5 日低点，立即退回 `DEFENSIVE` 并冷却 `10` 个交易日；若主状态升至 `STRUCTURAL/OFFENSIVE` 则平滑升级 |
| **常态 `DEFENSIVE`** | 主档位 `DEFENSIVE` 且未满足 `ICE_10` / `RECOVERY` | **`25%`**（`2500 bps`） | 固定为 `15% LOW_VOL + 10% GOLD`；无论 `B1` 估值如何，**严禁在非冰点半山腰抬仓接飞刀** |

> 午间前瞻提示（`buildRightSideInflectionWatch` / `rightSideInflectionWatchHintZh`，纯只读不改阈值）：当近 10 日冰点底座已上膛（`icepoint_armed = true`）且午间出现同锚相干放量突刺时，在午间检查中明确提示“下午严禁低位清仓”，防止在切入 `RECOVERY`（40%/50%）前夜踏空。

### 3.3 `B1` 756 日严格因果 `ERP + B/P` 双重确认极值包络与 `5×3` 预算矩阵

1. **三态滞回状态机**（严格因果滚动 `756` 交易日分位 `erp_pct_756`, `bp_pct_756 ∈ [0, 1]`，含 **`5%` 滞回带**）：
   - **进入 `EXTREME_UNDERVAL`**：`erp_pct_756 >= 0.80` **且** `bp_pct_756 >= 0.70`（退出回 `NEUTRAL`：`erp_pct_756 < 0.75` **或** `bp_pct_756 < 0.65`）。
   - **进入 `EXTREME_BUBBLE`**：`erp_pct_756 <= 0.15` **且** `bp_pct_756 <= 0.15`（退出回 `NEUTRAL`：`erp_pct_756 > 0.20` **或** `bp_pct_756 > 0.20`）。
   - **数据滞后降级**：`market_fundamental_daily` 缺失当日数据时最多沿用 `<= 5` 个交易日；超过 `5` 个交易日强制按 `NEUTRAL` 透传技术面档位。

2. **完整 `5 × 3` 权益预算上限矩阵（`B1_BUDGET_MATRIX` / `baseRegimeEquityBpsV34`）**：

| 有效市场环境（`effective_regime`） | `EXTREME_UNDERVAL`（极度低估） | `NEUTRAL`（估值中性） | `EXTREME_BUBBLE`（极度泡沫） |
|---|---:|---:|---:|
| **`OFFENSIVE`**（全面进攻档） | **`85.0%`** (`8500`) | **`85.0%`** (`8500`) | **`70.0%`** (`7000`) |
| **`STRUCTURAL`**（震荡结构档） | **`65.0%`** (`6500`) | **`60.0%`** (`6000`) | **`50.0%`** (`5000`) |
| **`RECOVERY`**（冰点复苏试探档） | **`50.0%`** (`5000`) | **`40.0%`** (`4000`) | **`40.0%`** (`4000`) |
| **`ICE_10`**（冰点阻尼防守档） | **`42.5%`** (`4250`) | **`35.0%`** (`3500`) | **`35.0%`** (`3500`) |
| **`DEFENSIVE`**（常态空头防守档） | **`25.0%`** (`2500`) | **`25.0%`** (`2500`) | **`25.0%`** (`2500`) |

### 3.4 标量 `FVO` 约束与 `B2` 禁止项

- **极简纯标量 `FVO`（`forwardViewOverlay.ts`）**：
  - `portfolio.sqlite` 内 `forward_view_overlay` 仅允许单一组合级整数标量 `equity_delta_bps`（默认 `0`、`fvo_scalar_only = true`），**严禁 `style_tilt`**；
  - **幅度上限**：`|equity_delta_bps| <= 1000 bps`（`±10%`）；
  - **有效期与证伪必填**：`TTL <= 20` 个交易日（基于 `trade_cal` 校验，过期 `asOf > expires_trade_date` 自动归零），必须提供非空 JSON 证伪规则 `invalidation_rule_json` 与 `thesis_summary`；
  - **单向惩罚保护**：当处于 `EXTREME_BUBBLE` **或** `P0` 触发警戒（`circuitBreakerStatus !== 'NORMAL'` 或工作高水位回撤 `>= 800 bps`）时，任何正向 `equity_delta_bps > 0` **强制归零**（负向减仓仍允许）；
  - **业绩归因惩罚**：滚动 60 日净归因 `<= -150 bps` 时，带宽自动减半至 **`±500 bps`**；
  - **最终边界截断**：叠加后总风险权益严格截断于 `[Floor = 25%, Cap = min(85% (泡沫封顶 70%), P0 权益上限)]`。
- **`B2` 彻底禁止项**：
  - `B2_IMPLIED_EXPECTATION_TILT` 已移出自动交易链与发布 Schema。`validateV340Parameters` / `validateV341Parameters` 通过 `findForbiddenB2Keys` 显式拒收任何 `b2_*`、`implied_expectation_tilt`、`style_tilt`、`fvo_style_tilt`、`macro_implied_expectation_enabled`、`expectation_style_tilt` 键。
  - `edi_bps`（季报盈利改善扩散度）与 `term_spread_10y_1y_bps`（10Y-1Y 国债期限利差）仅在日报/研究展示层作只读宏观观察，严禁参与仓位或订单计算。

---

## §4 调仓滑行与风控体系

### 4.1 `P0` 两段渐进回撤控制与双峰值体系（`TWO_STAGE_GRADUAL`）

| 回撤阶段（相对工作高水位 `work_hwm`） | 状态（`circuit_breaker_status` / `stage`） | 总风险权益上限 | 衍生保护动作 |
|---|---|---|---|
| `< 8.0%` | `NORMAL` | 不受 `P0` 截断 | 正常运行（若处于 `10` 日解锁爬坡期，可用系数 `50% -> 100%` 线性爬坡） |
| `>= 8.0%`（`-800 bps`） | `L1_WARN` / `STAGE1_CAP_50` | **`50%`** (`5000 bps`) | 冻结个股 `BP1` 新开仓；`FVO` 正向归零 |
| `>= 11.0%`（`-1100 bps`） | `L1_WARN` / `STAGE2_CAP_25` | **`25%`** (`2500 bps`) | 冻结个股 `BP1` 新开仓；行业先导（若开启）清零；`FVO` 正向归零 |
| `>= 13.5%`（`-1350 bps`） | `L2_LOCKED` | **`10%`** (`1000 bps`)<br>（仅当激活降浓计划时才为 `0%`） | 锁定 **`10` 个交易日**；**强制禁用 `ICE_10`** 并退回 `DEFENSIVE`；`LOW_VOL` 桶置 `REDUCE_ONLY`；不触发黄金静默豁免 |

- **解锁重锚与 10 日爬坡**：`L2_LOCKED` 满 `10` 个交易日解锁当日（`just_unlocked = true`），将控制用工作高水位 **`work_hwm` 重锚为当日可投资净值**（消除旧高水位反复锁死循环），并开启 `10` 日线性爬坡（可用风险预算系数由 `50%` 线性恢复至 `100%`）。
- **双峰值审计铁律**：
  - **真实峰值 `true_peak`（`hwm_nav_cents`）永不重锚**，仅用于展示全周期真实峰值回撤与生命线距离；
  - 两峰值均采用 `buildNavSeries` 单位化份额比消除外部出入金（`CASH_DEPOSIT` / `CASH_WITHDRAW` / `REVERSE`）造成的虚假回撤或摊薄；
  - `v3.4.1` 适用 `PROVENANCE_V1` 强校验（`hwm_basis_version` 区分 `v1-investable-with-wealth` / `v1-investable`、`hwm_prior_event_fingerprint` 与流水印校验）：缺失合法来源的旧锚**不**触发新伪峰、伪回撤或自动解锁，并原样保留尚未过期的既有 `L2_LOCKED`。

### 4.2 `P1` 个股硬止损与趋势离场边界

| 触发条件 | 适用范围 | 动作与原因码 | 关键边界 |
|---|---|---|---|
| **单笔 `-8%` 硬止损** | **仅 `STOCK_BP1`** | `P1_HARD_STOP_8PCT` 全清 | 止损价 `= max(entry * 0.92, min(low_5d, ma20 * 0.97))`（若 `>= entry * 0.99` 则设为 `entry * 0.96`）；**严禁对任何 ETF 触发 `-8%` 硬止损** |
| **`+15%` 浮盈武装** | `STOCK_BP1`（个股）与先导 ETF | 仅上移止损至保本价 | 个股达到 `+15%` 后把硬止损线提高至持仓成本价（`RAISE_STOP_TO_COST_ONLY`） |
| **收盘跌破 `MA20`** | `STOCK_BP1`（无条件） | `P1_MA20_EXIT` 次日离场 | 依据 `POLICY_AMENDMENT_20261124`，个股收盘跌破 `MA20` **不依赖 `+15%` 武装**，次日无条件离场 |
| **ETF 移动止盈** | `p1_etf_trailing_sleeves`（`SECTOR_PIONEER`） | `P1_TRAILING_MA20_STOP` | ETF 仍需浮盈 `>= 15%` 武装后才启用跌破 `MA20` 离场；`v3.4.1` 中底盘 ETF（`CHASSIS_*`）、黄金与国债不进 `P1` |

### 4.3 `P3` `REGIME_ONLY` 低换手对齐与无状态 2 日滑行

1. **`align_due` 触发条件（`align_trigger_mode = REGIME_ONLY`）**：在非 `L2_LOCKED` 下，满足以下任一条件才启动组合对齐（`align_due = true`）：
   - 持有非目标或遗留风险权益持仓（`target_cents === 0 && quantity > 0`）；
   - `effective_regime` / `style` 切换、`fvo` 变动、当日解锁（`just_unlocked`）或当日触发 `P0` 卖出；
   - 任一目标内风险权益槽的 `P0` 后持仓市值与目标差额 `>= 槽位漂移带`：卫星/低波槽位 **`1000 bps`（`10%`）**（`satellite_align_drift_band_bps = 1000`），黄金槽位 **`400 bps`（`±4%`）**（且同时须满足单腿 `>= ¥5,000`）；
   - 仅在 `TREASURY_ETF` 模式下检查国债蓄水池偏离 `>= 1000 bps`；`CASH_EQUIVALENT` 模式下债券偏离恒不触发 `align_due`。
   - **纯风格翻转静默**：当仅风格切换且档位/总预算未变，若各风险槽漂移均 `< 10%`（黄金 `< ±4%`），`align_due = false` 静默零调仓。
2. **无状态双向对齐与 2 日平滑滑行（`align_glide_carryover_bps = 3500`）**：
   - 对齐日汇总所有超配风险持仓的 `excess = Σ max(0, held - target)`（不按漂移带豁免卖出）。
   - 单日卖出总额度：`cap = 0.35 * investableAssets`、`dustDeadband = 0.02 * investableAssets`。若 `excess <= cap + dustDeadband`，当日全部卖出 `excess`；否则当日卖出 `max(cap, excess - cap)`，数学保证至多 **2 个交易日**收敛完成。
   - **优先级与尾仓清扫**：优先卖出 `target === 0` 的非目标/遗留仓（按比例分摊后若剩余市值 `< 2%` 净值，整只清零不留零碎尾仓），余量再按比例卖出超配的目标内持仓。
   - **`P0 + P3-SELL` 同日协同**：当日总卖出额度取 `max(P0 必须卖出额, 平滑卖出额)`（不相加、P3 绝不截断 P0）；同一代码当日最多生成 1 条合并 `SELL` 腿，且当日已有 `SELL` 腿的代码严禁同日买入。
   - **`post-P3-SELL` 买单约束**：`P3-BUY` 买入预算（`buy_headroom`）在扣除当日 `P0/P1/P3-SELL` 之后基于剩余风险额度与真实回笼可用现金计算，严格确保 `post_buy_risk_equity <= target_equity_cap`。

### 4.4 东财 33 只超级 ETF 免五白名单与费率表

#### 东财超级 ETF 免五白名单（共 33 只：`10` 只宽基 + `23` 只行业主题）

- **宽基（10 只）**：`159205.SZ`、`159290.SZ`、`159330.SZ`、`159337.SZ`、`159380.SZ`、`510140.SH`、`530050.SH`、`589060.SH`、`589330.SH`、`589850.SH`
- **行业/主题（23 只）**：`158049.SZ`、`159045.SZ`、`159052.SZ`、`159107.SZ`、`159153.SZ`、`159160.SZ`、`159161.SZ`、`159207.SZ`、`159241.SZ`、`159278.SZ`、`159321.SZ`、`159549.SZ`、`159550.SZ`、`159599.SZ`、`159622.SZ`、`159637.SZ`、`159692.SZ`、`159994.SZ`、`510170.SH`、`515040.SH`、`516150.SH`、`560480.SH`、`588750.SH`（其中 `159207.SZ`、`159549.SZ` 划入 `LOW_VOL` 底盘，`159321.SZ` 为黄金产业股票不替代实物黄金，其余 20 只构成 `V3_SUPER_ETF_SECTOR_PIONEER_CODES`；注：`159558.SZ` 为遗留持仓标的，不在该 33 只免五白名单内，但历史曾以单票优惠档案 `fee-159558-sz-20261117-v2` 备注）。

#### 费率与交易单位对照表（`fees.ts` / `rules.ts` / `v3_offensive_policy_release_v3.4.1.json`）

| 品种类别 | 佣金率（单边） | 单笔最低佣金 | 过户费（双边） | 印花税（仅卖出） | 估算滑点（单边） | 最小下单单位 / 金额下限 | 卖出交收规则 |
|---|---:|---:|---:|---:|---:|---|---|
| **东财超级 ETF（白名单 33 只）** | `0.5 bps` (`0.00005`) | **`0 元`** | `0` | `0` | `5 bps` (`0.0005`) | `100` 份整手，`>= ¥1,000` | 权益 ETF `T+1` |
| **普通 ETF**（含 `518880.SH` 黄金、`159649.SZ`/`511260.SH`/`511010.SH` 债券） | `2.5 bps` (`0.00025`) | **`5 元`** (`500` 分) | `0` | `0` | `5 bps` (`0.0005`) | `100` 份整手，`>= ¥5,000`（`518880.SH` / 债基） | 债券/黄金/规则内跨境 `T+0`；其余权益 `T+1` |
| **沪深主板个股（`STOCK_BP1`）** | `2.5 bps` (`0.00025`) | **`5 元`** (`500` 分) | `0.1 bps` (`0.00001`) | `5 bps` (`0.0005`) | `5 bps` (`0.0005`) | `100` 股整手，`>= ¥8,000` | `T+1` |
| **东财天天宝（`CASH_EQUIVALENT`）** | **`0`** | **`0 元`** | `0` | `0` | **`0`** | — | 现金等价物，计入购买力与可投资资产 |

> 证据边界：上述费率在 `fees.ts` 中 `commission_rate` 与 `commission_min_cents` 的证据等级为 `ASSUMED`（仅基于东财白名单与样本观察），在券商真实交割条款 `CONFIRMED` 前，`fees_verified` 维度保持 `UNVERIFIED`。

---

## §5 盘中执行护栏与最新运行期契约（反映 `c044c71`）

### 5.1 盘中双向执行护栏（`executionGuard.ts` & `middayCheck.ts`）

所有计划腿在盘后生成时携带 `execution_guard`（旧日报缺字段由 `executionGuardForLeg` 按方向与原因码安全回退）：

1. **买入护栏（`DEFAULT_BUY_EXECUTION_GUARD`）**：
   - 相对计划参考价最大追高上限：`max_ref_gap_pct = +2.0%`（`(1.0%, +2.0%]` 为 `CAUTION_NEAR_2PCT`，`> +2.0%` 为 **`SKIP_CHASE_ABOVE_2PCT`** 放弃追高）。
   - ETF 实时溢价上限：`max_etf_premium_pct = +2.5%`；单位净值最大滞后交易日：`max_nav_lag_trade_days = 3`（任一越限为 **`BLOCKED_ETF_PREMIUM_OR_STALE_NAV`**）。
2. **卖出护栏与纪律红线正交拆分（`sellSuspendModeForReasonCodes`）**：
   - **纪律红线（`isDisciplineOnlySellReasonCode`）**：所有 **`P0_*`**（含 `P0_CIRCUIT_BREAKER_LOCK`、`P0_CIRCUIT_BREAKER_12PCT_PREEMPTIVE`、`P0_CIRCUIT_BREAKER_15PCT`、`P0_DRAWDOWN_GRADUAL_CAP`）以及 **`P1_HARD_STOP_8PCT`** **永不暂停**（`executionGuardForLeg` 返回 `null`）。即便与其它原因码合并成 `+` 拼接原因，只要包含任一纪律红线码，整条卖出腿不得套用暂停护栏。（注：`docs/v341-v350-revalidation-checklist.md` 记录了对 `P0_DRAWDOWN_GRADUAL_CAP` 在盘中是否允许推力暂缓需在未来 V3.5 候选合约中显式审定的工程备忘，当前 `executionGuard.ts:132-135` 对全部 `P0_` 前缀在护栏判定层面严格执行永不暂停。）
   - **同锚相干放量突刺（`evaluateCoherentAnchorThrust`）**：同一大盘锚点（`000300.SH` / `000905.SH` / `399006.SZ`）必须**成对同时满足**盘中涨幅 `>= +2.0%`（`anchor_min_gain_pct`）且预估全天量能节奏 `>= 1.30` 倍 20 日均额（`anchor_min_vol_pace`），绝不跨锚拼凑。
   - **标的趋势破位类（`INSTRUMENT_RECLAIM_MA20`：`P1_MA20_EXIT`, `P1_TRAILING_MA20_STOP`）**：仅当同锚相干放量突刺成立 **且** 标的盘中收复 20 日线（`live >= ma20`）时，触发 `SUSPEND_SELL_ON_THRUST_REVERSAL`，暂缓至 `14:45–15:00` 确认。
   - **组合收敛卖出类（`PORTFOLIO_THRUST_HOLD_UNTIL_CLOSE`：`P3_REGIME_ALIGN_TRIM_OVERWEIGHT`, `P3_REGIME_ALIGN_CLEAR_NON_TARGET`）**：当同锚相干放量突刺成立 **且** 标的确认日内真反攻（收复 MA20，**或**日内涨幅 `>= +2.5%` 且为真阳线 `live >= open && live > pre_close`）时，暂缓 `13:00` 卖出（`SUSPEND_SELL_ON_THRUST_REVERSAL`），留待 `14:45–15:00` 尾盘与盘后 `M2_BREADTH_THRUST` 状态机重算。
3. **买腿依赖顺延联动（`middayCheck.ts` B-02）**：
   - 当日报中任一卖出腿在午间触发 `SUSPEND_SELL_ON_THRUST_REVERSAL` 时，所有原本位于 `WITHIN_BUY_ZONE` 的买入腿同步改置为 **`DEFER_BUY_PENDING_SELL_EXECUTION`**（记录 `deferred_by_sell_legs` 与 `defer_reason_zh`），防止卖出未执行而买单先动突破资金与风险预算。
   - 盘中实时风险监测（`monitoring_check`）与执行阻断（`execution_check`）分离：即使处于 `BROKER_UNVERIFIED`，午间防追高、溢价红灯、推力反转等实时监测照常输出，不被静默吞没。

### 5.2 账本完整性方案 B 与 `c044c71` 运行期契约

反映提交 `6e5d14a` 与 `c044c71` 的最新运行期语义：

1. **非阻断默认“假定无新交易”模式（方案 B，`briefReadiness.ts` & `decision.ts`）**：
   - 完整性声明滞后/缺失的 5 类建议性原因集合（`COMPLETENESS_DECLARATION_ADVISORY_REASONS`）：`NOT_DECLARED`、`NOT_CONFIRMED_THROUGH_REPLAY_DATE`、`DECLARATION_AFTER_REPLAY_DATE`、`DECLARATION_RECORDED_LATE`、`DECLARATION_RECORD_TIMING_UNVERIFIED`。
   - 当真实账户已确认（`REAL_ACCOUNT_VERIFIED`）且账本可按目标日重建或具备同日快照（`effectiveDeclarationDisposition`：`blocks = false`）时，上述滞后/缺失**不再**将计划整体置为 `BLOCKED`，而是落入 **`BROKER_UNVERIFIED`** 状态，同时置 `assumed_no_new_trades = true` 并附加 **`ASSUMED_NO_NEW_TRADES_UNCONFIRMED`** 提示（人工可通过 `portfolio-ledger-no-trades` 一步声明无新增成交）；若用户**显式声明** `unreported_trade_risk = true`（`riskBasis === 'explicit'`），则仍硬阻塞执行。
   - **不可越界铁律**：`describeBriefReadiness` 返回的 `can_present_as_executable` **恒为 `false`**，明确区分「策略计划可执行就绪」与「券商实盘购买力/成交/资金到账核验」。
2. **盘后记账不再误锁（`ledger.ts` `recordOne`，`c044c71`）**：
   - 仅当新录入的事实事件发生日落入**已声明覆盖窗口内部**（`reported_events_through IS NOT NULL AND occurred_on <= reported_events_through`，即在已声明期内倒补遗漏流水）时，才自动将 `account_completeness.unreported_trade_risk` 置为 `1`（失效原声明）；盘后正常记录新交易日成交不再破坏既有完整性状态，避免无谓阻塞次日执行。
3. **`researchBundle.ts` 执行资格与 `nav_performance_eligible` 审计边界（`c044c71`）**：
   - **执行数量资格（`execution_eligibility.can_quote_quantity`）**：解耦于 8 项全绿（不再要求 `fees_verified` / `cash_verified` 全为 `VERIFIED`），只要策略门控满足（`gatesSatisfied`）且核心执行身份成立（`account_identity === 'VERIFIED' && ledger_complete === 'VERIFIED' && !declarationBlocks`）即可给出可执行参考数量；
   - **研究立场（`research_stance`）**：计算 `blockingGaps` 时排除非阻塞性的 `account_completeness`（`blocks_execution === false`），避免正常未确认滞后把研究立场误降级为 `INSUFFICIENT_EVIDENCE`；
   - **正式绩效边界（`nav_performance_eligible`）**：严守高标准审计铁律——仅当真实账户已确认、双账对账完全通过（`reconciliation.ok`）、`!unreported_trade_risk` **且** `!recordedLate`（非事后补录声明）时才为 `VERIFIED`；`DECLARATION_RECORDED_LATE` 不阻塞次日执行计划，但净值序列**不得**用于正式绩效归因。
4. **现金蓄水池逐分勾稽不变量（`actionEngine.ts` & `briefReadiness.ts`）**：
   - 日报与就绪检查强制校验：`starting_cash_cents + sell_proceeds_net_cents - buy_outflow_net_cents === ending_cash_cents`，`reconciliation_error_cents` **必须严格等于 `0` 分**；非零误差或起初现金与重放现金等价物（`ledger_cash + wealth`）不一致时直接阻断（`PLAN_CASH_RECONCILIATION_MISMATCH` / `PLAN_START_CASH_MISMATCH`）。

### 5.3 只读技术面辅助上下文（`src/portfolio/technicalContext.ts`）

- **契约与边界**：Schema `ashare-technical-advisory/1.0`，固定声明 `advisory_only: true`、`affects_v341_orders: false`，中文摘要强制附带固定后缀 **`（仅辅助参考，不改变V3.4.1目标）`**。
- **计算口径**：仅消费本地只读前复权（QFQ）日线（满窗口 `130` 根为 `READY`，不足但含 `asOf` 当日棒时降级返回部分可用数值且 `regime_status = 'NOT_READY'`；缺棒/重复日期/缺复权因子一律 `NOT_READY` 不伪造 0）。
- **输出指标**：收盘价、`MA5 / MA20 / MA60` 及突破状态/偏离百分比、5/20/60 日涨跌幅、相对 `000300.SH` 20 日超额收益（`rel_csi300_20d_pct`）、5/20 与 1/20 量比、`RSI14`、`ATR%`、`macd_phase` 及五态技术状态（`UPTREND_CONFIRMED` / `STABILIZING_REBOUND` / `NEUTRAL_RANGE` / `FALLING_KNIFE` / `BREAKDOWN_EXIT`）。在 `dailyReport.ts` 挂于 `technical_context`（基于 `asOf`），在 `middayCheck.ts` 挂于各持仓与计划腿的 `technical_context`（基于 `previousOpenDate` 叠加密时距均线距离与量能节奏）。

---

## §6 已知实证基线、已证伪方向与开放研究议题

### 6.1 已签发基线实证数据与真实口径边界

| 版本 / 臂 | 评估范围与引擎 | 全窗 CAGR / MaxDD / Calmar | IS (`2018-2023`) / OOS (`2024-2026-11`) | `2026H2` 压力 / 统一账户要点 |
|---|---|---|---|---|
| **`v3.3.0`** (`V3_3_0_GRADUAL`, `EXP-V3-11`) | `2018-01-02..2026-10-30` 底盘 RQA ¥69k | `5.29% / -12.30% / 0.430`（Sharpe `0.522`） | ¥100k 全窗 `5.48% / -12.91% / 0.425` | `HEAVY70_69000` `11.20%` / `0` 锁 / `0` 穿线；VBT 全窗 `6.07% / -13.73%` |
| **`v3.3.1`** (`V3_3_1_CLEAN_UPWARD_STICKY`, `EXP-V3-12 R2`) | `2018-01-02..2026-10-30` VBT / 底盘 RQA ¥69k | VBT `5.07% / -12.88% / 0.394`<br>RQA ¥69k `4.70% / -11.46% / 0.410` | VBT IS `2.95%` / OOS `9.58%` (`-10.38%`) | 统一账户 ¥69k 3 组：`9.54% / 10.15% / 9.99%`（TrueDD `-9.05%..-9.00%`）；`LEGACY70_100k` 因无 `QualityCore v2` 出现 45 天穿 `-15%` |
| **`v3.4.0`** (`B1_PIT_ERP_BP_ENVELOPE` + `B3_100K`, `EXP-V3-14`) | `2018-01-02..2026-11-26` VBT / RQA ¥69k & ¥100k | VBT `6.00% / -10.99% / 0.546`<br>RQA ¥69k `5.58% / -8.66% / 0.645` | RQA ¥69k IS `3.05%` / OOS `10.97%`（VBT OOS `12.13% / -6.52% / 1.859`） | `2026H2` `-0.95% / -2.74%`；LOYO 去 2025 `0.521`；6 窗 WF `4/6`；`±5%` 高原最小保留 `90.01%`；统一账户 ¥69k `10.82% / 11.05% / 10.55%`（TrueDD `-5.92% / -6.10% / -6.12%`）；¥100k TrueDD `-9.72% / -8.65% / -12.80%`（`0` 天穿 `-15%`）；`N_cum=44`, `DSR=0.9516`, `PBO_distinct=0.1287`, `PBO_perturb=0.4543` |
| **`v3.4.1`** (`A0_V341_CASH`, `EXP-V3-15` 同口径复核) | `2024-02/07..2026-11-26` 统一账户 ¥69k | —（实验分支全窗初稿曾以 0% 现金替代 `511880.SS` `+1.95%` 年化，已在 `tacticore/cash_yield.py` 修正；详见 `RL-074`） | 统一账户 ¥69k（未计天天宝收益）：`OOS_CASH 11.61%` (vs `v3.4.0 10.82%`), `CORE25 11.34%`, `LEGACY70 11.17%` | 摩擦由 `¥529.74` 骤降至 `¥247.47`，均 `0` 次 L2 锁 |

> **实证与重验证审计披露（`docs/v341-v350-revalidation-checklist.md`）**：
> 1. **原历史回跑边界**：`EXP-V3-13/14`（`2018-01-02..2026-11-26`）原 runner 使用 `TREASURY_ETF` 路由且记录的 `runner_commit` 与当前签发文件之间存在精确依赖缺失（原 runner 原貌精确复跑当前标为 `BLOCKED`）；若在后续引用跨仓修正实现 `C1`（含峰值来源 `9838386`、前瞻重启 `f2b0b7a`、投影估值 `8f1a416`、决策摘要 `9c07314`）与旧实现 `C0` 的对比，`C1 - C0` 属于**工程缺陷修正差分**，绝不能归因为策略 alpha 增量。
> 2. **数值基线核实口径**：`C1` 在不同运行窗口下任何独立回测必须经统一、可复现、无前视的 PIT manifest 锁定后方可作为基准；本仓内已固化且可逐字核验的实证序列为上表 `EXP-V3-11` (`-12.30%` MaxDD / `5.29%` CAGR)、`EXP-V3-12`、`EXP-V3-14` 与 `EXP-V3-15`（`RL-074`）；若参考尚未入主干的独立重放（如报告以 `2018-01-03..2026-11-26` +3.84% CAGR / -12.30% DD 作为真签名 C1 参考基线），在 `2027-02-28` 解冻前须补充完整机器可读收据（含 `runner_commit`、数据快照 SHA-256 与现金收益口径）方可入库冻结。

### 6.2 已证伪方向墓碑（严禁换名或微调重开）

以下方向已在预注册实验或统一账户验证中明确证伪并永久归档为负面证据：

1. **早期宏观策略家族墓碑（`STRATEGY_CATALOG.md` / `STRATEGY_EVIDENCE_REGISTRY.yaml`）**：
   - **`S1`（Global Dual Momentum）**：最大回撤约 `-47%`，100% 目标仓位在真实语义下稳健性不足（`REJECT_S1`）。
   - **`S3A / S3B / S3C`（行业轮动 / 广度门控 / 单轨趋势）**：`S3A` MaxDD `-52.43%` 不敌可用资产等权；`S3B` / `S3C` 虽降回撤 `8.52pp / 10.30pp`，但分别牺牲 `2.64pp / 2.51pp` 年化且 Sharpe / Calmar 未改善。
   - **`S4A`（Inverse-Vol）/ `S8A`（双资产均线择时）/ `S10A`（无杠杆波动率目标）**：`S4A`、`S8A` 未过简单基准；`S10A` 在 RQAlpha 原生回放出现现金拒单且固定分期不过关。
   - **`S4B`（Riskfolio-Lib ERC）**：上游依赖冲突阻塞（由 `skfolio` `S4C` 承接）。
   - **`K` / `A` / `B`（迁移实验对照臂）**：`RL-053`（`transfer_v1` `ACCOUNT_INVESTABLE_ALLOCATION_TRANSFER_V1`）验证的 `H2`（`A2` 趋势倾斜相对静态 `A0`）未通过主风险门槛（最大回撤与 CVaR 均略差，`REJECT`）；`H1`（`A1` 研究对比臂）因语义不可识别关闭。
2. **V3 专项证伪方向**：
   - **`BP2_BREAKOUT`（15 日窄幅放量突破）与高股息低波个股短波段 `10B`**：受 5 元最低佣金、印花税与 T+1 侵蚀，OOS 净期望为负（`BP2` `-0.187%` / `-0.001%`；`10B` 69k `-0.024%`）。
   - **`requireIndustryTop30 = true` 硬门控**：使 OOS 期望由 `+2.329%` 跌至 `-0.131%`。
   - **集中重仓滞后 `-15% -> 15%` L2 与无门控低吸/窄止损**：T+1 下滞后 L2 在 4/5 崩溃窗击穿红线；无门控 6% 网格、MA20 双边频繁波段、10% 窄止损、去掉 `MA60` 斜率过滤接飞刀及去掉折价门（`EXP-V3-04B`）均被证明负期望或亏损扩大。
   - **防御资产短中期 MA 均线择时（`EXP-V3-06`）**：黄金/红利引入短中期均线过滤在震荡市反增摩擦与踏空。
   - **月度 `skfolio ERC` 替换静态低波底盘（`EXP-V3-07`）**：未能同时通过回撤与 Calmar 复杂度门槛。
   - **`B2_IMPLIED_EXPECTATION_TILT`（隐含预期倾斜，`EXP-V3-14`）**：`R69k` `ΔCalmar = -0.0363`、IS/OOS CAGR 双降、交易笔数 `+32.9%`、佣金 `+31.5%`。
   - **`B1_G5_DIAG`（5% 黄金，`EXP-V3-14`）**：`R69k` `ΔCalmar = -0.2310`、IS CAGR 腰斩至 `1.23%`、`2026H2` 恶化至 `-2.64%`。
   - **`v3.5.0` 正交原语 `E1 / E2 / E3`（`EXP-V3-15` `NEGATIVE_NO_V350`）**：
     - **`E1`（撤除 `M2 <15%` 冰点前置的二维相位空间预算）**：`2026H2` 阴跌段假突刺频发，收益由 `-1.79%` 恶化至 `-5.32%`；
     - **`E2`（盾 ⊕ 凸性砍半红利低波底盘）**：同口径损失 `-0.78% ~ -0.89%` 年化且回撤放大 `-1.12pp`；
     - **`E3`（无门槛 `0.35 * excess` 保 β 规范化）**：触发芝诺碎单灾难（`798 -> 3,106` 笔，佣金飙升至 `¥11,794.73`）；
     - 累计多重检验 `N_cum = 65`、`PBO_distinct = 0.5265` 未过 G6，`v3.5.0` 永久不签发。

### 6.3 开放研究方向（仅限冻结期后预注册盲测，不得绕过冻结期）

1. **`P0` 滞回 / 渐进减仓与强制保护边界**：解决 `v341-v350-revalidation-checklist.md` 所列 `OPEN` 项——明确 `P0_DRAWDOWN_GRADUAL_CAP` 在盘中放量推力下是否允许暂缓至尾盘、强制底仓保护边界与各原因码正交优先级；同步推进未来新签发中的 `risk_anchor_evidence = PROVENANCE_V1` 显式能力契约（`docs/v341-risk-capability-inheritance.md`），消除按版本号字符串分派导致的证据断层。
2. **低费率黄金路由与现金模式旧国债融资边界**：评估具备更低费率/免五资格或高流动性替代工具在相同跟踪误差基准下的替换收益 vs 交易成本；以及明确 `CASH_EQUIVALENT` 模式下若账户仍持有遗留国债 ETF，出现资金缺口时自动融资卖出（`BOND_FUNDING`）的净额与部分成交一致性。
3. **`ASSET_BREADTH`（局部资产广度假说，`E4_OPEN_LOCAL`）**：在完整 PIT ETF 生命周期列表（`launch/survivorship` 无前视）基础上，检验可用资产类别广度而非单批 11 只固定行业 ETF。
4. **`SHRINKAGE_MINVAR` / `HRP`（协方差稳定化与层次风险平价）**：作为 `E2/E3` 构造方法，仅在与 `1/N`（`S30`）及静态基准的预注册、低自由度、无选择性上游对照中检验，严禁将其预假设为收益 alpha。
5. **带 `P1` 冷却期的行业先导**：依 `POLICY_AMENDMENT_20261127_V331.md` 保留条件，若未来重审 `20%` `20/60` 混合动量行业先导，必须先在机制上引入 `P1` 离场后的再入冷却期，以根治无状态对齐引擎中的同标反复洗盘环路。
6. **五轨前瞻台账与有界技术叠加门控（`v35ShadowGate`）**：在 `2026-11-30 .. 2027-02-28` 观察期内持续以五轨并行台账积累真实样本外数据；任何未来技术叠加门控（如 5 日企稳宽限、ATR 动态止损、THC 总持有成本门槛）须先补全双仓原型边界缺陷并按独立未用实验 ID 预注册盲测后方可评估。
