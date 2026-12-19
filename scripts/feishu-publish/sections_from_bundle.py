#!/usr/bin/env python3
"""Deterministic sections producer: frozen VPS bundle payload -> §2 six-section JSON.

Reads a frozen research-bundle payload (research-bundles/VPS-BUNDLE-<date>-*.json,
the immutable journal record produced by account-daily) and emits the sections
object that ``feishu_render.render_xml`` consumes.

Design rules (goal-1109 §3):
- Facts only. Every number, weight, date and threshold is copied from the frozen
  payload; this script never recomputes prices, account values or risk state.
- Sentences are templates filled with those facts. No prose LLM is involved, so
  no "二次估值" or invented figures can appear.
- The conclusion is derived from the bundle's own decision/judgement fields, not
  from this script's opinion. Missing judgement fields yield the honest
  "证据不足以确定哪种调整更优" conclusion, never a fabricated stance.
- Forbidden internal vocabulary is rejected by feishu_render before output.

Usage:
    python3 sections_from_bundle.py --bundle VPS-BUNDLE-20261106-<id>.json \
        --out sections-20261106.json
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))

from feishu_render import FORBIDDEN_TERMS, validate_sections  # noqa: E402


def _get(d: Any, *keys: str, default: Any = None) -> Any:
    cur = d
    for k in keys:
        if not isinstance(cur, dict) or k not in cur:
            return default
        cur = cur[k]
    return cur


def _fmt_money(cents: Any) -> str:
    if not isinstance(cents, (int, float)):
        return "数据不足"
    sign = "-" if cents < 0 else ""
    cents = abs(int(round(cents)))
    return f"{sign}{cents // 100:,}.{cents % 100:02d} 元"


def _fmt_pct(value: Any, digits: int = 2) -> str:
    if not isinstance(value, (int, float)):
        return "数据不足"
    return f"{value:.{digits}f}%"


def _fmt_pct_trim(value: Any) -> str:
    if not isinstance(value, (int, float)):
        return "数据不足"
    return f"{value:.1f}".rstrip("0").rstrip(".") + "%"


def _tick_price(value: Any) -> str:
    if not isinstance(value, (int, float)):
        return "不可用"
    return f"{value:.3f}" if value < 10 else f"{value:.2f}"


def _ymd(ymd: Any) -> str:
    s = str(ymd or "")
    if len(s) == 8 and s.isdigit():
        return f"{s[:4]}年{int(s[4:6])}月{int(s[6:8])}日"
    return s


def _iso(date: Any) -> str:
    s = str(date or "")
    return f"{s[:4]}-{s[4:6]}-{s[6:]}" if len(s) == 8 and s.isdigit() else s


def _extract_number_after(text: str, marker: str) -> Optional[float]:
    """First decimal number after `marker` in a frozen template sentence.

    Used only to lift the already-computed 20-day threshold out of the frozen
    WATCH condition text (the bundle has no standalone low20 field); the value
    is copied verbatim, never recomputed.
    """
    idx = text.find(marker)
    if idx < 0:
        return None
    m = re.search(r"([\d]+\.[\d]+)", text[idx + len(marker):])
    return float(m.group(1)) if m else None


# --- investor-facing text hygiene (P0 readability) -------------------------
# Producer-side backstop: the engine's own strings sometimes carry internal
# field names, enum values or amounts in cents. They are translated here so the
# document never shows them; feishu_render.validate_sections still rejects any
# leftover internal token (fail-closed).
_TOKEN_REWRITES: List[tuple] = [
    (re.compile(r"cash_plan:NOT_PROVIDED"), "未指定建仓资金方案"),
    (re.compile(r"cash_plan:\w+"), "建仓资金方案未就绪"),
    (re.compile(r"见\s*market_judgement\.counter_evidence"), "见市场反证项"),
    (re.compile(r"market_judgement\.counter_evidence"), "市场反证项"),
    (re.compile(r"market_judgement\.support_evidence"), "市场支持项"),
    (re.compile(r"market_judgement\.\w+"), "市场判断依据"),
    (re.compile(r"strategy_evidence\s*=\s*UNVERIFIED"), "策略证据未经独立验证"),
    (re.compile(r"unreported_trade_risk\s*[:：]\s*"), ""),
    (re.compile(r"unreported_trade_risk"), "未上报交易风险"),
    (re.compile(r"相对优势\s*UNVERIFIED\s*[:：]\s*"), "相对优势未经独立验证："),
    (re.compile(r"轮动优势证据\s*UNVERIFIED\s*[:：]\s*"), "轮动优势证据未经独立验证："),
    (re.compile(r"\bUNVERIFIED\b"), "未经独立验证"),
    (re.compile(r"\bNOT_PROVIDED\b"), "未提供"),
    (re.compile(r"\bUNCONFIRMED_RISK\b"), "存在未核对风险"),
]
# 3+ digit amounts written as "<n>分" (cents) -> yuan. Excludes 分钟/分位/分之/分点.
_CENTS_RE = re.compile(r"(?<![\d.,])(\d[\d,]{2,})分(?![钟位之点])")
_LEFTOVER_SNAKE = re.compile(r"\b[a-z]+(?:_[a-z0-9]+)+\b")


def humanize_text(text: str) -> str:
    for pattern, repl in _TOKEN_REWRITES:
        text = pattern.sub(repl, text)
    text = _CENTS_RE.sub(lambda m: _fmt_money(int(m.group(1).replace(",", ""))), text)
    return _LEFTOVER_SNAKE.sub("相关指标", text)


def humanize_tree(value: Any) -> Any:
    if isinstance(value, str):
        return humanize_text(value)
    if isinstance(value, list):
        return [humanize_tree(v) for v in value]
    if isinstance(value, dict):
        return {k: (v if k == "url" else humanize_tree(v)) for k, v in value.items()}
    return value


_KEEP_PER_OPTION = ("方案后现金", "假设费用", "声明式压力情景损失")

# v3.4.1 defensive-reservoir routing: the real account parks idle defensive
# cash in the Eastmoney Tian Tian Bao money fund instead of buying the legacy
# 159649.SZ treasury ETF. Wording is fixed by the policy amendment.
CASH_RESERVOIR_PHRASE = "东财天天宝自动货基停泊（0 佣金，周四可按需叠加 1 天期国债逆回购）"


def dedupe_option_fragments(options: List[Dict[str, str]], min_count: int = 3) -> tuple:
    """Lift sentences repeated verbatim across options into one shared note.

    Per-option numbers (post-plan cash, assumed fees) always stay with their
    option; only identical explanatory/stress sentences are shared.
    """
    def frags(text: str) -> List[str]:
        return [f.strip() for f in re.split(r"[；;]", text) if f.strip()]

    counts: Dict[str, int] = {}
    order: List[str] = []
    for opt in options:
        for field in ("cost", "gap"):
            for f in set(frags(opt.get(field, ""))):
                if f.startswith(_KEEP_PER_OPTION) or len(f) < 8:
                    continue
                if f not in counts:
                    order.append(f)
                counts[f] = counts.get(f, 0) + 1
    shared = [f for f in order if counts[f] >= min_count]
    if not shared:
        return options, []
    out: List[Dict[str, str]] = []
    for opt in options:
        new = dict(opt)
        for field in ("cost", "gap"):
            kept = [f for f in frags(opt.get(field, "")) if f not in shared]
            new[field] = "；".join(kept) if kept else "见上方共同说明"
        out.append(new)
    return out, shared


def holdings_of(bundle: Dict[str, Any]) -> List[Dict[str, Any]]:
    """The five real holdings with weights, from the frozen bundle."""
    portfolio = bundle.get("portfolio") or {}
    rows = portfolio.get("holdings") or []
    out = []
    for h in rows:
        if not isinstance(h, dict):
            continue
        out.append(h)
    return out


def judgment_of(bundle: Dict[str, Any]) -> Dict[str, Any]:
    """Decision/judgement summary from the frozen bundle (no invention)."""
    portfolio = bundle.get("portfolio") or {}
    decision = portfolio.get("decision_comparison") or {}
    focus = decision.get("focus") or {}
    options = decision.get("options") or []
    hold = next((o for o in options if isinstance(o, dict) and o.get("action") == "HOLD"), {})
    return {
        "focus": focus,
        "hold_executable": bool(hold.get("executable")),
        "status": portfolio.get("status"),
        "judgement": bundle.get("judgement") or {},
    }


def _build_options(
    bundle: Dict[str, Any],
    focus_name: str,
    focus_weight: Any,
    verified: bool,
) -> List[Dict[str, str]]:
    """Render every engine-computed scenario without choosing a ranked-list item.

    The deterministic comparison is the source of option names, cash, fees,
    risk effects and blockers. Research candidates are named only when the
    engine itself produced a funded rotation plan. No score order is treated as
    a preferred trade.
    """
    decision = _get(bundle, "portfolio", "decision_comparison") or {}
    raw_options = decision.get("options") or []
    first_actions = _get(bundle, "portfolio", "first_section", "actions") or []
    preferred_codes = {str(a.get("code") or "") for a in first_actions if isinstance(a, dict)}
    options: List[Dict[str, str]] = []

    for raw in raw_options:
        if not isinstance(raw, dict):
            continue
        action = str(raw.get("action") or "")
        label = str(raw.get("label") or action or "方案")
        is_preferred = any(code == action or code.startswith(action + "-") for code in preferred_codes if action)
        title = ("首选｜" if is_preferred else "") + label
        summary = str(raw.get("summary") or "")
        opportunity_cost = str(raw.get("opportunity_cost") or "")
        details: List[str] = []
        cash_after = raw.get("cash_after_cents")
        if isinstance(cash_after, (int, float)):
            details.append(f"方案后现金 {_fmt_money(cash_after)}")
        fees = raw.get("fees_cents")
        if isinstance(fees, (int, float)):
            details.append(f"假设费用 {_fmt_money(fees)}")
        stress = raw.get("stress_after") or {}
        stress_loss = stress.get("loss_cents") if isinstance(stress, dict) else None
        if isinstance(stress_loss, (int, float)):
            details.append(f"声明式压力情景损失 {_fmt_money(stress_loss)}")

        rotation = raw.get("rotation_plan") or {}
        if action == "ROTATE" and isinstance(rotation, dict) and rotation.get("buy_code"):
            code = str(rotation["buy_code"])
            name = str(rotation.get("buy_name") or code)
            title += f"（研究候选：{name} {code}）"
            if rotation.get("advantage_status") == "UNVERIFIED":
                details.append("相对优势未经独立验证")
        elif action == "ROTATE":
            details.append("引擎未形成满足资金条件的具体轮动候选")

        blocker = raw.get("not_actionable_because") or []
        if isinstance(blocker, list):
            blocker_parts = [str(x) for x in blocker if x]
        else:
            blocker_parts = [str(blocker)] if blocker else []
        alpha = raw.get("alpha_track") or {}
        if action == "ROTATE" and alpha.get("evidence_verified") is not True:
            blocker_parts.append("轮动相对优势尚未经独立验证")
        blocker_text = "；".join(blocker_parts)
        if not verified and not blocker_text:
            blocker_text = "账户事实尚未完成全项核对；不能把参考数量当作可直接使用数量"

        options.append({
            "name": title,
            "upside": summary or "引擎未提供该方案的研究说明。",
            "cost": "；".join(([opportunity_cost] if opportunity_cost else []) + details) or "本包未提供可量化成本或风险结果。",
            "gap": blocker_text or "本包未报告额外执行阻碍。",
        })
    return options


def _top_stock_alternative(bundle: Dict[str, Any]) -> Optional[Dict[str, str]]:
    """Single best-focused main-board stock from the frozen watchlist.

    Returns name/industry only (no score, no list). The watchlist member
    order is the engine's own focused order; this helper only names the
    first entry of that frozen order, never re-sorts.
    """
    watchlist = bundle.get("watchlist") or {}
    focused = watchlist.get("focused_candidates") or []
    for cand in focused:
        if isinstance(cand, dict) and cand.get("name"):
            return {
                "name": str(cand["name"]),
                "industry": str(cand.get("industry") or "行业未标"),
            }
    return None


def _top_etf_alternative(bundle: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Top non-held ETF candidate by the engine's frozen screen order.

    Only the name is surfaced (no score); ``degraded`` records whether the
    ETF screen coverage was incomplete for that candidate.
    """
    etf_candidates = bundle.get("etf_candidates") or {}
    coverage = etf_candidates.get("data_coverage") or {}
    screen_degraded = str(coverage.get("status") or "") != "READY"
    for cand in etf_candidates.get("candidates") or []:
        if not isinstance(cand, dict) or cand.get("held"):
            continue
        name = cand.get("name") or cand.get("ts_code")
        if not name:
            continue
        degraded = screen_degraded or str(cand.get("status") or "") != "READY"
        return {"name": str(name), "degraded": bool(degraded)}
    return None


def _right_side_watch_text(watch: Dict[str, Any]) -> str:
    """右侧修复档前瞻监控的中文读数（只展示，不改变任何策略阈值）。"""
    lookback = watch.get("icepoint_lookback_days")
    lookback_txt = str(int(lookback)) if isinstance(lookback, (int, float)) else "10"
    min60 = watch.get("min_pct_above_ma60_10d")
    min20 = watch.get("min_pct_above_ma20_10d")
    min60_txt = f"{min60 * 100:.1f}%" if isinstance(min60, (int, float)) else "待补充"
    min20_txt = f"{min20 * 100:.1f}%" if isinstance(min20, (int, float)) else "待补充"
    armed_txt = "已上膛" if bool(watch.get("icepoint_armed")) else "尚未上膛"
    parts = [
        f"冰点底座（近{lookback_txt}个交易日）：最低站上60日线 {min60_txt}、站上20日线 {min20_txt}，{armed_txt}"
    ]
    required_pct = watch.get("next_day_required_pct_above_ma20")
    required_amount = watch.get("required_amount_yi")
    target_pct = watch.get("recovery_target_equity_pct")
    if isinstance(required_pct, (int, float)) or isinstance(required_amount, (int, float)):
        need_bits: List[str] = []
        if isinstance(required_pct, (int, float)):
            need_bits.append(f"站上20日线 ≥ {required_pct * 100:.1f}%")
        if isinstance(required_amount, (int, float)):
            need_bits.append(f"全市场成交额 ≥ {required_amount:,.0f} 亿")
        if isinstance(target_pct, (int, float)):
            need_bits.append(f"触发后目标权益仓位 {target_pct:.0f}%")
        parts.append("下一交易日触发复苏需 " + "、".join(need_bits))
    gov = watch.get("fvo_governance") if isinstance(watch.get("fvo_governance"), dict) else {}
    eff = gov.get("effective_delta_bps")
    band = gov.get("allowed_band_bps")
    eff_txt = f"{eff / 100.0:+.1f}%" if isinstance(eff, (int, float)) else "0.0%"
    band_txt = f"±{band / 100.0:.1f}%" if isinstance(band, (int, float)) else "±10.0%"
    if bool(gov.get("positive_fvo_unlocked")):
        gov_txt = f"生效 {eff_txt}，允许带宽 {band_txt}，正向偏移已解锁"
    else:
        reason = str(gov.get("blocking_reason_zh") or "受风控约束")
        gov_txt = f"生效 {eff_txt}，允许带宽 {band_txt}，正向偏移受阻：{reason}"
    parts.append(f"前瞻偏移治理：{gov_txt}")
    return "；".join(parts)


