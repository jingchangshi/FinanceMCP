# FinanceMCP × TactiCore V2 双仓架构

> 本文件在两仓同步维护：`TactiCore/docs/dual-repo-architecture-v2.md` 与 `FinanceMCP/docs/dual-repo-architecture-v2.md`。修改时必须保持两处一致。

状态：2026-12-01 release candidate  
范围：Mode-E 工程收敛；不包含新策略参数、真实 Mode-S 开盲或 Wave-3 测试归并。

## 1. 目标与非目标

目标：

1. TactiCore 作为独立策略研究/证据仓库，FinanceMCP 单向只读消费。
2. 消除第三仓库 AShareInvestor 作为运行时、测试与构建依赖。
3. 保持已签发策略 release、冻结脚本和历史证据字节身份不变。
4. 以确定性门禁替代外部治理守护进程。

非目标：

- 不把 TactiCore 的研究数据整体打入 FinanceMCP 生产镜像。
- 不在本设计内改变策略经济参数或已签发 v3.1.0–v3.4.1 内容。
- 不做 Wave-3 全库测试归并；不启动未预注册的 Mode-S 实验。

## 2. 仓库拓扑

```text
R0  jingchangshi/TactiCore（Python，独立 CI，零向上依赖）
    tacticore/
      contracts/ resources/fee_profiles/
      data/ strategies/ engines/ v34/
      evidence/ ledger/                  # Wave-2 拆分后
    research/ashare/releases/             # Zone-B 唯一权威签名源
    docs/policy_amendments/               # 历史修订记录原字节
    tests/fixtures/conformance/           # 黄金一致性夹具
          │  HTTPS git submodule，锁定精确 SHA
          ▼
R1  jingchangshi/FinanceMCP（Node 22 + TypeScript + node:sqlite）
    submodules/TactiCore/                 # 只读消费，不在此目录开发
    scripts/sync_tacticore_contracts.mjs  # 校验 SHA-256 并生成轻量契约
    src/contracts/generated/              # 构建期生成、入库跟踪
    src/ashare/ · src/portfolio/ · src/cli/ · src/tools/
```

### 2.1 五层依赖（FinanceMCP）

```text
L0 contracts
  < L1 db/providers
  < (L2 ashare || L2G gateway/tools)
  < L3 portfolio
  < L4 cli/http
```

Wave-1 后 `scripts/ts_dsm_lint.mjs` 基于 TypeScript AST 计算 value/type/dynamic 边，要求目录级与文件级 SCC 均为 0；`scripts/ts_dsm_baseline.json` 已删除，不再接受 baseline 豁免。

### 2.2 TactiCore 分层

```text
L0 tacticore/contracts
L1 tacticore/{data,strategies,engines,v34}
L2 tacticore/{evidence,ledger}
研究侧：research/{ashare,batches,experiments,shadow,results}
```

`tacticore` 不得反向导入 `research`；旧 `research/experiments/prospective_evidence.py` 与 `v3_prospective_ledger.py` 保留为兼容门面，CLI、退出码、历史字节行为不变。

## 3. 数据与会计红线

- 账户金额：整数分（`_cents`）；证券价格：整数厘（`_milli`）。
- 不存储派生余额；不填 0 伪造缺失；缺失字段保持 `null/NaN` 并显式降级。
- `ashare.sqlite`、`research.sqlite`、`portfolio.sqlite` 必须 `realpathSync` 互异。
- 生产账本只读；对账只在临时副本上进行，校验 inode 不同后销毁。

## 4. 证据与冻结

- 8 个历史实验脚本的字节 SHA-256 已写入 v3.2.1–v3.4.1 签名证据，禁止修改：
  `exp_v3_02_stock_swing_rqalpha.py`、`v3_data_202611.py`、`exp_v3_11_v330_integration/run.py`、`exp_v3_12_v331_architecture/run.py`、`run_r2.py`、`exp_v3_13_backtest.py`、`exp_v3_14_backtest.py`、`pit_fundamental_builder.py`。
- `docs/policy_amendments/` 与 `tests/fixtures/conformance/` 按签名字节迁入；20261124 修订稿必须从历史 git blob 提取。
- 7 个 release JSON 只追加不可改；`content_hash` 由 canonical payload 计算。
- FinanceMCP 默认策略为签名 v3.4.1（`content_hash=58f5b5ac…`）；旧 v3.1.0–v3.4.0 保留 override 兼容；`v3.2.1` 纳入归档哈希表。
- `implementationHash` 覆盖 signal import closure、fee/rules 以及迁出的 `utils/securityCode.js`；任何影响观察身份的字节变化必须显式导致 mismatch，并要求重新 freeze。
- 生产 freeze 重新登记只能在部署窗口、旧观察完成之后、下一交易日开始前执行；保留旧观察，不回填、不倒签。

### 4.1 FinanceMCP → TactiCore brief ingest 契约

