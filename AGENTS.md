# FinanceMCP 工程约束（Wave-0B）

## 五层下三角拓扑

依赖方向严格向下，禁止反向引用与跨层回指：

```text
L0  contracts  <  L1  db/providers  <  (L2  ashare || L2G  gateway/tools)  <  L3  portfolio  <  L4  cli/http
```

- `contracts`：类型、签名发布物、生成契约；只做不可变数据定义。
- `db/providers`：SQLite schema、行情/财务 provider；不得 import portfolio。
- `ashare` 与 `gateway/tools` 是并列 L2；不得互相 import。
- `portfolio`：账户、动作引擎、策略路由；可依赖 L2 与 L1。
- `cli/http`：入口与工具注册；可依赖所有下层，下层不得回指入口。

`scripts/ts_dsm_lint.mjs` 基于 TypeScript 编译器 AST 构建值边/类型边/动态边，检测目录级与文件级 SCC。Wave-1 使用 `scripts/ts_dsm_baseline.json` 作为手工棘轮（仅允许收缩，lint 不得自动写入）；最终必须删除基线文件并达到 0 目录级 + 0 文件级 SCC。

## Submodule Bottom-Up

- `submodules/TactiCore` 只读：只可检出 `@tc-steward` 已合入 `TactiCore/main` 的正式 SHA，禁止在子模块工作区内改文件、提交或制造游离提交。
- 契约由 TactiCore 的 signed release 向上生成：`scripts/sync_tacticore_contracts.mjs --check` 是门禁；生成物 `src/contracts/generated/v3ActiveBundle.ts` 必须入库。
- 禁止把外部 `AShareInvestor` / `TactiCore` 宿主路径作为默认依赖；测试必须从 `import.meta.url` 推导仓库根。
- 金额使用整数分 `_cents`，价格使用整数厘 `_milli`；禁止派生余额落库；缺失行情/财报字段保留 `null/NaN` 并显式 `DEGRADED/NOT_READY`。
- `ashare.sqlite`、`research.sqlite`、`portfolio.sqlite` 必须 `realpathSync` 互异；禁止触碰宿主 `~/.local/share/` 下的真实生产库。
- 禁止执行 `deploy/ashare/upgrade.sh`、重启 Docker 容器、改动宿主 `systemd` timer/service。

## 冻结文件（不可改）

以下 8 个文件属于历史预注册/修订/提交记录资产，任何仓库中均不得改动字节：

1. `PROTOCOL_V1.md`
2. `PROTOCOL_V2.md`
3. `AMENDMENT_1_PRE_IMPLEMENTATION.md`
4. `AMENDMENT_2_PRE_IMPLEMENTATION.md`
5. `COMMIT_RECORD.md`
6. `POLICY_AMENDMENT_20261124.md`
7. `POLICY_AMENDMENT_20261126_V330.md`
8. `POLICY_AMENDMENT_20261130_V341.md`

如确需引用，只能以 signed release / blob SHA 形式引用，不得就地编辑。

## 门禁

Node >= 22；`./scripts/gate.sh --fast` 与 `./scripts/gate.sh --full` 均输出 `GATE_RECEIPT`。CI 使用 `env -i` 等价的干净环境，并注入 `ASHARE_INVESTOR_ROOT=/nonexistent-ci-guard` 作为反向依赖哨兵。