def _build_v3_cockpit_sections(
    bundle: Dict[str, Any],
    cockpit: Dict[str, Any],
    *,
    generated_at: str = "",
) -> Dict[str, Any]:
    """V3 进取型低频攻防系统专用的飞书六节输出（非 Markdown 纯文本，免内部枚举泄漏）。"""
    as_of = str(bundle.get("as_of_trade_date") or cockpit.get("as_of_trade_date") or "")
    portfolio = bundle.get("portfolio") or {}
    revalued = _get(portfolio, "account_view", "revalued_basis") or {}
    gate = portfolio.get("gate") or {}
    gate_satisfied = bool(gate.get("satisfied"))
    total_cents = revalued.get("total_assets_cents")
    cash_cents = revalued.get("cash_cents")
    wealth_cents = revalued.get("wealth_cents")
    securities_cents = revalued.get("securities_mv_cents")
    if wealth_cents is None and all(isinstance(v, int) for v in (total_cents, cash_cents, securities_cents)):
        wealth_cents = total_cents - securities_cents - cash_cents

    principal = cockpit.get("principal") or {}
    mr = cockpit.get("market_regime") or {}
    router = cockpit.get("router") or {}
    policy_rel = cockpit.get("policy_release") or {}
    policy_ver = str(policy_rel.get("version") or router.get("policy_version") or "").strip()
    reservoir_mode = str(policy_rel.get("defensive_reservoir_mode") or "TREASURY_ETF")
    is_cash_reservoir = reservoir_mode == "CASH_EQUIVALENT"
    is_gradual = (router.get("drawdown_control_mode") == "TWO_STAGE_GRADUAL")
    preemptive_active = bool(router.get("deconcentration_preemptive_active"))
    deconc = cockpit.get("deconcentration") or {}
    align = cockpit.get("align_summary") or {}
    deconc_cancelled = (deconc.get("plan_present") is False) or (str(deconc.get("plan_status") or "") == "CANCELLED")
    rem = cockpit.get("reconciliation_reminder") or {}
    sub_zh = router.get("sub_strategies_zh") or {}
    hard_l2_pct = 13.5 if is_gradual else (
        float(deconc["normal_lifeline_pct"]) if isinstance(deconc.get("normal_lifeline_pct"), (int, float)) else 15.0
    )
    active_l2_pct = (
        float(router["l2_trigger_drawdown_bps"]) / 100.0
        if isinstance(router.get("l2_trigger_drawdown_bps"), (int, float))
        else (12.0 if preemptive_active else hard_l2_pct)
    )
    active_l2_txt = _fmt_pct_trim(active_l2_pct)
    hard_l2_txt = _fmt_pct_trim(hard_l2_pct)
    focus = judgment_of(bundle)["focus"]
    focus_weight = focus.get("weight")
    focus_name = focus.get("name") or focus.get("ts_code") or "最大持仓"
    focus_code = focus.get("ts_code") or ""
    watch_raw = cockpit.get("right_side_inflection_watch")
    watch: Dict[str, Any] = watch_raw if isinstance(watch_raw, dict) else {}

    # 1. 今日判断
    first_section = portfolio.get("first_section") or {}
    actions = first_section.get("actions") or []
    is_actionable = bool(portfolio.get("actionable")) and bool(actions)

    action_lines: List[str] = []
    if actions:
        for act in actions[:3]:
            if not isinstance(act, dict):
                continue
            legs_txt: List[str] = []
            for leg in (act.get("legs") or []):
                if not isinstance(leg, dict):
                    continue
                side_zh = "卖出" if leg.get("side") == "SELL" else "买入"
                qty = leg.get("quantity") or 0
                px = (leg.get("price_milli") or 0) / 1000.0
                fee = _fmt_money(leg.get("fees_cents"))
                legs_txt.append(f"{side_zh} {leg.get('ts_code')} {qty} 份（参考收盘 {px:.3f} 元，估算费用 {fee}）")
            action_lines.append(f"{act.get('title', '交易指令')}：{'；'.join(legs_txt)}")

    if is_actionable and action_lines:
        conclusion = "本期可执行规则指令：" + "；".join(action_lines) + "。"
    else:
        conclusion = (
            f"本期处于{mr.get('regime_label_zh', '结构震荡档')}（{mr.get('style_label_zh', '风格均衡')}），"
            f"未触发新的规则调仓阈值；{deconc.get('status_summary_zh', '维持当前配置观察。')}"
        )

    regime_desc = (
        f"双锚攻防档位：{mr.get('regime_label_zh', '未知')}（目标权益上限 {_fmt_pct(mr.get('target_equity_pct'), 0)}，"
        f"防御现金下限 {_fmt_pct(mr.get('defensive_cash_pct'), 0)}）；风格：{mr.get('style_label_zh', '均衡')}。"
    )
    spread = mr.get("style_spread_20d_pp")
    if isinstance(spread, (int, float)):
        regime_desc += f"近20日大小盘相对收益差 {spread:+.2f} 个百分点。"

    deconc_mode = str(deconc.get("plan_mode") or "STANDARD")
    is_grind25 = (deconc_mode == "BOTTOM_GRIND_25")
    tranches = deconc.get("tranches") or []
    open_excess = [t for t in tranches if isinstance(t, dict) and t.get("status") in ("PENDING", "TRIGGERED")]
    gg = deconc.get("grind_guards") or {}
    slope_val = gg.get("ma60_slope10_pct")
    slope_txt = f"{slope_val:+.2f}%" if isinstance(slope_val, (int, float)) else "测算中"
    reload_target_val = gg.get("reload_target_cny")
    reload_txt = f"{_tick_price(reload_target_val)} 元" if isinstance(reload_target_val, (int, float)) else "待确认"

    deconc_next = []
    if deconc_cancelled:
        if align.get("enabled"):
            if int(align.get("unmanaged_legacy_after_cents") or 0) > 0:
                if is_cash_reservoir:
                    deconc_next.append(
                        "次日继续按单日换手平滑上限出清剩余非目标持仓，并按目标权益上限分批配置目标底盘，"
                        f"防御剩余资金转入{CASH_RESERVOIR_PHRASE}（已持有国债 ETF 不强卖、不补仓）"
                    )
                else:
                    deconc_next.append("次日继续按单日换手平滑上限出清剩余非目标持仓，并按目标权益上限分批配置底盘与国债蓄水池")
            else:
                deconc_next.append("风险权益权重偏离达到漂移带或市场双锚切换档位时触发组合双向对齐")
        else:
            deconc_next.append("风险权益权重偏离目标或市场双锚切换档位时触发组合双向对齐")
    elif is_grind25:
        if open_excess:
            if deconc.get("rebound_trigger_cny") is not None:
                deconc_next.append(f"超额份额反弹 +8% 减仓价 {_tick_price(deconc['rebound_trigger_cny'])} 元")
            if deconc.get("downside_protect_mode") == "SUPPORT_FLOOR" and deconc.get("downside_protect_cny") is not None:
                deconc_next.append(f"连续2日跌破箱体防守位 {_tick_price(deconc['downside_protect_cny'])} 元（已取消低位月度强卖）")
            elif deconc.get("ma60_protect_cny") is not None:
                deconc_next.append(f"防守期连续2日跌破60日线保护位 {_tick_price(deconc['ma60_protect_cny'])} 元")
            deconc_next.append(f"四门槛回补参考：60日均线斜率 {slope_txt}（需非负）且折价7%位 {reload_txt}")
        else:
            tac_shares_cur = int(deconc.get("tactical_shares") or 0)
            if tac_shares_cur >= 100 and deconc.get("tactical_take_profit_cny") is not None:
                deconc_next.append(f"机动降本仓位止盈 +7.5% 目标价 {_tick_price(deconc['tactical_take_profit_cny'])} 元（上破60日线则按均线追踪止盈）")
            else:
                deconc_next.append(
                    f"四门槛回补条件：60日均线10日斜率 {slope_txt}（需走平非负）、折价7%目标位 {reload_txt}、近3日超卖极值及右侧阳线站稳5日线"
                )
            deconc_next.append("超配被动漂移达34%且出现滞涨信号时高抛回落至25%底仓")
    else:
        if deconc.get("rebound_trigger_cny") is not None:
            deconc_next.append(f"反弹 +8% 目标价 {_tick_price(deconc['rebound_trigger_cny'])} 元")
        if deconc.get("next_monthly_trigger_date"):
            deconc_next.append(f"下个保底月度窗口 {_ymd(deconc['next_monthly_trigger_date'])}")
        if deconc.get("downside_protect_mode") == "SUPPORT_FLOOR" and deconc.get("downside_protect_cny") is not None:
            deconc_next.append(f"磨底箱体防守位 {_tick_price(deconc['downside_protect_cny'])} 元")
        elif deconc.get("ma60_protect_cny") is not None:
            deconc_next.append(f"60日均线防守位 {_tick_price(deconc['ma60_protect_cny'])} 元")
    deconc_line = str(deconc.get("status_summary_zh") or "集中度换马状态未初始化。")

    reasons: List[str] = [regime_desc]
    if action_lines:
        reasons.append("可执行动作：" + "；".join(action_lines))
    else:
        reasons.append(deconc_line)
    if rem.get("needs_reminder") and rem.get("message_zh"):
        reasons.append(str(rem["message_zh"]))

    hwm_dd = router.get("hwm_drawdown_pct")
    gradual_risk_suffix = "；启用两段渐进控撤三档缓冲（工作高水位回撤 8% 权益上限压至 50%、11% 压至 25%、13.5% 熔断锁仓并压至 10% 生命线；真实峰值永不重锚）" if is_gradual else ""
    max_risk = (
        f"第一风险源：{focus_name}（{focus_code}）占比 {_fmt_pct((focus_weight or 0) * 100)}；"
        f"动态高水位 {_fmt_money(router.get('hwm_nav_cents'))} 对应 {active_l2_txt} 熔断生命线 {_fmt_money(router.get('lifeline_nav_cents'))}"
        f"（当前自高水位回撤 {_fmt_pct(hwm_dd)}，距离生命线安全缓冲 {_fmt_pct(router.get('lifeline_buffer_pct'))}{gradual_risk_suffix}）。"
    )
    change_condition = (
        "触发任意以下条件即更新动作："
        + ("；".join(deconc_next) if deconc_next else ("组合权重偏离触发双向对齐阈值" if deconc_cancelled else "159558.SZ 达到分批减仓条件"))
        + f"，或账户自动态高水位回撤达到 {active_l2_txt} 生命线。"
    )
    if is_actionable and action_lines:
        execution_note = "已按规则生成可执行份数，请核对委托价格与券商端余额后手动下单。"
    elif gate_satisfied:
        execution_note = "本日未触发新增买卖阈值，按既定价格触发线与风控护栏持续跟踪。"
    else:
        execution_note = "账户基础核验或快照未确认为当日有效状态，本报告仅作只读观察参考，不授权直接下单。"

    # 2. 账户与风险
    ref = "" if gate_satisfied else "（参考）"
    account_status_note = "已按最新交易增量确认（可执行规则已启用）" if gate_satisfied else "待确认（仅作研究参考）"
    metrics: List[List[str]] = [
        [f"总资产{ref}", _fmt_money(total_cents)],
        [f"现金{ref}", _fmt_money(cash_cents)],
        [f"证券市值{ref}", _fmt_money(securities_cents)],
        [f"理财/其他资产{ref}", _fmt_money(wealth_cents)],
        ["初始投入本金", _fmt_money(principal.get("initial_principal_cents"))],
        [
            "距本金回本差额",
            f"{_fmt_money(principal.get('to_principal_gap_cents'))}（需涨 {_fmt_pct(principal.get('to_principal_return_needed_pct'))}）",
        ],
        [
            "动态高水位及日期",
            f"{_fmt_money(router.get('hwm_nav_cents'))}（{_ymd(router.get('hwm_date'))}）",
        ],
        [
            f"{active_l2_txt} 熔断生命线与缓冲",
            f"{_fmt_money(router.get('lifeline_nav_cents'))}（缓冲 {_fmt_pct(router.get('lifeline_buffer_pct'))}）",
        ],
        [
            "档位目标权益占比",
            f"{mr.get('regime_label_zh', '')}｜目标 {_fmt_pct(mr.get('target_equity_pct'), 0)}（当前最大持仓占比 {_fmt_pct((focus_weight or 0) * 100)}）",
        ],
    ]
    narrative = (
        f"账户安全状态：{router.get('circuit_breaker_label_zh', '正常运作')}，"
        f"当前较动态高水位回撤 {_fmt_pct(hwm_dd)}，单笔新建仓位严格执行 -8% 硬止损与 +15% 保本上移规则。"
    )
    if rem.get("needs_reminder") and rem.get("message_zh"):
        narrative += " " + str(rem["message_zh"])

    # 3. 三项主要证据
    market = bundle.get("market") or {}
    breadth = market.get("breadth") or {}
    up, down = breadth.get("up"), breadth.get("down")
    amt = breadth.get("amount_yi")
    pct_ma60_raw = mr.get("pct_above_ma60")
    pct_ma60_txt = f"{pct_ma60_raw * 100:.1f}%" if isinstance(pct_ma60_raw, (int, float)) else "—"
    amt_ratio = mr.get("amount_vs_ma20")
    amt_ratio_txt = f"{amt_ratio:.2f} 倍" if isinstance(amt_ratio, (int, float)) else "—"

    exec_cnt = sum(1 for t in tranches if isinstance(t, dict) and t.get("status") == "EXECUTED")
    tranche_desc = "、".join(
        f"第{t.get('tranche_no')}批{t.get('planned_shares')}份({ '已执行' if t.get('status')=='EXECUTED' else '已触发' if t.get('status')=='TRIGGERED' else '跳过' if t.get('status')=='SKIPPED' else '待触发' })"
        for t in tranches if isinstance(t, dict)
    ) or "暂无分批记录"
    cur_shares = deconc.get("current_shares")
    cur_shares_txt = f"当前持仓 {cur_shares} 份，" if isinstance(cur_shares, (int, float)) else ""

    eff_regime = str(router.get("effective_regime") or mr.get("regime") or "")
    target_eq_pct = mr.get("target_equity_pct")
    cur_eq_pct = (
        (securities_cents / total_cents) * 100.0
        if isinstance(securities_cents, (int, float)) and isinstance(total_cents, (int, float)) and total_cents > 0
        else None
    )
    cash_pct = (
        (cash_cents / total_cents) * 100.0
        if isinstance(cash_cents, (int, float)) and isinstance(total_cents, (int, float)) and total_cents > 0
        else None
    )

    if eff_regime == "DEFENSIVE":
        regime_rule_note = (
            "需双锚脱离同步空头且全市场站上60日线占比回升至 30% 以上并连续两日确认，方可升入震荡结构档（60%）；"
            "全面进攻档（85%）需至少一锚多头、站上60日线达 45% 以上且量比达 0.85 倍。"
        )
        if is_cash_reservoir:
            budget_rule_note = (
                f"当前处于空头防守档（权益上限 {_fmt_pct(target_eq_pct, 0)}），存量权益（{_fmt_pct(cur_eq_pct)}）仍高于档位上限，"
                f"账上已释放的 {_fmt_money(cash_cents)} 现金转入{CASH_RESERVOIR_PHRASE}，暂不新开权益仓位。"
            )
        else:
            budget_rule_note = (
                f"当前处于空头防守档（权益上限 {_fmt_pct(target_eq_pct, 0)}），存量权益（{_fmt_pct(cur_eq_pct)}）仍高于档位上限，"
                f"账上已释放的 {_fmt_money(cash_cents)} 现金留作防守安全垫（可参与盘后现金理财或国债逆回购），暂不新开权益仓位。"
            )
    elif eff_regime == "OFFENSIVE":
        regime_rule_note = (
            "全面进攻档需持续保持至少一锚多头、另一锚非空头且全市场站上60日线占比不低于 45%、量比不低于 0.85 倍；"
            "若任一条件连续两日走弱则退回震荡结构档（60%）。"
        )
        if isinstance(cur_eq_pct, float) and isinstance(target_eq_pct, (int, float)) and cur_eq_pct >= target_eq_pct:
            budget_rule_note = (
                f"当前存量权益（{_fmt_pct(cur_eq_pct)}）已达或高于本档目标上限（{_fmt_pct(target_eq_pct, 0)}），"
                f"账上 {_fmt_money(cash_cents)} 现金暂作安全缓冲；待市场升入更高档位或存量权益降至上限内后自动释放买入预算。"
            )
        else:
            budget_rule_note = (
                f"当前权益占比 {_fmt_pct(cur_eq_pct)} 低于本档上限 {_fmt_pct(target_eq_pct, 0)}，"
                f"账上 {_fmt_money(cash_cents)} 现金可按超级基金（1,000 元起）或主板个股回踩（8,000 元起）阈值释放增量买入预算。"
            )
    elif eff_regime == "ICE_10":
        regime_rule_note = (
            "当前处于冰点阻尼防守档（35%）：全市场站上60日线占比跌破 10% 后触发 15 交易日阻尼防超卖误砍；"
            "若触及二阶段回撤熔断锁则立即退回 10% 生命线，否则待窗口期结束或升入复苏/结构档后再行调整。"
        )
        if isinstance(cur_eq_pct, float) and isinstance(target_eq_pct, (int, float)) and cur_eq_pct >= target_eq_pct:
            if is_cash_reservoir:
                budget_rule_note = (
                    f"当前存量权益（{_fmt_pct(cur_eq_pct)}）已达或高于本档目标上限（{_fmt_pct(target_eq_pct, 0)}），"
                    f"账上 {_fmt_money(cash_cents)} 现金转入{CASH_RESERVOIR_PHRASE}。"
                )
            else:
                budget_rule_note = (
                    f"当前存量权益（{_fmt_pct(cur_eq_pct)}）已达或高于本档目标上限（{_fmt_pct(target_eq_pct, 0)}），"
                    f"账上 {_fmt_money(cash_cents)} 现金与国债蓄水池保持防御配置。"
                )
        else:
            budget_rule_note = (
                f"当前权益占比 {_fmt_pct(cur_eq_pct)} 低于本档上限 {_fmt_pct(target_eq_pct, 0)}，"
                f"可按核心底波与黄金、国债目标比例分批补充配置。"
            )
    elif eff_regime == "RECOVERY":
        regime_rule_note = (
            "当前处于冰点复苏试探档（40%）：连续下跌触发深跌超卖后右侧企稳并获次日量能确认，可分批试探配置；"
            "若重回高波动破位将退守防守档（25%），若双锚走强且站上60日线达 30% 以上将升入震荡结构档（60%）。"
        )
        if isinstance(cur_eq_pct, float) and isinstance(target_eq_pct, (int, float)) and cur_eq_pct >= target_eq_pct:
            budget_rule_note = (
                f"当前存量权益（{_fmt_pct(cur_eq_pct)}）已达或高于本档目标上限（{_fmt_pct(target_eq_pct, 0)}），"
                f"账上 {_fmt_money(cash_cents)} 现金暂作安全缓冲；待市场升入更高档位或存量权益降至上限内后自动释放买入预算。"
            )
        else:
            budget_rule_note = (
                f"当前权益占比 {_fmt_pct(cur_eq_pct)} 低于本档上限 {_fmt_pct(target_eq_pct, 0)}，"
                f"账上 {_fmt_money(cash_cents)} 现金可按冰点复苏试探规则分批释放增量买入预算。"
            )
    else:
        regime_rule_note = (
            "当前处于震荡结构档（60%）：若双锚任一走强且全市场站上60日线达 45% 以上、量比达 0.85 倍并连续两日确认可升入进攻档（85%）；"
            "若双锚转空或站上60日线跌破 30% 将退守防守档（25%）。"
        )
        if isinstance(cur_eq_pct, float) and isinstance(target_eq_pct, (int, float)) and cur_eq_pct >= target_eq_pct:
            budget_rule_note = (
                f"当前存量权益（{_fmt_pct(cur_eq_pct)}）已达或高于本档目标上限（{_fmt_pct(target_eq_pct, 0)}），"
                f"账上 {_fmt_money(cash_cents)} 现金暂作安全缓冲；待市场升入更高档位或存量权益降至上限内后自动释放买入预算。"
            )
        else:
            budget_rule_note = (
                f"当前权益占比 {_fmt_pct(cur_eq_pct)} 低于本档上限 {_fmt_pct(target_eq_pct, 0)}，"
                f"账上 {_fmt_money(cash_cents)} 现金可按超级基金（1,000 元起）或主板个股回踩（8,000 元起）阈值释放增量买入预算。"
            )

    items = [
        {
            "label": "① 市场双锚档位与风格广度",
            "observation": (
                f"{mr.get('regime_label_zh', '未知')}｜{mr.get('style_label_zh', '均衡')}；"
                f"全市场站上60日线占比 {pct_ma60_txt}，成交量比 {amt_ratio_txt}；"
                f"上涨 {up if up is not None else '—'} 家 / 下跌 {down if down is not None else '—'} 家，"
                f"两市成交额 {f'{amt:.0f} 亿' if isinstance(amt, (int, float)) else '—'}。"
                + (f" {_right_side_watch_text(watch)}。" if watch else "")
            ),
            "why": (
                "大盘价值锚（沪深300）与成长弹性锚（中证500、创业板指）叠加全市场站上60日线占比和量比，共同决定进攻85%、结构60%、冰点复苏试探40%、防守25%四档总权益上限（含连续两日收盘防抖确认）。"
                if (policy_rel.get("recovery_overlay_enabled") or is_gradual)
                else "大盘价值锚（沪深300）与成长弹性锚（中证500、创业板指）叠加全市场站上60日线占比和量比，共同决定进攻85%、结构60%、防守15%三档总权益上限（含连续两日收盘防抖确认）。"
            ),
            "rule_note": regime_rule_note,
        },
        (
            {
                "label": "② 组合仓位与双向对齐进度",
                "observation": (
                    f"非目标遗留仓位由 {_fmt_money(align.get('unmanaged_legacy_before_cents'))} 压降至 "
                    f"{_fmt_money(align.get('unmanaged_legacy_after_cents'))}，动作后风险权益占比 "
                    f"{_fmt_pct((align.get('post_action_risk_equity_bps') or 0) / 100.0, 1)}（当前上限 "
                    f"{_fmt_pct((align.get('target_equity_cap_bps') or 0) / 100.0, 0)}，目标底盘配置 {int(align.get('chassis_target_count') or 0)} 只）。"
                    if align.get("enabled")
                    else "已启用无条件目标组合双向对齐引擎，历史集中度换马计划已终止。"
                ),
                "why": "取消单一持仓分批豁免，统一按当前市场档位目标组合与无状态两日收敛上限执行双向对齐，避免遗留仓位继续暴露或反向叠加新仓越过风险上限。",
                "rule_note": ("；".join(deconc_next) if deconc_next else "当市场档位切换或持仓偏离达漂移带时触发双向再平衡") + "。",
            }
            if deconc_cancelled
            else (
                {
                    "label": "② 159558.SZ 25%底仓与震荡磨底降本状态机",
                    "observation": (
                        (
                            f"{cur_shares_txt}目标保留 25% 核心底仓 {deconc.get('target_keep_shares', 20600)} 份，"
                            f"已执行 {exec_cnt}/{len(tranches) or 4} 批超额减仓（余量拆分：{tranche_desc}）；"
                            f"60日均线10日斜率 {slope_txt}（{'走平允许观察' if gg.get('ma60_flat_ready') else '下行期禁止左侧接飞刀'}），"
                            f"折价7%参考位 {reload_txt}。"
                        )
                        if open_excess
                        else (
                            f"{cur_shares_txt}目标 25% 核心底仓 {deconc.get('target_keep_shares', 20600)} 份，"
                            f"当前机动降本持仓 {int(deconc.get('tactical_shares') or 0)} 份（已闭环降本波段 {int(deconc.get('completed_swing_count') or 0)} 轮）；"
                            f"60日均线10日斜率 {slope_txt}，折价7%回补目标位 {reload_txt}。"
                        )
                    ),
                    "why": "取消低位月度强卖，长期留存25%核心半导体设备底仓弹性；仅在60日均线走平+深折价超卖+右侧企稳四门槛齐备时启用单槽+10%战术回补（不设窄幅噪点止损），规避越做越亏风险。",
                    "rule_note": ("；".join(deconc_next) if deconc_next else "按四门槛持续观察") + f"（持仓占比降至30%及以下且超额归零后恢复{hard_l2_txt}标准熔断线）。",
                }
                if is_grind25
                else {
                    "label": "② 159558.SZ 四批换马状态机",
                    "observation": (
                        f"{cur_shares_txt}已执行 {exec_cnt}/{len(tranches) or 4} 批，目标保留底仓 {deconc.get('target_keep_shares', 15000)} 份；"
                        f"拆分计划：{tranche_desc}。"
                    ),
                    "why": "持久化锁定分批份数避免每日无状态重复卖出，在保留核心半导体设备底仓弹性的同时有序降低单一标的集中暴露。",
                    "rule_note": "下一批触发条件：" + ("；".join(deconc_next) if deconc_next else "按月度窗口顺延") + "。",
                }
            )
        ),
        {
            "label": "③ 账户仓位水位与增量资金预算",
            "observation": (
                f"当前证券市值 {_fmt_money(securities_cents)}（占总资产 {_fmt_pct(cur_eq_pct)}），"
                f"可用现金 {_fmt_money(cash_cents)}（占 {_fmt_pct(cash_pct)}）；当前档位目标权益上限 {_fmt_pct(target_eq_pct, 0)}。"
            ),
            "why": "增量权益买入预算由「档位目标权益上限减去当前存量权益市值」与「可用现金减去防守现金底线」共同约束，防止在空头防守期或权益超配时继续叠加风险敞口。",
            "rule_note": budget_rule_note,
        },
    ]

    # 4. 持仓判断
    holdings_rows: List[Dict[str, str]] = []
    for h in holdings_of(bundle):
        ts_code = str(h.get("ts_code") or "")
        name = str(h.get("name") or ts_code)
        quote = _get(h, "research", "quote") or {}
        close_px = _tick_price(quote.get("close_cny")) if quote.get("close_cny") is not None else "—"
        chg = quote.get("pct_chg")
        chg_txt = f"{chg:+.2f}%" if isinstance(chg, (int, float)) else "—"
        if ts_code == "159558.SZ" and not deconc_cancelled:
            has_159558_act = is_actionable and any("159558.SZ" in l for l in action_lines)
            if is_grind25:
                if has_159558_act and any("159558.SZ" in l and ("买入" in l or "回补" in l) for l in action_lines):
                    judgment = "执行磨底回补"
                elif has_159558_act:
                    judgment = "执行减仓降本"
                else:
                    judgment = "保留25%底仓并按磨底规则观察"
            else:
                judgment = "执行减仓" if has_159558_act else "按四批换马持有观察"
            basis = f"收盘 {close_px} 元（{chg_txt}），权重 {_fmt_pct((h.get('weight') or 0) * 100)}；{deconc_line}"
        elif deconc_cancelled and is_actionable and any(ts_code in l and "卖出" in l for l in action_lines):
            judgment = "按目标对齐规则有序出清"
            basis = f"收盘 {close_px} 元（{chg_txt}），权重 {_fmt_pct((h.get('weight') or 0) * 100)}；不在当前目标组合内，按单日换手平滑上限分批回笼。"
        else:
            judgment = "继续持有并随组合跟踪"
            basis = f"收盘 {close_px} 元（{chg_txt}），权重 {_fmt_pct((h.get('weight') or 0) * 100)}。"
        holdings_rows.append({"symbol": f"{ts_code}（{name}）", "judgment": judgment, "basis": basis})

    # 5. 是否存在更好的选择
    action_buy_codes = {
        str(leg.get("ts_code") or "")
        for act in actions if isinstance(act, dict)
        for leg in (act.get("legs") or []) if isinstance(leg, dict) and leg.get("side") == "BUY"
    }
    options: List[Dict[str, str]] = []
    super_cands = cockpit.get("super_etf_candidates") or []
    for cand in super_cands[:3]:
        if not isinstance(cand, dict):
            continue
        prem = f"折溢价 {cand['premium_pct']:+.2f}%" if isinstance(cand.get("premium_pct"), (int, float)) else "场内折溢价正常"
        if is_actionable and cand.get("ts_code") in action_buy_codes:
            super_gap = "本期已生成可执行买入指令。"
        elif eff_regime == "DEFENSIVE":
            if is_cash_reservoir:
                super_gap = (
                    f"账户已有可用现金 {_fmt_money(cash_cents)}，但当前处于空头防守档"
                    f"（权益上限 {_fmt_pct(target_eq_pct, 0)}，存量权益已占 {_fmt_pct(cur_eq_pct)}），"
                    f"防守期冻结权益新开仓，现金按{CASH_RESERVOIR_PHRASE}处理。"
                )
            else:
                super_gap = (
                    f"账户已有可用现金 {_fmt_money(cash_cents)}，但当前处于空头防守档"
                    f"（权益上限 {_fmt_pct(target_eq_pct, 0)}，存量权益已占 {_fmt_pct(cur_eq_pct)}），防守期冻结权益新开仓，现金留作防守缓冲。"
                )
        elif isinstance(cur_eq_pct, float) and isinstance(target_eq_pct, (int, float)) and cur_eq_pct >= target_eq_pct:
            super_gap = (
                f"账户已有可用现金 {_fmt_money(cash_cents)}，但当前存量权益占比 {_fmt_pct(cur_eq_pct)} 高于本档上限 "
                f"{_fmt_pct(target_eq_pct, 0)}，待升档或权益占比回落后按优先级配置。"
            )
        else:
            super_gap = "作为当前占优风格备选标的跟踪，达到调仓阈值时按优先级配置。"
        options.append({
            "name": f"东财免五超级基金｜{cand.get('name')}（{cand.get('ts_code')}）",
            "upside": f"收盘 {_tick_price(cand.get('close_cny'))} 元，{cand.get('style_match_zh', '匹配当前风格')}。",
            "cost": f"{cand.get('fee_label_zh', '万分之0.5佣金免5元')}，{prem}。",
            "gap": super_gap,
        })
    pioneer_cands = cockpit.get("sector_pioneer_candidates") or []
    for p_cand in pioneer_cands[:2]:
        if not isinstance(p_cand, dict):
            continue
        options.append({
            "name": f"超级行业先导候选｜{p_cand.get('name')}（{p_cand.get('ts_code')}）",
            "upside": (
                f"收盘 {_tick_price(p_cand.get('close_cny'))} 元（高于60日线 {_tick_price(p_cand.get('ma60_cny'))} 元），"
                f"近20/60日收益 {p_cand.get('ret20_pct', 0):+.2f}% / {p_cand.get('ret60_pct', 0):+.2f}%，"
                f"综合动量评分 {p_cand.get('blend_score_pct', 0):+.2f}%。"
            ),
            "cost": "东财超级白名单（万分之0.5佣金免5元低消）。",
            "gap": "当超级行业先导子策略激活且存在可用权益预算时纳入轮动排序，防守或预算受限期仅作跟踪储备。",
        })
    stock_cands = cockpit.get("stock_swing_candidates") or []
    s_stock_status = (router.get("sub_strategies") or {}).get("s_stock_swing")
    for s_cand in stock_cands[:2]:
        if not isinstance(s_cand, dict):
            continue
        reason_snippet = "；".join(str(r) for r in (s_cand.get("reasons_zh") or [])[:2] if r)
        options.append({
            "name": f"个股波段先锋候选｜{s_cand.get('name')}（{s_cand.get('ts_code')}，{s_cand.get('industry', '主板')}）",
            "upside": f"强势股缩量回踩20日线企稳，参考买价 {_tick_price(s_cand.get('entry_ref_price_cny'))} 元（最高不追过 {_tick_price(s_cand.get('max_chase_price_cny'))} 元）；{reason_snippet}。",
            "cost": f"东财个股佣金万分之 2.5（最低 5 元），单笔至少 8,000 元、单股上限 18%、硬止损 {_tick_price(s_cand.get('hard_stop_price_cny'))} 元（{s_cand.get('stop_loss_pct', -8):+.2f}%）。",
            "gap": "当前子策略已放行；若预算与市场挡位满足将自动生成开仓动作，否则暂作候选储备。" if s_stock_status == "ACTIVE" else f"当前状态：{sub_zh.get('stock_swing_label', '警戒或防守期暂停新开仓')}。",
        })
    if not stock_cands:
        options.append({
            "name": f"个股波段先锋子策略｜{sub_zh.get('stock_swing_label', '强势股缩量回踩20日线买点已解锁运行')}",
            "upside": "仅放行强势股缩量回踩20日均线买点（平台突破买点已按样本外实证剔除），严格执行单笔风险不超过总资产 1.3% 与 18% 单股上限。",
            "cost": "东财个股佣金万分之 2.5（最低 5 元），需 8,000 元以上单笔资金门槛且严守 -8% 硬止损。",
            "gap": "当日无同时满足缩量回踩20日线与财务质量门槛的主板标的，不勉强凑单。" if s_stock_status == "ACTIVE" else "当前处于高水位警戒、熔断或防守期，暂停新开个股仓位，仅执行存量止损或移动止盈。",
        })

    # 6. 下一交易日关注
    next_date = str(portfolio.get("expected_next_trade_date") or "")
    gradual_guard_note = "两段渐进护栏：工作高水位回撤达 8% 权益上限压至 50%，达 11% 压至 25%，达 13.5% 熔断锁仓并压至 10% 生命线。" if is_gradual else ""
    lifeline_text = (
        f"{_ymd(next_date)}：重仓换马未完成期间启用 12% 前置熔断清零高波动权益（国债与货基豁免），同时盯防 {hard_l2_txt} 硬生命线 {_fmt_money(router.get('lifeline_nav_cents'))}。{gradual_guard_note}"
        if preemptive_active
        else f"{_ymd(next_date)}：盯防动态高水位 {active_l2_txt} 熔断生命线 {_fmt_money(router.get('lifeline_nav_cents'))}，破线无条件压仓至 {'10%' if is_gradual else '15%'} 以下。{gradual_guard_note}"
    )
    deconc_cond_prefix = (
        "组合双向对齐跟踪——"
        if deconc_cancelled
        else ("159558.SZ 25%底仓与磨底降本观察位——" if is_grind25 else "159558.SZ 四批换马触发位——")
    )
    conditions: List[str] = [
        f"{_ymd(next_date)}：{deconc_cond_prefix}" + ("；".join(deconc_next) if deconc_next else "待触发") + "。",
        lifeline_text,
        f"{_ymd(next_date)}：新建个股统一遵循单笔 -8% 硬止损、+15% 提至保本及 20 日均线移动止盈，跨境买入严禁超过 +2.5% 溢价；防御性卖出若盘中收复 20 日线且双锚放量推力反转，须等 14:45–15:00 收盘确认，硬止损与熔断清零除外。",
    ]

    policy_ver_clause = f"（{policy_ver}）" if policy_ver else ""
    notes: List[str] = [
        f"本报告由 V3 进取型低频攻防引擎{policy_ver_clause}与固定账户账本状态机生成，行情来自本地只读收盘缓存。",
        f"账本最近事件记录截止 {_ymd(gate.get('reported_events_through'))}；{rem.get('message_zh') or '保持定期同步券商交割流水。'}",
    ]
    cb_rows = cockpit.get("cross_border_monitor") or []
    blocked_cb = [c for c in cb_rows if isinstance(c, dict) and c.get("buy_blocked")]
    if blocked_cb:
        cb_summary = "、".join(
            f"{c.get('name')}({c.get('ts_code')}，{c.get('status_zh')})"
            for c in blocked_cb[:3]
        ) + (" 等。" if len(blocked_cb) > 3 else "。")
        notes.append("后台折溢价风控备案（仅作禁买拦截，非重点关注方向）：当日触发超 +2.5% 溢价或净值滞后禁买的跨境品种含 " + cb_summary)
    notes.extend(str(trigger) for trigger in (first_section.get("observation_triggers") or [])[:2] if trigger)

    pillars_raw = cockpit.get("three_pillar_cockpit") if isinstance(cockpit.get("three_pillar_cockpit"), dict) else {}
    fr = cockpit.get("fundamental_regime") if isinstance(cockpit.get("fundamental_regime"), dict) else {}
    fvo = cockpit.get("fvo") if isinstance(cockpit.get("fvo"), dict) else {}
    erp_pct = fr.get("erp_pct_756")
    bp_pct = fr.get("bp_pct_756")
    dv_bps = fr.get("dv_lowvol_bps")
    spread_bps = fr.get("term_spread_bps")
    edi_bps = fr.get("edi_bps")
    b1_zh = str(fr.get("b1_state_label_zh") or "中性状态（100% 透传技术面档位）")
    erp_txt = f"{erp_pct * 100:.1f}%" if isinstance(erp_pct, (int, float)) else "待补充"
    bp_txt = f"{bp_pct * 100:.1f}%" if isinstance(bp_pct, (int, float)) else "待补充"
    dv_txt = f"{dv_bps / 100.0:.2f}%" if isinstance(dv_bps, (int, float)) else "待补充"
    spread_txt = f"{spread_bps:+.0f} 基点" if isinstance(spread_bps, (int, float)) else "待补充"
    edi_txt = f"{edi_bps / 100.0:+.1f}%" if isinstance(edi_bps, (int, float)) else "待补充"
    fvo_eff = fvo.get("effective_delta_bps")
    fvo_zh = (
        str(fvo.get("summary_zh") or "0 主观偏移，纯系统运行")
        if isinstance(fvo_eff, (int, float)) and fvo_eff != 0
        else "0 主观偏移，纯系统运行"
    )
    cockpit_pillars = {
        "technical": str(pillars_raw.get("technical_zh") or f"{mr.get('regime_label_zh', '结构震荡档')}｜{mr.get('style_label_zh', '风格均衡')}，站上60日线 {pct_ma60_txt}；{router.get('circuit_breaker_label_zh', '正常受控')}"),
        "fundamental": str(pillars_raw.get("fundamental_zh") or f"{b1_zh}（756日风险溢价分位 {erp_txt}、市净率分位 {bp_txt}、低波股息率 {dv_txt}）"),
        "forward_view": str(pillars_raw.get("forward_view_zh") or f"只读参考：国债10Y-1Y期限利差 {spread_txt}，季报盈利扩散度 {edi_txt}；主观视角：{fvo_zh}"),
    }

    ver_subtitle = f"｜策略版本 {policy_ver}" if policy_ver else ""
    result = {
        "title": f"A 股攻防实战日报｜{_ymd(as_of)}收盘",
        "subtitle": f"生成于 {generated_at}（北京时间）｜市场数据截至交易日 {_iso(as_of)}{ver_subtitle}",
        "account_status": f"账户数据：{account_status_note}",
        "cockpit_pillars": cockpit_pillars,
        "sections": {
            "今日判断": {
                "conclusion": conclusion,
                "reasons": reasons[:3],
                "max_risk": max_risk,
                "change_condition": change_condition,
                "execution_note": execution_note,
            },
            "账户与风险": {
                "metrics": metrics,
                "narrative": narrative,
            },
            "三项主要证据": {"items": items},
            "持仓判断": {"holdings": holdings_rows},
            "是否存在更好的选择": {
                "options": options,
                "common_note": "东财超级白名单享万分之 0.5 佣金且免 5 元低消；其余非白名单基金与主板个股按万分之 2.5、最低 5 元核算。",
            },
            "下一交易日关注": {"conditions": conditions},
            "数据说明与参考来源": {"notes": notes, "sources": []},
        },
    }
    return humanize_tree(result)


