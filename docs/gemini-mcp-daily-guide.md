# Gemini 网页版自定义 MCP 应用接入与定时日报实施指南（V3.4.1）

> **定位**：与本机 `19:30` 自动数据同步管线协同的每日研究与决策终端；完全复用生产级 `/private/mcp` 私有账户端点与 OAuth 2.1 授权服务器，不新建平行服务，不暴露任何敏感明文凭证。

---

## 一、协同架构总览

```text
                       ┌─────────────────────────────────────────────────┐
                       │ 轨道 A（本机自动同步与预计算·19:30 CST）         │
免费多源行情 (TDX/腾讯/东财) ──► systemd (`finance-ashare-daily.timer`)   │
  + 40季 PIT 慢变量 & 国债收益率                                         │
                       │  └─ run-daily-unified.sh                        │
                       │      ├─ 日线/ETF/fund_nav/PIT 慢变量同步         │
                       │      ├─ 热点快照 + 持久化研究快照入库            │
                       │      └─ 预生成紧凑版每日行动简报缓存             │
                       └─────────────────────────────────────────────────┘
                                         │ 共享只读 cache & 账本
                                         ▼
  Gemini 网页版（gemini.google.com）
    ├─ Connected Apps / DevMode（Streamable HTTP + OAuth 2.1）
    └─ Scheduled Actions：
       ├─ 盘后正式日报：每个交易日 20:15 Asia/Shanghai
       └─ 午间盘中检查：每个交易日 11:45 或 12:30 Asia/Shanghai
           │
           │ HTTPS + Bearer Access Token (portfolio:read [research:append])
           ▼
  Caddy（https://share.shijingchang.cn）
    ├─ /.well-known/oauth-protected-resource*   ──► 127.0.0.1:8130
    ├─ /.well-known/oauth-authorization-server* ──► 127.0.0.1:8130
    ├─ /oauth/*                                 ──► 127.0.0.1:8130
    ├─ /private/mcp*（14 个私有账户与研究工具）  ──► 127.0.0.1:8130
    └─ /ashare/mcp* （14 个公开市场只读工具）    ──► 127.0.0.1:8130
           │
           ▼
  FinanceMCP（finance-mcp-ashare 容器，v3.4.1 Tri-Pillar + 东财天天宝防守蓄水池）
    ├─ 盘后快路径：`ashare_portfolio_daily_brief` + `ashare_portfolio_summary`
    ├─ 午间实时检查：`ashare_intraday_midday_check`
    └─ 可选只追加留痕：`ashare_chatgpt_research_record_append` (source='gemini')
                        `ashare_research_thesis_append` / `ashare_research_combined_append`
```

---

## 二、服务端关键协议能力与真实暴露工具清单

### 1. 协议与认证能力（已内建于 FinanceMCP）

1. **Streamable HTTP 协议协商**：
   - `POST /private/mcp` 与 `POST /mcp` 支持 `initialize` 版本协商（`2025-11-25` / `2025-06-18` / `2025-03-26` / `2024-11-05`），CORS 已放行 `Mcp-Protocol-Version` 与 `Mcp-Session-Id`。
2. **OAuth 2.1 双模式认证**：
   - 既支持 ChatGPT / Gemini DCR 无密 PKCE（`token_endpoint_auth_method=none` + `S256`），也支持 Gemini 网页版预注册机密客户端（`client_secret_post` / `client_secret_basic`）。
   - 受控支持 Google 官方回调前缀（如 `https://vertexaisearch.cloud.google.com/oauth-redirect`、`https://oauth-redirect.googleusercontent.com/r/*`、`https://oauth-redirect-sandbox.googleusercontent.com/r/*`、`https://oauth-redirect-test.googleusercontent.com/r/*`、`https://gemini.google.com/*`），并仅在本地密码校验通过后将具体回调地址固化进授权记录。
   - 同时挂载 RFC 9728（`/.well-known/oauth-protected-resource` 及 `/private/mcp` 变体）、RFC 8414（`/.well-known/oauth-authorization-server` 及 `/private/mcp` 变体）与 `/.well-known/openid-configuration`。
