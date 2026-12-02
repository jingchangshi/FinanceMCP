# 盘后决策摘要

`ashare-decision-summary/1.0` 是 FinanceMCP 的增量展示契约，随完整日报和简报缓存返回。冻结的策略与交易腿不改；TactiCore 仍消费原有字段。摘要不参与原日报和研究包的事实身份哈希。

| 字段 | 含义 |
|---|---|
| `identity`、`knowledge_cutoff` | 账户、交易日、原报告编号及生成时间、签发策略版本/哈希、摘要比较指纹，以及可获得的行情更新时间、市场报告日期和编号。生成时间是外部材料的分界，不等同于所有输入的实际可得时间。 |
| `comparison` | CLI 首选同账户同日可验证缓存，否则取前一开市日；报告架构或签发策略不同时不可比。同日证明补齐或计算变化写“重算”，不是市场换档。`changes` 列出影响发生在哪方面；跨日仅参考价变化不称策略变化。 |
| `status` | `CANDIDATES` 表示有策略候选；`NO_ACTION` 要求引擎运行、关键数据及账户通过且没有计划限制；`PLAN_SUPPRESSED` 是零项模式，不表示无动作；`DATA_BLOCKED` 表示证据不足，摘要不披露候选腿。原 `execution_plan` 兼容保留。 |
| `groups`、`rationale` | 同因动作可合并展示，每腿仍保留原动作 ID、顺序与腿序。只有能从引擎原因码追溯的规则才标实际触发；市场背景不绑定动作。未知原因不补造，保留引擎观察、反证及失效条件。 |
| `projection` | 逐项复算股票与股票 ETF、黄金及策略风险总市值；默认以期初可投资净值为分母，另一视角仅从分母扣估算费用。模型金额按整数分；买入价格注明参考来源。正仓缺价保持未知，分类缺失时不冒充准确的股票/黄金拆分。 |
| `evidence` | 策略计划、研究摘要、生成时的账户证据分开。CLI 和缓存不声称已核券商；私有 MCP 读取时以 `execution_readiness` 更新 `evidence.broker` 和 `evidence.account.live`，不改当时的引擎结论。此接口仍未提供委托授权。 |

## 复算情景

`all_fills` 假定原计划全部成交；`no_sells` 假定卖腿均未成交但买腿仍成交（即使模型现金为负或超风险上限，也只是反事实）。指定第三种情景：

```sh
finance-ashare portfolio-daily-report --date YYYYMMDD --format json --scenario-sell-fills fills.json
```

`fills.json` 是形如 `[{"plan_index":0,"leg_index":0,"quantity":1000}]` 的数组，计划和腿索引从零起，均取自完整 `execution_plan`。未指定的卖腿不成交；买腿全部保留。部分成交用同一费用计算器重新估算，证据缺失时费用、现金及扣费后比例保留未知。情景不生成替代订单，不改原计划，也不表示成交或款项可用。`buy_batch_dependencies` 中为真表示批次依赖成立，并不定位到某腿；`buy_dependencies` 只列实际可以证明的逐买腿依赖，未列或为假不可当成不依赖的证明。

旧简报仍可读；缺少或不能校验摘要时，MCP 返回 `decision_summary: null` 并给出可用性状态，不以缓存读取触发策略重算。网页版按仓库中的 [盘后提示词](chatgpt-private-daily-prompt.md) 做独立复核。

## 复现实例

CLI、缓存、私有 MCP HTTP 和 Markdown 共用合成 fixture。先构建，再指定可选的样例目录：

```sh
npm run build
ASHARE_DECISION_ACCEPTANCE_OUTPUT_DIR=/tmp/finance-decision-examples node --test test/decision-summary-acceptance.test.mjs
```

- [普通日 Markdown](examples/decision-summary/ordinary.md)
- [争议日 Markdown](examples/decision-summary/three-sells-new-gold.md)
- [争议日私有 MCP 回包](examples/decision-summary/three-sells-new-gold.mcp.json)（合成账户，缓存路径已归一化）

历史金额对照单独在 `test/decision-summary-arithmetic.test.mjs`，不用于生产参数。