_S5_ASSET_NAMES: Dict[str, str] = {
    "510300.SH": "沪深300ETF",
    "510500.SH": "中证500ETF",
    "159915.SZ": "创业板ETF",
    "510880.SH": "红利ETF",
    "512890.SH": "红利低波ETF",
    "518880.SH": "黄金ETF",
    "159980.SZ": "有色ETF",
    "159985.SZ": "豆粕ETF",
    "511010.SH": "国债ETF",
    "511880.SH": "银华日利货币ETF",
    "159241.SZ": "航空航天ETF",
    "159278.SZ": "机器人ETF",
    "159558.SZ": "半导体设备ETF",
    "516080.SH": "创新药ETF",
    "560390.SH": "电网设备ETF",
    "159649.SZ": "国开债ETF",
    "159330.SZ": "东财沪深300ETF",
    "159337.SZ": "东财中证500ETF",
    "159205.SZ": "东财创业板ETF",
    "159549.SZ": "天弘红利低波100ETF",
    "159207.SZ": "广发智选高股息ETF",
    "CASH_EQUIVALENT": "现金及天天宝货基蓄水池",
}

_S5_STATUS_ZH: Dict[str, str] = {
    "OK": "数据完整就绪",
    "DEGRADED": "部分数据降级",
    "NOT_READY": "数据尚未就绪",
}

