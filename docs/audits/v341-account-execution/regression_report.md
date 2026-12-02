# V3.4.1 专项回归记录（第一批候选）

**范围：**兼容展示切片；不是专项最终验收，不是上线或全量通过的回执。基线 FinanceMCP `df82dc3`，固定 TactiCore `3569d7a`；以下测试使用合成 fixture 库或临时工作目录，不访问生产账户、外部行情、券商或消息渠道。

## 本地复核

```sh
npm run build
node --test test/{private-daily-account-consistency,daily-brief,midday-check,private-endpoint,mcp-schema-compat}.test.mjs
./scripts/gate.sh --fast
node scripts/ts_dsm_lint.mjs
node scripts/sync_tacticore_contracts.mjs --check
git diff --check
```

- Node 24：最终私有日报、摘要、午间、MCP 契约与签发策略定向 **44 通过、0 失败、0 跳过**（在上述 Node 测试集合上附加 `test/v341-cash-reservoir.test.mjs`）。独立审查修正后，最终 fast gate **100 通过、0 失败、0 跳过**，基线 HEAD `df82dc3` + 本地工作树，日志 SHA `2282800ede297c8edc5406a3c69132abe3fd4eec8228f1823f2b8d69f8ec2a51`。不把该工作树收据记作已发布提交的验收。
- 目录级、文件级 SCC 均为 0，`sync --check` 无漂移。TactiCore 子模块与签发策略未改动。Phase 0 pinned TactiCore 的 163 项定向基线见 [audit_report.md](audit_report.md)。
- 保留旧四动作/腿的深度等价及缓存字节等价，不以回归测试替换实际记录。用独立的模型侧候选断言验证真实签发 V3.4.1（哈希核验、固定中性 ICE_10）：空仓生成 5 条精确有序腿，每条方向、代码、份数、厘价、分金额与费用对照规则计算；用手写成交对照重放到下一日，确认无新增动作，不读生产行情。
- 覆盖过期/晚到声明、声明已覆盖同日但券商仍未知、账户日期和持仓匹配/数量不符、研究摘要无动作与策略状态可并存、空计划与数据不足、完整四项、预计回笼/真实到账区分、真实未知返回 null、已知零保持零、渠道送达未知及旧原始标记不变。完整字段释义见 [contract_changes.md](contract_changes.md)。

## 尚未验收、不能声称修复

- 未改既有决策门控或历史绩效资格；晚到声明只在展示侧显式揭示。
- 风控高水位两条基线反例仍属审批项。不能凭此次合成候选验收认为存量真实风险锚可信，不能把两个诊断脚本的执行成功计作正确性通过。
- 尚无真实实盘资金/全交易腿依赖/订单冻结证据；`execution_readiness.can_present_as_executable` 不允许从模拟推导授权。
- 未实现缓存路径迁移、持久发送去重、原始策略状态或账户 schema 变更。未验证外部 ChatGPT/Gemini 真实客户端、投递、生产日报完整历史重放或生产恢复。需要经审阅的同版部署候选及只读上线验收。

## 发布收据（2026-12-02，已部署）

- 批准范围（ADR-04）落地：高水位“峰日原值持久、当日等价值只读换算”；3 个已知反例（同日重开峰值翻倍、同范围财富流误判回撤、旧口径歧义锚）纳入固定回归。旧风险锚不自动迁移、不自动解锁；歧义锚输出 `risk_anchor_unverified` 并保留既有锁。
- 定向回归 `v3-hwm-cashflow + midday-check + private-daily-account-consistency + v341-cash-reservoir + daily-brief + research-snapshot-identity-real-shape`：**64 通过、0 失败**。fast gate **PASS**，提交前工作树日志 SHA `4f77fc10e45bc9654e86a9d943a1997c743f9007dc1401313c4465a6a47bac47`，TactiCore 子模块固定 `3569d7a`。
- 发布提交 `5d63781`，生产部署 revision `5d63781897ecd2500305a32c699eb0b7800c3490`（20261202T033930Z，健康检查通过，回滚镜像与 VACUUM DB 备份已留存）。20261201 日报缓存已用该版本重算（report_id `7041131775fb6f2f27439486bb1c4253d00400004616e58fce169c2887a69361`）。
- 上线后只读核验：`ashare-execution-readiness/1.0` 对 20261201 报告返回 `BLOCKED`（`NOT_CONFIRMED_THROUGH_REPLAY_DATE`：事件声明仅至 20261130），`can_present_as_executable=false`；`plan_start_cash_comparison=MATCH`，现金对账误差 0。仍不构成实盘授权或专项最终验收。

## 独立复核后的修订

独立复核撤回对 `5d63781` 风控输出的放行意见。上一版可能接受无版本证据的旧峰、把首次出金算作回撤、漏算独立工作峰的同日追加资金流和冲销，并在已知风险口径不明时继续发布数值。12 月 2 日午间的峰值、回撤和人工执行建议相应撤回。账户声明覆盖和券商证据的阻断仍成立。

修订在隔离库覆盖首次出金 100,000 → 80,000 分、旧锚缺少基线、现金静默峰日、冲销按发生日处理、解锁再锚后同日追加出金、旧简报拒读，以及完整日报、文字和简报对未知口径的披露。定向回归 67 项通过。签发策略参数、候选排序和费用对照沿用原验收条件。存量行保留，新列不回填。提交 `9838386` 的快速门禁 136 项通过，日志 SHA `6f0cea05cfd86e8b5014aca643b55cc46cb5bb91f726e3dc0d227190ac697564`。按归档策略默认配置交叉检查账本、日报和私有 MCP，144 项通过，1 项既有占位跳过。此修订尚无生产部署、生产重算或外部送达收据。

全量门禁 `PASS`，主套件 1,488 项通过、5 项按原设置跳过，慢速诊断 8 项通过。门禁在基线 `cb0d3cc` 的隔离副本叠加候选后执行，已检查该副本与 `9838386` 的源码、测试和门禁脚本相符。日志 SHA `f3e71bd2f892579097d8e0a819383042a7a0a3187f081b450d97e0d0534e0605`。