3. **Gemini 一等研究源（`source = 'gemini'`）**：
   - 调用 `ashare_chatgpt_research_record_append` 时传入 `source: 'gemini'`，服务端自动生成 `GEMINI-YYYYMMDD-...` 只追加研究日志（需关联持久化的 `BUNDLE-...` `report_id`），可继续调用 `ashare_research_thesis_append` 与 `ashare_research_combined_append` 形成联合研究记录，并在 `ashare_research_eval` 中按 `gemini` 层独立评估（与 `chatgpt`、`hermes` 共用每日 20 条外部写入配额）。

### 2. `/private/mcp` 私有端点真实可用工具（共 14 个）

> 生产容器 `FINANCE_TOOL_PROFILE=ashare_daily`，`/private/mcp` 仅暴露以下 14 个私有账户/研究工具（11 只读 + 3 只追加）。严禁编造任何未列出的工具名。

| 工具名 | 权限 Scope | 精确参数 | 定位与调用建议 |
|---|---|---|---|
| `ashare_portfolio_daily_brief` | `portfolio:read` | `account_id?`, `as_of_trade_date?` | **晚间定时任务首调（毫秒级）**：直接读取预生成的 `v3.4.1` 紧凑日报，含三支柱诊断（`v3_cockpit.three_pillar_cockpit` / `market_regime` / `fundamental_regime` / `fvo`）、`router` 熔断水位、`principal`、`first_section`、`execution_plan`（含整手股数与实算佣金）、`holdings`、`cross_border_monitor`、`stock_swing_candidates`、`align_summary`、右侧修复档前瞻监控（`v3_cockpit.right_side_inflection_watch`：近 10 日双冰点底座是否上膛、下一交易日触发复苏所需的站上 20 日线占比与全市场成交额门槛、触发后 40%/50% 目标权益、以及前瞻偏移解锁状态）与 `data_quality` |
| `ashare_portfolio_summary` | `portfolio:read` | `account_id?`, `as_of_trade_date?`, `snapshot_id?`, `include_checks?` | **晚间必调补充（轻量只读）**：读取 `real-main` 真实持仓、可用现金（`cash_cents`）、理财（`wealth_cents`）、总资产及对账核验明细，用于校验 T+1 资金与 `daily_brief` 未就绪时兜底 |
| `ashare_intraday_midday_check` | `portfolio:read` | `account_id?`, `extra_codes?` (最多10只) | **午间/盘中检查专用（纯只读）**：实时拉取腾讯行情，核对沪深300/中证500/创业板指温度、按工作高水位计算的实时净值与三档回撤缓冲（`-8%/-11%/-13.5%`）、昨夜买单高开防追（`>+2%` 放弃）、跨境 ETF 实时溢价红灯（`>+2.5%` 或净值滞后 `>3` 日禁买）、双向盘中护栏（防御性卖出在收复 20 日线且双锚放量推力反转时标记“推力反转暂停”，等 `14:45–15:00` 收盘确认）及持仓止损线 |
| `ashare_research_snapshot_get` | `portfolio:read` | `account_id?`, `record_id?`, `as_of_trade_date?` | **只读查询持久化 VPS 快照**：无参调用仅返回元数据清单（含 `bundle_id` 如 `BUNDLE-YYYYMMDD-...`，轻量不超时）；传入 `as_of_trade_date` 或 `record_id` 会同时返回完整 `frozen_payload` |
| `ashare_investment_research_bundle` | `portfolio:read` | `account_id?`, `as_of_trade_date?`, `max_candidates?` (`1..20`) | 全量投资研究事实包（含 `report_id`、`persisted_snapshot`、`etf_penetration`、`hotspot_research` 等，实时重算且体积较大，常规定时任务避免首调以免超时） |
| `ashare_portfolio_daily_report` | `portfolio:read` | `account_id?`, `as_of_trade_date?`, `snapshot_id?`, `max_actions?` (`0..3`), `categories?` | 实时重算完整收盘日报（全市场库上耗时数分钟，聊天/定时任务优先用 `ashare_portfolio_daily_brief`） |
| `ashare_etf_candidates` | `portfolio:read` | `as_of_trade_date?`, `categories?`, `limit?` | 适格 ETF 动态研究候选与覆盖率/流动性/跟踪质量筛查 |
| `ashare_portfolio_benchmarks` | `portfolio:read` | `account_id?`, `start_date?`, `end_date?` | 对照基准比较（沪深 300 / 固定多资产篮子 / 初始五只不交易） |
| `ashare_portfolio_scenario` | `portfolio:read` | `action` (`hold`\|`sell-buy`), `account_id?`, `snapshot_id?`, `sell_code?`, `sell_shares?`, `buy_code?`, `as_of_trade_date?`, `mode?` (`server`\|`research`), ... | 只读确定性换仓情景测算（费用、整手与压力损失） |
| `ashare_portfolio_decision` | `portfolio:read` | `action` (`hold`\|`reduce`\|`sell-buy`\|`no-action`), `account_id?`, `snapshot_id?`, `sell_code?`, `sell_shares?`, `buy_code?`, `buy_kind?` (`etf`\|`stock`), `as_of_trade_date?`, ... | 条件化配置四路比较工具 |
| `ashare_research_eval` | `portfolio:read` | `account_id?`, `as_of_trade_date?`, `horizon?` (`1..252`) | 三层×六项指标前瞻研究价值评价（仅只读） |
| `ashare_chatgpt_research_record_append` | `portfolio:read` + `research:append` | `report_id`, `as_of_trade_date`, `independent_judgement`, `final_conclusion`, `source?` (`'gemini'`), `account_id?`, `idempotency_key?`, `corrects_record_id?`, `additional_evidence?`, `counter_evidence?` | 只追加 Gemini 独立研究判断（`report_id` 须填持久化 `BUNDLE-...` 且与 `as_of_trade_date` 匹配） |
| `ashare_research_thesis_append` | `portfolio:read` + `research:append` | `parent_record_id`, `target`, `direction` (`bullish`\|`bearish`\|`neutral`\|`conditional`\|`evidence_insufficient`), `horizon` (`scalp`\|`intraday`\|`swing`\|`position`\|`long_term`\|`unspecified`), `baseline_assessment`, ... | 只追加结构化研究判断单元（挂接在已有研究记录之下） |
| `ashare_research_combined_append` | `portfolio:read` + `research:append` | `as_of_trade_date`, `account_id?`, `vps_record_id?`, `chatgpt_record_id?` | 只追加生成并冻结 VPS + 外部研究联合判断 |

