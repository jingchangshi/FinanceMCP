# FinanceMCP × TactiCore S5 策略全链路统一规范（SSOT）

> **文档性质**：当前激活单轨主策略 `S5_DOM_HRP_CAP35_CASH v1.0.0`（叠加 P0 执行层低费替代/过渡代理覆盖与 `TRANSITION_GLIDE_K3` 三批渐进过渡滑道）的唯一端到端策略与执行规范（Single Source of Truth）。  
> **治理与溯源标签**：`RETROSPECTIVE_RESEARCH_DIAGNOSTIC_NOT_QUALIFIED_PIT_NOT_PROSPECTIVE_OOS`  
> **正式生产准入状态**：`NOT_APPROVED`（`research_status = FROZEN`；当前 `real-main` 单轨实盘属于显式授权的 `live_override = true` 特批运行）  
> **历史基线关系**：原已签发生产基线 `V3_OFFENSIVE_LOW_FREQ_SYSTEM v3.4.1` 规范已归档于 [V341_STRATEGY_SPEC.md](V341_STRATEGY_SPEC.md)，仅保留用于历史隔离回放与一键紧急回滚；部署与运维操作详见 [S5_DOM_HRP_DEPLOY_GUIDE.md](S5_DOM_HRP_DEPLOY_GUIDE.md)。

---

## §0 文档定位与版本/溯源指纹

### 0.1 权威版本与密码学指纹

| 字段 | 权威值（`submodules/TactiCore` 与 `src/contracts/` 同源校验） |
|---|---|
| `schema_version` | `strategy-release-1` |
| `strategy.id` | `S5_DOM_HRP_CAP35_CASH` |
| `strategy.version` | `1.0.0` |
| `applicability.market` | `CN_ASHARE_EXCHANGE_ETF_DOMESTIC_ONLY` |
| `applicability.environment` | `EASTMONEY_69K_TO_1M_LOW_FREQ_ACCOUNT` |
| **`TactiCore` Canonical Commit** | `4ce7225cca4bc7d09f9baf97fe27eb2d55d8da7c`（`TactiCore/main` @ `4ce7225`） |
| **签名发布件路径** | `submodules/TactiCore/research/ashare/releases/s5_dom_hrp_cap35_release_v1.0.0.json` |
| **Release 文件字节 SHA-256** | `e1d5f628bc7655d1eb22f1993661effde4c78f2f4482ae1ec60036c2829ebb55` |
| **Canonical `content_hash`** | `0bf998c73861072fd537b15e5fbeb5e94dfd377e1721cc9e4eeece3603196628` |
| **`strategy.implementation_sha256`** | `e72ad8e26d15b3bacc8038f1c86da4858a5ce1cdd9f95577dd08409c2ca6aef7`（`tacticore/strategies/domestic_hrp_allocation.py`） |
| **`S5_EXECUTION_OVERLAY_SHA256`** | `c6d32212bcab80a6ad62416e9001b7d450d0f560d53c7a5c7ca2e3c54476a7de`（`src/contracts/s5ExecutionOverlay.ts`） |
| **Golden Parity Fixture SHA-256** | `862e20800a5ca30a0c3842d85db425618b99551054d796ff9e09d443c41972e7`（`research/ashare/releases/s5_dom_hrp_golden_parity_v1.json`） |
| **Validation Summary SHA-256** | `c3b3be1d0687d5421f9a91300d1d0b6f9b1b659ad648a00036d8591369e27464`（`docs/S5_DOM_HRP_VALIDATION_SUMMARY.md`） |
| **Shadow Activation SHA-256** | `5154e44533e3a2eab59c6ba5a2dc286c72562516e70e3235e0e508203d6ae3da`（`research/shadow/s5_dom_hrp_r1/activation.json`） |
| **研究样本起止与数据截止日** | `2014-01-15 .. 2026-12-08`（回顾性 17-ETF `tdx_xdxr` 存活样本，零 QDII） |
| **治理与溯源标签** | `RETROSPECTIVE_RESEARCH_DIAGNOSTIC_NOT_QUALIFIED_PIT_NOT_PROSPECTIVE_OOS` |
| **`research_status` / `production_admission`** | `FROZEN` / **`NOT_APPROVED`** |

> **契约同步门禁**：`node scripts/sync_tacticore_contracts.mjs --check` 强制校验 `src/contracts/generated/s5ActiveBundle.ts` 与上游只读子模块 `submodules/TactiCore` 的签名发布件字节、Canonical `content_hash` 及 `implementation_sha256` 严格一致。

### 0.2 正式准入状态与 `real-main` 单轨实盘特批（`live_override`）

1. **默认 Fail-Closed（`SHADOW_ONLY`）**：由于上游签名发布件的 `production_admission` 保持为 `NOT_APPROVED`（待完成 6–12 个月前瞻影子观察及发行人 PIT 退市基金核验），系统在 `StrategyAdmissionStore` 未对目标 `(account, market, environment)` 签发有效 `GRANT`（或已被 `SUSPEND` / `REVOKE` / 超出有效期）时，默认处于 `SHADOW_ONLY`，报告字段 `can_present_as_executable` 恒为 `false`。
2. **`real-main` 单轨实盘特批语义**：当账户持有运营人显式签发的有效 `GRANT` 许可，且报告数据状态 `status === 'OK'` 且无账户阻断（`!broker_blocked`）时，`admission_status` 切换为 `APPROVED_LIVE`、`can_present_as_executable = true`。
3. **透明特批标记**：只要 `admissionStatus === 'APPROVED_LIVE'` 且上游发布件 `release_production_admission !== 'APPROVED_FOR_ACCOUNT'`，引擎与盘中核验均强制输出 `live_override: true` 及已累积的前瞻影子观察独立交易日数 `prospective_oos_days`（来自 `research.sqlite` 的 `s5_shadow_observations`），明确提示当前属于人工承担前瞻不确定性的单轨特批实盘，绝不伪装为已完成统计显著性认证的正式生产准入策略。

---

## §1 策略定位与设计哲学

### 1.1 核心定位

`S5_DOM_HRP_CAP35_CASH v1.0.0` 是一套**全境内、零 QDII、低换手、月频防御溢流层次风险平价（HRP）**跨资产配置策略，面向人民币 `¥69,000` 至 `¥1,000,000` 级别的低频个人/标准账户设计：

- **无方向预测、极少自由度**：不依赖主观宏观点位判断、行业轮动打分或短期均线择时信号，仅依靠过去 60 个交易日的严格因果收益率协方差与相关性层次结构动态分配风险预算。
- **跨大类低相关分散**：在 A 股宽基权益、高股息红利、实物黄金与境内期货商品（有色金属、豆粕）四个差异化经济维度间配置，利用资产间相关性的自然分层抑制单一市场尾部冲击。
- **内生防御溢流机制**：对任一风险资产施加 **`35%` 硬权重上限**，超出 `35%` 的风险预算**绝不再分配给其余高波动风险资产**，而是直接溢流至防御蓄水池（小资金为现金/天天宝，大资金为 5 年期国债 ETF `511010.SH`）。当权益波动飙升时，低波动资产触发 35% 封顶并自然把组合推入高现金/国债防御状态。

### 1.2 为何选择 Ward HRP + 35% 硬上限防御溢流（已淘汰架构对照）

在同等原生 `rqalpha==6.3.0` 回测口径（`2014-01-15 .. 2026-12-08`，`¥1,000,000` 标准费率 `10bp+5bp` 与 `25bp+25bp` 严苛费率）下，主要备选架构的淘汰原因如下：

| 备选架构 | 典型表现（`2014–2026`） | 淘汰核心原因 |
|---|---|---|
| **趋势门控系列**（`C4–C6`、`D3–D4`） | MaxDD `-9.29%..-9.49%`，但基准费率 CAGR 仅 `6.91%–9.12%`，严苛费率跌至 `4.97%–6.74%` | 在 2018–2023 震荡结构市中频繁“跌破均线卖出、反弹追高买回”，年化换手率高达 **`254.1%–315.8%`**，双向磨损彻底吞噬长期复利。 |
| **无上限境内 HRP**（`F2_DOM_HRP_UNCAP_DB5`） | CAGR `13.33%`，MaxDD `-12.85%`，Sharpe `1.25` | 单资产峰值权重达 **`94.4%`**（P95 **`87.3%`**），实质退化为重仓单一低波资产（黄金）的集中赌注；在黄金 `-3%/年` 均值回归压力测试下 CAGR 损失达 `-1.35%`（`S5` 仅 `-0.93%`）。 |
| **境内等风险贡献 ERC**（`F3_DOM_ERC_CAP35_DB5`） | CAGR `11.44%`，MaxDD **`-33.84%`**，Sharpe `0.86`，2018 年 **`-13.56%`** | `RiskBudgeting(max_weights=0.35)` 将超限权重在优化器内部强行再分配给其他风险资产、总风险仓位恒为 `100%` 且不溢出防御端，导致 2015–2016 早期股灾被迫扛高股仓。 |
| **含 QDII 全球配置**（`F4` / `F5` / `F6`） | `F6` CAGR `11.74%`，MaxDD `-18.27%`，Sharpe `1.09` | `2024-01-02..2026-12-08` 期间 QDII 长期深陷溢价与额度陷阱：纳指 `513100.SH` 均溢 `+5.04%`（峰值 `+25.13%`，`61.41%` 交易日 `>+2.5%`）、标普 `513500.SH` 均溢 `+4.47%`（`71.27%` 交易日 `>+2.5%`）、日经 `513520.SH` 均溢 `+3.30%`（`57.32%` 交易日 `>+2.5%`）。S5 零 QDII 从根源免疫跨境限购与溢价回吐风险。 |

