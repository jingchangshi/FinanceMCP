# A 股盘后日报复核提示词：V3.5 研究原型

**状态：仅供离线研究和未来接口复核。** 当前生产签名策略仍为 V3.4.1；其私有日报目前不返回本页所列 V3.5 技术叠加字段，不应据此补造信号、延迟减仓、下单或切换策略。正式日报继续使用 [ChatGPT 私有账户盘后日报提示词](chatgpt-private-daily-prompt.md)。

下列文本是原提示词的补充，不取代其日期、账户和事件核对规则。若用合成回包演练，标题开头标明「合成演练／不可交易」，不与真实日报比较。

```text
请只读复核最近已收盘交易日的 A 股账户日报；不调用调参、账户写入或交易工具。先按正式日报提示词核对交易日、生成时刻、报告编号、策略版本、同日同账户账本及事件声明覆盖，再核对 decision_summary 与 execution_readiness。策略候选、可展示的可执行清单、真实成交和实际交收必须分开；可执行清单也不是下单授权。

【确认适用范围】
优先使用服务端已采用且能定位来源的事实。若签名策略仍为 V3.4.1、技术叠加未激活、简报不含相关字段或数据未就绪，说明「本日报没有可用的 V3.5 技术叠加证据」。保留正式日报结果；不把技术字段缺失解释为信号通过、全部为零、主动继续持有或引擎已经发出触发。即使另有本地 V3.5 原型回包，也只能在单独的合成演练中阅读，不能补入真实日报。

【仅在报告确实提供相应技术证据时】
对每个与动作或明确暂缓相连的标的列：代码、证据交易日、价格基准和数据状态、技术状态（technical_regime）、MACD 阶段（macd_phase）、门控结论（gate_status）。用服务端返回的 DIF / DEA / HIST、norm_hist、hist_slope_3d、MA5 / MA20 / MA60、ma20_slope_5d_bps、RSI14、ATR14 支持结论。保留数值单位、比较门槛及来源；缺字段写未知，不用报价软件或常识补算为引擎证据。复权或完整性缺失时不承认技术豁免；区别当日调整后价格与参考委托价。

若有动态止损（dynamic_stop_price）或右侧解锁条件（right_side_unlock_conditions），说明对应价格基准、适用日、是否真满足、最强反证及失效条件。复核暂缓是否只针对合规的酌情动作，列出首次触发和到期交易日（按服务端交易日历，不按自然日或重置延长期）。若合成回包标明采用原型规则，核对宽限不超过五个交易日；止损为近三日最低价与「收盘价减 1.2 倍 ATR14」两者较低值，必须量纲一致。判定当日跌破时只使用该日可用的前一有效交易日止损，不用收盘后更新的止损倒推。若无法核实，不宣称延期或解锁。账户级 P0、熔断和 crash_override 优先于技术豁免；分开说明强制减仓规则与可卖份数等真实执行限制，不为满足技术意见而修改服务器顺序或计划。

区分实物黄金 ETF 与黄金产业股票 ETF；159321.SZ 不能作为 SGE_AU9999 实物黄金同基准替代。先区分原仓在宽带内不变与拟新增仓位被拦截；不要因技术状态一项就把已持原仓写成强制清仓。若有总持有成本门槛（THC）证据，列适用标的、金额、佣金率与最低收费、双边滑点、管理托管费及持有期。说明已证实的费项与研究估值，不将东财白名单或模拟费算作该笔委托的券商确认；缺费率、适用范围或滑点证据时不自行默认。动作份数、最小金额、费用、可卖量、现金和风险额度，以同日报告及券商已核事实为准。说明哪些买入依赖卖出到账或释放风险额度，并用未卖出情景对照；不把预估净额视为到账。

【输出】
依次给出：①原日报决策及执行资格；②有证据的技术门控影响（动作或未动作、来源、观测值、条件）；③最强反证与下一有效交易日的复核条件。仅在同版本、同口径数据可比时说明相对上一日报的变化。公开资料只用于独立复核，只检索公开信息，并区分收盘前、报告生成前后的证据；不得外传账户信息，也不得冒充引擎已经采用的证据。数据不足时写明缺项及影响，不补造推荐、卖出豁免或券商确认。
```

## 复现离线合成验证（非日报操作）

在隔离的 FinanceMCP 研究工作区，用 Node ≥22 先运行 `npm run build`，再运行 `node --test test/v35TechnicalOverlayConformance.test.mjs`。这不要求 Python。要额外验证跨语言一致性，将独立的、含 `tacticore/v35/etf_technicals.py` 的 TactiCore **研究原型**工作区绝对路径传给 `TC_PROTOTYPE_ROOT`，在 FinanceMCP 根目录执行下面的 Bash 命令。不要改 FinanceMCP 的子模块指针；当前签名子模块不是这个原型依赖。

```bash
(
  set -euo pipefail
  : "${TC_PROTOTYPE_ROOT:?Set the absolute path to the isolated TactiCore prototype checkout}"
  test -f "$TC_PROTOTYPE_ROOT/tacticore/v35/etf_technicals.py"
  out=$(mktemp)
  trap 'rm -f -- "$out"' EXIT
  suite=test/v35TechnicalOverlayConformance.test.mjs
  node "$suite" --emit-python-input | python3 -I -B -c '
import json
import sys
from pathlib import Path
root = Path(sys.argv[1])
if not root.is_absolute():
    raise SystemExit("TC_PROTOTYPE_ROOT must be absolute")
sys.path.insert(0, str(root))
from tacticore.v35.etf_technicals import (
    build_etf_technical_snapshot, build_qfq_ohlcv, calculate_etf_holding_cost,
)
data = json.load(sys.stdin)
assert data["schema"] == "v35-etf-primitive-synthetic-parity/1"

def snapshot(request):
    return build_etf_technical_snapshot(request["bars"], request["as_of"])

qfq = data["qfq"]
json.dump({
    "schema": data["schema"],
    "snapshots": {key: snapshot(value) for key, value in data["snapshots"].items()},
    "qfq": build_qfq_ohlcv(qfq["bars"], qfq["as_of"]),
    "costs": {key: calculate_etf_holding_cost(value) for key, value in data["costs"].items()},
}, sys.stdout, allow_nan=False)
' "$TC_PROTOTYPE_ROOT" > "$out"
  node "$suite" --python-parity "$out"
)
```

跨语言测试比较合成行情下的复权数组、指标和成本输出；影子门控场景只测试 TypeScript。通过不代表签名策略、真实行情、组合联动或下单可以启用。