> **附：`/ashare/mcp` 公开端点只读工具（共 14 个，仅查公开市场缓存，不含任何账户数据）**  
> `ashare_data_status`、`ashare_daily_report`、`ashare_watchlist`、`ashare_stock_analysis`、`ashare_sector_rank`、`ashare_factor_snapshot`、`ashare_stock_history`、`ashare_financial_data`、`ashare_market_data`、`ashare_stock_basic`、`ashare_etf_quotes`、`ashare_etf_status`、`ashare_hotspot_sectors`、`ashare_hotspot_opportunities`。

---

## 三、Gemini 网页版接入步骤

### 1. 本机获取或预置 OAuth 凭证

在本机可通过 CLI 管理私有 OAuth 客户端（所有密钥哈希存储于 `/private/oauth.sqlite`，明文凭证只落本机私有目录，绝不入库 git）：

```bash
# 查看已注册客户端
docker exec finance-mcp-ashare node build/ashare/cli.js oauth-client-list

# 为 Gemini Web 创建专用机密客户端（仅当需要轮换或新增时运行）
docker exec finance-mcp-ashare node build/ashare/cli.js oauth-client-create \
  --name "Gemini Web" \
  --redirect-uri "https://vertexaisearch.cloud.google.com/oauth-redirect,https://oauth-redirect.googleusercontent.com/r/*,https://oauth-redirect-sandbox.googleusercontent.com/r/*,https://oauth-redirect-test.googleusercontent.com/r/*,https://gemini.google.com/*"
```