---

## §2 资产池与执行层映射

### 2.1 8 只规范境内风险 ETF（`S5_DOM_HRP_RISK_CODES`，零 QDII）

HRP 信号计算**严格且仅在**以下 8 只规范代码上运行，绝不因执行层替代品或过渡期代理持仓改变任何统计输入：

| 代码 | 名称 | 资产类别 | 组合角色 | 结算 | 60日均额（亿元）\* | 单手金额（100份）\* | 占 `¥69k` 比例\* |
|---|---|---|---|---|---:|---:|---:|
| `510300.SH` | 沪深300ETF | 宽基权益 | A 股大盘核心权益锚 | `T+1` | `66.11` | `¥408.8` | `0.59%` |
| `510500.SH` | 中证500ETF | 宽基权益 | A 股中盘均衡弹性权益 | `T+1` | `44.11` | `¥655.9` | `0.95%` |
| `159915.SZ` | 创业板ETF | 宽基权益 | 高弹性成长科技权益 | `T+1` | `105.78` | `¥235.0` | `0.34%` |
| `510880.SH` | 红利ETF | 红利价值 | 高股息现金流价值防线 | `T+1` | `5.37` | `¥343.0` | `0.50%` |
| `512890.SH` | 红利低波ETF | 红利低波 | 低波动质量红利稳定器 | `T+1` | `8.26` | `¥124.8` | `0.18%` |
| `518880.SH` | 黄金ETF | 商品/黄金 | 上海金实物低相关防御锚 | `T+0` | `39.83` | `¥772.0` | `1.12%` |
| `159980.SZ` | 有色ETF | 期货商品 | 工业金属期货与周期通胀对冲 | `T+1` | `4.85` | `¥187.6` | `0.27%` |
| `159985.SZ` | 豆粕ETF | 期货商品 | 农产品期货低相关独立分散锚 | `T+1` | `3.85` | `¥224.8` | `0.33%` |

*\* 流动性与单手快照取自 `2026-12-08` 收盘核验数据；8 只风险 ETF 单手成本仅 `¥124.8–¥772.0`（占 `¥69,000` 账户 `0.18%–1.12%`），小资金完全具备 100 份整手精细配置可行性。*

### 2.2 2 种防御蓄水池模式（`S5_DOM_HRP_DEFENSIVE_CODES`）

| 模式（`defensive_reservoir_mode`） | 适用资金规模 | 蓄水池载体 | 机制与微结构依据 |
|---|---|---|---|
| **`CASH_EQUIVALENT`**（生产默认） | 小资金（`¥69k–¥100k`） | 可用现金 + 东方财富天天宝自动货基 | `511010.SH` 单手高达 `¥14,171.1`（占 `¥69k` 的 `20.54%`）、`511880.SH` 单手 `¥10,103.4`（`14.64%`），小资金直接买卖国债/货基 ETF 会引发剧烈整手截断与反复交易佣金；天天宝 0 佣金 0 滑点，回测中以 `511880.SH`（银华日利）日总收益作因果代理，并同时以 `0%` 现金收益作底线门禁验证。 |
| **`TREASURY_ETF`**（显式切换） | 大资金（`>= ¥500k–¥1M`） | `511010.SH`（上证 5 年期国债 ETF，T+0） | 通过 CLI `--defensive-mode TREASURY_ETF` 显式启用，单资产超 35% 溢出权重自动配置 `511010.SH`。 |

### 2.3 3 组同指数低费率执行替代品（P0 Execution Overlay）

为消除小资金在普通 ETF 上单边 `2.5 bps` 且最低 `¥5` 佣金的摩擦拖累，`src/contracts/s5ExecutionOverlay.ts`（`S5_EXECUTION_OVERLAY_SHA256 = c6d32212bcab80a6ad62416e9001b7d450d0f560d53c7a5c7ca2e3c54476a7de`）定义了 3 组宽基同指数低费率执行替代映射（均在东方财富 33 只超级 ETF 免五白名单内，单边 `0.5 bps`、最低 `¥0`）：

| 规范信号 ETF | 同指数低费率执行替代品 | 跟踪指数 |
|---|---|---|
| `510300.SH`（沪深300ETF） | `159330.SZ`（东财沪深300ETF） | 沪深 300 指数 |
| `510500.SH`（中证500ETF） | `159337.SZ`（东财中证500ETF） | 中证 500 指数 |
| `159915.SZ`（创业板ETF） | `159205.SZ`（东财创业板ETF） | 创业板指 |

**5 项硬性准入条件**（`buildS5DomHrpReport` 每次生成报告时实时逐项核验并输出于 `substitute_diagnostics`，**必须全部通过**才将买入腿路由至替代品；任一失败则自动回退买入规范主品）：

1. **免五白名单校验**（`super_etf_whitelist`）：替代品在当前账户费率模型中被识别为 `SUPER_ETF`（东财免五白名单）。
2. **双层流动性门槛**（`turnover_ok`）：严格因果过去 20 个有效交易日均成交额 **`>= ¥5,000,000`**（500 万元，`min_20d_avg_amount_cny`），且近 20 日**单日最低成交额 `>= ¥2,000,000`**（200 万元，`min_20d_single_day_amount_cny`；不足 20 日或任一日成交额缺失视为不通过）。
3. **溢价与迟滞护栏通过**（`nav_guard_ok && hysteresis_ok`）：替代品当日通过同日价/净值折溢价护栏（`<= +400 bps` / `+4.0%` 且净值滞后 `<= 3` 交易日），且未处于连续 2 个独立净值日收盘 `<= +150 bps`（`+1.5%`）迟滞解锁锁定期。
4. **稳态净值因果跟踪误差门槛**（`tracking_error_ok`）：
   - **主口径（`te_basis: 'unit_nav'`）**：先剔除替代品上市初期前 **`40` 个交易日**（`exclude_ipo_days = 40`），对过去最多 250 个对齐 `fund_nav` 交易日计算复权单位净值年化跟踪误差 **`<= 1.5%`**（`max_nav_tracking_error_annualized_pct = 1.5`，`sqrt(252) * std`），且有效稳态重合交易日数 **`>= 60`** 天（`min_overlap_days = 60`）。
   - **回退口径（`te_basis: 'close_5d_fallback'`）**：仅当稳态 `fund_nav` 重合交易日不足 `60` 天时启用；同样剔除上市前 `40` 个交易日，按不重叠 5 交易日复权收盘价计算年化跟踪误差 **`<= 3.5%`**（`max_fallback_5d_close_te_pct = 3.5`，`sqrt(252/5) * std`），要求至少 **`12`** 个不重叠 5 日区间（`min_fallback_5d_periods = 12`）。
5. **收盘价-净值微结构偏离护栏**（`close_nav_dev_ok`）：稳态近 250 个对齐日均绝对折溢价 **`mean(|close / unit_nav - 1|) <= 25 bps`**（`max_mean_abs_close_nav_dev_bps = 25`），防止低流动性宽点差 ETF 混入。

**执行一致性与防双买规则**：

- **合并计权**：账户持有的规范主品与替代品按 `canonical_signal_code` 合并计算同一规范资产的当前权重 `currentWeights[canonical]`。
- **严禁双买**：单次调仓中，每个规范资产仅选定唯一的 `selected_buy_code`（替代品合格时为替代品，否则为规范主品），绝不发生同一规范资产同时买入主品与替代品。
- **减仓优先卖非白名单主品**：执行 `REBALANCE_TRIM` 时，固定按 `[规范主品, 白名单替代品]` 的顺序优先减持非白名单规范主品，再减持替代品，自然收敛至低费率持仓结构。

### 2.4 2 只过渡因子代理与独立托管豁免机制