_S5_ADMISSION_ZH: Dict[str, str] = {
    "APPROVED_LIVE": "已批准实盘执行",
    "SHADOW_ONLY": "影子观察模式（仅作研究记录，暂不授权实盘下单）",
    "SUSPENDED": "实盘准入已暂停",
    "REVOKED": "实盘准入已撤销",
}

_S5_DECISION_ZH: Dict[str, str] = {
    "REBALANCE": "触发调仓",
    "EXIT_LEGACY_ONLY": "盘间仅清退非策略存量持仓（维持组合不动）",
    "HOLD_OFF_CADENCE": "非月末调仓窗口，维持持有",
    "HOLD_DEADBAND": "偏离未超阈值死区，维持持有",
    "FAIL_CLOSED": "安全闭锁（暂不出具调仓建议）",
}

_S5_DEFENSIVE_MODE_ZH: Dict[str, str] = {
    "CASH_EQUIVALENT": "现金及天天宝货基蓄水池",
    "TREASURY_ETF": "国债交易所交易基金蓄水池",
}

_S5_LEG_ACTION_ZH: Dict[str, str] = {
    "EXIT_LEGACY": "清退非策略存量持仓",
    "REBALANCE_TRIM": "超配减仓",
    "REBALANCE_ADD": "低配增持",
}

_S5_FUNDING_ZH: Dict[str, str] = {
    "CASH_READY": "可用现金直接覆盖",
    "SELL_PROCEEDS": "卖出回笼资金",
    "FUNDING_DEPENDENT_ON_REDEMPTION": "需先赎回天天宝货基后买入",
    "FUNDING_DEPENDENT_ON_SELLS": "需待卖出成交回笼资金后执行",
}

