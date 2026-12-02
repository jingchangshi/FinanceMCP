# 专项接口变更：候选版本

此文件描述本地兼容性切片，不是生产发布记录。`ashare_portfolio_daily_brief` 私有响应新增 `session`（命中缓存时也返回）和 `execution_readiness`。不新增实盘工具、写权限或券商接口；不改缓存字节、原始 brief schema、TactiCore 入账协议、摘要或原始交易腿。

| 位置 | 语义 |
| --- | --- |
| 旧 `status`、`actionable`、`execution_plan.actions[].legs[].executable` | 原策略模型状态，向后兼容；它们并非券商执行授权。 |
| `execution_readiness.state` | `BLOCKED`：当前存在已发现证据缺口或矛盾；`BROKER_UNVERIFIED`：模型有候选但没有券商可用资金和可卖数量证据；`NO_LEGS_MARKED_ACTIONABLE`：策略未标示可执行腿，不等于明确零调仓。 |
| `can_present_as_executable` | 当前恒 `false`，因为服务没有实际成交、资金可用性及券商可卖数量证据。任何缺失字段都不能被消费端解释为授权。 |
| `account_evidence` | 返回目标日、实际回放日、最后已回放事件日、同一账户同日的代码数量比较以及用户声明覆盖。严格六位裸代码可规范化，但重复证券行不能合并验证。逻辑覆盖与 `declaration_recorded_at`、`declaration_record_timing` 分列；若最新声明写入晚于报告生成或目标日，则不能证明原报告使用了该声明。仍不声称按当时所知回放，不把声明覆盖当券商核验。回放不可用返回 null。 |
| `strategy_plan` | 只读引用报告身份，分列 `v3_report_status` 和 `research_summary_status`，并给出完整计划计数、有效风险预算与全腿成交假设下的风险敞口；后两者属含黄金的策略桶而非纯股票。全腿投影以期初可投资净值为分母，不扣除预计交易费用；新增仓位按最终买入腿的参考价估值，不把它当成实际成交。缺失金额/比例返回 null。 |
| `funding` | 账本余额、理财快照、模型内未交收及模拟购买力与策略投影分列。只按原简报明确的理财现金等价规则核对计划期初与回放值，金额不同标 `MISMATCH`，口径/金额缺失标 `UNVERIFIABLE`，不得用预计卖出资金补齐。计划缺关键资金项或算术不符时阻断披露成可执行。真实可用现金和确认到账保持 null。 |
| `publication` | `DELIVERY_UNKNOWN`：本服务不能证明 ChatGPT/Gemini 读取或送达；可读缓存不是发布回执。 |

## 合成例（非账户事实、非原始入账字节）

```json
{
  "status": "ACTIONABLE",
  "actionable": true,
  "execution_readiness": {
    "schema": "ashare-execution-readiness/1.0",
    "state": "BLOCKED",
    "can_present_as_executable": false,
    "reasons": ["NOT_CONFIRMED_THROUGH_REPLAY_DATE", "BROKER_BUYING_POWER_AND_SELLABLE_UNVERIFIED", "ACTUAL_FILLS_AND_FUNDING_DEPENDENCIES_UNVERIFIED"],
    "publication": "DELIVERY_UNKNOWN"
  }
}
```

未列出的嵌套字段仍按表返回。`ashare_portfolio_summary` 与新增账户证据共用声明覆盖的只读展示函数；未更改底层账户门控。若现场无对应交易日简报，返回原有不可用结构并附 `BLOCKED`，不自动回退其他账户或日期。

## 高水位证据与缓存刷新

- 新生成的 V3.4.1 日报在 `v3_cockpit.router` 返回 `risk_evidence_version: 1` 和 `risk_anchor_status`。口径待核验时返回 `DATA_INSUFFICIENT`，峰值、回撤、生命线、依赖这些值的风险预算和候选均省略，已记录的二级锁单独披露。完整 JSON、文字和简报采用相同含义。
- 私有日报对缺少证据版本的 V3.4.1 缓存返回 `daily_brief_risk_evidence_refresh_required`。午间工具跳过该缓存。缓存文件原地保留，重新生成后才进入新版读取流程。
- 午间核对也返回 `execution_readiness`。风险高水位无法折算时，该侧为 `BLOCKED`，实时估值仍可按其报价覆盖情况单独展示。交易日期、回放持仓、资金及其他只读门控仍由原证据约束。
- 新生成的风险锚记录口径版本、工作峰已计入的峰日外部净流，以及两个峰值所用分录的指纹。峰日前补录或更正导致口径变化时标记待核验。存量行的新增字段为 `NULL`。

待人工决策：是否版本化并逐步废弃旧执行标记用于 UI，是否修正历史选用声明导致的门控行为，是否启用真实执行证据摄取。当前不实现依赖订单/资金匹配、通知幂等持久化或高水位迁移；详见 [架构决策](architecture_decisions.md)。