1. **过渡因子代理（`S5_TRANSITION_FACTOR_PROXIES`）**：
   - `159549.SZ`（天弘中证红利低波100ETF）→ 代理 `512890.SH`（红利低波ETF）
   - `159207.SZ`（广发中证智选高股息ETF）→ 代理 `510880.SH`（红利ETF）
   - **承接与退场规则**：仅在账户处于活跃 `TRANSITION_GLIDE` 期间生效。在第 `1 .. K-1` 批中，这两只历史 V3 红利持仓**暂不清退**，其市值合并计入对应规范红利资产的 `currentWeights`（`target_weight` 暂锚定其当前权重），直接抵扣新买额以消除同因子“先卖后买”的无效摩擦；若非末批对应规范红利资产触发净减仓（`REBALANCE_TRIM`），则优先卖出过渡期代理（超额覆盖代理整仓时允许含零股全额清退），再减持规范主品；进入末批（第 `K` 批）且到期时，不再合并计权（`target_weight = 0`），作为 `EXIT_LEGACY` 全额清退（含碎股）并对齐至规范主品 `512890.SH` / `510880.SH`。
2. **独立托管豁免（`ASHARE_S5_UNMANAGED_CODES`）**：
   - 通过环境变量 `ASHARE_S5_UNMANAGED_CODES`（逗号分隔代码）或入参 `unmanagedCodes` 声明的标的被标记为 `is_unmanaged: true`。
   - 独立托管持仓市值从策略托管基数中完整扣除（`managed_assets_cents = total_assets_cents - unmanaged_mv_cents`），`current_weight = null`、`target_weight = 0`，**不参与旧仓清退、不计入 L1 偏离度与 HRP 权重分配**。

---

## §3 信号计算与权重分配算法

### 3.1 严格因果收益率窗口（`src/ashare/etfReturns.ts`）

1. **数据切片**：仅读取 `trade_date <= as_of` 的 `fund_daily` 与 `fund_adj`（前向连续因果复权因子，覆盖除权除息 `category=1` 与拆分/缩股 `category=11/12`），严格剔除 `close <= 0` 或 `vol <= 0` 的无效/停牌日线。
2. **严禁伪造收益**：沿真实交易日主干逐日计算相邻有效复权价之比 `r_t = (close_t * adj_t) / (close_{t-1} * adj_{t-1}) - 1`，**严禁前向填充（ffill）或零填充（0-fill）**；缺失当日 K 线或复权因子即截断相邻收益链。
3. **资产与窗口准入**：
   - 单资产合格条件：`as_of` 当日具备有效行情棒（`has_asof_bar`）与有效复权因子（`has_asof_adj`），且自身累计有效日收益率 `>= 60` 天。
   - 面板对齐条件：对全部合格资产取日收益率交集并截取最近 **`60` 个对齐交易日**（`lookback_trade_days = 60`）；合格资产数量必须 **`>= 4`**（`min_eligible_assets = 4`）。若合格资产不足 4 只或对齐交易日不足 60 天，实盘引擎直接 Fail-Closed（`NOT_READY` / `FAIL_CLOSED`），回测中目标权重退化为 100% 防御蓄水池。

### 3.2 停牌资产局部冻结与交易日历 Fail-Closed

- **交易日历缺失 Fail-Closed**：报告通过 `lastTradingDayOfMonth(ashareDb, asOf)` 判定月末；若 `trade_cal` 未完整覆盖 `as_of` 所在月份（返回 `null`），引擎无条件 Fail-Closed（`status = 'NOT_READY'`、`rebalance_decision = 'FAIL_CLOSED'`、`legs = []`），绝不凭本地星期或猜测触发/跳过月末调仓。
- **停牌资产局部冻结（Partial Freeze）**：当收益面板状态为 `DEGRADED`，且全部不合格资产均为 `as_of` 当日缺失行情（停牌）、同时未停牌合格资产仍 `>= 4` 只时：
  1. 已持有的停牌 S5 资产按 `trade_date < as_of` 的最近有效历史收盘价估值，标记 `suspended_frozen: true`（同时记录警告 `suspended_asset_frozen`），且不对其生成任何买卖腿（对应加减仓计入 `SKIPPED_SUSPENDED`）。
  2. 对未停牌合格资产正常求解 HRP，再将未停牌风险资产与防御蓄水池目标权重统一按缩放系数 `activeScale = max(0, 1 - Σ w_frozen)` 等比缩放，令 `target_weights[frozen] = w_frozen`，严格保持全组合权重之和等于 `1.0`。
  3. 报告状态标为 `DEGRADED`（`can_present_as_executable = false`），提醒人工关注停牌风险。若存在任何持仓完全缺失历史收盘价，则直接 `NOT_READY` Fail-Closed。

### 3.3 Ward 层次聚类 + OLO + 中点二分逆方差算法（`src/portfolio/hrpAllocator.ts`）

对 `N` 只合格风险资产的 `60 × N` 对齐日收益率矩阵执行以下确定性五步流水线（零第三方依赖纯 TypeScript 实现，与 Python `skfolio==1.0.6` 逐位对齐）：

1. **样本协方差与最近正定修正**：计算无偏样本协方差 `Σ`（`ddof = 1`），要求所有资产方差严格为正；若 Cholesky 分解非正定，则对对称相关矩阵执行 Jacobi 特征值分解并将特征值截断至 `>= 1e-13`，重构最近正定协方差 `Σ_PD`。
2. **Pearson 相关距离矩阵**：基于原始样本相关系数 `ρ_ij`，计算度量距离：
   $$d(i, j) = \sqrt{\operatorname{clip}\!\left(\frac{1 - \rho_{ij}}{2},\; 0,\; 1\right)}$$
3. **Ward 层次聚类**：使用 Lance-Williams 递推公式聚合距离最小的簇对 `(A, B)`：
   $$d(A \cup B,\; C) = \sqrt{\max\!\left(0,\; \frac{(n_A + n_C)\,d_{AC}^2 + (n_B + n_C)\,d_{BC}^2 - n_C\,d_{AB}^2}{n_A + n_B + n_C}\right)}$$
4. **Bar-Joseph (2001) 最优叶序（Optimal Leaf Ordering, OLO）**：在聚类树上运行动态规划，在保持树拓扑不变的前提下最小化相邻叶子节点距离之和，生成确定性资产排序 `orderedAssets`（与 `scipy.cluster.hierarchy.optimal_leaf_ordering` 一致）。
5. **中点二分逆方差风险平价**：初始化 `w_i = 1`，对排序列表递归执行中点二分 `mid = floor(len / 2)` 拆分为左子簇 `L` 与右子簇 `R`：
   - 簇内按逆方差归一化权重 $u_k = \frac{1/\Sigma_{kk}}{\sum_{j \in C} 1/\Sigma_{jj}}$ 计算簇方差 $V_C = u^T \Sigma_{C,C} u$；
   - 分配系数 $\alpha = 1 - \frac{V_L}{V_L + V_R}$，令左子簇所有成员权重乘以 $\alpha$、右子簇所有成员权重乘以 $1 - \alpha$；
   - 递归至单叶节点后归一化得原始权重 $w_{\text{raw}}$。

> **跨语言数值一致性验证**：`test/s5-hrp-parity.test.mjs` 对 `test/fixtures/s5_dom_hrp_golden_parity_v1.json` 覆盖的 **`156` 个历史月末日期**（`2014-01-15 .. 2026-11-30`，151 次触发调仓）校验 Python `skfolio==1.0.6` 与纯 TypeScript 实现：**156/156 全部通过**，实测最大绝对误差：原始权重 **`2.776e-16`**（约 `2.78e-16`）、35% 上限权重 `1.943e-16`、防御溢出权重 `3.331e-16`、L1 距离 `4.441e-16`（远严于 `1e-10` 契约容差）。

### 3.4 单资产 35% 硬上限与防御溢流公式

对全部合格风险资产 $i$ 施加硬上限 `max_single_asset_weight = 0.35`（`3500 bps`）：

$$w_{\text{target}}[i] = \min\!\big(w_{\text{raw}}[i],\; 0.35\big)$$

$$w_{\text{def}} = \max\!\left(0,\; 1 - \sum_{i} w_{\text{target}}[i]\right)$$

超限部分**直接进入防御蓄水池**（`CASH_EQUIVALENT` 或 `511010.SH`），绝不按比例回灌至其余风险 ETF。

---

## §4 调仓节奏、执行护栏与三批渐进过渡

### 4.1 调仓节律、死区与决策状态机

1. **常规月频与收盘防早算（`isFinalAshareClose`）**：
   - 信号在每月最后一个交易日 `T` 收盘后生成，次一交易日 `T+1` 执行。
   - CLI 默认收盘交易日由 `isFinalAshareClose`（`src/ashare/freeProviderRouter.ts` & `src/portfolio/cli.ts`）守卫：若当日为上海自然日且北京时间 `< 15:05`，强制回退至前一已收盘交易日，绝不将盘中未收盘价格当作 `T` 日收盘信号。
