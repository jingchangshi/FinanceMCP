# S5 国内 8-ETF Ward HRP 策略部署与运维指南

> **完整策略与算法规范（SSOT）**：参见 [S5_STRATEGY_SPEC.md](S5_STRATEGY_SPEC.md)（涵盖版本/溯源指纹、资产池与 P0 执行层覆盖、Ward HRP 算法、执行护栏、`TRANSITION_GLIDE_K3` 三批过渡、RQAlpha 6.3.0 回测与 P1 `S5.1` 评估结论及风险披露）。

## 0. 一键单轨完全切换至 S5 指南

本节提供在生产宿主机上从 V3/双轨直接切换为**单轨 S5 (`S5_DOM_HRP_CAP35_CASH v1.0.0`)** 的受控步骤，以及对应的快速回滚方式。

### 一键切换脚本 (`deploy/ashare/cutover-s5.sh`)

```bash
# 1. 先演练校验（不修改宿主文件、systemd、容器或数据库）
./deploy/ashare/cutover-s5.sh --dry-run

# 2. 执行默认安全单轨部署（SHADOW_ONLY，默认跳过实盘准入授权；升级容器 -> 安装 systemd drop-in -> 日历与回填 -> 影子观察缓存 -> 核验）
./deploy/ashare/cutover-s5.sh

# 3. 显式授予实盘准入许可（幂等检查 portfolio-s5-admit status，已为 APPROVED_LIVE 时自动跳过不报错）
./deploy/ashare/cutover-s5.sh --grant-live
```

常用可选参数：
- `--account <ID>`：指定目标实盘账户（默认 `${ASHARE_ACCOUNT_ID:-real-main}`）。
- `--valid-days <N>`：设置准入许可有效天数，正整数（默认 `365`）。
- `--skip-backfill`：跳过容器内 `cal-sync` 与 `etf-backfill-s5`（已提前完成 400 天回填时使用）。
- `--grant-live`：显式签发实盘准入许可（默认关闭，未传此参数时保持 fail-closed `SHADOW_ONLY` 模式；签发前先检查 `portfolio-s5-admit status`，若已为 `APPROVED_LIVE` 则跳过以免 `conflicting_admission`）。
- `--skip-grant`：保留的兼容别名（当前默认即为跳过准入签发 `SHADOW_ONLY`）。
- `--operator <WHO>`：覆盖记录在准入账本中的操作人标识（默认 `${USER:-owner}`）。

> 说明：切换前若 `deploy/ashare/.env` 仍存在 `ASHARE_PRIMARY_STRATEGY=v3`，脚本会在第一步直接报错退出（exit `2`），请先移除或改为 `s5`。

### 手动分步拆解参考（宿主机 4 步切换）

1. **升级生产容器镜像**：
   ```bash
   node scripts/sync_tacticore_contracts.mjs --check
   ./deploy/ashare/upgrade.sh --revision <full-sha> --branch main --dry-run
   ./deploy/ashare/upgrade.sh --revision <full-sha> --branch main
   ```
   > 说明：`deploy/ashare/docker-compose.yml` 与 `deploy/ashare/.env.example` 已默认配置 `ASHARE_PRIMARY_STRATEGY=${ASHARE_PRIMARY_STRATEGY:-s5}` 与 `ASHARE_S5_ADMISSION_DB=/private/strategy-admission.sqlite`。升级前请确保 `deploy/ashare/.env` 未将 `ASHARE_PRIMARY_STRATEGY` 固定覆盖为 `v3`。

2. **补齐交易日历与 400 天因果复权数据**（如尚未回填历史行情）：
   ```bash
   docker exec finance-mcp-ashare node build/cli/ashareCli.js cal-sync
   docker exec finance-mcp-ashare node build/cli/ashareCli.js etf-backfill-s5
   ```

3. **切换宿主每晚 19:30 统一定时任务与飞书推送为单轨 S5**：
   ```bash
   mkdir -p "$HOME/.config/systemd/user/finance-ashare-daily.service.d"
   cat <<'EOF' > "$HOME/.config/systemd/user/finance-ashare-daily.service.d/s5-primary.conf"
   [Service]
   Environment="ASHARE_PRIMARY_STRATEGY=s5"
   EOF
   systemctl --user daemon-reload
   ```
   > 说明：若宿主同时启用了 `finance-ashare-account-daily.service`，可一并为 `$HOME/.config/systemd/user/finance-ashare-account-daily.service.d/s5-primary.conf` 写入相同的 `[Service]` / `Environment="ASHARE_PRIMARY_STRATEGY=s5"` drop-in 并执行 `systemctl --user daemon-reload`。