_S5_EXECUTION_WINDOW_ZH: Dict[str, str] = {
    "09:15-09:25_OPEN_OR_CONTINUOUS": "09:15-09:25 集合竞价或连续竞价卖出",
    "09:30+_LIMIT_AT_OR_BELOW_MAX_BUY": "09:30 后按不高于限追买价挂单",
    "AFTER_WEALTH_REDEMPTION_LIMIT": "先赎回天天宝货基，到账后按限价挂单",
    "AFTER_SELL_PROCEEDS_CONFIRMED_LIMIT": "待前置卖单成交回笼资金后按限价挂单",
}

_S5_BLOCKED_REASON_ZH: Dict[str, str] = {
    "ETF_PREMIUM_ABOVE_250BPS": "场内溢价超过 +2.5% 保护上限，暂缓买入",
    "ETF_PREMIUM_ABOVE_LIMIT": "场内溢价超过保护上限，暂缓买入",
    "ETF_NAV_STALE_OR_MISSING": "基金参考净值滞后或缺失，暂缓买入",
    "ETF_PREMIUM_HYSTERESIS_LOCKED": "近 5 日曾触发高溢价，尚未连续两日收盘回落至 +1.5% 以内，暂缓买入",
}

_S5_SKIPPED_REASON_ZH: Dict[str, str] = {
    "SKIPPED_BELOW_MIN_LEG_NOTIONAL": "低于单笔最小交易金额门槛，暂不拆单",
    "SKIPPED_T1_LOCKED": "受当日买入 T+1 锁仓限制，暂不可卖出",
    "SKIPPED_INSUFFICIENT_CASH": "可用资金不足，暂缓执行",
    "SKIPPED_TRANCHE_LEG_CAP": "超出单批调仓 10 笔上限，顺延后续批次",
    "SKIPPED_SUSPENDED": "标的停牌冻结，暂不可交易",
}

_S5_STATE_BASIS_ZH: Dict[str, str] = {
    "ledger_reconstruction": "账本流水重建",
    "same_day_snapshot": "当日确认快照",
    "ledger_replay": "账本流水重放",
    "snapshot_only": "快照估值",
}

_S5_GLIDE_TRANCHE_STATUS_ZH: Dict[str, str] = {
    "WAITING": "本批尚未到计划日，等待中",
    "TRANCHE_DUE": "本批分批调仓已到期待执行",
    "TRANCHE_EXECUTED_PENDING_ADVANCE": "本批已执行完毕，待人工确认推进下一批",
}

_S5_GAP_ALERT_ZH: Dict[str, str] = {
    "PROLONGED_GAP": "持续缺口预警",
    "WATCH": "持续观察",
    "ACTIVE_BLOCK": "当前拦截",
}

_S5_PROVENANCE_ZH = "历史样本回溯参考口径，实盘请以当日准入与账本核对状态为准"

_S5_TEXT_REPLACEMENTS: List[tuple] = [
    ("RETROSPECTIVE_RESEARCH_DIAGNOSTIC_NOT_QUALIFIED_PIT_NOT_PROSPECTIVE_OOS", _S5_PROVENANCE_ZH),
    ("PROLONGED_GAP", "持续缺口预警"),
    ("ACTIVE_BLOCK", "当前拦截"),
    ("implicit_no_new_trades_unless_reported", "默认无新增交易策略"),
    ("account_snapshot_stale", "账户快照早于报告日"),
    ("TRANCHE_EXECUTED_PENDING_ADVANCE", _S5_GLIDE_TRANCHE_STATUS_ZH["TRANCHE_EXECUTED_PENDING_ADVANCE"]),
    ("TRANCHE_DUE", _S5_GLIDE_TRANCHE_STATUS_ZH["TRANCHE_DUE"]),
    ("GLIDE_TRANCHE_OVERDUE", "过渡期分批推进已逾期"),
    ("glide_tranche_executed_pending_advance: ", "过渡期分批进度："),
    ("glide_tranche_executed_pending_advance", "过渡期分批进度"),
    ("glide_anchor_target_unavailable", "过渡期分批目标权重基准不可用"),
    ("glide_anchor_unavailable", "过渡期分批基准回放不可用"),
    ("pending_settlement_settles_by_next_open", "待交割资金将于下一开盘前到账"),
    ("运行 portfolio-s5-glide advance 推进下一批", "确认推进下一批"),
    ("portfolio-s5-glide advance", "过渡期分批推进确认"),
    ("S5_DOM_HRP_CAP35_CASH", "国内多资产分层风险平价策略"),
    ("FUNDING_DEPENDENT_ON_REDEMPTION", "需先赎回天天宝货基后买入"),
    ("FUNDING_DEPENDENT_ON_SELLS", "需待卖出回笼资金后执行"),
    ("AFTER_WEALTH_REDEMPTION_LIMIT", "先赎回天天宝货基后按限价挂单"),
    ("AFTER_SELL_PROCEEDS_CONFIRMED_LIMIT", "待卖出成交回笼资金后按限价挂单"),
    ("09:15-09:25_OPEN_OR_CONTINUOUS", "09:15-09:25 集合竞价或连续竞价卖出"),
    ("09:30+_LIMIT_AT_OR_BELOW_MAX_BUY", "09:30 后按不高于限追买价挂单"),
    ("SKIPPED_BELOW_MIN_LEG_NOTIONAL", "低于单笔最小交易金额门槛"),
    ("SKIPPED_INSUFFICIENT_CASH", "可用资金不足"),
    ("SKIPPED_T1_LOCKED", "受当日买入 T+1 锁仓限制"),
    ("SKIPPED_TRANCHE_LEG_CAP", "超出单批调仓 10 笔上限"),
    ("SKIPPED_SUSPENDED", "标的停牌冻结"),
    ("ETF_PREMIUM_HYSTERESIS_LOCKED", "近 5 日曾触发高溢价且尚未连续两日回落至 +1.5% 以内"),
    ("ETF_PREMIUM_ABOVE_250BPS", "场内溢价超过 +2.5% 保护上限"),
    ("ETF_PREMIUM_ABOVE_LIMIT", "场内溢价超过保护上限"),
    ("ETF_NAV_STALE_OR_MISSING", "基金参考净值滞后或缺失"),
    ("CASH_EQUIVALENT", "现金及天天宝货基蓄水池"),
    ("TREASURY_ETF", "国债交易所交易基金蓄水池"),
    ("APPROVED_FOR_ACCOUNT", "已签署账户级实盘批复"),
    ("NOT_APPROVED", "尚未签署正式实盘批复"),
    ("APPROVED_LIVE", "已批准实盘执行"),
    ("SHADOW_ONLY", "影子观察模式"),
    ("EXIT_LEGACY_ONLY", "盘间仅清退非策略存量持仓"),
    ("EXIT_LEGACY", "清退非策略存量持仓"),
    ("REBALANCE_TRIM", "超配减仓"),
    ("REBALANCE_ADD", "低配增持"),
    ("HOLD_OFF_CADENCE", "非月末调仓窗口维持持有"),
    ("HOLD_DEADBAND", "偏离未超阈值死区维持持有"),
    ("FAIL_CLOSED", "安全闭锁"),
    ("SELL_PROCEEDS", "卖出回笼资金"),
    ("CASH_READY", "可用现金直接覆盖"),
    ("UNREPORTED_TRADE_RISK", "存在未申报成交风险"),
    ("DATA_UNAVAILABLE", "数据暂缺"),
    ("DEGRADED", "部分数据降级"),
    ("NOT_READY", "数据尚未就绪"),
    ("NO_ACTION", "暂不操作"),
    ("implementation_fingerprint", "策略实现标识"),
    ("REPORT_SHA256", "报告校验信息"),
    ("snapshot_get", "行情快照查询"),
    ("research_eval", "研究评估"),
    ("report_id", "报告编号"),
    ("trade_calendar_incomplete_for_month_end", "交易日历未完整覆盖月末日期"),
    ("suspended_asset_frozen", "停牌持仓按前收盘冻结"),
    ("domestic_etf_nav_stale", "境内基金净值滞后"),
    ("domestic_etf_premium_above_limit", "境内基金溢价超限"),
    ("month_end_unverified", "月末日历校验提示"),
    ("t1_locked_legacy", "存量持仓锁仓提示"),
    ("t1_locked_trim", "减仓份额锁仓提示"),
    ("buy_blocked", "买入风控拦截"),
    ("account_replay_failed", "账户流水重放异常"),
    ("non_positive_total_assets", "账户总资产非正"),
    ("non_positive_managed_assets", "可管资产非正"),
    ("returns_panel", "收益面板校验"),
    ("ledger_reconstruction", "账本流水重建"),
    ("same_day_snapshot", "当日确认快照"),
    ("ledger_replay", "账本流水重放"),
    ("snapshot_only", "快照估值"),
]
_S5_SHORT_FORBIDDEN_RE = {
    term: re.compile(r"(?<![A-Za-z0-9])" + re.escape(term) + r"(?![A-Za-z0-9])")
    for term in ("MCP", "hash", "V1", "V2")
}
_S5_UPPER_SNAKE_RE = re.compile(r"\b[A-Z]{3,}(?:_[A-Z0-9]+)+\b")


def s5_asset_label(ts_code: Any) -> str:
    code = str(ts_code or "").strip()
    if not code:
        return "未知标的"
    if code == "CASH_EQUIVALENT":
        return _S5_ASSET_NAMES["CASH_EQUIVALENT"]
    name = _S5_ASSET_NAMES.get(code)
    return f"{code}（{name}）" if name else code


def s5_glide_tranche_line(glide: Any) -> str:
    """Human-readable transition-glide tranche progress (empty when no active glide status)."""
    if not isinstance(glide, dict):
        return ""
    status = str(glide.get("tranche_status") or "")
    status_zh = _S5_GLIDE_TRANCHE_STATUS_ZH.get(status)
    is_overdue = bool(glide.get("is_tranche_overdue"))
    if not status_zh and not is_overdue:
        return ""
    k = glide.get("tranche_index")
    total = glide.get("total_tranches")
    progress = f"第 {int(k)}/{int(total)} 批，" if isinstance(k, (int, float)) and isinstance(total, (int, float)) else ""
    anchor = str(glide.get("anchor_date") or "")
    anchor_txt = f"（分批基准日 {_iso(anchor)}）" if re.fullmatch(r"\d{8}", anchor) else ""
    overdue_txt = ""
    if is_overdue:
        next_tranche = str(glide.get("next_tranche_date") or "").strip()
        next_tranche_fmt = _iso(next_tranche) if re.fullmatch(r"\d{8}", next_tranche) else next_tranche
        if next_tranche_fmt:
            overdue_txt = f"；逾期提醒：下一批计划日（{next_tranche_fmt}）已逾期，请及时确认推进下一批"
        else:
            overdue_txt = "；逾期提醒：过渡期分批推进已逾期，请及时确认推进下一批"
    body = f"{progress}{status_zh}{anchor_txt}{overdue_txt}" if status_zh else f"{progress}{overdue_txt.lstrip('；')}{anchor_txt}"
    return f"过渡期分批：{body}。"


def s5_premium_gap_lines(gap_tracking: Any) -> List[str]:
    """Human-readable observational lines for prolonged ETF premium/NAV allocation gaps."""
    if not isinstance(gap_tracking, dict):
        return []
    items = [it for it in (gap_tracking.get("items") or []) if isinstance(it, dict)]
    lines: List[str] = []
    for item in items:
        alert_zh = _S5_GAP_ALERT_ZH.get(str(item.get("alert_level") or ""), "溢价拦截观察")
        code_lbl = s5_asset_label(item.get("ts_code"))
        days = int(item.get("consecutive_blocked_trade_days") or 0)
        trunc = "+" if item.get("lookback_truncated") else ""
        first_dt = _ymd(item.get("first_blocked_date")) or "未知日期"
        missed_me = int(item.get("missed_month_end_rebalances") or 0)
        gap_w = _fmt_pct_01(item.get("final_weight_gap"))
        nav_ret = item.get("missed_nav_return_pct")
        px_ret = item.get("missed_price_return_pct")
        nav_txt = f"{nav_ret:+.2f}%" if isinstance(nav_ret, (int, float)) else "数据不足"
        px_txt = f"{px_ret:+.2f}%" if isinstance(px_ret, (int, float)) else "数据不足"
        lines.append(
            f"持续溢价缺口观察（{alert_zh}，仅观测不改权重）：{code_lbl} 连续拦截 {days}{trunc} 个交易日"
            f"（自 {first_dt} 起，错过月末调仓 {missed_me} 次），目标缺口 {gap_w}，"
            f"期间净值涨跌 {nav_txt}、场内价涨跌 {px_txt}。"
        )
    return lines


def s5_clean_text(text: Any, *, preserve_markdown: bool = False) -> str:
    s = str(text or "")
    if not s:
        return ""
    for src, dst in _S5_TEXT_REPLACEMENTS:
        s = s.replace(src, dst)
    s = re.sub(r"missing_held_prices_on_(\d{8})", r"\1 持仓收盘价缺失", s)
    s = re.sub(r"missing_defensive_treasury_price_on_(\d{8})", r"\1 防御国债收盘价缺失", s)
    if not preserve_markdown:
        s = s.replace("```", "")
        s = re.sub(r"\[([^\]]+)\]\(https?://[^)]+\)", r"\1", s)
        s = re.sub(r"\*\*([^*]+)\*\*", r"\1", s)
        s = re.sub(r"(?<!\w)__([^_]+)__(?!\w)", r"\1", s)
        s = re.sub(r"`([^`]+)`", r"\1", s)
        s = re.sub(r"^\s*#{1,6}\s*", "", s, flags=re.M)
    s = humanize_text(s)
    s = _S5_UPPER_SNAKE_RE.sub("系统状态项", s)
    for term in FORBIDDEN_TERMS:
        if term in _S5_SHORT_FORBIDDEN_RE:
            s = _S5_SHORT_FORBIDDEN_RE[term].sub("系统校验项", s)
        elif term in s:
            s = s.replace(term, "系统校验项")
    return s.strip()


def _s5_clean_tree(value: Any) -> Any:
    if isinstance(value, str):
        return s5_clean_text(value, preserve_markdown=False)
    if isinstance(value, list):
        return [_s5_clean_tree(v) for v in value]
    if isinstance(value, dict):
        return {k: (v if k == "url" else _s5_clean_tree(v)) for k, v in value.items()}
    return value


def _fmt_pct_01(value: Any, digits: int = 2) -> str:
    if not isinstance(value, (int, float)):
        return "数据不足"
    return f"{value * 100.0:.{digits}f}%"