2. **L1 权重偏离死区**：
   $$\text{L1} = \sum_{k \in \text{Risk} \cup \{\text{Def}\}} \big|w_{\text{target}}[k] - w_{\text{current}}[k]\big|$$
   仅当 `L1 >= 5.0%`（`500 bps`，浮点容差 `1e-12`）才触发常规月度调仓；空仓首次建仓（`needs_initial_entry = true`）无条件触发。
3. **五态调仓决策（`cadence.rebalance_decision`）**：
   - `REBALANCE`：处于 `TRANSITION_GLIDE` 到期批次；或常规月末且满足 `L1 >= 5%` / 首次建仓 / 存在待清旧仓。
   - `EXIT_LEGACY_ONLY`：非月末、无活跃滑道、已持有 S5 风险资产但仍持有非 S5 待清退旧仓时，**仅输出旧仓清退卖腿**而不对 S5 风险仓位做加减仓。
   - `HOLD_OFF_CADENCE`：非月末无待清旧仓，或处于 `TRANSITION_GLIDE` 未到期批次。
   - `HOLD_DEADBAND`：月末但 `L1 < 5%` 且无待清旧仓、无首次建仓需求。
   - `FAIL_CLOSED`：日历不完整、行情/面板致命异常或账本无法回放。

### 4.2 交易单位、金额下限与全清碎股规则

| 腿类型（`action`） | 下单数量规则 | 最小成交额下限 | T+1 / 现金约束处理 |
|---|---|---|---|
| **清退旧仓 / 目标归零全清**（`EXIT_LEGACY` 或 `target_weight === 0` 的 `REBALANCE_TRIM`） | 卖出全部 `sellable_quantity`（**允许含碎股/零股**） | **豁免下限**（不留残尾） | `sellable_quantity === 0` 时记 `SKIPPED_T1_LOCKED` 并提示 T+1 锁仓份额 |
| **常规减仓**（`REBALANCE_TRIM`，`target_weight > 0`） | 按 `100` 份整数手向下取整 | **`>= ¥1,000`**（`min_leg_notional_cny = 1000`） | 低于 ¥1,000 记 `SKIPPED_BELOW_MIN_LEG_NOTIONAL`；整手可卖为 0 记 `SKIPPED_T1_LOCKED` |
| **常规加仓**（`REBALANCE_ADD`） | 按 `100` 份整数手向下取整，按资金缺口降序分配 | **`>= ¥1,000`** | 现金不足逐手递减；降为 0 记 `SKIPPED_INSUFFICIENT_CASH`，降后 `< ¥1,000` 记 `SKIPPED_BELOW_MIN_LEG_NOTIONAL` |

### 4.3 价格追高、同日折溢价、迟滞解锁与每日净值自动刷新

1. **买入追价上限**：`buy_chase_guard_bps = 200`（`+2.0%`），每条买入腿自动标注 `max_buy_price_cny = round4(ref_price_cny * 1.02)`；盘中相对参考价涨幅 `> +2.0%` 触发 `SKIP_CHASE_ABOVE_2PCT`。
2. **境内 ETF 折溢价与净值滞后护栏（执行层覆盖校准）**：
   - 执行层覆盖 `S5_EXECUTION_OVERLAY_THRESHOLDS` 将买入溢价上限从上游签名基线 `250 bps` 校准为 **`etf_premium_guard_bps = 400`（`+4.0%`）**（保持上游 `TactiCore` 签名发布件字节不变），`etf_nav_max_lag_trade_days = 3`（最新单位净值滞后超过 3 个交易日或缺失即拦截 `ETF_NAV_STALE_OR_MISSING`；超 `+4.0%` 溢价拦截为 `ETF_PREMIUM_ABOVE_LIMIT`）。
   - **同净值日期口径（`sameDateNavClose: true`）**：当 `nav_date < as_of` 时，`resolveFundNavPremium`（`src/ashare/etf.ts`）优先读取 `nav_date` 当日收盘价与同日单位净值计算折溢价，消除跨交易日市场涨跌引发的伪溢价误拦截。
3. **连续 2 日迟滞解锁（Hysteresis Lock）**：
   - 检查含 `as_of` 在内的最近 **`5` 个开市交易日**（`HYSTERESIS_WINDOW_SESSIONS = 5`）；一旦窗口内任一日同日口径收盘溢价 `> +400 bps`（`+4.0%`），即激活迟滞锁。
   - 仅当**最近连续 2 个独立净值日**（含 `as_of`）均净值未陈旧且收盘溢价 **`<= +150 bps`（`+1.5%`，`premium_hysteresis_unlock_max_bps`）** 时方解除锁定；否则买入被拦截为 `ETF_PREMIUM_HYSTERESIS_LOCKED`。
4. **每晚盘后全池 10 日净值自动刷新与 450 自然日历史回补**：
   - 日常 `syncEtfForDaily -> syncFundNav` 将 `S5_DOM_HRP_ALL_CODES`（全部 15 只代码：8 只风险 + 2 只防御 + 3 只执行替代 + 2 只过渡代理）作为 `refreshCodes` **无条件逐只刷新**最近 **`10` 个自然日**（`FUND_NAV_REFRESH_WINDOW_DAYS = 10`）的单位净值，严格过滤 `nav_date <= end` 并汇总于 `fund_nav.s5_refresh`，根治非 V3 候选池 ETF 净值滞后触发陈旧拦截的问题。
   - `backfillS5EtfHistory`（`etf-backfill-s5`）默认向前回补至少 **`450` 个自然日（约 `300` 个交易日）** 的 `fund_daily`、`fund_adj` 与分页 `fund_nav`，为稳态 `unit_nav` 250 日跟踪误差与 40 日次新期剔除提供完整本地历史基座。
5. **纯观测“持续溢价缺口追踪”（`premium_gap_tracking`，零权重/下单改动）**：
   - `buildS5DomHrpReport` 在每次报告生成时（**包括 `WAITING`、`HOLD_OFF_CADENCE` 等非调仓日**）对所有在 `as_of` 被折溢价或净值滞后护栏拦截、或存在显著低配缺口（`final_target_weight > 0` 且 `current_weight < effective_target_weight * 0.5`）的规范风险 ETF 运行纯因果（`trade_date <= as_of`）向后回溯（最多 `120` 个开市交易日）。
   - 逐项输出 `consecutive_blocked_trade_days`、`first_blocked_date`、`missed_month_end_rebalances`（统计 `[first_blocked_date, as_of]` 内月末最后交易日个数）、`missed_nav_return_pct`、`missed_price_return_pct`、`tranche_weight_gap` / `final_weight_gap` / `final_gap_notional_cny` 及观测分级 `alert_level`（`PROLONGED_GAP`：连续拦截 `>= 20` 交易日或错过月末 `>= 2` 次；`WATCH`：`>= 10` 交易日或错过月末 `>= 1` 次；其余为 `ACTIVE_BLOCK`），并标注 `observational_only: true`——**绝不改变 HRP 目标权重、35% 上限、+4.0%/+1.5% 溢价/迟滞阈值或委托生成逻辑**。
6. **默认无新增交易事件声明语义（`account.declaration`）**：
   - 在已建立有效账户基线与初始完整性声明、且未显式声明未录入风险的前提下，S5 报告（`account.declaration`）与组合摘要（`event_completeness`）采用 **`policy: 'implicit_no_new_trades_unless_reported'`** 语义：若 `reported_events_through < as_of` 且 `blocks_execution === false`，标记 `implicit_no_new_trades_assumed: true`、`effective_unreported_trade_risk: false`，不阻断执行并抑制陈旧快照噪音提示（无需每日重复确认“无交易”，仅在发生新成交或资金变动时补录）；同时保留原始 `unreported_trade_risk` 字段以维持全量向后兼容，且当用户**显式声明**存在未录入风险（`risk_basis === 'explicit'`）或尚未建立初始声明导致 `blocks_execution === true` 时仍严格阻断执行（`broker_blocked = true`、`can_present_as_executable = false`）。

### 4.4 资金三层隔离与执行时间窗

账本可用资金严格分离为三层，**严禁将天天宝直接混入即时证券购买力**：

