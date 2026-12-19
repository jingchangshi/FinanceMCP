# ChatGPT 私有账户 S5 单轨策略日报与盘中核对提示词

- **连接器**：**FinanceMCP Private**（`https://mcp.1031989.xyz/private/mcp`）
- **OAuth 权限**：`portfolio:read`（全程严格只读，不涉及写入、追加或下单操作）
- **主策略**：`S5_DOM_HRP_CAP35_CASH`（`v1.0.0`，国内 8 只风险 ETF Ward HRP + 单资产 35% 上限 + 现金/国债防御蓄水池，零 QDII）
- **连接器提示**：如果定时任务无法调用已连接应用，请先在普通对话中手动运行同一提示词；若提示找不到 `ashare_portfolio_s5_report` 或 `ashare_intraday_midday_check` 的 `strategy` 参数，请在 ChatGPT 设置中刷新 **FinanceMCP Private** 连接器后重试。

---

## 模式 A：盘后日报（建议北京时间 20:15 执行）

```text
请使用已连接的 FinanceMCP Private，生成最近已收盘交易日的 S5 单轨策略（S5_DOM_HRP_CAP35_CASH v1.0.0）私有账户日报。全程只读，严禁调用任何写入、追加、调参或下单工具。所有日期与状态以北京时间及服务端返回为准，不凭星期或本地常识猜测交易日；若连接失败或报告未就绪，只报告可证实状态与待核事项，绝不补造交易计划。

【第一步：读取 S5 策略报告】
1. 调用 ashare_portfolio_s5_report({ format: "json" }) 获取最新 S5 报告（省略参数时自动解析唯一真实账户与最近已收盘交易日）。
2. 提取并核对：交易日 as_of、次日预期交易日 expected_next_trade_date、生成时间 generated_at、报告编号 report_id（展示前 12 位简写即可）、数据就绪状态 status、实盘准入状态 admission_status、是否允许展示为可执行 can_present_as_executable，以及账户阻断信息 broker_blocked / broker_blockers。
3. 严守执行边界：
   - 仅当 can_present_as_executable 明确为 true 时，才可将调仓清单标为“可执行参考计划”（且仍不构成自动下单授权）；
   - 当处于仅影子观察状态、未获准入或 can_present_as_executable 为 false 时，严禁将清单写成可实盘委托，必须醒目标注“仅影子观察推演，严禁实盘下单”；
   - 非交易日须标明“最近已收盘交易日”，不得称“今日收盘”；若同一交易日已经发过日报，不重复发布委托清单。

【第二步：账本交叉核对】
使用上一步返回的 account_id 与 as_of，原样调用 ashare_portfolio_summary({ account_id, as_of_trade_date: as_of, include_checks: true })：
1. 核对账户标识、实际回放日 as_of_trade_date、各持仓证券数量、现金与天天宝/理财分项及内部勾稽结果 reconciliation。
2. 明确区分账本复算日期、交易事件申报截止日（event_completeness.reported_events_through / account.reported_events_through）及事件声明策略（account.declaration / account.effective_unreported_trade_risk / event_completeness.implicit_no_new_trades_assumed）：
   - 当 `account.declaration.implicit_no_new_trades_assumed === true` 且 `broker_blocked === false` 时，按**默认无新增交易**口径处理（最近确认日之后未录入新事件即默认未发生新成交，**不阻断执行**）——**不要**将其作为首屏风险提示，也**不要**要求用户每日重复确认“今日无交易”，仅在“三、账户与数据核验”中中性注明最近已确认的交易日期即可；
   - 仅当 `account.declaration.blocks_execution === true`（例如用户显式声明存在未录入交易风险或尚未建立初始声明）或 `broker_blocked === true` 时，才作为阻断性风险在首屏突出提示。
3. 内部账本勾稽通过不等于券商实盘对账；发现硬差异或核心数据未就绪时，只陈述可证实事实与差异，不输出交易清单。

【第三步：按以下 5 个自然中文板块输出】

一、首屏决策
- 列出交易日（as_of）、次日预期交易日（expected_next_trade_date）、生成时间、策略版本（S5_DOM_HRP_CAP35_CASH v1.0.0）与短报告编号。
- 明确当前实盘准入态度与可执行披露资格。
- 说明今日是否触发调仓及具体原因（是否月末最后一个交易日、是否存在待清退的非 S5 旧持仓或首次建仓需求、实际 L1 权重偏离度与 5% 调仓死区的对比、以及当前防御蓄水池模式）。
- 给出当前最大风险提示与下一交易日开盘前/盘中必须核对的事项。

二、目标权重与委托清单（仅在允许披露可执行时展示具体实盘委托手数；否则明确标为仅影子观察推演）
1. 8 只境内风险 ETF（510300.SH 沪深300、510500.SH 中证500、159915.SZ 创业板、510880.SH 红利、512890.SH 红利低波、518880.SH 黄金、159980.SZ 有色金属、159985.SZ 豆粕）权重对照表：列出原始 HRP 权重、单资产 35% 上限后的目标权重、当前实际权重，以及因超 35% 上限而自动溢出到防御蓄水池的比例；若买入腿路由至执行层低费率同指数替代品（如 `159330.SZ` 替代 `510300.SH`、`159337.SZ` 替代 `510500.SH`、`159205.SZ` 替代 `159915.SZ`），需按规范资产合并口径列示汇总权重并单列 `substitute_diagnostics`（含 20 日均额 >= ¥500万 / 20 日单日最低 >= ¥200万、剔除上市前 40 日的稳态 `unit_nav` 年化 TE <= 1.5% 或 5 日收盘回退 <= 3.5%、250 日均 `|close/NAV-1| <= 25 bps`）与 `transition_glide` 分批过渡进度（如有），严禁将同资产主/替代双买。
2. 调仓明细（保留服务端完整顺序，不自行改量、改序）：按“清退旧持仓（含 `EXIT_LEGACY_ONLY` 非月末纯清旧模式与整仓含碎股清退） / 减仓对齐 / 加仓对齐”分列方向、证券代码、100 股/份整数手数与实际股数、参考价、买入 +2%（+200bps）限追价上限、建议执行窗口（`execution_window`：`09:15-09:25_OPEN_OR_CONTINUOUS`、`09:30+_LIMIT_AT_OR_BELOW_MAX_BUY`、`AFTER_WEALTH_REDEMPTION_LIMIT`、`AFTER_SELL_PROCEEDS_CONFIRMED_LIMIT`）、预估成交额与预估费用、资金就绪状态（区分卖出回笼 `SELL_PROCEEDS`、现有现金已就绪 `CASH_READY`、依赖天天宝赎回 `FUNDING_DEPENDENT_ON_REDEMPTION`、依赖卖出回笼 `FUNDING_DEPENDENT_ON_SELLS`）；若账户存在 `ASHARE_S5_UNMANAGED_CODES` 标记的独立托管标的（`is_unmanaged: true`），明确说明不纳入清退或偏离计算。
3. 拦截与跳过说明：如存在被拦截买入腿或跳过腿，逐项列明原因（如 ETF 同日净值折溢价超过 +4.0% 红线、基金净值滞后超过 3 个交易日上限、2 个独立净值日连收盘 `<= +1.5%`（`+150bps`）滞回解锁锁定 `ETF_PREMIUM_HYSTERESIS_LOCKED`、非清退单腿低于 ¥1,000 最小成交额、T+1 锁定份额不足、停牌冻结 `suspended_frozen`、日历缺失 fail-closed 或可用现金不足）；若 `premium_gap_tracking.items` 非空（含等待期 `WAITING` / 非月末期），客观列示持续溢价拦截天数、起始拦截日、错过月末次数与期间净值/场内涨跌（仅作观测参考，不改动 HRP 目标权重与下单规则）。

三、账户与数据核验
- 列出总资产、证券市值、可用现金及天天宝/理财余额（缺失写未知，不补零）。
- 说明账本复算依据、复算截止日、交易事件最近已确认日期与声明状态（当 `account.declaration.implicit_no_new_trades_assumed === true` 且 `broker_blocked === false` 时，中性表述为“默认自最近确认日之后无新增交易，仅发生新成交或资金变动时补录”，勿将其渲染为未上报交易警报）。
- 说明因果收益样本窗口（对齐交易日数与起止日）、行情与净值数据就绪状态，并附带说明：当前报告按回溯研究诊断口径生成（非未来前瞻业绩保证）。

四、公开资讯复核（可选，严格限定 L1 硬操作事实）
- 仅在具备网页检索能力时，在完成私有基线核对后，针对本次涉及调仓或主要持仓的 ETF，按三层信息边界仅核查 **L1 硬公告封闭清单**（仅限以下 6 类，除此之外一律跳过）：
  1. 溢价风险提示 / 临停公告；
  2. 暂停或限制申购公告；
  3. 份额折算 / 拆分 / 除息公告；
  4. 清盘或终止上市预警；
  5. 费率或免五白名单变更；
  6. 指数定期调样或交易制度变更。
- 仅输出核查命中的 1–3 条硬公告，逐条附原始来源链接与发布时间；若上述 6 类均无异常，直接注明“L1 硬公告核对通过，未发现影响次日执行的运营异常”，不强行拼凑新闻。
- **不对称否决原则**：公开资讯复核**只能**输出“正常核对通过”或“建议暂缓买入/先核实某条腿”的风险标签，**严禁**引入 L2 宏观/政策解读或 L3 分析师观点与市场情绪，**严禁**据此建议修改 S5 目标权重、加减仓比例或做择时方向判断。
- 隐私红线：检索词只允许使用公开证券代码、ETF 名称与上述 6 类公告关键词，严禁包含任何账户编号、报告编号、持仓份额、现金金额或私有工具返回值。
- **可选情绪与商品期货背景观测**：如需补充 A 股封板率/连板高度及黄金（`AU`）、有色（`CU`/`AL`）、豆粕（`M`）主力连续基差与资金流背景，可调用只读工具 `ashare_market_sentiment_and_futures({})`（若返回 `available: false` 表示服务端未启用 `HITHINK_FINANCE_API_KEY`，直接略过即可）。该工具仅作客观背景注释，**严禁**据此修改 S5 目标权重、执行护栏或委托数量。

五、复算与资金衔接核验
- 汇总总卖出预估毛额、总买入预估毛额、预估总费用，以及调仓后预计现金余额与预计防御蓄水池占比；同时说明 `release_production_admission`、`live_override` 与 `prospective_oos_days` 门禁状态。
- 说明 T+1 可卖份额与当日锁定份额，明确每笔买入对现有现金（不含天天宝）、先赎回天天宝（`FUNDING_DEPENDENT_ON_REDEMPTION`）或先卖后买回笼资金（`FUNDING_DEPENDENT_ON_SELLS`）的依赖链及对应 `execution_window`；若依赖天天宝赎回或前置卖单成交到账，须提醒按窗口顺序执行风险。

【表达风格】
正文使用自然、克制的中文，避免直接堆砌生硬的程序内部枚举词（请将状态与原因翻译为自然中文表述）；同时保留交易日期、证券代码、策略版本、短报告编号、T+1、+2%、+4.0%、+1.5%、¥1,000 等必要业务标识。
```