def _build_s5_sections(bundle: Dict[str, Any], *, generated_at: str = "") -> Dict[str, Any]:
    """S5 国内多资产分层风险平价报告 -> 飞书原生七节结构。"""
    as_of = str(bundle.get("as_of") or bundle.get("as_of_trade_date") or "")
    expected_next = str(bundle.get("expected_next_trade_date") or "")
    status = str(bundle.get("status") or "NOT_READY")
    admission_status = str(bundle.get("admission_status") or "SHADOW_ONLY")
    can_exec = bool(bundle.get("can_present_as_executable"))
    broker_blocked = bool(bundle.get("broker_blocked"))
    broker_blockers = [b for b in (bundle.get("broker_blockers") or []) if isinstance(b, dict)]

    strategy = bundle.get("strategy") if isinstance(bundle.get("strategy"), dict) else {}
    config = bundle.get("config") if isinstance(bundle.get("config"), dict) else {}
    cadence = bundle.get("cadence") if isinstance(bundle.get("cadence"), dict) else {}
    account = bundle.get("account") if isinstance(bundle.get("account"), dict) else {}
    panel = bundle.get("returns_panel") if isinstance(bundle.get("returns_panel"), dict) else {}
    allocation = bundle.get("allocation") if isinstance(bundle.get("allocation"), dict) else {}
    holdings = [h for h in (bundle.get("holdings") or []) if isinstance(h, dict)]
    legs = [l for l in (bundle.get("legs") or []) if isinstance(l, dict)]
    blocked_buys = [b for b in (bundle.get("blocked_buys") or []) if isinstance(b, dict)]
    skipped_legs = [s for s in (bundle.get("skipped_legs") or []) if isinstance(s, dict)]
    summary = bundle.get("summary") if isinstance(bundle.get("summary"), dict) else {}

    rebalance_decision = str(cadence.get("rebalance_decision") or "FAIL_CLOSED")
    decision_zh = _S5_DECISION_ZH.get(rebalance_decision, "持有观察")
    admission_zh = _S5_ADMISSION_ZH.get(admission_status, "影子观察模式")
    def_mode = str(config.get("defensive_reservoir_mode") or "CASH_EQUIVALENT")
    def_mode_zh = _S5_DEFENSIVE_MODE_ZH.get(def_mode, "现金及天天宝货基蓄水池")

    cap_bps = config.get("max_single_asset_weight_bps")
    cap_txt = f"{cap_bps / 100.0:.0f}%" if isinstance(cap_bps, (int, float)) else "35%"
    deadband_bps = config.get("rebalance_l1_deadband_bps")
    deadband_txt = f"{deadband_bps / 100.0:.1f}%" if isinstance(deadband_bps, (int, float)) else "5.0%"
    min_leg_cny = config.get("min_leg_notional_cny")
    min_leg_txt = f"{int(min_leg_cny):,}" if isinstance(min_leg_cny, (int, float)) else "1,000"
    prem_bps = config.get("etf_premium_guard_bps")
    prem_txt = f"+{prem_bps / 100.0:.1f}%" if isinstance(prem_bps, (int, float)) else "+4.0%"
    hyst_bps = config.get("etf_premium_hysteresis_unlock_bps")
    hyst_txt = f"+{hyst_bps / 100.0:.1f}%" if isinstance(hyst_bps, (int, float)) else "+1.5%"
    nav_lag_days_cfg = config.get("etf_nav_max_lag_trade_days")
    nav_lag_txt = str(int(nav_lag_days_cfg)) if isinstance(nav_lag_days_cfg, (int, float)) else "3"
    chase_bps = config.get("buy_chase_guard_bps")
    if isinstance(chase_bps, (int, float)):
        chase_txt = f"+{chase_bps / 100.0:.0f}%" if chase_bps % 100 == 0 else f"+{chase_bps / 100.0:.1f}%"
    else:
        chase_txt = "+2%"
    l1_dist = allocation.get("l1_distance")
    l1_txt = _fmt_pct_01(l1_dist) if isinstance(l1_dist, (int, float)) else "数据不足"
    overflow_w = allocation.get("defensive_overflow_weight")
    proj_def_w = account.get("projected_defensive_weight_after_legs")
    aligned_days = panel.get("aligned_dates_count")
    aligned_txt = str(int(aligned_days)) if isinstance(aligned_days, (int, float)) else "0"
    eligible_assets = [str(x) for x in (panel.get("eligible_assets") or []) if x]
    eligible_cnt = len(eligible_assets)
    panel_status = str(panel.get("status") or "NOT_READY")

    strategy_ver = str(strategy.get("version") or "").strip()
    ver_subtitle = f"｜策略版本 {strategy_ver}" if strategy_ver else ""
    if can_exec:
        account_status = "账户数据：已通过准入与账本核验（可执行状态）"
    elif account.get("account_verified") and not broker_blocked:
        account_status = f"账户数据：账本已核对（{admission_zh}）"
    else:
        account_status = f"账户数据：待核对或受阻（{admission_zh}）"

    cockpit_pillars = {
        "technical": f"{decision_zh}｜组合偏离度 {l1_txt}（死区 {deadband_txt}），样本窗 {aligned_txt} 个交易日",
        "fundamental": f"国内多资产分层风险平价配置（单资产上限 {cap_txt}），有效资产 {eligible_cnt} 只",
        "forward_view": f"防御蓄水池：{def_mode_zh}（预计防御占比 {_fmt_pct_01(proj_def_w)}）；下一交易日 {_ymd(expected_next) or '待定'}",
    }

    # 1. 今日判断
    leg_summaries: List[str] = []
    for leg in legs[:4]:
        side_zh = "卖出" if str(leg.get("side") or "").upper() == "SELL" else "买入"
        code = str(leg.get("ts_code") or "")
        shares = leg.get("shares") or 0
        shares_txt = f"{int(shares):,}" if isinstance(shares, (int, float)) else str(shares)
        px = leg.get("ref_price_cny")
        px_txt = f"（参考价 {_tick_price(px)} 元）" if isinstance(px, (int, float)) else ""
        leg_summaries.append(f"{side_zh} {s5_asset_label(code)} {shares_txt} 份{px_txt}")

    glide = bundle.get("transition_glide") if isinstance(bundle.get("transition_glide"), dict) else {}
    glide_tranche_status = str(glide.get("tranche_status") or "")
    action_mode = str(bundle.get("action_mode") or cadence.get("action_mode") or "")
    is_tranche_pending_advance = (
        glide_tranche_status == "TRANCHE_EXECUTED_PENDING_ADVANCE"
        or action_mode == "TRANCHE_EXECUTED_PENDING_ADVANCE"
    )

    if rebalance_decision == "FAIL_CLOSED" or status == "NOT_READY":
        conclusion = "本期触发安全闭锁：上游行情、日历或账户估值数据尚未就绪，暂不生成调仓指令，维持原持仓观察。"
    elif rebalance_decision in ("REBALANCE", "EXIT_LEGACY_ONLY") and leg_summaries:
        if rebalance_decision == "EXIT_LEGACY_ONLY":
            prefix = (
                "本期触发存量清退（可执行清单，维持 S5 组合不动）："
                if can_exec
                else "本期触发存量清退（影子观察清单，暂不授权直接下单）："
            )
        else:
            prefix = "本期触发调仓（可执行清单）：" if can_exec else "本期触发调仓（影子观察清单，暂不授权直接下单）："
        extra_tail = f" 等共 {len(legs)} 笔委托" if len(legs) > 4 else ""
        conclusion = prefix + "；".join(leg_summaries) + extra_tail + "。"
    elif is_tranche_pending_advance and not leg_summaries:
        conclusion = "本批过渡委托已执行完毕，等待推进至下一批次。"
    elif rebalance_decision in ("REBALANCE", "EXIT_LEGACY_ONLY"):
        conclusion = "本期进入调仓判定，但受最小交易金额、当日锁仓或溢价风控拦截约束，未生成可执行委托。"
    elif rebalance_decision == "HOLD_OFF_CADENCE":
        conclusion = "本期非月末调仓窗口且无待清退非策略存量持仓，按月度再平衡节奏维持现有配置观察。"
    else:
        conclusion = "本期组合权重偏离未超过死区阈值，维持现有配置观察，不产生换手交易。"

    month_end_txt = "属于月末调仓窗口" if cadence.get("is_month_end") else "非月末调仓窗口"
    legacy_txt = "存在待清退非策略存量持仓" if cadence.get("has_legacy_holdings") else "无非策略存量持仓"
    verified_txt = "账本已核对" if account.get("account_verified") else "账本尚未完成全项核对"
    reasons = [
        f"调仓节奏与偏离：{month_end_txt}，{legacy_txt}；当前组合与目标权重偏离 {l1_txt}（死区 {deadband_txt}）。",
        f"准入与账户核验：{admission_zh}；{verified_txt}。",
        f"防御与风险预算：采用{def_mode_zh}，溢出及目标防御占比 {_fmt_pct_01(overflow_w)}（生成委托 {len(legs)} 笔、拦截 {len(blocked_buys)} 笔、跳过 {len(skipped_legs)} 笔）。",
    ]

    priced_holdings = [h for h in holdings if isinstance(h.get("current_weight"), (int, float))]
    if broker_blocked and broker_blockers:
        blocker_desc = "；".join(
            s5_clean_text(b.get("detail") or b.get("code") or "账户核验受阻")
            for b in broker_blockers[:2]
        )
        max_risk = f"当前存在账户核验阻断：{blocker_desc}；报告仅作研究观察，禁止直接作为交易指令。"
    elif priced_holdings:
        top_h = max(priced_holdings, key=lambda h: float(h.get("current_weight") or 0.0))
        max_risk = (
            f"第一持仓集中风险：{s5_asset_label(top_h.get('ts_code'))} 当前占比 {_fmt_pct_01(top_h.get('current_weight'))}"
            f"（单资产目标上限 {cap_txt}）；需防场内溢价与跨日净值波动风险。"
        )
    else:
        max_risk = f"单资产权重硬上限 {cap_txt}，场内买入严格执行超 {prem_txt} 溢价拦截与净值时效校验。"

    change_condition = (
        f"当到达月末最后一个交易日且组合偏离超过 {deadband_txt}、出现待清退非策略存量持仓、"
        "或账户核验与行情状态恢复完整时重新触发调仓测算。"
    )
    if can_exec and legs:
        execution_note = "已通过实盘准入与账户核验，请核对买单限追价及券商可用资金后手动下单。"
    elif legs:
        execution_note = "当前处于影子观察或账户受阻状态，所列买卖份数仅作研究对照，不授权直接下单。"
    else:
        execution_note = "本日无需手动交易，持续跟踪月末窗口与每日净值溢价监测。"

    # 2. 账户与风险
    total_cents = account.get("total_assets_cents")
    cash_cents = account.get("cash_cents")
    sec_cents = account.get("securities_mv_cents")
    wealth_cents = account.get("wealth_cents")
    metrics: List[List[str]] = [
        ["总资产", _fmt_money(total_cents)],
        ["现金", _fmt_money(cash_cents)],
        ["证券市值", _fmt_money(sec_cents)],
        ["理财及其他资产", _fmt_money(wealth_cents)],
        ["可用购买力", _fmt_money(account.get("buying_power_cents"))],
        ["调仓后预计现金", _fmt_money(account.get("projected_cash_after_legs_cents"))],
        ["组合偏离度与死区", f"{l1_txt}（死区 {deadband_txt}）"],
        ["调仓后预计防御占比", _fmt_pct_01(proj_def_w)],
        [
            "计划卖出 / 买入总额",
            f"{_fmt_money(summary.get('total_sell_gross_cents'))} / {_fmt_money(summary.get('total_buy_gross_cents'))}",
        ],
        ["预估总交易费用", _fmt_money(summary.get("estimated_fees_total_cents"))],
    ]
    basis_zh = _S5_STATE_BASIS_ZH.get(str(account.get("state_basis") or ""), "账本状态重估")
    declaration = account.get("declaration") if isinstance(account.get("declaration"), dict) else {}
    implicit_no_new_trades = bool(declaration.get("implicit_no_new_trades_assumed"))
    reported_through_ymd = _ymd(account.get("reported_events_through")) or "未申报"
    decl_status_zh = (
        f"默认无新增交易（最近确认至 {reported_through_ymd}）"
        if implicit_no_new_trades
        else f"流水声明截止 {reported_through_ymd}"
    )
    narrative_bits = [
        f"状态依据：{basis_zh}，风险资产持仓 {int(summary.get('s5_risk_holdings_count') or 0)} 只，"
        f"非策略存量持仓 {int(summary.get('legacy_holdings_count') or 0)} 只。",
        f"准入与申报状态：{admission_zh}；{decl_status_zh}。",
    ]
    if broker_blockers:
        narrative_bits.append(
            "账户阻断提示：" + "；".join(s5_clean_text(b.get("detail") or b.get("code")) for b in broker_blockers[:2]) + "。"
        )
    narrative = " ".join(narrative_bits)

    # 3. 三项主要证据
    blockers_txt = "；".join(s5_clean_text(b.get("detail") or b.get("code")) for b in broker_blockers[:2])
    items = [
        {
            "label": "① 分层风险平价样本面板与权重偏离",
            "observation": (
                f"样本面板状态：{_S5_STATUS_ZH.get(panel_status, '待核验')}，有效风险资产 {eligible_cnt} 只，"
                f"对齐样本 {aligned_txt} 个交易日（{_iso(panel.get('first_aligned_date')) or '待定'} 至 {_iso(panel.get('last_aligned_date')) or '待定'}）；"
                f"当前组合偏离 {l1_txt}。"
            ),
            "why": "国内多资产交易所交易基金通过长周期收益协方差矩阵做分层风险平价分配，避免单一资产风险过度集中。",
            "rule_note": f"单资产目标权重上限 {cap_txt}，溢余权重转入{def_mode_zh}；偏离死区 {deadband_txt}。",
        },
        {
            "label": "② 调仓节奏门控与委托腿规划",
            "observation": (
                f"当前判定：{decision_zh}（{month_end_txt}，{legacy_txt}）；"
                f"生成委托 {len(legs)} 笔、溢价拦截 {len(blocked_buys)} 笔、跳过 {len(skipped_legs)} 笔。"
            ),
            "why": "仅在月末最后一个交易日、首次建仓或存在待清退存量持仓时触发调仓，有效控制换手成本与噪音交易。",
            "rule_note": f"所有买入委托均附带 {chase_txt} 防追高限价、超 {prem_txt} 溢价阻断及净值滞后不超过 {nav_lag_txt} 个交易日校验。",
        },
        {
            "label": "③ 账户资金可信度与准入护栏",
            "observation": (
                f"准入状态：{admission_zh}；{verified_txt}（{decl_status_zh}）。"
                if implicit_no_new_trades
                else f"准入状态：{admission_zh}；{verified_txt}（流水记录截止 {reported_through_ymd}）。"
            ),
            "why": "只有当账本完整性声明、实盘准入审批与行情面板全部通过校验时，系统才允许将调仓清单标记为可执行。",
            "rule_note": (
                f"存在账户阻断：{blockers_txt}，自动降级为只读研究观察。"
                if blockers_txt
                else "当前无额外账户阻断项，严格按实盘准入状态决定是否允许执行。"
            ),
        },
    ]

    # 4. 持仓判断 (must always have >= 1 row)
    leg_by_code = {str(l.get("ts_code") or ""): l for l in legs if l.get("ts_code")}
    holdings_rows: List[Dict[str, str]] = []
    for h in holdings:
        ts_code = str(h.get("ts_code") or "")
        qty = int(h.get("quantity") or 0)
        sellable = int(h.get("sellable_quantity") or 0)
        t1_locked = int(h.get("t1_locked_quantity") or 0)
        close_px = h.get("close_cny")
        px_txt = f"{_tick_price(close_px)} 元" if isinstance(close_px, (int, float)) else "待补充"
        cur_w = h.get("current_weight")
        tgt_w = h.get("target_weight")
        leg = leg_by_code.get(ts_code)
        if h.get("is_unmanaged"):
            judgment = "非策略托管持仓（豁免清退）"
        elif leg:
            leg_action = str(leg.get("action") or "")
            if leg_action == "EXIT_LEGACY":
                judgment = "按计划清退卖出"
            elif str(leg.get("side") or "").upper() == "BUY":
                judgment = "按计划增持"
            else:
                judgment = "按计划减仓"
        elif h.get("is_transition_proxy"):
            judgment = "过渡期因子代理持有"
        elif h.get("is_deferred_legacy"):
            judgment = "分批清退顺延存量"
        elif h.get("is_legacy"):
            judgment = "待清退非策略存量持仓"
        elif h.get("is_s5_substitute"):
            judgment = "同指数免五替代持仓"
        elif h.get("is_defensive_treasury"):
            judgment = "防御蓄水池底仓"
        else:
            judgment = "核心配置继续持有"
        lock_note = f"，当日锁仓 {t1_locked:,} 份" if t1_locked > 0 else ""
        frozen_note = "（停牌按前收盘冻结）" if h.get("suspended_frozen") else ""
        basis = (
            f"持仓 {qty:,} 份（可卖 {sellable:,} 份{lock_note}），收盘 {px_txt}{frozen_note}，"
            f"当前占比 {_fmt_pct_01(cur_w)}，目标占比 {_fmt_pct_01(tgt_w)}。"
        )
        holdings_rows.append({"symbol": s5_asset_label(ts_code), "judgment": judgment, "basis": basis})

    if not holdings_rows:
        holdings_rows.append(
            {
                "symbol": _S5_ASSET_NAMES["CASH_EQUIVALENT"],
                "judgment": "等待按计划分批建仓" if rebalance_decision == "REBALANCE" else "全现金防御待命",
                "basis": f"当前现金 {_fmt_money(cash_cents)}，理财及其他资产 {_fmt_money(wealth_cents)}，暂无证券持仓。",
            }
        )

    # 5. 是否存在更好的选择
    options: List[Dict[str, str]] = []
    for leg in legs:
        code = str(leg.get("ts_code") or "")
        side_zh = "卖出" if str(leg.get("side") or "").upper() == "SELL" else "买入"
        shares = int(leg.get("shares") or 0)
        lots = int(leg.get("lots") or 0)
        px = leg.get("ref_price_cny")
        max_px = leg.get("max_buy_price_cny")
        fees = leg.get("fees") if isinstance(leg.get("fees"), dict) else {}
        fee_cents = fees.get("actual_fee_estimate_cents")
        if not isinstance(fee_cents, (int, float)):
            fee_cents = (
                (fees.get("commission_cents") or 0)
                + (fees.get("transfer_fee_cents") or 0)
                + (fees.get("stamp_duty_cents") or 0)
            )
        max_px_txt = f"；限追买价 {_tick_price(max_px)} 元" if isinstance(max_px, (int, float)) else ""
        win_raw = str(leg.get("execution_window") or "").strip()
        win_zh = _S5_EXECUTION_WINDOW_ZH.get(win_raw, "")
        win_txt = f"；执行窗口：{win_zh}" if win_zh else ""
        options.append(
            {
                "name": f"{_S5_LEG_ACTION_ZH.get(str(leg.get('action') or ''), '调仓计划')}｜{s5_asset_label(code)}",
                "upside": f"{side_zh} {shares:,} 份（{lots} 手），参考价 {_tick_price(px)} 元，成交额约 {_fmt_money(leg.get('gross_cents'))}{max_px_txt}。",
                "cost": f"预估手续费 {_fmt_money(fee_cents)}；资金安排：{_S5_FUNDING_ZH.get(str(leg.get('funding_status') or ''), '账户资金')}{win_txt}。",
                "gap": "已通过风控与准入校验，可按限价下单。" if can_exec else "当前为影子观察或账户受阻状态，暂不可直接下单。",
            }
        )
    for b in blocked_buys:
        nav_chk = b.get("nav_check") if isinstance(b.get("nav_check"), dict) else {}
        prem_bps = nav_chk.get("premium_bps")
        lag_days = nav_chk.get("lag_trade_days")
        detail_bits = []
        if isinstance(prem_bps, (int, float)):
            detail_bits.append(f"当前溢价 {prem_bps / 100.0:+.2f}%")
        if isinstance(lag_days, (int, float)):
            detail_bits.append(f"净值滞后 {int(lag_days)} 个交易日")
        reason_code = str(b.get("reason") or "")
        if reason_code == "ETF_PREMIUM_ABOVE_LIMIT":
            blocked_gap_zh = f"场内溢价超过 {prem_txt} 保护上限，暂缓买入"
        elif reason_code == "ETF_PREMIUM_HYSTERESIS_LOCKED":
            blocked_gap_zh = f"近 5 日曾触发高溢价，尚未连续两日收盘回落至 {hyst_txt} 以内，暂缓买入"
        else:
            blocked_gap_zh = _S5_BLOCKED_REASON_ZH.get(reason_code, "触发买入风控拦截，本日暂缓买入。")
        options.append(
            {
                "name": f"买入风控拦截｜{s5_asset_label(b.get('ts_code'))}",
                "upside": "目标权重高于当前配置，存在补仓需求。",
                "cost": "；".join(detail_bits) if detail_bits else "触发净值或溢价风控拦截。",
                "gap": blocked_gap_zh,
            }
        )
    for s in skipped_legs:
        options.append(
            {
                "name": f"未拆单调整｜{s5_asset_label(s.get('ts_code'))}",
                "upside": f"拟调整金额 {_fmt_money(s.get('intended_notional_cents'))}。",
                "cost": "微调金额低于门槛或受交易制度限制。",
                "gap": _S5_SKIPPED_REASON_ZH.get(str(s.get("reason") or ""), "暂不满足执行条件。"),
            }
        )
    if not options:
        target_weights = allocation.get("target_weights") if isinstance(allocation.get("target_weights"), dict) else {}
        current_weights = allocation.get("current_weights") if isinstance(allocation.get("current_weights"), dict) else {}
        ranked_targets = sorted(
            ((str(k), float(v)) for k, v in target_weights.items() if isinstance(v, (int, float)) and v > 0),
            key=lambda kv: (-kv[1], kv[0]),
        )
        for code, tgt_w in ranked_targets[:4]:
            cur_w = current_weights.get(code, 0.0)
            options.append(
                {
                    "name": f"目标权重对照｜{s5_asset_label(code)}",
                    "upside": f"分层风险平价目标占比 {_fmt_pct_01(tgt_w)}，当前占比 {_fmt_pct_01(cur_w)}。",
                    "cost": "当前未触发调仓窗口或偏离仍在死区内，免产生换手成本。",
                    "gap": f"当前处于{decision_zh}，待月末调仓窗口且偏离超死区后再行调整。",
                }
            )

    # 6. 下一交易日关注 (must always have >= 1 item)
    next_label = _ymd(expected_next) or "下一交易日"
    conditions: List[str] = [
        f"{next_label}：监控场内买入标的溢价率（超过 {prem_txt} 自动阻断）与基金参考净值更新时效（滞后超 {nav_lag_txt} 个交易日禁买）。",
    ]
    if legs:
        conditions.append(
            f"{next_label}：共 {len(legs)} 笔调仓计划待跟踪；买入单严守参考收盘 +2% 限追价，资金依赖卖出项需先卖后买。"
        )
    if cadence.get("has_legacy_holdings"):
        conditions.append(
            f"{next_label}：继续跟踪非策略存量持仓清退进度，当日锁仓份额解禁后将自动纳入下一交易日卖出计划。"
        )
    if not account.get("account_verified") or broker_blocked:
        conditions.append(
            f"{next_label}：补齐最新券商交割流水与账本核对声明，解除执行限制。"
        )
    gap_lines = s5_premium_gap_lines(bundle.get("premium_gap_tracking"))
    for gl in gap_lines[:3]:
        conditions.append(f"{next_label}：{gl}")

    # 7. 数据说明与参考来源
    notes: List[str] = [
        "本报告由国内多资产分层风险平价策略引擎与固定账户账本状态机生成，行情来自本地只读收盘缓存。",
        f"样本口径说明：{_S5_PROVENANCE_ZH}。",
    ]
    adm_reason = str(strategy.get("admission_reason") or "").strip()
    if adm_reason:
        notes.append(f"准入说明：{s5_clean_text(adm_reason)}。")
    glide_line = s5_glide_tranche_line(bundle.get("transition_glide"))
    if glide_line:
        notes.append(glide_line)
    for gl in gap_lines:
        notes.append(gl)
    for w in (bundle.get("warnings") or [])[:4]:
        cleaned_w = s5_clean_text(w)
        if cleaned_w:
            notes.append(f"提示：{cleaned_w}")
    for r in (bundle.get("reasons") or [])[:4]:
        cleaned_r = s5_clean_text(r)
        if cleaned_r:
            notes.append(f"诊断说明：{cleaned_r}")

    result = {
        "title": f"A 股多资产风险平价策略日报｜{_ymd(as_of)}收盘",
        "subtitle": f"生成于 {generated_at}（北京时间）｜市场数据截至交易日 {_iso(as_of)}{ver_subtitle}",
        "account_status": account_status,
        "cockpit_pillars": cockpit_pillars,
        "sections": {
            "今日判断": {
                "conclusion": conclusion,
                "reasons": reasons[:3],
                "max_risk": max_risk,
                "change_condition": change_condition,
                "execution_note": execution_note,
            },
            "账户与风险": {
                "metrics": metrics,
                "narrative": narrative,
            },
            "三项主要证据": {"items": items},
            "持仓判断": {"holdings": holdings_rows},
            "是否存在更好的选择": {
                "options": options,
                "common_note": f"单资产目标权重上限 {cap_txt}，组合偏离死区 {deadband_txt}，单笔最小交易额 {min_leg_txt} 元，买单防追高上限 +2%。",
            },
            "下一交易日关注": {"conditions": conditions},
            "数据说明与参考来源": {"notes": notes, "sources": []},
        },
    }
    return _s5_clean_tree(result)