| 资金层次与 `funding_status` | 对应方向 | 资金来源口径 | 强制 `execution_window` |
|---|---|---|---|
| `SELL_PROCEEDS` | `SELL` | 现有可卖证券持仓 | `09:15-09:25_OPEN_OR_CONTINUOUS`（先卖后买，开盘竞价或连续竞价优先执行） |
| `CASH_READY` | `BUY` | `<=` 已交收可用现金购买力（`buying_power_cents`，不含天天宝） | `09:30+_LIMIT_AT_OR_BELOW_MAX_BUY`（09:30 后以不高于 `+2%` 限价买入） |
| `FUNDING_DEPENDENT_ON_REDEMPTION` | `BUY` | 超出已交收现金，须动用天天宝/理财余额（`wealth_cents`） | `AFTER_WEALTH_REDEMPTION_LIMIT`（先赎回天天宝确认到账后再限价买入） |
| `FUNDING_DEPENDENT_ON_SELLS` | `BUY` | 须依赖当日卖腿成交后的净回笼资金（`projectedSellNetCents`） | `AFTER_SELL_PROCEEDS_CONFIRMED_LIMIT`（确认前置卖单成交回笼后再限价买入） |

### 4.5 盘中只读核验（`ashare_intraday_midday_check`）

`src/portfolio/middayCheck.ts` 在 `ASHARE_PRIMARY_STRATEGY=s5`（或入参 `strategy: "s5"`）时路由至 `ashare-s5-intraday-midday-check/1.0`（全程严格只读）：

1. **5 项密码学绑定哈希 + 准入状态一致性校验与缓存失效**：读取前序盘后缓存 `s5-<previousOpenDate>.json` 时，必须同时匹配以下 5 项哈希及当前准入状态，**任一不一致立即触发 `brief_stale_invalidated = true` 并现场重算前序 S5 报告**：
   - `strategy.content_hash === S5_DOM_HRP_CONTENT_HASH`
   - `strategy.implementation_sha256 === S5_DOM_HRP_IMPLEMENTATION_SHA256`
   - `strategy.overlay_sha256 === S5_EXECUTION_OVERLAY_SHA256`
   - `account.account_state_hash === priorAccountStateHash`（覆盖 `account_id`、`reported_events_through`、持仓 `[ts_code, quantity, sellable_quantity]`、`cash_cents`、`wealth_cents`）
   - `transition_state_hash === priorTransitionStateHash`（覆盖过渡事件状态与 `anchor_date`）
   - `admission_status === liveS5Policy.admissionStatus`（对外展示时还须同盘后报告核对 `prior_report_id`）
2. **当日已成交份额扣减**：查询 `account_event` 当日未冲正的 `TRADE_BUY` / `TRADE_SELL` 成交记录，按 `(ts_code, side)` 扣减 `executed_today_shares`，输出 `remaining_shares` 与 `ALREADY_EXECUTED` / `PARTIAL_EXECUTED` 判定，避免重复下单。
3. **严格 T+1 可卖份额与实时买腿护栏**：基于当日 `liveReplay` 核验每只持仓的实时 `sellable_quantity`，并对剩余买腿实时计算追高偏离（`+2.0%` 上限）与 ETF 实时溢价（`+4.0%` 上限、净值滞后 `<= 3` 交易日）。

### 4.6 三批渐进过渡方案（`TRANSITION_GLIDE_K3`）

为将存量 V3 主题组合平滑迁移至 S5，避免单日全仓换手的择时冲击，`src/portfolio/s5TransitionGlide.ts` 在 `research.sqlite` 中维护只追加不可变表 `s5_transition_events`（SQLite 触发器硬禁 `UPDATE` / `DELETE`），支持 `START` / `ADVANCE` / `ACCELERATE` / `ABORT` 四类人工运维命令：

1. **三批线性步进公式**：默认总批数 `K = 3`（预设 3 个严格递增计划日 `dates[0..2]`），处于第 `k ∈ {1, ..., K}` 批且 `as_of >= dates[k-1]` 到期时，单步推进系数为：
   $$\text{step} = \frac{1}{K - k + 1} \quad \left(K=3 \text{ 时依次为 } \frac{1}{3},\; \frac{1}{2},\; 1\right)$$
   对每个未停牌规范风险资产 $i$，当批目标权重为：
   $$w_k[i] = w_{\text{base}}[i] + \frac{w^*[i] - w_{\text{base}}[i]}{K - k + 1}$$
   其中 $w^*[i]$ 为当日完整 S5 目标权重，$w_{\text{base}}[i]$ 为锚定基准权重；停牌资产维持当前权重 $w_{\text{cur}}[i]$；防御蓄水池在 `CASH_EQUIVALENT` 下取 $\max(0, 1 - \sum w_k[i])$，在 `TREASURY_ETF` 下同公式线性步进。
2. **锚定日期 `anchor_date` 与 `TRANCHE_EXECUTED_PENDING_ADVANCE` 防重算机制**：
   - `anchor_date` 确定性解析为 `trade_cal` 中 `<= scheduled_date` 的最近开市交易日（无日历时回退 `START` 事件日期）。
   - 当 `anchor_date < as_of` 时，回放账户在 `anchor_date` 收盘的托管权重作为冻结基准 `w_base`（而非使用当日已成交后的 `w_cur`）。因此，当第 `k` 批成交记账后、操作人尚未执行 `portfolio-s5-glide advance` 前，次日重算不会再切出新的 `1/(K-k+1)` 步进；一旦当日 `legs.length === 0`、本批计划清退旧仓已清零且无买入拦截/非微额跳过，派生状态自动标记为 **`TRANCHE_EXECUTED_PENDING_ADVANCE`** 并提示人工运行 `portfolio-s5-glide advance`（**绝不自动推进批次**）。
3. **纯主题旧仓整只降序装箱（`buildLegacyExitSchedule`）**：
   - 启动过渡时，将剔除 S5 规范/替代/防御、因子代理及独立托管标的后的全部纯主题旧仓按市值**降序排列**，采用最小当前总市值贪心装箱整只分配到第 `1 .. K-1` 批（**不拆分单只仓位**，保护 `< ¥20,000` 整仓免受多次最低佣金），且仅持久化 `ts_code` 列表、绝不落库任何派生余额；未到清退批次的旧仓标为 `is_deferred_legacy = true`。
   - 过渡期单批总腿数上限为 `MAX_GLIDE_LEGS_PER_TRANCHE = 10`（超限腿记 `SKIPPED_TRANCHE_LEG_CAP`）。
4. **因子代理承接与末批清退**：第 `1 .. K-1` 批由 `159549.SZ` / `159207.SZ` 承接对应红利权重（非末批触发净减仓时优先减持过渡期代理，再动规范主品），第 `K` 批到期时自动清退全部因子代理并切换至规范红利 ETF。

---

## §5 历史回测证据、P1（S5.1）与路径 B（S6）预注册评估

> **证据声明**：本节全部量化结果均来自原生 `rqalpha==6.3.0` + `skfolio==1.0.6` 历史回溯实验与预注册评估归档（数据严格截止 `2026-12-08`，`reject_count = 0`、`violation_count = 0`），**属回顾性研究诊断，不构成前瞻样本外承诺**。

### 5.1 Native RQAlpha 6.3.0 核心回测总表（`min_leg_notional_cny = ¥1,000`）

- **时间窗口口径**：`2014–26` 为 `2014-01-15 .. 2026-12-08`；`2018–26` 为 V3 对齐窗 `2018-01-03 .. 2026-11-26`；`2020–26` 为全 8 资产成熟窗 `2020-04-01 .. 2026-12-08`。
- **费率与撮合口径**：`T` 日收盘信号 → `T+1` 开盘集合竞价（`SlippageOpenBarMatcher`），100 份整数手，A 股 `T+1`；东财个人费率为白名单 `0.5 bps / ¥0`、普通 `2.5 bps / ¥5` + `5 bps` 单边滑点；标准机构费率为 `10 bps / ¥0` + `5 bps` 单边滑点（严苛压力为 `25 bps + 25 bps`）。

| 账户与防御口径 | 窗口 | CAGR | MaxDD | Sharpe | Calmar | 最差滚动252日 | 年化换手 | 累计佣金 / 拖累 |
|---|---|---:|---:|---:|---:|---:|---:|---|
| **`¥69k` EM（`0%` 现金收益底线）** | `2014–26` | **`12.33%`** | **`-12.57%`** | `1.27` | `0.98` | `-6.75%` | `123.2%` | `¥4,066.2` (`20.0 bps/yr`) |
| **`¥69k` EM（`0%` 现金收益底线）** | `2018–26` | **`10.77%`** | **`-12.57%`** | `1.11` | `0.86` | `-5.46%` | `127.2%` | `¥2,708.2` (`28.1 bps/yr`) |
| **`¥69k` EM（`0%` 现金收益底线）** | `2020–26` | **`13.93%`** | **`-12.56%`** | `1.34` | `1.11` | `-5.30%` | `143.8%` | `¥2,355.4` (`31.6 bps/yr`) |
| **`¥69k` EM（`511880.SH` 现金代理）** | `2014–26` | **`12.76%`** | **`-12.55%`** | `1.31` | `1.02` | `-5.45%` | `123.1%` | `¥4,104.5` (`19.4 bps/yr`) |
| **`¥69k` EM（`511880.SH` 现金代理）** | `2018–26` | **`11.11%`** | **`-12.53%`** | `1.14` | `0.89` | `-5.36%` | `127.2%` | `¥2,709.6` (`27.5 bps/yr`) |
| **`¥69k` EM（`511880.SH` 现金代理）** | `2020–26` | **`13.99%`** | **`-12.56%`** | `1.34` | `1.11` | `-5.28%` | `144.0%` | `¥2,355.4` (`31.6 bps/yr`) |
| **`¥1M` Std（`511010.SH` 国债溢出）** | `2014–26` | **`12.90%`** | **`-12.61%`** | `1.33` | `1.02` | `-5.43%` | `152.5%` | `¥103,951.3` (`31.3 bps/yr`) |
| **`¥1M` Std（`511010.SH` 国债溢出）** | `2018–26` | **`11.37%`** | **`-12.61%`** | `1.16` | `0.90` | `-5.43%` | `156.1%` | `¥48,404.1` (`32.4 bps/yr`) |
| **`¥1M` Std（`511010.SH` 国债溢出）** | `2020–26` | **`13.98%`** | **`-12.61%`** | `1.34` | `1.11` | `-5.43%` | `167.5%` | `¥38,762.0` (`35.0 bps/yr`) |

