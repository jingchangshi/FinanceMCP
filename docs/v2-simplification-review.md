# FinanceMCP × TactiCore V2 代码与测试精简审阅

日期：2026-12-01  
审阅对象：FinanceMCP `refactor/wave1-dsm`（2ac55ca/13b842a 系列）与 TactiCore `integration/wave2-cashyield`（6c154ec）  
审阅人：group/architect（只读）

## 1. 结论

**不建议在本次发布前做大范围精简。** 当前代码与架构设计的分层一致：FinanceMCP AST DSM 为 0/0 SCC，TactiCore Python DSL 为 0 cycles；数据/会计/证据红线均有测试。复审发现两个 **P0 跨仓入账阻断**，已在 TactiCore `662908d` 修复并新增端到端测试：

1. 推荐腿的 `execution_guard` 现在被显式剥离，不落盘、不产生 `CONFIRMED_FILL`；任意未知字段仍整批拒绝。
2. `v3_cockpit.router.effective_regime` 允许 `ICE_10`；`market_regime.regime/raw_regime` 仍只允许四个签名档位。

## 2. 代码精简项（按优先级）

### P0（已在 662908d 修复）
- `tacticore/ledger/schema.py`：`LEG_STRIPPED_UPSTREAM_KEYS` 增加 `execution_guard`；`EFFECTIVE_REGIME_TIERS` 增加 `ICE_10`。
- `tests/test_v3_prospective_ledger.py`：新增 execution guard、ICE_10、未知字段拒绝的入账测试。

### P1（发布后跟进，不影响本次放行）
1. **费用适配器身份覆盖**：`src/cli/ashareCli.ts` 的成交额换算/滑点处理改变 `simulateFunded` 结果，但 `implementationHash` 只覆盖 `fees.js`、`rules.js`。建议抽出小适配器并把编译字节纳入哈希，保留真实模拟成交用例。
2. **旧镜像回滚入口**：Compose 固定新 CLI 路径；若回滚镜像只有旧 CLI，迁移命令会失败。回滚必须使用与目标镜像匹配的启动配置，并分别验证自动/手工回滚。
3. **证据追加与 verifier 注册测试**：同一 `candidate_id` 的重复注册/冲突注册、以及两进程竞争同一 observation 的追加测试属于不同完整性风险，不能合并为“重复测试”。
4. **历史日报重建绑定 release**：重建历史日报时应从历史记录绑定的 release/hash 解析，不依赖当前默认加载器；当前 `loadApprovedV3Policy({asOf})` 日期只用于准入评估。
5. **旧门面私有符号**：`_verify_s2_canonical_record`、`_require_builder_derived_fields` 等已迁出，旧门面 `__getattr__` 不搜索新模块；若承诺兼容，应显式重导出。

### P2（后续路线图，不建议本次动）
1. `tacticore/ledger/schema.py` 1739 行，可再拆 projection/validation；`tacticore/evidence/rqalpha_artifact.py` 794 行。
2. `src/portfolio/actionEngine.ts` 3425 行；可拆 P0 控撤、BP1、CORE_40、现金蓄水池纯函数子模块。
3. `test:fast` 的 8 个既有失败需按语义逐例处理；不要把 `gate --fast` 与 `test:fast` 混为同一种验收。
4. `test/upgrade-validation.test.mjs` 中残留的 `championCheck` 负向字符串与 `ts_dsm_lint` 的 dormant baseline 读取路径可清理。

## 3. 测试精简判断

- **已精简且应保留**：`ashare-research-diagnosis.test.mjs` 已从 22 次 `diagnose()` 降到 6 次，140 天 warm-up + `observationDates=20`，8 个高价值测试约 52s；不得退回到 136/2-cohort 或全量 140。
- **不得合并的测试**：跨仓 `execution_guard` 与 `ICE_10` 入账测试必须独立；未知字段拒绝测试必须保留；证据 verifier 注册与 observation 追加竞争须分开。
- **可合并/后置**：
  - 同一 fixture 的只读展示/百分比断言可共享 report。
  - 多个历史缺口测试若依赖同一 archive policy，可在同一 helper 中固定环境，但断言不得删除。
  - `gate --fast` 15–16 个 smoke 与 `gate --full` 全量/慢测分层保留；不要用并发替代 CPU 密集慢测，也不要静默跳过超时。
- **不建议**：为了缩短 full gate 而删除既有网络/故障注入测试；应把它们作为 slow suite 在 CI 独立 job 或更长超时运行。

## 4. 建议顺序

1. 本次发布：TactiCore `ab24277`（含 662908d 跨仓修复）→ FinanceMCP 升指针 → 最终候选 fast/full → 合并/推送。
2. 发布后 P1：费用适配器身份、回滚配置、证据并发测试、历史 release 绑定。
3. P2：`schema.py`/`rqalpha_artifact.py`/`actionEngine.ts` 拆分与测试归并。

## 5. 结论

当前代码**可以**按架构设计进一步精简，但 P0 跨仓契约必须先修（已修）；P1/P2 属于发布后技术债。测试已经具备精简后的慢测分层，不建议在发布窗口继续大规模归并。