4. **签发 S5 实盘准入许可并更新 ChatGPT 提示词**：
   ```bash
   docker exec finance-mcp-ashare node build/cli/ashareCli.js portfolio-s5-admit grant \
     --account real-main \
     --valid-from 2027-01-01T00:00:00.000Z \
     --valid-until 2028-01-01T00:00:00.000Z \
     --operator ops-lead \
     --note "s5 single-track production cutover"
   ```
   - 如仍处于影子观察期、暂不开放实盘执行展示，可先跳过此步 `grant`（保持默认 `SHADOW_ONLY`）。
   - 按 [chatgpt-private-s5-prompt.md](file:///docs/chatgpt-private-s5-prompt.md) 更新 ChatGPT 定时盘后日报与盘中检查提示词；若 ChatGPT 未显示新工具或参数（如 `ashare_portfolio_s5_report` 或 `ashare_intraday_midday_check` 的 `strategy` 参数），在设置中刷新 **FinanceMCP Private** 连接器即可。

### 一键退回双轨/V3 回滚方式

需要紧急切回 V3 或双轨模式时，按以下 3 步立即回退：

1. **立即冻结 S5 实盘准入**（瞬间恢复 `SHADOW_ONLY`，`can_present_as_executable=false`）：
   ```bash
   docker exec finance-mcp-ashare node build/cli/ashareCli.js portfolio-s5-admit suspend \
     --account real-main \
     --note "rollback to v3"
   ```
2. **将宿主定时任务切回 V3**：
   ```bash
   cat <<'EOF' > "$HOME/.config/systemd/user/finance-ashare-daily.service.d/s5-primary.conf"
   [Service]
   Environment="ASHARE_PRIMARY_STRATEGY=v3"
   EOF
   # 如同时配置了 account-daily drop-in，一并覆盖或删除
   systemctl --user daemon-reload
   ```
3. **重启容器切回 V3 主策略**：
   在 `deploy/ashare/.env` 中设置 `ASHARE_PRIMARY_STRATEGY=v3` 后执行：
   ```bash
   docker compose -f deploy/ashare/docker-compose.yml up -d --no-build
   ```
   > 如需连同容器镜像一并回退至升级前版本，可按升级产出的 `rollback-<timestamp>.env` 执行 `./deploy/ashare/rollback.sh`。

---

## 1. 策略定位、契约溯源与边界声明

- **策略标识**: `S5_DOM_HRP_CAP35_CASH` (`v1.0.0`)
- **上游子模块基线**: `submodules/TactiCore` (`TactiCore/main` @ `4ce7225`)
- **签名发布件**: `submodules/TactiCore/research/ashare/releases/s5_dom_hrp_cap35_release_v1.0.0.json`
  - **Release 文件 SHA-256**: `e1d5f628bc7655d1eb22f1993661effde4c78f2f4482ae1ec60036c2829ebb55`
  - **发布内容哈希 (`content_hash`)**: `0bf998c73861072fd537b15e5fbeb5e94dfd377e1721cc9e4eeece3603196628`
  - **实现哈希 (`implementation_sha256`)**: `e72ad8e26d15b3bacc8038f1c86da4858a5ce1cdd9f95577dd08409c2ca6aef7`
- **Bottom-Up 契约同步**: 由 `node scripts/sync_tacticore_contracts.mjs --check` 校验生成契约 [s5ActiveBundle.ts](file:///src/contracts/generated/s5ActiveBundle.ts) 与签名发布件严格一致。
- **研究诊断状态**: `FROZEN` / `RETROSPECTIVE_RESEARCH_DIAGNOSTIC_NOT_QUALIFIED_PIT_NOT_PROSPECTIVE_OOS`
- **默认准入状态**: **Fail-Closed (`SHADOW_ONLY`)**。在 `StrategyAdmissionStore` 未显式签发有效 `GRANT`（或处于 `SUSPEND` / `REVOKE` / 过期状态）前，`can_present_as_executable` 恒为 `false`，仅产出影子观察报告，不得作为实盘委托依据。

### 资产宇宙（零 QDII + 执行层同指数低费替代 / 过渡代理）

- **8 只国内风险 ETF (`S5_DOM_HRP_RISK_CODES`)**:
  - 宽基：`510300.SH`（沪深300）、`510500.SH`（中证500）、`159915.SZ`（创业板）
  - 红利：`510880.SH`（红利）、`512890.SH`（红利低波）
  - 商品/黄金：`518880.SH`（黄金）、`159980.SZ`（有色金属）、`159985.SZ`（豆粕）
- **5 只执行层替代 / 过渡因子代理 (`S5_OVERLAY_EXTRA_CODES`)**:
  - 同指数低费替代（仅在满足 `SUPER_ETF` 白名单、20 日均成交额 `>= ¥20,000,000`、溢价/滞回解锁通过、以及 `>= 60` 个对齐交易日的 250 日年化跟踪误差 `<= 2%` 时路由买入）：`159330.SZ`（替代 `510300.SH`）、`159337.SZ`（替代 `510500.SH`）、`159205.SZ`（替代 `159915.SZ`）
  - 过渡因子代理（三批次 Glide 第 `1..K-1` 期暂留抵扣新买额，第 `K` 期清退）：`159549.SZ`（代理 `512890.SH`）、`159207.SZ`（代理 `510880.SH`）
- **2 只防御蓄水池 (`S5_DOM_HRP_DEFENSIVE_CODES`)**:
  - `CASH_EQUIVALENT`（默认，小资金适用；可用现金 + 天天宝自动停泊）
  - `TREASURY_ETF`（`511010.SH` 5年期国债 ETF，可通过 `--defensive-mode TREASURY_ETF` 显式切换）
  - `511880.SH`（银华日利，日频回测现金代理同步用）

---

## 2. 数据库隔离与目录权限约定

所有运行数据均使用**三个物理互异的 SQLite 文件**（通过 `realpathSync` 强制校验互异）：

1. `ASHARE_DB_PATH`（默认 `data/ashare/ashare.sqlite`）：公开行情缓存（`trade_cal`、`fund_daily`、`fund_adj`、`fund_nav`）。
2. `ASHARE_RESEARCH_DB_PATH`（默认 `data/ashare/research.sqlite`）：研究与影子观察库（含独立只追加表 `s5_shadow_observations`，与 V3 研究表隔离）。
3. `ASHARE_PORTFOLIO_DB_PATH`：私有账户账本（基线、成交事件、费率规则）。
4. `ASHARE_S5_ADMISSION_DB`（或 `ASHARE_STRATEGY_ADMISSION_DB_PATH`）：私有策略准入账本。**父目录必须为 `0700`，数据库文件必须为 `0600`**，且不得为符号链接。

---

## 3. 容器升级、首次回填与日常同步流程

### 3.1 生产容器受控升级 (`upgrade.sh`)

```bash
# 先校验工作树干净、生成契约与门禁通过后，按目标提交哈希执行原地升级
node scripts/sync_tacticore_contracts.mjs --check
./deploy/ashare/upgrade.sh --revision <full-git-sha> --branch main --dry-run
./deploy/ashare/upgrade.sh --revision <full-git-sha> --branch main
```

> 说明：`upgrade.sh` 通过 `ops-lock.sh` 与每日/账户定时任务互斥，升级前自动执行 `VACUUM INTO` 备份与恢复校验，并保留可回滚镜像标签。

### 3.2 历史行情、因果复权与净值回填 (`etf-backfill-s5`)

```bash
# 1. 确保交易日历覆盖至当月及年末
docker exec finance-mcp-ashare node build/cli/ashareCli.js cal-sync

# 2. 回填 S5 8+2 只 ETF 过去约 400 个自然日的 fund_daily、因果 fund_adj 与 fund_nav
docker exec finance-mcp-ashare node build/cli/ashareCli.js etf-backfill-s5
# 可选指定区间与代码子集：
# docker exec finance-mcp-ashare node build/cli/ashareCli.js etf-backfill-s5 --start 20250101 --end 20261209
```

> 说明：`fetchFreeDataset` 已支持 TDX 日线自动翻页（`offset 0..3200`，上限 4000 根）以及除权除息 `category=1` 与拆分/缩股 `category=11/12` 连续因果复权链。日常 `finance-ashare daily` 亦已将 `S5_DOM_HRP_ALL_CODES` 纳入 `ETF_PIPELINE_CODES`。
>
> **净值日更**：日常 `finance-ashare daily` 的 `syncEtfForDaily → syncFundNav` 会对 `S5_DOM_HRP_ALL_CODES` 中每一只代码（含执行替代与过渡期因子代理）**无条件逐只**刷新 `fund_nav`，保留 `end-10 天 ≤ nav_date ≤ end` 的行（upsert，绝不写入未来日期），汇总见 `fund_nav.s5_refresh`。此前仅 V3 持仓（`ETF_UNIVERSE`）与跨境 ETF 走逐只兜底，S5 非候选池代码只能依赖全市场 nav_date 批次（候选池 + 成交额前 80），导致净值滞后并触发 3 个交易日陈旧拦截。
>
> **按代码净值请求**：免费路由在 `end_date` 早于今日时，会按自然日滞后自动扩大东方财富历史净值分页（上限 500 行），保证 `etf-backfill-s5 --end <历史日期>` 依然能取到 `end_date` 及之前的 `limit` 条净值；`limit > 20` 或历史 `end_date` 不再复用 45 秒内的 20 行缓存。
>
> **可选 HiThink 末级兜底（默认关闭）**：若在 `deploy/ashare/.env` 中配置了 `HITHINK_FINANCE_API_KEY`（并由 `deploy/ashare/docker-compose.yml` 注入容器），系统仅在以下两种失败场景按需启用 HiThink（`fuyao.aicubes.cn`）只读末级兜底，**绝不改动** TDX / 腾讯 / 东方财富主路径：
> - `resolveFundNav`：仅当东方财富基金净值接口抛错或返回空数组时，回退至 HiThink 基金历史净值接口；
> - `middayCheck`：仅当腾讯实时行情缺失或未返回当日有效报价时，对场内 ETF/LOF 代码（`^(51|56|58|15|16)\d{4}\.(SH|SZ)$`）回退至 HiThink 基金快照接口（跳过指数与股票代码）。
> - 未设置 `HITHINK_FINANCE_API_KEY` 时完全关闭且零外呼；触发日配额限流（`429` / `code=4001` `daily_limited`）时自动按上海自然日熔断，密钥永不写入日志或报错。

### 3.3 前瞻逐日 PIT 快照归档 (`collect-forward-pit-snapshot.mjs`)

`scripts/collect-forward-pit-snapshot.mjs` 中的 `S5_COMMODITY_ETFS`（`159980.SZ`、`159985.SZ`）与 `V341_CORE_GOLD_BOND_CASH_ETFS` 已覆盖 S5 全部 **10 只 ETF**（`510300.SH`, `510500.SH`, `159915.SZ`, `510880.SH`, `512890.SH`, `518880.SH`, `159980.SZ`, `159985.SZ`, `511010.SH`, `511880.SH`）。每日盘后执行：

```bash
node scripts/collect-forward-pit-snapshot.mjs
```

快照将按不可变修订目录写入 `data/pit-vintages/<YYYYMMDD>/<revision_id>/` 并追加索引到 `data/pit-vintages/vintages_index.jsonl`，为后续 6–12 个月前瞻影子样本提供可审计的 Point-in-Time 原始报价留痕。

---

## 4. 影子观察、缓存输出与每日自动化钩子

### 4.1 生成只读月度/日频诊断报告（支持原子 `--output`）

```bash
# JSON 结构化报告（stdout 输出，默认使用 CASH_EQUIVALENT 防御模式）
node build/cli/ashareCli.js portfolio-s5-report --account real-main --date 20261130 --format json

# 中文 Markdown 报告
node build/cli/ashareCli.js portfolio-s5-report --account real-main --date 20261130 --format markdown

# 原子写入私有缓存（确保 0700 父目录与 0600 文件权限，stdout 仅输出精简元数据）
node build/cli/ashareCli.js portfolio-s5-report \
  --account real-main --date 20261130 --format json \
  --output /private/daily-briefs/s5-20261130.json

# 显式切换为国债 ETF 防御蓄水池模式
node build/cli/ashareCli.js portfolio-s5-report --account real-main --date 20261130 --defensive-mode TREASURY_ETF
```

### 4.2 幂等记录影子观察

```bash
node build/cli/ashareCli.js portfolio-s5-shadow-observe --account real-main --date 20261130
```

- 写入 `research.sqlite` 中的 `s5_shadow_observations` 表（按 `(account_id, as_of, strategy_id, strategy_version, content_hash)` 唯一约束）。
- 同日同内容重复运行自动返回 `duplicate: true`，不覆写历史记录；若同日内容哈希冲突则报错拒绝覆写。

### 4.3 每日自动化运维脚本

1. **独立手动/定时执行脚本 (`deploy/ashare/run-s5-shadow-daily.sh`)**:
   ```bash
   # 自动解析最新交易日（或通过 --date YYYYMMDD / ASHARE_EXPECTED_TRADE_DATE 指定）
   ./deploy/ashare/run-s5-shadow-daily.sh
   ./deploy/ashare/run-s5-shadow-daily.sh --date 20261130
   ```
   脚本依次在容器内运行 `portfolio-s5-shadow-observe` 与 `portfolio-s5-report --format json --output "/private/daily-briefs/s5-<date>.json"`，并遵守 `ops-lock.sh` 与 `umask 077`。

2. **账户流水线 Opt-In 钩子 (`deploy/ashare/run-account-daily.sh`)**:
   - 默认保持关闭（`ASHARE_S5_SHADOW_ENABLED=0`），不改变原有每日账户记录与简报行为。
   - 在运行环境设置 `ASHARE_S5_SHADOW_ENABLED=1` 后，`run-account-daily.sh` 会在日常简报步骤之后以**非致命（non-fatal）**方式自动调用 `portfolio-s5-shadow-observe` 与 `portfolio-s5-report --output "/private/daily-briefs/s5-$brief_date.json"`；任何 S5 影子步骤失败仅记录至 stderr 与私有日志，绝不阻塞主账本记录或 `portfolio-journal-review`。

---

## 5. 实盘准入生命周期管理 (`portfolio-s5-admit`)

在完成 6–12 个月前瞻影子观察与人工审批之前，请保持默认的 `SHADOW_ONLY` 状态。确认审批通过后，按以下受控指令管理准入：

```bash
# 查看当前准入状态（不会新建库文件）
docker exec finance-mcp-ashare node build/cli/ashareCli.js portfolio-s5-admit status --account real-main

# 签发实盘准入（自动确保 0700 目录与 0600 文件权限）
docker exec finance-mcp-ashare node build/cli/ashareCli.js portfolio-s5-admit grant \
  --account real-main \
  --valid-from 2027-01-01T00:00:00.000Z \
  --valid-until 2028-01-01T00:00:00.000Z \
  --operator ops-lead \
  --note "6-month shadow observation approved"

# 紧急暂停（立刻恢复 SHADOW_ONLY，can_present_as_executable=false）
docker exec finance-mcp-ashare node build/cli/ashareCli.js portfolio-s5-admit suspend --account real-main --note "risk review pause"

# 恢复准入
docker exec finance-mcp-ashare node build/cli/ashareCli.js portfolio-s5-admit resume --account real-main --note "risk review cleared"

# 永久撤销（不可恢复，须新签发版本）
docker exec finance-mcp-ashare node build/cli/ashareCli.js portfolio-s5-admit revoke --account real-main --note "strategy retired"
```

---

## 6. 私有 MCP 工具接口 (`/private/mcp`)

- **盘后 S5 报告**: `ashare_portfolio_s5_report`（`readOnlyHint: true`，要求 OAuth scope `portfolio:read`）。
  - **端点隔离**: 仅在已认证的 `/private/mcp` 暴露；公网 `/mcp` 调用会立即被 `private_endpoint_required` 拒绝。
  - **可选入参**:
    - `account_id`: 账户标识（省略时解析唯一已确认真实账户）
    - `as_of`: `YYYYMMDD`（省略时取最近已收盘交易日）
    - `defensive_mode`: `CASH_EQUIVALENT` 或 `TREASURY_ETF`
    - `format`: `json`（默认）或 `markdown`
- **盘中实时风控核对**: `ashare_intraday_midday_check`（`readOnlyHint: true`，要求 OAuth scope `portfolio:read`）。
  - **可选入参**: `account_id`、`extra_codes`（最多 10 只）、`strategy`（`auto` | `s5` | `v3`；`auto` 按容器 `ASHARE_PRIMARY_STRATEGY` 自动路由至 `ashare-s5-intraday-midday-check/1.0`）。
- **市场情绪与商品期货基差/资金流参考（可选，只读）**: `ashare_market_sentiment_and_futures`（`readOnlyHint: true`，要求 OAuth scope `portfolio:read`，零数据库写入）。
  - **可选入参**: `date`（`YYYYMMDD`）、`varieties`（字符串数组，默认 `['AU','CU','AL','M']`，对应黄金/有色/豆粕商品期货）、`include_sentiment`（默认 `true`）、`include_futures`（默认 `true`）。
  - **启用方式**: 在 `deploy/ashare/.env` 中可选配置 `HITHINK_FINANCE_API_KEY`；未配置时工具温和返回 `{ available: false, reason: "hithink_api_key_not_configured" }`，不报错、不外呼、不写库。仅在 `/private/mcp` 暴露，公网 `/mcp` 调用会立即被 `private_endpoint_required` 拒绝。
- **受控账本批量记账（默认关闭，Opt-In）**: `ashare_portfolio_record_events`（`readOnlyHint: false`，`idempotentHint: true`，仅限 `portfolio:admin` OAuth scope 或已认证静态私有令牌；`portfolio:read` 与 `research:append` 均返回 HTTP 403）。
  - **启用方式**: 在 `deploy/ashare/.env` 中显式设置：
    ```bash
    ASHARE_ENABLE_LEDGER_WRITE_TOOL=1
    # 若同时开启了 OAuth（ASHARE_OAUTH_ENABLED=1）且希望本机脚本使用静态 Bearer 令牌，需显式开启：
    ASHARE_PRIVATE_ALLOW_STATIC_TOKEN=1
    ```
    未设置或为 `0` 时，该工具在 `/private/mcp` 的 `tools/list` 中保持隐藏，直接调用返回 `ledger_write_tool_disabled`。
  - **自然语言报单两步记账（通过本机客户端 `scripts/record-private-events.mjs`）**:
    1. 将自然语言成交/天天宝赎回整理为 JSON 批次（含 `account_id`、`events`、`completeness`），先执行默认预演（不落库，返回现金/持仓前后差异、`validation` 与 `confirmation_digest`）：
       ```bash
       node scripts/record-private-events.mjs --input batch.json --dry-run
       # 或通过 stdin 传入：
       cat batch.json | node scripts/record-private-events.mjs --dry-run
       ```
    2. 核对预演差异与不变量校验均通过后，显式提交落库（单事务原子写入全部事件与 `reported_events_through`，默认自动刷新 `s5-<date>.json` 与 `s5_shadow_observations`；任一冲突或越界即整批回滚）：
       ```bash
       node scripts/record-private-events.mjs --input batch.json --commit --recorded-by owner
       # 如需指定 S5 刷新日期或跳过刷新：--s5-date YYYYMMDD / --no-refresh-s5
       ```
    - 客户端默认请求 `ASHARE_PRIVATE_MCP_URL`（默认 `http://127.0.0.1:8130/private/mcp`），从环境变量 `ASHARE_PRIVATE_PORTFOLIO_TOKEN` 或仓库相对路径 `deploy/ashare/.env` 静默读取令牌，绝不打印任何凭据。
- **受控 S5 过渡滑道管理（默认关闭，Opt-In）**: `ashare_portfolio_s5_glide_manage`（`readOnlyHint: false`，`idempotentHint: true`，与 `ashare_portfolio_record_events` 共用 `ASHARE_ENABLE_LEDGER_WRITE_TOOL=1` 与 `portfolio:admin` / 静态令牌门控；`portfolio:read` 与 `research:append` 均返回 HTTP 403）。
  - **自然语言推进/管理三批次过渡滑道（通过本机客户端 `scripts/manage-private-glide.mjs`）**:
    1. 查看当前过渡滑道状态（只读，不落库）：
       ```bash
       node scripts/manage-private-glide.mjs --account real-main --status
       ```
    2. 预演推进批次（携带 `--from-tranche <N>` 幂等守卫防止重复推进，默认 `--dry-run` 不写入 `research.sqlite`，返回 `before`、`preview_after` 与 `confirmation_digest`）：
       ```bash
       node scripts/manage-private-glide.mjs \
         --account real-main --action advance --from-tranche 1 \
         --note "tranche 1 fills recorded" --dry-run
       ```
    3. 确认无误后显式提交（追加写入不可变 `s5_transition_events`，默认自动刷新 `s5-<date>.json` 与 `s5_shadow_observations`；亦支持 `--action accelerate` 加速至末批或 `--action cancel` 中止当前滑道）：
       ```bash
       node scripts/manage-private-glide.mjs \
         --account real-main --action advance --from-tranche 1 \
         --note "tranche 1 fills recorded" --recorded-by owner --commit
       # 如需指定评估/刷新日期或跳过 S5 刷新：--s5-date YYYYMMDD / --no-refresh-s5
       ```
    - 与 `scripts/record-private-events.mjs` 相同，默认请求 `ASHARE_PRIVATE_MCP_URL`（默认 `http://127.0.0.1:8130/private/mcp`），静默读取环境变量或仓库相对路径 `deploy/ashare/.env` 中的令牌，绝不向日志或终端泄露凭据。

---

## 7. 核心风控规则核对表

1. **严格因果窗口与缺失保护**: 仅使用 `trade_date <= as_of` 的 `fund_daily` × `fund_adj`，严禁零填充或前向填充缺失 K 线；若交易日历缺失导致无法判定月末（`monthEndCheck === null`），直接 fail-closed（`NOT_READY` / `FAIL_CLOSED`）。当有效风险资产不少于 `minEligibleAssets` 但个别标的在 `as_of` 停牌无行情时，对未停牌资产运行 HRP 并对已持有的停牌 S5 资产按最近历史收盘价冻结权重（`suspended_frozen: true`），将剩余有效目标权重按 `(1 - sum(w_frozen))` 等比缩放到 `1.0`。
2. **月度节律、非月末清旧与三批次过渡 Glide**: 仅在月末最后一个交易日触发常规再平衡；非月末仅存在非 S5 旧持仓且已持有 S5 风险资产时进入 `EXIT_LEGACY_ONLY`，仅输出旧持仓全仓清退腿（含碎股，零碎不留尾）而不调仓 S5；通过 `ASHARE_S5_UNMANAGED_CODES` 可声明独立托管代码（`is_unmanaged: true`），不参与清退与偏离计算。支持 `portfolio-s5-glide start|status|advance|accelerate|abort --account <ID> [--tranches 3] [--dates YYYYMMDD,YYYYMMDD,YYYYMMDD] --note <TEXT>` 在 `research.sqlite` 记录不可变三批次过渡事件，按批次渐进换仓并延迟部分旧仓与因子代理退出。
3. **单资产 35% 上限与执行层同指数替代**: Ward HRP（`optimal_leaf_ordering=true`）严格运行在 8 只规范 ETF 上，超出 `35%` 的部分直接溢出至防御蓄水池。现持替代 ETF（`159330.SZ` / `159337.SZ` / `159205.SZ`）按规范资产合并计权；减仓优先卖出非白名单规范标的，严禁同资产同时买入规范与替代标的。
4. **策略门禁与执行约束**: 报告输出 `release_production_admission`、`live_override` 与 `prospective_oos_days`；清退单腿按完整 `sellable_quantity`（含碎股）卖出，非清退单腿最小成交额 `>= ¥1,000`；强制同净值日期口径折溢价校验 + 连续 2 日收盘 `<= 100bps` 滞回解锁（`ETF_PREMIUM_HYSTERESIS_LOCKED`）；购买力严格剥离天天宝，区分 `CASH_READY`、`FUNDING_DEPENDENT_ON_REDEMPTION` 与 `FUNDING_DEPENDENT_ON_SELLS` 并附 `execution_window`；盘中核验强制校对 `strategy.content_hash` 与 `account_state_hash`，扣减当日已成份额并执行严格 `T+1` 可卖校验。