若已在本机生成，私有凭证保存在：
`/home/jcshi/.local/share/ashare-private/gemini-oauth-client.json`

### 2. 在 Gemini 网页版注册自定义 MCP 应用

1. 打开 `https://gemini.google.com`（或调试工作台 `https://gemini.google.com/devmode`）。
2. 进入 **Settings > Connected Apps**（或 Developer Mode 下点击 **+ Create new**）。
3. 填写自定义 MCP 服务端点：
   - **MCP Server URL**：`https://share.shijingchang.cn/private/mcp`
   - **Transport**：`Streamable HTTP`
4. 认证配置：
   - 若 Gemini 自动走 OAuth Discovery / DCR，可直接点击连接并在弹出的授权页输入部署密码（对应容器环境变量 `ASHARE_OAUTH_LOGIN_PASSWORD`）完成授权；
   - 若界面要求手动填写凭证，展开 **Additional settings > Show more**，填入 `gemini-oauth-client.json` 中的 `client_id` 与 `client_secret`；
   - **Scope**：`portfolio:read research:append`（如需纯只读可仅填 `portfolio:read`，但只读授权无法回写 Gemini 独立研究判断）。
5. 授权成功后，在对话中用 `@<你的应用名称>` 调用 `ashare_portfolio_daily_brief` 与 `ashare_portfolio_summary` 校验可正常读取 `v3.4.1` 快照与 `real-main` 持仓。

---

## 四、Gemini Scheduled Actions（盘后定时日报，v3.4.1）提示词模板

在 Gemini 网页版侧边栏 **Scheduled Actions** 新建每日排程：
- **建议时间**：每个交易日 **`20:15` Asia/Shanghai**（说明：本机 `19:30` 自动流水线同步完当日多源收盘、场内基金净值与 40 季预热慢变量，并约于 `19:45–20:10` 完成紧凑简报缓存生成；`20:15` 触发可毫秒级直读最新 `v3.4.1` 简报）。

直接复制以下提示词粘贴至 **Scheduled Action**：