def build_sections(bundle: Dict[str, Any], *, generated_at: str = "") -> Dict[str, Any]:
    """Bundle payload -> the sections object feishu_render/render_xml consumes."""
    if bundle.get("schema") == "s5-dom-hrp-report/1.0":
        return _build_s5_sections(bundle, generated_at=generated_at)
    cockpit = _get(bundle, "portfolio", "v3_cockpit")
    if isinstance(cockpit, dict) and cockpit.get("schema") == "v3-offensive-cockpit/1.0":
        return _build_v3_cockpit_sections(bundle, cockpit, generated_at=generated_at)
    as_of = str(bundle.get("as_of_trade_date") or "")
    account_view = _get(bundle, "portfolio", "account_view") or {}
    revalued = account_view.get("revalued_basis") or {}
    gate = _get(bundle, "portfolio", "gate") or {}
    verification = bundle.get("account_verification") or {}
    summary_status = verification.get("summary_status") or ""
    verified = summary_status == "VERIFIED"
    ref = "" if verified else "（参考）"
    account_status_note = "已完成核对" if verified else "参考估值"

    total_cents = revalued.get("total_assets_cents")
    cash_cents = revalued.get("cash_cents")
    wealth_cents = revalued.get("wealth_cents")
    securities_cents = revalued.get("securities_mv_cents")
    # Old frozen payloads (before the wealth_cents field existed) still contain
    # the total. The wealth share is the residual implied by the frozen total
    # itself — copied facts, not a recomputation.
    if wealth_cents is None and all(isinstance(v, int) for v in (total_cents, cash_cents, securities_cents)):
        wealth_cents = total_cents - securities_cents - cash_cents
    holdings = holdings_of(bundle)
    focus = judgment_of(bundle)["focus"]
    focus_weight = focus.get("weight")
    focus_name = focus.get("name") or focus.get("ts_code") or "最大持仓"
    focus_code = focus.get("ts_code") or ""

    # Drawdown: current (baseline high) + window max, never full-history.
    risk = bundle.get("portfolio_risk") or {}
    drawdown = risk.get("drawdown") or {}
    current_dd = drawdown.get("current_drawdown_pct") if isinstance(drawdown, dict) else None
    window_max_dd = drawdown.get("max_drawdown_pct") if isinstance(drawdown, dict) else None
    dd_window = drawdown.get("window") if isinstance(drawdown, dict) else None
    warning = risk.get("warning") or {}
    tiers = (risk.get("policy") or {}).get("tiers") or []
    policy_on = (risk.get("policy") or {}).get("approved_on") or "2026-10-22"
    l1 = next((t for t in tiers if isinstance(t, dict) and str(t.get("level")) == "L1"), None)
    l1_pct = l1.get("drawdown_pct") if isinstance(l1, dict) else 10

    metrics: List[List[str]] = []
    metrics.append([f"总资产{ref}", _fmt_money(total_cents)])
    metrics.append([f"现金{ref}", _fmt_money(cash_cents)])
    metrics.append([f"理财/其他资产{ref}", _fmt_money(wealth_cents)])
    metrics.append([f"证券市值{ref}", _fmt_money(securities_cents)])
    if focus_weight is not None:
        metrics.append([f"最大持仓占比{ref}", _fmt_pct(focus_weight * 100 if focus_weight < 2 else focus_weight)])
    if isinstance(current_dd, (int, float)):
        metrics.append([f"当前回撤（自基线高水位）{ref}", _fmt_pct(current_dd)])
    if isinstance(window_max_dd, (int, float)):
        win = ""
        if isinstance(dd_window, dict):
            win = f"（{_ymd(dd_window.get('start'))}至{_ymd(dd_window.get('end'))}观察窗口）"
        metrics.append([f"观察窗口内最大回撤{win}{ref}", _fmt_pct(window_max_dd)])

    narrative_parts: List[str] = []
    if focus_weight is not None:
        narrative_parts.append(f"风险主要来自最大持仓{focus_name}（{focus_code}）的集中暴露。")
    if isinstance(current_dd, (int, float)) and isinstance(window_max_dd, (int, float)):
        gap = (l1_pct - current_dd) if isinstance(l1_pct, (int, float)) else None
        triggered = bool(warning.get("triggered"))
        if triggered:
            narrative_parts.append(
                f"当前回撤已触发{warning.get('level') or 'L1'}档复核（政策 {_iso(policy_on)} 确认），"
                "触发只启动研究复核，不自动交易。")
        else:
            gap_txt = f"，距 L1 档（回撤 {l1_pct}% 触发复核）还有 {gap:.2f} 个百分点" if gap is not None else ""
            narrative_parts.append(
                f"预警未触发（当前回撤 {current_dd:.2f}%{gap_txt}；政策 {_iso(policy_on)} 确认）。")
    if isinstance(window_max_dd, (int, float)):
        crossed = [t for t in tiers if isinstance(t, dict) and isinstance(t.get("drawdown_pct"), (int, float))
                   and window_max_dd >= t["drawdown_pct"]]
        if crossed:
            top = max(crossed, key=lambda t: t["drawdown_pct"])
            narrative_parts.append(
                f"提示：观察窗口内最大回撤 {window_max_dd:.2f}%，曾触及 {top.get('level')} 档"
                f"（{top['drawdown_pct']}%）；当前已回到 {current_dd:.2f}%。" if isinstance(current_dd, (int, float))
                else f"提示：观察窗口内最大回撤 {window_max_dd:.2f}%，曾触及 {top.get('level')} 档（{top['drawdown_pct']}%）。")
    if not verified:
        narrative_parts.append("账户成交未完成核对，资产与持仓为参考重估。")

    # Market evidence (basis-labeled volume).
    market = bundle.get("market") or {}
    breadth = market.get("breadth") or {}
    judgement_lines = market.get("judgement") or []
    up = breadth.get("up")
    down = breadth.get("down")
    amount_yi = breadth.get("amount_yi")
    amount_chg = breadth.get("amount_chg_pct")
    volume_bits: List[str] = []
    if isinstance(amount_yi, (int, float)):
        volume_bits.append(f"两市成交额 {amount_yi:.0f} 亿")
    if isinstance(amount_chg, (int, float)):
        volume_bits.append(f"较上日 {amount_chg:+.1f}%（环比）")
    volume_txt = "，".join(volume_bits) if volume_bits else "成交额数据不足"
    breadth_txt = f"上涨 {up} 家 / 下跌 {down} 家" if isinstance(up, (int, float)) and isinstance(down, (int, float)) else "涨跌家数数据不足"
    regime_label = market.get("regime_label") or ""

    # Core-holding evidence: price + 20-day low threshold (structured watch field).
    focus_watch = ""
    focus_price: Any = None
    focus_low20: Any = None
    for h in holdings:
        if h.get("ts_code") == focus_code:
            research = h.get("research") or {}
            quote = research.get("quote") or {}
            focus_price = quote.get("close_cny")
            conds = research.get("conditions") or []
            watch = next((c for c in conds if isinstance(c, dict) and c.get("stance") == "WATCH"), None)
            when = (watch or {}).get("when") or []
            if when:
                focus_watch = when[0]
                # Lift the already-computed threshold out of the frozen WATCH
                # sentence (no standalone low20 field in the bundle). The value
                # is copied verbatim; this script never computes it.
                focus_low20 = _extract_number_after(when[0], "最低收盘（")
                if focus_low20 is None:
                    focus_low20 = _extract_number_after(when[0], "最低收盘(")
            break
    core_obs = (
        f"{focus_code} 收盘 {_tick_price(focus_price)} 元"
        + (f"，近 20 个交易日最低收盘 {_tick_price(focus_low20)} 元（前复权口径）" if isinstance(focus_low20, (int, float)) else "")
        + "。"
    )

    # State the engine's selected plan; a no-trade choice is not evidence that
    # the existing holdings are optimal. Keep research preference separate from
    # account execution eligibility.
    stance = str(bundle.get("research_stance") or "")
    first_section = _get(bundle, "portfolio", "first_section") or {}
    first_actions = first_section.get("actions") or []
    preferred = next((a for a in first_actions if isinstance(a, dict)), None)
    evidence_gaps = bundle.get("evidence_gaps") or []
    # WP5: the bundle carries one report model. When present, its conclusion is
    # used verbatim; this producer never re-derives the preferred action.
    report_model = bundle.get("report_model") if isinstance(bundle.get("report_model"), dict) else None
    model_conclusion = str((report_model or {}).get("conclusion") or "")
    if model_conclusion:
        conclusion = model_conclusion
    elif preferred:
        title = str(preferred.get("title") or preferred.get("code") or "条件化研究方案")
        why = [str(x) for x in preferred.get("reasons", []) if x]
        conclusion = f"本期研究首选：{title}。"
        if why:
            conclusion += "依据：" + "；".join(why[:2]) + "。"
        if not verified:
            conclusion += "账户未完成券商核对，方案仅作比较，不提供可直接使用的数量。"
    elif stance in {"INSUFFICIENT_EVIDENCE", "DATA_INSUFFICIENT"}:
        conclusion = (
            "本期不提出需要精确账户数量的交易方案：账户核对或相应证据仍有缺口。"
            "这不等于当前持仓已被证明优于其他方案；市场与持仓证据仍按可用范围呈现。"
        )
    else:
        reason = str(first_section.get("no_action_reason") or "没有达到既有证据门槛的交易计划")
        conclusion = (
            f"本期首选为等待条件复核：{reason}。这是暂不交易的选择，不代表当前持仓已被证明最优。"
        )

    market_reasons: List[str] = []
    if breadth_txt != "涨跌家数数据不足":
        market_reasons.append(f"市场广度：{breadth_txt}；{regime_label}。")
    if volume_txt != "成交额数据不足":
        market_reasons.append(f"量能：{volume_txt}。")
    market_reasons.append(core_obs)
    if not verified:
        market_reasons.append("账户成交未完成券商核对，资产与持仓只能作参考重估。")

    market_missing = []
    if not isinstance(up, (int, float)) or not isinstance(down, (int, float)):
        market_missing.append("涨跌家数")
    if not isinstance(breadth.get("amount_ma20_yi"), (int, float)):
        market_missing.append("前20个交易日成交额均值")
    market_missing_text = "缺少" + "、".join(market_missing) if market_missing else "无关键缺项：当日涨跌家数与前20日成交额均值均已提供"

    focus_research = next((h.get("research") or {} for h in holdings if h.get("ts_code") == focus_code), {})
    availability = focus_research.get("availability") or {}
    unavailable = availability.get("unavailable") or []
    core_missing_text = (
        "持仓研究缺项：" + "、".join(str(x) for x in unavailable[:3])
        if unavailable else "本包没有附带可核验的新增产业事件；这表示事件证据未随包提供，不代表没有相关事件。"
    )
    reported_through = gate.get("reported_events_through")
    reconciled_at = gate.get("last_user_reconciled_at")
    if reconciled_at:
        account_observation = f"账户记录的最近人工对账时间：{_ymd(reconciled_at)}。"
        account_missing = "券商对账覆盖范围以该次核对回执为准；未覆盖日期不能推定已核对。"
    else:
        account_observation = (
            f"用户完整性声明覆盖至 {_ymd(reported_through)}，当前未记录券商对账时间。"
            if reported_through else "当前未记录用户完整性声明或券商对账时间。"
        )
        account_missing = "用户声明与券商实际对账是两项不同事实；账户金额仅为账本重建参考。"

    items = [
        {
            "label": "① 市场",
            "observation": f"{breadth_txt}；{volume_txt}；{regime_label}。",
            "why": "指数趋势与个股广度来自不同统计口径，应分别观察。",
            "missing": market_missing_text + ("" if market_missing_text.endswith("。") else "。"),
        },
        {
            "label": "② 核心持仓",
            "observation": core_obs,
            "why": "持仓权重、相对表现与失效条件共同决定是否需要重新评估。",
            "missing": core_missing_text,
        },
        {
            "label": "③ 当前主要不确定性",
            "observation": account_observation,
            "why": "它影响账户资产、持仓数量与交易资金结论。",
            "missing": account_missing,
        },
    ]

    options = _build_options(bundle, focus_name, focus_weight, verified)
    options, shared_fragments = dedupe_option_fragments([
        {k: humanize_text(str(v)) for k, v in opt.items()} for opt in options
    ])

    holdings_rows: List[Dict[str, str]] = []
    _STANCE_ZH = {"HOLD": "继续观察", "WATCH": "重点观察", "REDUCE": "可研究降低风险",
                  "ROTATE": "可研究轮动（未验证）"}
    model_rows = (report_model or {}).get("holdings_rows") or []
    if model_rows:
        for row in model_rows:
            if not isinstance(row, dict):
                continue
            holdings_rows.append({
                "symbol": f"{row.get('ts_code') or ''}（{row.get('name') or row.get('ts_code') or ''}）",
                "judgment": str(row.get("stance") or "证据不足以确定调整"),
                "basis": str(row.get("basis") or "数据不足以单独评述风险。"),
            })
    for h in ([] if model_rows else holdings):
        ts_code = h.get("ts_code") or ""
        name = h.get("name") or ts_code
        weight = h.get("weight")
        research = h.get("research") or {}
        holding_reasons = h.get("reasons") or []
        counter = h.get("counter_evidence") or []
        stance = h.get("stance") or ""
        holdings_rows.append({
            "symbol": f"{ts_code}（{name}）",
            "judgment": _STANCE_ZH.get(stance, "证据不足以确定调整"),
            "basis": "；".join(str(x) for x in (list(holding_reasons)[:1] + list(counter)[:1])) or "数据不足以单独评述风险。",
        })

    next_date = _get(bundle, "portfolio", "expected_next_trade_date") or ""
    conditions: List[str] = []
    if focus_watch:
        conditions.append(f"{_ymd(next_date)}：{focus_watch}")
    if isinstance(breadth.get("amount_ma20_yi"), (int, float)):
        conditions.append(f"{_ymd(next_date)}：观察当日成交额相对前20个交易日均值的变化；单日上涨广度不单独视为趋势反转。")
    if not reconciled_at:
        conditions.append(f"{_ymd(next_date)}：取得覆盖最新交易日的券商持仓与现金核对后，再评估参考数量。")
    if not conditions:
        conditions.extend(str(x) for x in (first_section.get("observation_triggers") or []) if x)
    if not conditions:
        conditions.append(f"{_ymd(next_date)}：复核新的账户或持仓事实；本期没有具体价格触发条件。")

    gaps = evidence_gaps
    notes: List[str] = []
    if not verified:
        last_confirmed = gate.get("last_user_reconciled_at") or ""
        notes.append(
            (f"账户成交仅核对至 {_ymd(last_confirmed)}，资产、仓位与回撤为参考重估，未冒充已对账正式绩效。"
             if last_confirmed else
             "账户成交尚未完成核对，资产、仓位与回撤为参考重估，未冒充已对账正式绩效。"))
    if gaps:
        # Gaps here are structured dicts ({module, reason, affected}); render the
        # investor meaning, never the internal code or the raw dict.
        _GAP_ZH = {
            "unreported_trade_risk": "账户完整性声明尚未覆盖本报告日，无法确认声明时点之后是否有新增成交",
        }
        gap_texts = []
        for g in gaps[:3]:
            if isinstance(g, dict):
                gap_texts.append(_GAP_ZH.get(str(g.get("reason")), "存在数据缺口，详见技术审计记录"))
            else:
                gap_texts.append(str(g))
        notes.append("主要数据缺口：" + "；".join(gap_texts) + "。")
    if evidence_gaps or not verified or current_dd is None:
        pass  # already disclosed above

    action_triggers = [
        str(trigger)
        for action in first_actions if isinstance(action, dict)
        for trigger in (action.get("triggers") or []) if trigger
    ]
    observation_triggers = [str(x) for x in (first_section.get("observation_triggers") or []) if x]
    change_conditions = action_triggers or observation_triggers
    change_condition = (
        "；".join(change_conditions[:2])
        if change_conditions else
        "出现覆盖报告日的新账户核对、重大持仓事实或既有风险政策触发条件时重新评估。"
    )

    result = {
        "title": f"A 股账户研究日报｜{_ymd(as_of)}收盘",
        "subtitle": (
            f"生成于 {generated_at}（北京时间）｜市场数据截至交易日 {_iso(as_of)}"
        ),
        "account_status": f"账户数据：{account_status_note}",
        "sections": {
            "今日判断": {
                "conclusion": conclusion,
                "reasons": market_reasons[:3],
                "max_risk": narrative_parts[0] if narrative_parts else "最大持仓集中度为当前组合的主要风险。",
                "change_condition": change_condition,
                "execution_note": "当前不提供买卖数量；研究判断与执行数量门控分离。",
            },
            "账户与风险": {
                "metrics": metrics,
                "narrative": " ".join(narrative_parts) if narrative_parts else "风险主要来自集中暴露。",
            },
            "三项主要证据": {"items": items},
            "持仓判断": {"holdings": holdings_rows},
            "是否存在更好的选择": {"options": options, "common_note": "；".join(shared_fragments)},
            "下一交易日关注": {"conditions": conditions},
            "数据说明与参考来源": {"notes": notes, "sources": []},
        },
    }
    return humanize_tree(result)


def main() -> int:
    parser = argparse.ArgumentParser(description="Frozen bundle -> §2 sections JSON")
    parser.add_argument("--bundle", required=True, help="VPS-BUNDLE-*.json journal record file")
    parser.add_argument("--out", required=True, help="output sections JSON path")
    parser.add_argument("--generated-at", default="", help="generation timestamp label (HH:mm)")
    args = parser.parse_args()

    record = json.loads(Path(args.bundle).read_text(encoding="utf-8"))
    payload = record.get("payload") or record
    sections = build_sections(payload, generated_at=args.generated_at)
    problems = validate_sections(sections)
    if problems:
        sys.stderr.write("sections invalid:\n" + "\n".join(f"- {p}" for p in problems) + "\n")
        return 1
    Path(args.out).write_text(json.dumps(sections, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {args.out} ({Path(args.out).stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