FinanceMCP 日报是 TactiCore 前瞻账本的生产者，契约固定如下：

- `execution_guard` 是展示/执行提示字段，不是成交事实。TactiCore 在推荐腿投影时显式剥离，不得持久化、不得生成 `CONFIRMED_FILL`。
- `v3_cockpit.router.effective_regime` 使用包含 `ICE_10` 的封闭枚举；`market_regime.regime` / `raw_regime` 仍只允许四个签名市场档位，不得放宽。
- 任意未知字段仍导致整份 brief 拒绝，不允许用“宽泛白名单”吞掉未来字段。
- 跨仓回归：`TactiCore/tests/test_v3_prospective_ledger.py` 中含 `execution_guard`、`ICE_10` 和任意未知字段拒绝的端到端入账测试。

## 5. 门禁与测试

### 5.1 Fast gate

`scripts/gate.sh --fast`：secrets、no-machine-paths、AST DSM、contract `--check`、build、关键 15–16 个测试。目标本地约 1–2 分钟。

### 5.2 Full gate

`scripts/gate.sh --full`：普通套件（排除慢诊断文件）串行执行，再单独执行 `ashare-research-diagnosis.test.mjs`（140 天 warm-up + `observationDates=20`，硬上限 240s）。Full 运行时间受既有网络/故障注入测试影响，CI 应使用更长 job 超时；不得静默跳过或把超时改为绿。

### 5.3 慢测与已知残余

- `ashare-research-diagnosis.test.mjs`：8 个高价值断言，约 52s；单独慢测。
- `npm run test:fast`：当前在 v3.4.1 默认环境下有 8 个既有失败（G1/G10/G12/unverified concentration/D1-2/D1-3/D1-5/D1-5c）与 1 skip；与 W0B/W1 基线同名同数，非本次回归。后续单独收敛。
- full gate 的 midday 场景必须显式绑定自身 policy，不继承全局 archive 环境。
- `test/upgrade-validation.test.mjs` 中 `championCheck` 负向字符串与 `ts_dsm_lint` 的 dormant baseline 读取路径为后续清理项。

## 6. 模块保留与退役

- 退役：`src/ashare/championCheck.ts` 与专属测试；断言迁入 scorer 验收。
- 保留：`src/portfolio/researchRecord.ts`（验收/写入契约）、`src/ashare/experimentA.ts`（研究 runner）、`src/ashare/evidenceTier.ts`（升级验收）、candidate CLI 三件套（可直接运行的研究命令）。
- 孤岛清退不是“一次删除七个”；每个模块按实际研究入口、写入契约与验收引用裁决。

## 7. 构建与部署

- Docker 基础镜像锁定 `node:22-alpine`；`.dockerignore` 排除 `submodules/TactiCore`；生产镜像只含构建期生成契约。
- CLI 入口：`build/cli/ashareCli.js`；`package.json` bin、chmod、Compose、deploy 脚本与测试必须同步。
- VPS 部署前扫描 systemd user/system unit、drop-in、cron 与人工脚本中的旧 `build/ashare/cli.js` 路径。
- `screenStockSwingCandidates` 现要求调用方显式传入已批准 `policy`；上层负责按账户和日期解析。

## 8. 已知债务与路线图

1. Wave-2 `tacticore/evidence` pandas/JSON 边界新增 14 条 `type: ignore`、净增 11 个 `Any`；mypy 全绿，但需后续精确类型收编。
2. `tacticore/ledger/schema.py` 1739 行，未达到 ≤600 行目标；后续按 projection/validation 再拆。
3. Wave-2 门面使用 `__getattr__` 动态兼容旧私有符号；外部私有名调用者需迁移。
4. full gate 的既有网络/故障注入测试运行时间长，CI 需独立慢测分层。
5. `test:fast` 8 个既有失败需按语义逐例处理。
6. Wave-3 测试归并与日常 Mode-E 示例（如 `actionEngine.ts` 拆分）未纳入本次。
7. Mode-S 真实开盲需独立预注册、冻结期授权与唯一一次运行。
8. 跨仓复审 P1（后续工单）：费用适配器（`ashareCli` 内费率/滑点换算）未纳入 `implementationHash`；旧镜像回滚需要匹配旧 CLI 的启动配置；证据追加/verifier 注册需要并发与覆盖测试；历史日报重建应绑定历史 release/hash；旧门面未显式重导出两个已迁移私有符号。
9. 跨仓复审 P2：`ledger/schema.py` 与 `evidence/rqalpha_artifact.py` 仍偏大；大规模测试归并与 `actionEngine` 拆分继续后置。

## 9. 变更记录

- 2026-12-01：V2 双仓收敛 release candidate；Wave-0A/0B/1/2 本地分支与 QA 收据见 `FINANCEMCP_TACTICORE_V2_REVIEW_20261201.md`。