```text
请通过已连接的 FinanceMCP 私有 MCP 应用，严格按 V3.4.1 三支柱策略体系完成今日 A 股账户盘后复盘并输出纯中文日报：

【一、强制工具调用顺序（严禁编造数据与不存在的工具）】
1. 首调 `ashare_portfolio_daily_brief`（省略 account_id，默认最近已收盘交易日），获取三支柱诊断、档位路由、目标对齐、执行清单与数据质量。
2. 再调 `ashare_portfolio_summary`（传 `include_checks: true`，省略 account_id），获取真实账户当前现金、理财、总资产、逐只持仓及账本核对状态，用于校验 T+1 资金流向。
3. 异常兜底：
   - 若 `ashare_portfolio_daily_brief` 返回未就绪或数据不足，请诚实报告其返回的最新缓存日与最新市场报告日及缺口原因，仅结合 `ashare_portfolio_summary` 说明当前已核对持仓与现金，提醒于 20:15 后重试，严禁伪造当日行情、指标或动作股数。
   - 若任一工具调用报错或超时，必须如实说明具体失败环节，仅陈述已成功获取的事实，严禁补猜数字。
   - 正常定时任务无需调用耗时的全量研究包或重算日报工具；仅当需要回写研究留痕且已取得写入授权时，先无参调用 `ashare_research_snapshot_get` 获取当日持久化快照编号。

【二、V3.4.1 策略规则核验基线（用于校验数字与逻辑，禁止改写服务端计算结果）】
1. 仓位结构（40% 全天候核心 + 60% 动态卫星）：
   - 40% 核心底盘：15% 免五红利低波（159549.SZ 与 159207.SZ 各 7.5%）+ 10% 被动实物黄金（518880.SH，启用 ±4% 宽容忍带即 6%–14% 且主动调仓单腿需达 5,000 元以上）+ 15% 防御蓄水池（v3.4.1 起默认停泊东财天天宝等 T+1 现金等价物，按 0 佣金、0 滑点计；159649.SZ 国债 ETF 自动买入已关闭，已持有国债 ETF 不强卖亦不补仓；如需恢复场内国债蓄水池须显式切换为国债 ETF 模式）。
   - 60% 动态卫星：全面进攻满配下最高 60%，价值桶（159330.SZ > 530050.SH > 510140.SH）与成长桶（159205.SZ > 159337.SZ > 589850.SH > 159290.SZ > 589060.SH > 589330.SH）各选 1 只且仅向高优先级升级粘性保留；达标后叠加主板个股。
2. 三支柱与控撤规则：
   - 技术面五档水位：全面进攻 85% / 震荡结构 60% / 宽度推力复苏 40% / 极寒 15 日阻尼地板 35%（全市场站上 60 日线低于 10% 触发 15 日窗口）/ 常态空头防守 25%（严禁非冰点半山腰接飞刀）。档位名称（`regime_label_zh`）只含档位名，不再携带百分比；仓位上限一律以返回中的 `target_equity_pct` 为准。
   - 基本面双重确认极值包络（756 日滚动风险溢价分位与市净率倒数分位，含 5% 滞回带）：极度低估（分位同时达到 80% 与 70%，回落至低于 75% 或 65% 退出）时抬升为冰点 42.5% / 复苏 50% / 结构 65% / 进攻 85%；极度泡沫（双分位均低于或等于 15%，回升至高于 20% 退出）时削顶为进攻 70% / 结构 50% / 复苏 40% / 冰点 35% 不抬升；常态中性透传技术档位；常态空头防守无论估值一律维持 25%。
   - 未来预期（第三栏边界）：国债十年减一年期限利差与季报盈利改善扩散度仅作只读宏观诊断展示，绝不参与自动下单；主观总权益偏移仅允许纯标量（默认 0、幅度 ±10% 以内、有效期不超过 20 个交易日且须附证伪条件；回撤达 8% 或处于极度泡沫时正向偏移强制归零；近 60 日净归因低于或等于 -1.5% 时带宽减半至 ±5%）。
   - 右侧修复档前瞻监控（只读诊断，不参与自动下单）：读取 `v3_cockpit.right_side_inflection_watch`，用纯中文说明近 10 日双冰点底座是否上膛、下一交易日触发宽度推力复苏所需的站上 20 日线占比与全市场成交额门槛、触发后目标权益仓位（常态 40%、极端低估 50%），以及前瞻偏移治理读数（生效偏移、允许带宽 ±10% 或减半后的 ±5%、正向偏移是否解锁及阻塞原因）。若已上膛，必须明确写出“若次日广度与量能达标将直接切入右侧修复档，严禁在低位情绪化清仓”。
   - 两段渐进控撤：以工作高水位计算回撤，-8% 降至 50%（冻结个股开仓）、-11% 降至 25%、-13.5% 触发第二级熔断锁仓 10 个交易日并压至 10% 硬生命线（同时禁用极寒阻尼；解锁后重锚工作峰值并 10 日爬坡；历史真实最高峰永不重锚）。原半导体设备基金降浓计划已永久取消。
3. 低换手、集中度与个股门槛：
   - 档位与有效预算未变时，纯风格翻转且卫星漂移低于 10%、黄金未越 ±4%、国债未越 ±10% 保持静默零调仓；保留单日 35% 平滑收敛与 2% 以下零碎清零。
   - 单只行业主题基金不超 20%，单只主板个股不超 18%；可投资净值低于 100,000 元时主板个股严格休眠；净值回升至 95,000 元及以上时，下达首笔个股委托前必须用最新前瞻样本复核高质量精选第二版（年化扣非净资产收益率大于 6%、基本每股收益为正、经营现金流与净利润比不低于 50%、每股净资产为正、严格公告日过滤且账龄不超过 550 日）的胜率与期望。
   - 参数冻结期：2026 年 11 月 30 日至 2027 年 2 月 28 日期间参数锁定，按既有规则执行并记录五轨前瞻台账。
4. 东方财富真实费率与交收红线：
   - 深市白名单超级基金佣金万 0.5 免 5 元低消（单笔门槛 1,000 元）；普通基金及沪市非白名单品种（含 518880.SH 黄金与 159649.SZ 国开债）佣金万 2.5 最低 5 元（主动调仓单腿需达 5,000 元以上，控撤强压或清仓除外）；主板个股佣金万 2.5（最低 5 元）加卖出印花税万 5 与过户费万 0.1（单笔建仓 8,000 至 13,000 元，-8% 硬止损、+15% 上移保本、收盘跌破 20 日线次日离场）。
   - 跨境品种场内溢价高于 +2.5% 或净值滞后超 3 个交易日严禁买入。

【三、输出格式与绝对语言红线】
1. **绝对零英文枚举泄漏**：报告正文中必须 100% 使用自然中文，严禁输出任何英文状态码、策略标识、蛇形命名或全大写枚举词（例如禁止出现 ACTIONABLE、NO_ACTION、DATA_INSUFFICIENT、NEUTRAL、ICE_10、EXTREME_UNDERVAL、EXTREME_BUBBLE、DEFENSIVE、STRUCTURAL、OFFENSIVE、RECOVERY、CORE_40、FVO、B1、B2、BP1、L1、L2、P0、P3、snake_case 等）。允许保留的仅有证券代码（如 159549.SZ）及自然中文里的常用缩写“20日线/60日线/T+1/10年期”。
2. **报告必须严格按以下四部分输出**：
   - **一、三支柱诊断（今日收盘总览）**：依次用【技术面】【基本面】【未来预期】三栏给出精确指标与中文结论（含双锚位置、站上 60 日线占比、是否处于 15 日极寒阻尼窗口及剩余天数、近三年风险溢价与市净率分位、低波股息率、十年减一年国债期限利差、季报盈利改善扩散度与主观总权益偏移值）。
   - **二、当前真实持仓与合规检查**：列出总资产、可用现金、理财、距 100,000 元初始本金差额与回本所需涨幅、工作高水位与当前回撤、距第一级警戒（-8%）与第二级熔断（-13.5%）缓冲、逐只持仓数量/市值/权重/摊薄成本，以及单行业上限、个股休眠门控、参数冻结期与对账状态核查。
   - **三、明日可执行整手买卖清单**：
     - 严格依据系统执行清单逐笔列出：操作顺序、买卖方向、代码与名称、整手股数或份数、参考收盘价、预估成交额、实算交易费用（佣金/印花税/过户费）、触发条件与失效条件（如次日高开超 +2% 不追高、跨境溢价红线）。
     - **资金与 T+1 交收校验**：明确核算“现有可用现金 + 明日先卖后买回笼资金”是否足以覆盖全部买单成交额与费用，并提示实际下单应“先卖后买”。
     - 若系统无调仓信号，**必须明确写明“明日静默保持，零调仓”**，并列出后续触发调仓或防线盯盘的具体阈值。
   - **四、反证、数据质量与风险提示**：指出当前行情/净值/对账中的任何滞后或反证依据，说明冻结期内只记录、不主观调参的纪律边界。

【四、可选：研究判断写回（仅当具备写入权限且本日已存在持久化快照时执行）】
- 若已获取本日持久化快照编号（`BUNDLE-...` 格式），且你的授权包含写入权限，请在生成上述完整日报后，调用 `ashare_chatgpt_research_record_append` 传入 `source: "gemini"`、`report_id`（填持久化快照编号）、`as_of_trade_date`（今日交易日 `YYYYMMDD`）、`independent_judgement` 与 `final_conclusion`；随后可视情况调用 `ashare_research_thesis_append` 与 `ashare_research_combined_append`。若当前授权仅为只读或无持久化快照，跳过此步并在文末简要注明。
```

