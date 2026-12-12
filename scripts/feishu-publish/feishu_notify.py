#!/usr/bin/env python3
"""Deterministic Feishu IM notification sender for A-share V3 daily reports.

Reads an already-computed research bundle plus the published Docx receipt, builds
a concise Markdown summary (zero LLM calls, zero price recomputation, zero
internal enum leaks), and delivers it via ``lark-cli im +messages-send``.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))

from feishu_publish import (  # noqa: E402
    DEFAULT_CONFIG_NAME,
    INCIDENT_NAME,
    LEDGER_DIR,
    is_non_retryable_client_error,
    ledger_entry_for_date,
    load_json,
    load_ledger,
    normalize_trade_date,
    run_lark,
    upsert_ledger,
    write_incident,
)
from feishu_render import check_forbidden  # noqa: E402
from sections_from_bundle import (  # noqa: E402
    _S5_ADMISSION_ZH,
    _S5_DECISION_ZH,
    _S5_DEFENSIVE_MODE_ZH,
    _S5_EXECUTION_WINDOW_ZH,
    _S5_FUNDING_ZH,
    _S5_LEG_ACTION_ZH,
    humanize_text,
    s5_asset_label,
    s5_clean_text,
    s5_glide_tranche_line,
)

NOTIFY_LEDGER_NAME = "account_notify_ledger.jsonl"
NOTIFY_USER_ID_ENV = "FEISHU_NOTIFY_USER_ID"
NOTIFY_CHAT_ID_ENV = "FEISHU_NOTIFY_CHAT_ID"

_REGIME_ZH = {
    "BULL": "进攻档",
    "OFFENSIVE": "进攻档",
    "NEUTRAL": "结构档",
    "STRUCTURE": "结构档",
    "RECOVERY": "冰点复苏试探档",
    "ICE_10": "冰点阻尼防守档",
    "BEAR": "防守档",
    "DEFENSIVE": "防守档",
}
_SIDE_ZH = {"SELL": "卖出", "BUY": "买入"}
_URL_RE = re.compile(r"https?://\S+")


def _fmt_yuan(cents: Any) -> str:
    if not isinstance(cents, (int, float)):
        return "数据不足"
    sign = "-" if cents < 0 else ""
    abs_cents = abs(int(round(cents)))
    return f"{sign}{abs_cents // 100:,}.{abs_cents % 100:02d} 元"


def _fmt_pct(value: Any, digits: int = 2) -> str:
    if not isinstance(value, (int, float)):
        return "—"
    return f"{value:.{digits}f}%"


def _fmt_price(value: Any) -> str:
    if not isinstance(value, (int, float)):
        return "—"
    return f"{value:.3f}" if value < 10 else f"{value:.2f}"


def _format_iso_date(trade_date: str) -> str:
    d = normalize_trade_date(trade_date)
    if len(d) == 8 and d.isdigit():
        return f"{d[:4]}-{d[4:6]}-{d[6:]}"
    return d or "未知日期"


def _action_priority_label(action: dict[str, Any]) -> str:
    raw = str(action.get("priority") or "").strip()
    if raw and re.fullmatch(r"P\d+", raw):
        return f"[{raw}] "
    return ""


def _format_action_line(action: dict[str, Any]) -> str:
    title = str(action.get("title") or "规则动作").strip()
    prefix = _action_priority_label(action)
    legs_txt: list[str] = []
    for leg in action.get("legs") or []:
        if not isinstance(leg, dict):
            continue
        side = _SIDE_ZH.get(str(leg.get("side") or "").upper(), str(leg.get("side") or "操作"))
        code = str(leg.get("ts_code") or "").strip()
        qty = leg.get("quantity") or 0
        qty_txt = f"{int(qty):,}" if isinstance(qty, (int, float)) else str(qty)
        px = (leg.get("price_milli") or 0) / 1000.0 if isinstance(leg.get("price_milli"), (int, float)) else None
        px_txt = f"（参考价 {_fmt_price(px)} 元）" if px is not None and px > 0 else ""
        unit = "股" if code.endswith((".SH", ".SZ", ".BJ")) and not code.startswith(("51", "56", "58", "53", "15", "16")) else "份"
        legs_txt.append(f"{side} {code} {qty_txt} {unit}{px_txt}")
    detail = "；".join(legs_txt) if legs_txt else humanize_text(str((action.get("reasons") or [""])[0] or "")).strip()
    if detail:
        return f"- **{prefix}{humanize_text(title)}**：{humanize_text(detail)}"
    return f"- **{prefix}{humanize_text(title)}**"


def _format_hm(value: Any) -> str:
    """Render a 4-digit HHMM deadline (or an already formatted HH:MM) as HH:MM."""
    digits = "".join(ch for ch in str(value or "") if ch.isdigit())
    if len(digits) == 4:
        return f"{digits[:2]}:{digits[2:]}"
    return str(value or "").strip()


def _finalize_notification_markdown(
    trade_date: str, doc_url: str, lines: list[str], *, cleaner: Callable[[str], str] = humanize_text
) -> tuple[str, str]:
    urls: list[str] = []

    def _stash_url(match: re.Match[str]) -> str:
        urls.append(match.group(0))
        return f"@@URL{len(urls) - 1}@@"

    raw_text = "\n".join(lines)
    masked = _URL_RE.sub(_stash_url, raw_text)
    cleaned = cleaner(masked)
    markdown_text = re.sub(r"@@URL(\d+)@@", lambda m: urls[int(m.group(1))], cleaned)
    visible_no_urls = _URL_RE.sub("", markdown_text)
    forbidden = check_forbidden(visible_no_urls)
    if forbidden:
        raise ValueError(f"forbidden internal terms in notification: {forbidden}")

    fingerprint_payload = {
        "trade_date": trade_date,
        "document_url": doc_url,
        "markdown": markdown_text,
    }
    notify_sha256 = hashlib.sha256(
        json.dumps(fingerprint_payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
    ).hexdigest()
    return markdown_text, notify_sha256


def _build_s5_notification_markdown(
    payload: dict[str, Any],
    publish_entry: dict[str, Any],
    *,
    data_delayed: bool = False,
    deadline_hm: str = "2115",
) -> tuple[str, str]:
    trade_date = normalize_trade_date(
        payload.get("as_of") or payload.get("as_of_trade_date") or publish_entry.get("trade_date") or ""
    )
    iso_date = _format_iso_date(trade_date)
    next_date = _format_iso_date(str(payload.get("expected_next_trade_date") or ""))

    account = payload.get("account") if isinstance(payload.get("account"), dict) else {}
    cadence = payload.get("cadence") if isinstance(payload.get("cadence"), dict) else {}
    allocation = payload.get("allocation") if isinstance(payload.get("allocation"), dict) else {}
    config = payload.get("config") if isinstance(payload.get("config"), dict) else {}
    strategy = payload.get("strategy") if isinstance(payload.get("strategy"), dict) else {}

    total_cents = account.get("total_assets_cents")
    cash_cents = account.get("cash_cents")
    sec_cents = account.get("securities_mv_cents")

    rebalance_decision = str(cadence.get("rebalance_decision") or "FAIL_CLOSED")
    decision_zh = _S5_DECISION_ZH.get(rebalance_decision, "持有观察")
    admission_status = str(payload.get("admission_status") or "SHADOW_ONLY")
    admission_zh = _S5_ADMISSION_ZH.get(admission_status, "影子观察模式")
    can_exec = bool(payload.get("can_present_as_executable"))
    def_mode = str(config.get("defensive_reservoir_mode") or "CASH_EQUIVALENT")
    def_mode_zh = _S5_DEFENSIVE_MODE_ZH.get(def_mode, "现金及天天宝货基蓄水池")

    l1_dist = allocation.get("l1_distance")
    l1_txt = f"{l1_dist * 100.0:.2f}%" if isinstance(l1_dist, (int, float)) else "数据不足"
    strategy_ver = str(strategy.get("version") or "").strip()
    ver_tag = f"（{strategy_ver}）" if strategy_ver else ""

    lines: list[str] = [f"**A 股多资产风险平价策略日报{ver_tag}｜{iso_date} 收盘**"]
    if data_delayed:
        deadline_txt = _format_hm(deadline_hm)
        deadline_clause = f"截至 {deadline_txt} " if deadline_txt else ""
        lines.append("")
        lines.append(
            f"⚠️ **数据延迟提示**：{deadline_clause}上游部分收盘数据未完全就绪，以下基于最新可用缓存生成，明早开盘前请复核。"
        )

    lines.append("")
    lines.append(
        f"- **账户总资产**：{_fmt_yuan(total_cents)}（现金 {_fmt_yuan(cash_cents)}，证券市值 {_fmt_yuan(sec_cents)}）"
    )
    lines.append(
        f"- **调仓判定**：{decision_zh}（组合偏离 {l1_txt}，防御蓄水池：{def_mode_zh}）"
    )
    lines.append(
        f"- **准入状态**：{admission_zh}（{'可执行' if can_exec else '仅作研究观察，不授权直接下单'}）"
    )
    glide = payload.get("transition_glide") if isinstance(payload.get("transition_glide"), dict) else {}
    glide_tranche_status = str(glide.get("tranche_status") or "")
    action_mode = str(payload.get("action_mode") or cadence.get("action_mode") or "")
    is_tranche_pending_advance = (
        glide_tranche_status == "TRANCHE_EXECUTED_PENDING_ADVANCE"
        or action_mode == "TRANCHE_EXECUTED_PENDING_ADVANCE"
    )
    glide_line = s5_glide_tranche_line(glide)
    if glide_line:
        glide_body = glide_line.split("：", 1)[1] if "：" in glide_line else glide_line
        lines.append(f"- **过渡期分批**：{glide_body}")

    legs = [l for l in (payload.get("legs") or []) if isinstance(l, dict)]
    blocked_buys = [b for b in (payload.get("blocked_buys") or []) if isinstance(b, dict)]
    skipped_legs = [s for s in (payload.get("skipped_legs") or []) if isinstance(s, dict)]

    lines.append("")
    lines.append(f"**下一交易日（{next_date}）调仓指引**")
    if legs:
        for leg in legs[:12]:
            action_zh = _S5_LEG_ACTION_ZH.get(str(leg.get("action") or ""), "调仓调整")
            side_zh = _SIDE_ZH.get(str(leg.get("side") or "").upper(), "操作")
            code = str(leg.get("ts_code") or "").strip()
            shares = leg.get("shares") or 0
            shares_txt = f"{int(shares):,}" if isinstance(shares, (int, float)) else str(shares)
            px = leg.get("ref_price_cny")
            max_px = leg.get("max_buy_price_cny")
            px_txt = f"参考价 {_fmt_price(px)} 元" if isinstance(px, (int, float)) and px > 0 else "参考价待补充"
            max_txt = f"，限追买价 {_fmt_price(max_px)} 元" if isinstance(max_px, (int, float)) and max_px > 0 else ""
            funding_zh = _S5_FUNDING_ZH.get(str(leg.get("funding_status") or ""), "账户资金")
            win_zh = _S5_EXECUTION_WINDOW_ZH.get(str(leg.get("execution_window") or ""), "")
            win_txt = f"，{win_zh}" if win_zh else ""
            lines.append(
                f"- **{action_zh}（{side_zh}）**：{s5_asset_label(code)} {shares_txt} 份（{px_txt}{max_txt}，{funding_zh}{win_txt}）"
            )
        if len(legs) > 12:
            lines.append(f"- ……等共 {len(legs)} 笔委托（完整计划详见飞书文档）")
    elif rebalance_decision == "FAIL_CLOSED":
        lines.append("- 触发安全熔断闭锁，暂不出具调仓指令，请先核对上游行情与账本状态。")
    elif is_tranche_pending_advance:
        lines.append("- 本批过渡委托已执行完毕，等待推进至下一批次。")
    elif blocked_buys or skipped_legs:
        lines.append("- 本期进入调仓窗口，但候选委托因溢价拦截、锁仓或最小交易金额限制暂不执行。")
    else:
        lines.append("- 本日无调仓委托，按既定规则维持当前配置观察。")

    doc_url = str(publish_entry.get("document_url") or "").strip()
    lines.append("")
    if doc_url:
        lines.append(f"📄 [点击查看完整飞书策略日报]({doc_url})")
    else:
        lines.append("📄 完整飞书策略日报已完成发布校验。")
    lines.append("")
    lines.append("研究记录，不构成自动交易指令。")

    return _finalize_notification_markdown(
        trade_date,
        doc_url,
        lines,
        cleaner=lambda text: humanize_text(s5_clean_text(text, preserve_markdown=True)),
    )


def build_notification_markdown(
    bundle: dict[str, Any],
    publish_entry: dict[str, Any],
    *,
    data_delayed: bool = False,
    deadline_hm: str = "2115",
) -> tuple[str, str]:
    """Build concise Feishu IM Markdown summary + deterministic fingerprint."""
    payload = bundle.get("payload") if isinstance(bundle.get("payload"), dict) else bundle
    if payload.get("schema") == "s5-dom-hrp-report/1.0":
        return _build_s5_notification_markdown(
            payload, publish_entry, data_delayed=data_delayed, deadline_hm=deadline_hm
        )
    trade_date = normalize_trade_date(
        payload.get("as_of_trade_date") or payload.get("as_of") or publish_entry.get("trade_date") or ""
    )
    iso_date = _format_iso_date(trade_date)

    portfolio = payload.get("portfolio") or {}
    cockpit = portfolio.get("v3_cockpit") if isinstance(portfolio.get("v3_cockpit"), dict) else {}
    mr = cockpit.get("market_regime") or {}
    router = cockpit.get("router") or {}
    deconc = cockpit.get("deconcentration") or {}
    principal = cockpit.get("principal") or {}
    revalued = (portfolio.get("account_view") or {}).get("revalued_basis") or {}

    total_cents = revalued.get("total_assets_cents")
    if not isinstance(total_cents, (int, float)):
        total_cents = principal.get("current_nav_cents")
    securities_cents = revalued.get("securities_mv_cents")
    current_equity_pct = (
        (securities_cents / total_cents) * 100.0
        if isinstance(securities_cents, (int, float))
        and isinstance(total_cents, (int, float))
        and total_cents > 0
        else None
    )

    regime_zh = str(
        mr.get("regime_label_zh")
        or _REGIME_ZH.get(str(mr.get("regime") or ""), "")
        or (payload.get("market") or {}).get("regime_label")
        or "待判定"
    )
    style_zh = str(mr.get("style_label_zh") or "风格均衡")
    target_equity_pct = mr.get("target_equity_pct")
    if target_equity_pct is None and isinstance(router.get("effective_max_equity_bps"), (int, float)):
        target_equity_pct = router["effective_max_equity_bps"] / 100.0

    hwm_dd = router.get("hwm_drawdown_pct")
    lifeline_cents = router.get("lifeline_nav_cents")
    lifeline_buffer = router.get("lifeline_buffer_pct")
    preemptive_active = bool(router.get("deconcentration_preemptive_active"))
    cb_label = str(router.get("circuit_breaker_label_zh") or "正常运作")
    policy_ver = str((cockpit.get("policy_release") or {}).get("version") or router.get("policy_version") or "").strip()
    is_gradual = (router.get("drawdown_control_mode") == "TWO_STAGE_GRADUAL")

    first_section = portfolio.get("first_section") or {}
    actions = [a for a in (first_section.get("actions") or []) if isinstance(a, dict)]
    is_actionable = bool(portfolio.get("actionable")) and bool(actions)
    next_date = _format_iso_date(str(portfolio.get("expected_next_trade_date") or ""))

    ver_tag = f"（{policy_ver}）" if policy_ver else ""
    lines: list[str] = [f"**A 股攻防实战日报{ver_tag}｜{iso_date} 收盘**"]
    if data_delayed:
        # The readiness deadline is configurable on the host
        # (ASHARE_READINESS_DEADLINE_HM); hardcoding 21:15 made the banner lie
        # whenever the operator changed it. Empty value falls back to the
        # historical text instead of printing "至 ：".
        deadline_txt = _format_hm(deadline_hm)
        deadline_clause = f"截至 {deadline_txt} " if deadline_txt else ""
        lines.append("")
        lines.append(
            f"⚠️ **数据延迟提示**：{deadline_clause}上游部分收盘数据未完全就绪，以下基于最新可用缓存生成，明早开盘前请复核。"
        )

    lines.append("")
    cap_txt = f"目标权益上限 {_fmt_pct(target_equity_pct, 0)}" if target_equity_pct is not None else "目标权益待定"
    cur_eq_txt = f"，当前权益占比 {_fmt_pct(current_equity_pct, 1)}" if current_equity_pct is not None else ""
    lines.append(f"- **市场档位**：{humanize_text(regime_zh)}（{humanize_text(style_zh)}，{cap_txt}{cur_eq_txt}）")

    buf_bits: list[str] = []
    if isinstance(hwm_dd, (int, float)):
        buf_bits.append(f"自高水位回撤 {_fmt_pct(hwm_dd)}")
    if isinstance(lifeline_cents, (int, float)):
        hard_txt = "13.5%" if is_gradual else "15%"
        line_name = f"12%前置 / {hard_txt}硬生命线" if preemptive_active else f"{hard_txt}熔断生命线"
        buf_bits.append(f"{line_name} {_fmt_yuan(lifeline_cents)}")
    if isinstance(lifeline_buffer, (int, float)):
        buf_bits.append(f"安全缓冲 {_fmt_pct(lifeline_buffer)}")
    safety_summary = "，".join(buf_bits) if buf_bits else humanize_text(cb_label)
    lines.append(f"- **账户总资产**：{_fmt_yuan(total_cents)}（{humanize_text(cb_label)}｜{safety_summary}）")

    if cockpit:
        pillars_raw = cockpit.get("three_pillar_cockpit") if isinstance(cockpit.get("three_pillar_cockpit"), dict) else {}
        fr = cockpit.get("fundamental_regime") if isinstance(cockpit.get("fundamental_regime"), dict) else {}
        fvo = cockpit.get("fvo") if isinstance(cockpit.get("fvo"), dict) else {}
        b1_zh = str(fr.get("b1_state_label_zh") or "中性状态（100% 透传技术面档位）")
        erp_pct = fr.get("erp_pct_756")
        bp_pct = fr.get("bp_pct_756")
        spread_bps = fr.get("term_spread_bps")
        edi_bps = fr.get("edi_bps")
        pct60 = mr.get("pct_above_ma60")
        pct60_txt = f"{pct60 * 100.0:.1f}%" if isinstance(pct60, (int, float)) else "待补充"
        erp_txt = f"{erp_pct * 100.0:.1f}%" if isinstance(erp_pct, (int, float)) else "待补充"
        bp_txt = f"{bp_pct * 100.0:.1f}%" if isinstance(bp_pct, (int, float)) else "待补充"
        spread_txt = f"{spread_bps:+.0f} 基点" if isinstance(spread_bps, (int, float)) else "待补充"
        edi_txt = f"{edi_bps / 100.0:+.1f}%" if isinstance(edi_bps, (int, float)) else "待补充"
        fvo_eff = fvo.get("effective_delta_bps")
        fvo_zh = (
            str(fvo.get("summary_zh") or "0 主观偏移，纯系统运行")
            if isinstance(fvo_eff, (int, float)) and fvo_eff != 0
            else "0 主观偏移，纯系统运行"
        )
        tech_col = str(pillars_raw.get("technical_zh") or f"{regime_zh}（{style_zh}，站上60日线 {pct60_txt}；{cb_label}）")
        fund_col = str(pillars_raw.get("fundamental_zh") or f"{b1_zh}（756日风险溢价分位 {erp_txt}、市净率分位 {bp_txt}）")
        fwd_col = str(pillars_raw.get("forward_view_zh") or f"只读参考：10Y-1Y期限利差 {spread_txt}，季报盈利扩散度 {edi_txt}；{fvo_zh}")
        lines.append(f"- **【技术面】**：{humanize_text(tech_col)}")
        lines.append(f"- **【基本面】**：{humanize_text(fund_col)}")
        lines.append(f"- **【未来预期】**：{humanize_text(fwd_col)}")

    deconc_cancelled = (deconc.get("plan_present") is False) or (str(deconc.get("plan_status") or "") == "CANCELLED")
    tranches = [t for t in (deconc.get("tranches") or []) if isinstance(t, dict)]
    if tranches and not deconc_cancelled:
        exec_cnt = sum(1 for t in tranches if t.get("status") == "EXECUTED")
        trig_bits: list[str] = []
        if deconc.get("rebound_trigger_cny") is not None:
            trig_bits.append(f"反弹触发 {_fmt_price(deconc['rebound_trigger_cny'])} 元")
        if deconc.get("next_monthly_trigger_date"):
            trig_bits.append(f"下月窗口 {_format_iso_date(str(deconc['next_monthly_trigger_date']))}")
        if deconc.get("downside_protect_mode") == "SUPPORT_FLOOR" and deconc.get("downside_protect_cny") is not None:
            trig_bits.append(f"箱体防守 {_fmt_price(deconc['downside_protect_cny'])} 元")
        elif deconc.get("ma60_protect_cny") is not None:
            trig_bits.append(f"60日线防守 {_fmt_price(deconc['ma60_protect_cny'])} 元")
        trig_txt = f"（{'；'.join(trig_bits)}）" if trig_bits else ""
        lines.append(f"- **159558 换马进度**：{exec_cnt}/{len(tranches)} 批已执行{trig_txt}")

    lines.append("")
    lines.append(f"**下一交易日（{next_date}）操作建议**")
    if is_actionable:
        for act in actions[:4]:
            lines.append(_format_action_line(act))
    elif actions:
        lines.append("- 检测到参考调整方案，但账户或数据核验尚未就绪，请打开全文核对后再操作。")
    else:
        lines.append("- 明日无新增买卖指令，按计划持有观察。")

    doc_url = str(publish_entry.get("document_url") or "").strip()
    lines.append("")
    if doc_url:
        lines.append(f"📄 [点击查看完整飞书实战日报]({doc_url})")
    else:
        lines.append("📄 完整飞书实战日报已完成发布校验。")
    lines.append("")
    lines.append("研究记录，不构成自动交易指令。")

    return _finalize_notification_markdown(trade_date, doc_url, lines)


def resolve_notify_targets(
    config: dict[str, Any], env: dict[str, str] | None = None
) -> list[tuple[str, str]]:
    """Resolve ordered IM delivery targets: direct user open_id first, group chat_id fallback."""
    environ = env if env is not None else dict(os.environ)
    targets: list[tuple[str, str]] = []
    user_env_key = str(config.get("notify_user_id_env") or NOTIFY_USER_ID_ENV)
    chat_env_key = str(config.get("notify_chat_id_env") or NOTIFY_CHAT_ID_ENV)

    user_id = str(environ.get(user_env_key) or config.get("notify_user_id") or "").strip()
    if user_id:
        targets.append(("--user-id", user_id))

    chat_id = str(
        environ.get(chat_env_key)
        or config.get("notify_chat_id")
        or config.get("notify_fallback_chat_id")
        or ""
    ).strip()
    if chat_id:
        targets.append(("--chat-id", chat_id))

    deduped: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for pair in targets:
        if pair not in seen:
            seen.add(pair)
            deduped.append(pair)
    if config.get("notify_enabled") and not deduped:
        raise ValueError(
            f"missing Feishu notification recipient: set ${user_env_key} / ${chat_env_key} "
            "or notify_user_id / notify_fallback_chat_id in config"
        )
    return deduped


def notify(
    root: Path,
    bundle: dict[str, Any],
    publish_entry: dict[str, Any],
    config: dict[str, Any],
    *,
    data_delayed: bool = False,
    deadline_hm: str = "2115",
    force: bool = False,
    dry_run: bool = False,
    runner: Callable[[list[str], Path], dict[str, Any]] = run_lark,
) -> dict[str, Any]:
    """Send Feishu IM notification once per (trade_date, content fingerprint)."""
    root = root.resolve()
    payload = bundle.get("payload") if isinstance(bundle.get("payload"), dict) else bundle
    trade_date = normalize_trade_date(
        payload.get("as_of_trade_date") or payload.get("as_of") or publish_entry.get("trade_date") or ""
    )
    if not config.get("notify_enabled", False):
        return {"status": "disabled", "trade_date": trade_date}

    identity = str(config.get("identity", "bot"))
    targets = resolve_notify_targets(config)
    markdown_text, notify_sha256 = build_notification_markdown(
        bundle, publish_entry, data_delayed=data_delayed, deadline_hm=deadline_hm
    )
    ledger_path = root / LEDGER_DIR / NOTIFY_LEDGER_NAME
    existing = ledger_entry_for_date(load_ledger(ledger_path), trade_date)
    if not force and existing and existing.get("notify_sha256") == notify_sha256:
        return {
            "status": "skipped_already_notified",
            "trade_date": trade_date,
            "notify_sha256": notify_sha256,
            "document_url": publish_entry.get("document_url"),
            "message_id": existing.get("message_id"),
            "recipient_flag": existing.get("recipient_flag"),
            "recipient_id": existing.get("recipient_id"),
        }

    if dry_run:
        return {
            "status": "dry_run",
            "trade_date": trade_date,
            "notify_sha256": notify_sha256,
            "document_url": publish_entry.get("document_url"),
            "targets": [{"flag": flag, "id": tid} for flag, tid in targets],
            "markdown": markdown_text,
        }

    idempotency_key = f"ashare-{trade_date}-{notify_sha256[:16]}"
    errors: list[str] = []
    for index, (flag_name, target_id) in enumerate(targets):
        try:
            res = runner(
                [
                    "lark-cli",
                    "im",
                    "+messages-send",
                    "--as",
                    identity,
                    flag_name,
                    target_id,
                    "--markdown",
                    markdown_text,
                    "--idempotency-key",
                    idempotency_key,
                    "--format",
                    "json",
                ],
                root,
            )
            data = res.get("data") or {}
            message_id = data.get("message_id") or (data.get("message") or {}).get("message_id")
            entry = {
                "trade_date": trade_date,
                "status": "sent",
                "notify_sha256": notify_sha256,
                "document_id": publish_entry.get("document_id"),
                "document_url": publish_entry.get("document_url"),
                "recipient_flag": flag_name,
                "recipient_id": target_id,
                "message_id": message_id,
                "data_delayed": bool(data_delayed),
                "sent_at": datetime.now(timezone.utc).isoformat(),
            }
            upsert_ledger(ledger_path, entry)
            return entry
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{flag_name}({target_id}): {exc}")
            has_next_target = index + 1 < len(targets)
            if has_next_target and is_non_retryable_client_error(exc):
                # Explicit 4xx/permission rejection: this recipient can never
                # receive the message, so trying the group is safe.
                print(
                    f"feishu_notify warning: {flag_name} {target_id} rejected ({exc}); "
                    f"falling back to {targets[index + 1][0]}",
                    file=sys.stderr,
                )
                continue
            # Timeout/network/5xx after bounded retries: the private message may
            # already have been delivered. Sending the group copy would duplicate
            # delivery, so stop and record the incident instead.
            print(
                f"feishu_notify warning: failed for {flag_name} {target_id}: {exc}; "
                "not falling back (ambiguous delivery)",
                file=sys.stderr,
            )
            break

    incident_path = root / LEDGER_DIR / INCIDENT_NAME
    write_incident(
        incident_path,
        {
            "status": "notify_failed",
            "trade_date": trade_date,
            "document_id": publish_entry.get("document_id"),
            "document_url": publish_entry.get("document_url"),
            "notify_sha256": notify_sha256,
            "errors": errors,
            "at": datetime.now(timezone.utc).isoformat(),
        },
    )
    raise RuntimeError(
        "Feishu IM notification failed for all targets: " + "; ".join(errors)
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Send Feishu IM summary for a published V3 report.")
    parser.add_argument("--root", type=Path, default=Path.cwd())
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--config", type=Path, default=None)
    parser.add_argument("--trade-date", default="")
    parser.add_argument("--data-delayed", action="store_true")
    parser.add_argument(
        "--deadline-hm",
        default=os.environ.get("ASHARE_READINESS_DEADLINE_HM", "2115"),
        help="HHMM readiness deadline rendered in the delayed-data banner.",
    )
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    root = args.root.resolve()
    config_path = args.config or (Path(__file__).resolve().parent / DEFAULT_CONFIG_NAME)
    config = load_json(config_path)
    bundle = load_json(args.bundle.resolve())
    payload = bundle.get("payload") if isinstance(bundle.get("payload"), dict) else bundle
    trade_date = normalize_trade_date(
        args.trade_date or payload.get("as_of_trade_date") or payload.get("as_of") or ""
    )
    pub_ledger = load_ledger(root / LEDGER_DIR / "account_publish_ledger.jsonl")
    pub_entry = ledger_entry_for_date(pub_ledger, trade_date) or {
        "trade_date": trade_date,
        "document_id": None,
        "document_url": "",
    }
    result = notify(
        root,
        bundle,
        pub_entry,
        config,
        data_delayed=args.data_delayed,
        deadline_hm=args.deadline_hm,
        force=args.force,
        dry_run=args.dry_run,
    )
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