- **严苛费率与同窗口基准对照（`¥1M` Std，`min_leg = ¥0` 基线）**：
  - `S5` 在 `25bp+25bp` 严苛压力下 `2014–26` CAGR 仍为 `11.68%`、`2018–26` 为 `10.12%`；最差自然年为 `2018`（`¥1M` Std `-0.27%`、`¥69k` EM `-1.66%`）。
  - 同窗口（`2014–26`，`¥1M` Std）对照基准：`B0_S30_STATIC` CAGR `8.88%` / MaxDD `-15.14%` / Sharpe `1.00`；`B1_S4C_ERC_RAW` CAGR `11.62%` / MaxDD `-17.94%` / Sharpe `1.08`。
- **`¥1,000` 单腿下限摩擦效益**：在 `¥69k` EM（`511880.SH`）口径下，将最小单腿门槛从 `¥0` 设为 `¥1,000` 使 `2014–26` 佣金拖累从 `23.0 bps/yr` 降至 `19.4 bps/yr`（`2018–26` 从 `35.0 bps/yr` 降至 `27.5 bps/yr`），且年化收益持平微升。

### 5.2 零前视法医审计与抗过拟合稳健性摘要

| 检验维度 | 核心结果（来源：`S5_DOM_HRP_VALIDATION_SUMMARY.md` & 法医审计归档） |
|---|---|
| **零前视审计** | `VERIFIED_ZERO_LOOKAHEAD`（`lookahead_bugs_found = 0`）；前向递推因果复权最大偏差 `1.12e-06`；全部 `151 / 156` 次触发调仓严格于 `T+1` `open_auction` 执行。 |
| **12 格参数高原** | `lookback ∈ {40, 60, 80, 120}` × `L1 deadband ∈ {0%, 5%, 10%}`（`¥1M` Std `2014–26`）：CAGR **`11.84%–12.92%`**、MaxDD **`-12.63%..-12.17%`**、Sharpe **`1.21–1.33`**、Calmar **`0.97–1.02`**。 |
| **6 窗 Walk-Forward** | `¥1M` Std / `¥69k` EM（`511880.SH`）：`15–16` `16.86% / 16.31%`、`17–18` `3.03% / 2.47%`、`19–20` `21.33% / 20.98%`、`21–22` `5.17% / 5.12%`、`23–24` `13.43% / 13.16%`、`25–26` `13.49% / 12.95%`（6 窗全正）。 |
| **13 年 LOYO** | 逐年剔除 `2014..2026` 任一自然年：`¥1M` Std CAGR Min/Med/Max **`11.72% / 13.09% / 14.09%`**（Sharpe `1.23 / 1.34 / 1.44`）；`¥69k` EM（`511880.SH`）**`11.66% / 12.92% / 14.06%`**；`¥69k` EM（`0%` 现金）Min/Med **`11.30% / 12.46%`**。 |
| **调仓日与 9 资产敏感性** | 月末 / 月初 / 第 10 交易日：`¥69k` EM CAGR `12.76% / 12.66% / 12.48%`（`¥1M` Std `12.90% / 12.78% / 12.55%`）；加入能源化工 ETF `159981.SZ`（9 资产）后 `¥69k` EM 仍为 `12.48%`（`2014–26`）/ `13.31%`（`2020–26`）。 |
| **CSCV PBO** | `S=16` 块、`C(16,8) = 12,870` 组合（`¥1M` Std）：Pool A（F1 12 格高原）`PBO = 0.4129`、OOS* 均值 Sharpe `1.253`；Pool B（8 个独立家族）`PBO = 0.3089`、OOS* 均值 Sharpe `1.168`；两池均满足 `P(OOS Sharpe <= 0) = 0.0000`。 |
| **Deflated Sharpe Ratio** | `N_trials = 40`、`T = 3,134` 日：`¥1M` Std `DSR(Null) = 0.9930` / `DSR(Empirical) = 0.9999`；`¥69k` EM `DSR(Null) = 0.9921` / `DSR(Empirical) = 0.9998`。 |
| **多重检验 Bootstrap** | `10,000` 次 20 日配对圆块自助法：相对 `B0_S30_STATIC` / `B1_S4C_ERC_RAW`，Holm-Bonferroni 校正 **`p >= 0.3784`**（`F1` vs `B0` ΔCAGR `+4.02%`，95% CI `[-0.66%, +9.04%]`），**未达到 `p < 0.05` 统计学显著性**。 |

### 5.3 P1 预注册 `S5.1 / S5B` 评估与 `KEEP_V1_0_0` 否决结论

为检验是否应通过叠加红利组上限、股类总上限、方差平滑、执行阻尼或 4 桶层级结构改进 `S5 v1.0.0`，团队在 `TactiCore@4ce7225` 上执行了严格预注册的 P1 `S5.1 / S5B` 评估（`126 / 126` 组原生 RQAlpha 6.3.0 跑测，`0` 拒单、`0` 违规，主门禁口径为 `¥69k EM 0% Cash`、`<= 2026-12-08`）。规则约定候选必须**同时通过全部 8 项硬门禁（`G1..G8`）**方可晋升，否则裁决为 **`KEEP_V1_0_0`**：

- `G1`：全三窗 CAGR 相对基线 `B` 退化不超 `0.50pp / 0.75pp / 0.75pp`；`G2`：`2014–26` MaxDD 与最差滚动 252 日收益相对 `B` 均不恶化超 `1.00pp`；`G3`：达标各自声明的结构指标；`G4`：参数高原邻居均在 `±0.60pp` CAGR 且 `±1.50pp` MaxDD 内；`G5`：6 窗 Walk-Forward 无单窗落后 `> 2.50pp` 且 Calmar 胜出 `>= 3/6`；`G6`：13 年 LOYO 最小 CAGR 不劣于 `B - 0.75pp`；`G7`：联合池 `CSCV PBO <= 0.40` 且累计 `DSR (N_trials=56) >= 0.95`；`G8`：年化换手 `<= 1.10 × B`。

| 候选方案 | 设计思路 | `¥69k 0%` `14–26` CAGR / MaxDD / Turn | 未通过门禁 | 核心否决原因 |
|---|---|---|---|---|
| `B`（基线） | `S5_DOM_HRP_CAP35_CASH v1.0.0` | `12.33%` / `-12.57%` / `123.2%` | —（对照基线） | 当前规范版本 |
| `C1_DIVCAP` | 红利双兄弟合并上限 `35%` | `12.28%` / `-12.55%` / `119.6%` | `G3`, `G7` | 月间漂移致日频 `P95(div) = 35.90% > 35.5%`；联合筛选池 `PBO = 0.5109 > 0.40` |
| `C2_EQCAP` | `C1` + 5 只 A 股合计上限 `60%` | `12.17%` / `-12.00%` / `117.7%` | `G5`, `G7` | 虽将 MaxDD 压至 `-12.00%` 且过 `G3`（`P95 = 59.88%`），但 6 窗 WF 仅 `2/6` 胜出且 `PBO = 0.5109` |
| `C3_VARBLEND` | 60日/250日方差混合 HRP（`α=0.50`） | `12.29%` / `-12.13%` / `100.4%` | `G2`, `G5`, `G7` | 最差滚动 252 日退化至 `-7.88%`（劣于基线 `-6.75%` 逾 `1pp`），6 窗 WF 仅 `2/6` |
| `C4_EXEC` | 10% 死区 + 50% 半步 + `¥2,000` 下限 | `12.19%` / **`-15.95%`** / `62.3%` | `G2`, `G4`, `G5`, `G7` | 半步滞后导致 2015 暴跌期 MaxDD 恶化至 `-15.95%`，高原邻居剧烈抖动（`-20.89%`） |
| `C5_S5B_SLEEVE` | 4 桶（股/红利/金/商）层级逆波 + 35% 桶上限 | `11.96%` / **`-21.37%`** / `61.0%` | `G2`, `G5`, `G7` | 早期无商品桶导致风险集中，MaxDD 恶化至 `-21.37%`，最差窗落后 `4.81pp` |
| `C6_COMBO` | `C1 + C3 + C4` 组合 | `11.81%` / **`-17.66%`** / `46.4%` | `G1`, `G2`, `G4`, `G5`, `G7` | 多重叠加牺牲收益且放大回撤与高原敏感性 |
| `C0_PHI`（诊断） | 风险权重统一 `×0.85`（15% 永久现金底板） | `10.38%` / `-10.76%` / `103.6%` | （不参与晋升） | `0%` 现金下牺牲 `-1.95pp` 年化仅换取 `1.81pp` MaxDD 缩窄 |