---

## 五、午间盘中定时检查任务（下午执行与风控核对，v3.4.1）

与晚间 `20:15` 盘后正式日报互补，可在 Gemini 网页版 **Scheduled Actions** 新增一条午间排程：
- **建议时间**：每个交易日 **`11:45` 或 `12:30` Asia/Shanghai**（此时早盘已收盘、腾讯午盘快照已固定，留出 30～75 分钟思考下午挂单）；
- **复用连接**：同一个已授权的 `https://share.shijingchang.cn/private/mcp` 应用（无需重新配置 OAuth）；
- **纪律边界**：纯只读核对工具 `ashare_intraday_midday_check`，不写库、不生成前瞻评测记录，不在 13:00 因盘中短暂破位盲目市价情绪化割肉（常规均线破位与收盘防线确认仍待 `14:45–15:00` 尾盘确认）。

粘贴以下提示词到午间 Scheduled Action：

```text
请通过已连接的 FinanceMCP 私有 MCP 应用执行今日 A 股 V3.4.1 午间盘中检查，用于指导下午交易与尾盘风控（全程纯中文输出，禁止暴露任何英文状态码或蛇形命名字段名）：

1. 直接调用 `ashare_intraday_midday_check`（省略 account_id）。
2. 若返回显示今日为非交易日，仅简短回复“今日非交易日，下一交易日为 YYYY年MM月DD日，下午无操作”即可结束。
3. 若返回显示实时行情获取失败或工具报错，诚实说明具体原因，严禁自行编造午盘价位或涨跌幅。
4. 当状态正常时，严格基于工具返回的真实数据输出简明午间中文决策简报，依次回答四件事：
   - **大盘温度与下午总原则**：沪深 300 / 中证 500 / 创业板指午盘涨跌与预估全天量能比，是否触发单日极端暴跌预警（双锚跌幅超 3.5%）。
   - **账户实时安全垫**：按午盘价重估后的可投资净值与总资产（东财天天宝等理财在现金等价物口径下并入可投资净值，不得再单独剔除）、实时工作高水位回撤（工作峰值缺失时才回退真实峰值）、距两段渐进控撤三档缓冲（第一档 -8% 权益上限压至 50% / 第二档 -11% 压至 25% / 第三档 -13.5% 熔断锁仓并压至 10% 生命线）的缓冲空间；同时披露真实峰值回撤作为展示口径。
   - **昨夜预案下午执行判定（双向盘中护栏）**：逐笔核对昨夜计划单——凡买入标的相对昨夜参考价涨幅 > +2% 一律标明“放弃追高”，跨境基金实时溢价 > +2.5% 或净值滞后 > 3 日一律标明“溢价红灯禁买”；防御性卖出（回撤压降、目标对齐、均线离场）若返回“推力反转暂停”状态，必须明确写出“等 14:45–15:00 收盘确认后再执行”，不得在午间按现价直接卖出；硬止损与熔断清零不适用该暂停。若存在先卖后买调仓单，按午盘现价估算回笼资金并提醒先卖后买顺序与整手门槛（普通/沪市品种单腿需达 5,000 元以上）。
   - **尾盘防线预演（14:45 重点盯盘价位）**：逐只列出持仓当前的风控参考价（如个股 -8% 硬止损位与 20 日均线位、组合第二级熔断生命线净值）。明确提示：常规均线或支撑位破位、防御性卖出与推力反转暂停均需等 14:45–15:00 收盘前确认，不在 13:00 盲目市价情绪化止损，也不在午间诱空时卖在日内低点。若返回右侧修复档前瞻监控且冰点底座已上膛、午盘同锚放量反攻，必须明确写出：“今晚盘后若广度达标将直接跨越滞后 60 日线切入右侧修复档（40% 或 50%），下午严禁低位清仓”。
5. 午间检查**严禁**调用任何写入或追加类工具写入正式研究日志或联合判断记录（留待晚间盘后正式日报）。
```