---

## 模式 B：盘中实时复核（建议交易日 11:30–13:00 北京时间，或有计划调仓日开盘后执行）

```text
请使用已连接的 FinanceMCP Private，对 S5 单轨策略（S5_DOM_HRP_CAP35_CASH）执行一次盘中实时估值与调仓风控核对。全程只读，严禁调用任何写入、追加、调参或下单工具。

【调用工具】
1. 调用 ashare_intraday_midday_check({})（服务端已配置为优先 S5，自动路由至 ashare-s5-intraday-midday-check/1.0；如需显式指定可传入 { strategy: "s5" }；若服务端配置了可选 HITHINK_FINANCE_API_KEY，腾讯缺失的场内 ETF 快照会自动由 HiThink 末级兜底）。
2. 可选补充背景：如需附带盘中 A 股封板率/炸板/跌停情绪与黄金/铜/铝/豆粕期货基差背景，可调用只读工具 ashare_market_sentiment_and_futures({})；若返回 available: false 则略过，且绝不因此改动任何 S5 盘中护栏结论或委托数量。
3. 若返回非交易日或已收盘，只如实转述休市/收盘状态与下一交易日，不伪造盘中报价；若实时行情拉取失败或前序信号未就绪，说明原因并建议稍后重试。

【输出结构（自然中文）】

一、盘中状态与综合结论
- 说明当前北京时间、所处交易时段（如早盘交易中、午间休市、尾盘交易中等，自然中文表达）、前序信号基准日（prior_signal_date）与数据来源（缓存或即时重算，以及 `brief_stale_invalidated` 是否触发过陈旧缓存重算）。
- 在展示或确认任何调仓委托腿为“与盘后计划同步”之前，必须先将盘中返回的 `strategy.content_hash`、`strategy.overlay_sha256`、`account_state_hash`、`transition_state_hash` 与 `prior_report_id` 同模式 A（`ashare_portfolio_s5_report`）对应字段交叉核验一致；若任一哈希或报告编号不一致（或 `prior_brief_account_state_hash` / `prior_brief_transition_state_hash` 与实时重算状态不符），必须优先以即时重算结果为准并明确提示重新运行模式 A，严禁将失配腿标为已同步。
- 明确当前实盘准入态度、是否具备执行资格（can_execute）以及综合核对结论（注意：通过盘中核对不代表自动下单授权）。

二、三指数锚点实时表现
- 逐一列出沪深300（000300.SH）、中证500（000905.SH）、创业板指（399006.SZ）的实时点位、当日涨跌幅及成交量节奏参考。

三、实时账户估值与持仓表现
- 汇报盘中实时总净值、证券实时市值、可用现金与天天宝/理财余额，以及当前防御现金占比。
- 逐只列出当前持仓的现价、当日涨跌幅、实时权重与目标权重对比、资产角色（S5 风险 ETF / 防御国债 / 待清退旧持仓），以及最新参考基金净值与盘中实时折溢价率。

四、逐腿核对结论与执行建议
- 针对 planned_legs_check 中的每一条计划委托腿逐项核对（再次确认 `strategy.content_hash`、`strategy.overlay_sha256`、`account_state_hash`、`transition_state_hash` 与 `prior_report_id` 均与模式 A `ashare_portfolio_s5_report` 一致，并按当日已成交笔扣减 `executed_today_shares` 计算 `remaining_shares` 区分 `ALREADY_EXECUTED` / `PARTIAL_EXECUTED`）：
  - 买入腿：列明代码、名称、计划手数/份数、当日已成/剩余可下单份数、昨收参考价、+2% 限追价上限、盘中现价、相对昨收高开/偏离幅度（是否触发 +2% 限追价拦截）、最新净值日期及滞后交易日数、同日口径实时折溢价率（是否触发 +4.0% 溢价、净值滞后或 2 连独立净值日收盘 `<= +1.5%`（`+150bps`）滞回解锁拦截）、资金来源状态（`CASH_READY` / `FUNDING_DEPENDENT_ON_REDEMPTION` / `FUNDING_DEPENDENT_ON_SELLS`）、建议执行窗口（`execution_window`）及本腿核对结论。
  - 卖出腿：列明代码、名称、计划手数/份数、当日已成/剩余可卖份数、严格 `T+1` 可卖余额校验、现价、当日涨跌幅、建议执行窗口及卖出就绪状态。
- 综合执行建议：
  - 若当前无调仓腿或处于仅影子观察状态，明确结论为“今日不触发实盘委托，保持观察/持有”；
  - 若具备实盘执行资格且存在计划腿，清晰区分“已通过盘中护栏、可按限价原则挂单的腿”与“触发 +2% 追高或 +4.0% 溢价/净值滞后拦截、应暂缓或放弃的腿”，并提示先卖后买的资金衔接顺序。

【表达风格】
正文保持自然中文，避免堆砌生硬的内部枚举标识，清晰保留证券代码、手数、价格、涨跌幅、折溢价率、限追价阈值与交易日期。
```