> **最终裁决：`KEEP_V1_0_0`**。6 个候选无一通过全部 `G1..G8`，且 7 策略联合池的 `CSCV PBO = 0.5109` 证实：在现有历史样本上继续叠加股类上限、红利组上限、方差混合或趋势/执行阻尼，无法带来可经受多重检验的结构性提升，反而容易引入过拟合与危机响应滞后。在积累足够前瞻样本前，保持 `S5 v1.0.0` 冻结不变。

### 5.4 路径 B（S6）预注册评估：长债 + 限溢价 QDII + 事前约束与反事实压力审计

为系统检验“加入 10Y/30Y 长债危机压舱石 + 限溢价全球 QDII 分散 + 事前结构上限”能否在不依赖黄金/红利/美股单边顺风的前提下结构性超越 `S5 v1.0.0`，团队冻结预注册协议 `S6_PATHB_PREREG.md`（SHA-256: `aa813bd5304782fd5a2620cad8bd6bde804d898aa0964ea7e14a633b732d180c`，归档于 `data/research-pathb-s6-20261212/`），在全历史 `2012–2026` 16-ETF 净值库（`44,437` 行 NAV，严格截止 `<= 2026-12-08`）上完成 **`111` 组原生 `rqalpha==6.3.0` + `skfolio==1.0.6` 跑测**（`104` 组核心矩阵 + `7` 组 `511090.SH` 30Y 国债补充诊断；全部满足 `reject = 0`、`violation = 0`、`premium_buy_violations = 0`）。

- **QDII 现实溢价陷阱实证（`2024–26`，严格因果滞后净值口径：`T-2` 欧美日 / `T-1` 境内与港股）**：
  - 纳指 `513100.SH` **`63.80%`** 交易日滞后溢价 `> +2.5%`（`P95 = 15.64%`）、标普 `513500.SH` **`72.54%`**（`P95 = 9.76%`）、日经 `513520.SH` **`55.07%`**（`P95 = 9.49%`）；同期 10Y 国债 `511260.SH` 与 30Y 国债 `511090.SH` 均为 **`0.00%`**。
- **核心绩效与反事实压力摘要（主门禁口径 `EM69_ZERO`；`Stress 2` 诚实全球常态化设定：黄金 `1.5%`、红利 `5.0%`、宽基权益 `6.0%`、商品 `4.0%`、美股 QDII `7.5%`、欧/日/港 QDII `6.0%`、10Y/5Y 国债 `2.5%`、现金 `1.75%`）**：

| 策略 | 结构设计 | `EM69_ZERO` `14–26` CAGR / MaxDD / Sh / Turn | `18–26` CAGR / MaxDD / Sh | `24–26` CAGR / MaxDD / Sh | `Stress 2` `14–26` CAGR / Sh / MaxDD | `Stress 2` `20–26` CAGR / Sh | 未通过门禁 |
|---|---|---|---|---|---|---|---|
| `B0` | `S5 v1.0.0` + 因果溢价锁（对照基线） | `12.24%` / `-12.51%` / `1.28` / `119.1%` | `11.16%` / `-12.53%` / `1.15` | `16.37%` / `-12.45%` / `1.47` | `7.79%` / `0.85` / `-13.83%` | `7.70%` / `0.76` | —（基线） |
| `P1` | 境内 `div<=35%` + `eq<=60%` 迭代注水回灌 | `11.54%` / **`-31.63%`** / `0.94` / `121.7%` | `10.55%` / `-19.92%` / `1.00` | `16.15%` / `-12.37%` / `1.46` | `6.68%` / `0.58` / `-35.46%` | `7.17%` / `0.71` | `G2, G3, G4, G6` |
| `P2` | `P1`（85% 风险）+ `15%` 10Y 国债压舱 | `10.63%` / **`-26.39%`** / `1.02` / `106.6%` | `10.21%` / `-15.84%` / `1.12` | `15.73%` / `-10.75%` / `1.66` | `6.13%` / `0.62` / `-31.03%` | `6.97%` / `0.80` | `G2, G3, G4, G6` |
| `P3` | 13-ETF 全球 HRP + 限溢价 QDII（直接现金溢流） | `11.13%` / `-15.00%` / `1.23` / `146.9%` | `10.06%` / `-15.08%` / `1.08` | `16.84%` / `-9.41%` / `1.61` | `7.16%` / `0.82` / `-15.57%` | `7.79%` / `0.81` | `G2, G3, G4, G6` |
| `P4` | 13-ETF 全球 HRP + 10Y 国债溢流 | `11.39%` / `-14.53%` / `1.29` / `146.8%` | `9.71%` / `-13.24%` / `1.11` | `16.06%` / `-8.09%` / `1.70` | `7.16%` / `0.85` / `-15.51%` | `6.95%` / `0.76` | `G2, G3, G4, G6, G8` |
| `P5` | 13-ETF 全球 HRP（90%）+ `10%` 常驻 10Y 国债 | `10.69%` / `-13.48%` / `1.34` / `127.1%` | `9.42%` / `-13.41%` / `1.17` | `15.44%` / `-7.97%` / `1.71` | `6.69%` / `0.87` / `-13.82%` | `6.90%` / `0.81` | `G2, G6` |
| `P6` | `P4` + QDII 桶内溢价替代 + 10Y 国债溢流 | `11.76%` / `-14.59%` / `1.29` / `157.3%` | `10.59%` / `-13.18%` / `1.13` | `17.54%` / `-9.54%` / `1.60` | `7.53%` / `0.86` / `-15.72%` | `8.00%` / `0.80` | `G2, G3, G4, G6` |

- **门禁裁决与独立审计结论**：`6` 个预注册候选 **`0/6` 通过全部 `G1..G8`**（联合池 `CSCV PBO = 0.3674`，平稳块自助法全候选单侧 `ΔCAGR` / `ΔSharpe` Holm-Bonferroni `p = 1.0000`），自动裁决为 **`KEEP_S5_V1_0_0`**（`production_admission = NOT_APPROVED`）。独立 Opus 5.5 审计复核确认以下四项结构性结论：
  1. **注水回灌破坏防御溢流**：将超上限权重重新注水回灌至其余风险权益（`P1` / `P2`）直接破坏 HRP 内生防御溢流机制，导致 `2014–26` MaxDD 恶化至 **`-31.63% / -26.39%`**；而 `P3..P6` 已验证直接防御溢流（`water_fill=False`）仍无法全面跑赢 `B0`。
  2. **限溢价场内 QDII 对小资金净增益趋近于零**：在严格 `+2.5%` 因果溢价锁约束下，`P3/P4/P6` 在 `2014–26` 落后 `B0` 约 **`0.5–1.1pp`**（`-0.49pp .. -1.11pp`），`2024–26` 局部差异完全落在约 `±2.7pp` 自助法置信区间噪声内，且仍暴露于场内高溢价骤降的非对称风险。
  3. **长债常驻压舱等价于策略外降杠杆**：`P5` 牺牲 **`1.55pp`** 年化收益（`10.69%` vs `12.24%`），在 `rf = 2%` 口径下 `2018–26` 夏普反而不及 `B0`（**`0.928` vs `0.949`**），全样本 MaxDD 亦未占优（`-13.48%` vs `-12.51%`），功能上等价于在 S5 外部自行保留无风险现金/债券仓位。
  4. **历史回撤结构归因与研究冻结**：`B0` 历史 `-12.5%` 最大回撤显著受益于早期 5 资产阶段黄金触顶后的高现金溢流（2015 / 2018 年现金占比达 **`45–58%`**）；进入 8 资产成熟期后（`2020–26` 平均现金仅 **`4.4%`**），实盘回撤可能击穿历史 `-12.5%`。因此确立 **`-15%` 运营预警线 / `-20%` 人工复核线**，并在满足预定解冻条件（**累积满 `24` 个月实盘前瞻 OOS，或 QDII 溢价连续 `3` 个月 `< 1%`**）前冻结策略架构研究。

---

## §6 已知局限、主要风险与前瞻预期（诚实披露）

1. **5 资产与 8 资产阶段的现金溢流结构变化及同类集中度**：
   - `B0` 历史上 `-12.5%` 级别的最大回撤显著受益于 2014–2019 年仅 5–6 只资产时黄金触及 35% 上限触发的高比例现金溢流（2015 / 2018 年防御现金占比高达 **`45–58%`**，区间均值 `25.11%`、峰值 `60.07%`）；但在 2020–2026 全部 8 只资产成熟后，红利低波与期货商品吸收了低相关预算，防御现金均值骤降至仅 **`2.91%–4.41%`**（S6 因果溢价锁口径下 `2020–26` 均值为 **`4.4%`**，风险资产常态仓位约 **`95%–97%`**），因此 8 资产期实盘最大回撤存在击穿历史 `-12.5%` 的现实可能。
   - 单资产 `35%` 上限**不约束同因子/同大类合并权重**：在 `2020–2026` 日频诊断（`¥69k EM 0% Cash`）中，红利双兄弟（`510880.SH + 512890.SH`）合并权重 `P95 = 51.71%`、峰值 **`62.33%`**；5 只 A 股权益 ETF 合计权重 `P95 = 72.31%`、峰值 **`80.48%`**（60 日协方差下的权益方差贡献 `P95 = 82.26%`、中位数 `56.80%`）。若未来 A 股红利与宽基在流动性冲击中同向暴跌，策略短期将承受较高权益 Beta 敞口。
2. **月频 60 日波动率的急跌滞后与运营风险阈值（`-15%` 预警 / `-20%` 复核）**：
   - 组合仅在月末按过去 60 交易日统计量调整权重，对突发黑天鹅或 1–2 周内的股金商同步急跌存在 **1–2 个月**的降仓滞后。结合 8 资产期现金缓冲下降的事实，不可将历史 `-12.5% / -12.6%` 视为不可击穿的下限：运营层明确设立 **`-15%` 回撤预警线**（核查仓位、相关性飙升与账户风险承受力）与 **`-20%` 人工复核触发线**（触发人工评估是否于策略外部降杠杆或暂停增量入金，而非盘中临时改写 HRP 参数）。同时，策略架构研究保持冻结，直至累积满 **`24` 个月实盘前瞻 OOS** 或 **QDII 溢价连续 `3` 个月 `< 1%`** 再行解冻评估。
3. **样本外统计显著性尚未达标与回顾性数据偏差**：
   - 历史回测基于截至 `2026-12-08` 的存活 ETF 与重构复权因子，尚未纳入发行人原始 PIT 退市记录；10,000 次配对自助法 Holm-Bonferroni 校正 `p >= 0.3784` 未达 `p < 0.05` 显著性。当前前瞻 OOS 处于早期阶段，`production_admission` 仍为 `NOT_APPROVED`，实盘运行完全依赖 `live_override: true` 的人工特批与持续影子跟踪。
4. **商品 ETF 溢价截断与现金滞留效应**：
   - 豆粕（`159985.SZ`）与有色（`159980.SZ`）等期货商品 ETF 在阶段性申购受限或资金拥挤时可能出现 `> +4.0%` 溢价，触发买入拦截及连续 2 个独立净值日 `<= +1.5%` 迟滞锁定。在锁定解除前，对应目标权重将滞留于现金/天天宝，造成实盘组合与理论 HRP 权重之间的阶段性跟踪误差。
5. **前瞻真实收益预期（严禁外推历史高收益）**：
   - 过去十年叠加了黄金超级牛市与特定红利周期（反事实测试显示黄金年化回落 `-3%/年` 即拖累组合 `0.83%–0.93%` 年化），再叠加 8 资产期权益暴露抬升、实盘盘口冲击与溢价拦截损耗，**本策略合理的前瞻真实名义年化收益预期应审慎锚定在 `6%–9%` 区间，绝不承诺或按 `10%+` 做长期财务规划**。
6. **人工执行与对账不可越界边界**：
   - FinanceMCP 全链路（盘后报告 `ashare_portfolio_s5_report`、盘中核验 `ashare_intraday_midday_check`）严格只读，**永不自动向券商下单**。任何实际调仓前，操作人必须人工核验券商终端真实可用现金、天天宝可赎回额度、T+1 可卖份额与实时盘口深度；交易完成后须及时录入成交事件并更新账户完整性声明。

---

## §7 相关文档与核心代码索引

| 层级 / 分类 | 仓库相对路径 | 职责说明 |
|---|---|---|
| **上游签名契约（只读）** | `submodules/TactiCore/research/ashare/releases/s5_dom_hrp_cap35_release_v1.0.0.json` | S5 `v1.0.0` 签名发布件真源 |
| **上游参考实现（只读）** | `submodules/TactiCore/tacticore/strategies/domestic_hrp_allocation.py` | Python `skfolio==1.0.6` 规范算法实现 |
| **上游验证摘要（只读）** | `submodules/TactiCore/docs/S5_DOM_HRP_VALIDATION_SUMMARY.md` | Batch 1–3 与部署加固实证汇总 |
| **L0 生成契约** | `src/contracts/generated/s5ActiveBundle.ts` | Bottom-Up 自动同步的 S5 签名发布件与哈希常量 |
| **L0 契约再导出** | `src/contracts/s5DomHrpRelease.ts` | S5 发布件 L0 导出入口 |
| **L0 执行层覆盖契约** | `src/contracts/s5ExecutionOverlay.ts` | 3 组同指数替代、2 只过渡代理、5 项替代准入门槛（¥500万/¥200万、稳态 `unit_nav` TE <= 1.5%、`|close/NAV-1| <= 25 bps`）、溢价护栏（+4.0% / +1.5%）与 `S5_EXECUTION_OVERLAY_SHA256` |
| **L2 声明式资产池** | `src/ashare/etfDeclarations.ts` | `S5_DOM_HRP_RISK_CODES`、`S5_DOM_HRP_DEFENSIVE_CODES`、`S5_DOM_HRP_ALL_CODES` |
| **L2 因果收益率面板** | `src/ashare/etfReturns.ts` | 严格 `<= as_of` 复权日收益加载、零填充禁令与 `min_eligible_assets` 判定 |
| **L2 行情/净值与收盘守卫** | `src/ashare/etf.ts`<br>`src/ashare/freeProviderRouter.ts` | `resolveFundNavPremium`（同日净值口径）、`syncFundNav`（S5 10 日全池刷新）、`isFinalAshareClose` |
| **L2 策略准入账本** | `src/ashare/strategyAdmission.ts` | 独立不可变准入账本与 Fail-Closed 校验 |
| **L3 HRP 分配器** | `src/portfolio/hrpAllocator.ts` | 零依赖 TS Ward HRP + Bar-Joseph OLO + 35% 上限防御溢流 |
| **L3 策略政策与准入** | `src/portfolio/s5Policy.ts` | 签名发布件校验、`StrategyAdmissionStore` 查询与 `live_override` 判定 |
| **L3 报告与执行引擎** | `src/portfolio/s5DomHrpEngine.ts` | 月频/清旧/停牌冻结、替代诊断、折溢价迟滞锁、资金三层隔离、影子观察入库 |
| **L3 三批渐进滑道** | `src/portfolio/s5TransitionGlide.ts` | `s5_transition_events` 事件表、线性步进、整只装箱、推进/加速/中止 |
| **L3 盘中只读核验** | `src/portfolio/middayCheck.ts` | 5 项密码学哈希绑定、缓存失效重算、当日已成交扣减与 T+1 实时核验 |
| **L4 CLI 入口** | `src/portfolio/cli.ts`<br>`src/cli/ashareCli.ts` | `portfolio-s5-report` / `shadow-observe` / `admit` / `glide` 命令入口 |
| **契约与数值门禁** | `scripts/sync_tacticore_contracts.mjs`<br>`scripts/collect-forward-pit-snapshot.mjs`<br>`test/s5-hrp-parity.test.mjs`<br>`test/s5-data-parity.test.mjs` | 签名同步门禁、每日 PIT 快照归档、156 日跨语言数值一致性与复权一致性测试 |
| **关联文档** | `docs/S5_DOM_HRP_DEPLOY_GUIDE.md`<br>`docs/chatgpt-private-s5-prompt.md`<br>`docs/V341_STRATEGY_SPEC.md`<br>`docs/strategy-admission.md` | 部署运维与回滚指南、ChatGPT 盘后/盘中提示词、已归档 V3.4.1 规范、准入账本规范 |
