#!/usr/bin/env python3
"""Producer regressions for evidence-driven conclusions and scenario rendering.

Covers the section builder's decision boundary:
- All engine-computed alternatives stay visible, including defensive and wait.
- A ranked stock/ETF candidate is never promoted without a funded engine plan.
- An unverified rotation remains explicitly unverified.
- Market reasons survive the holdings loop; no-action does not imply HOLD is best.
- Missing-data descriptions reflect the payload rather than stale fixed claims.
"""

import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from feishu_render import (  # noqa: E402
    check_forbidden,
    check_internal_tokens,
    check_markdown_leak,
    render_xml,
    strip_tags,
    validate_sections,
)
from sections_from_bundle import build_sections  # noqa: E402


def minimal_bundle(**overrides):
    """A small frozen-bundle payload with the fields the producer reads."""
    bundle = {
        "as_of_trade_date": "20261106",
        "account_verification": {"summary_status": "DEGRADED"},
        "portfolio": {
            "account_view": {
                "revalued_basis": {
                    "total_assets_cents": 6899233,
                    "cash_cents": 141370,
                    "wealth_cents": 33,
                    "securities_mv_cents": 6757830,
                }
            },
            "gate": {"last_user_reconciled_at": "20261022T14:34:31Z"},
            "holdings": [
                {
                    "ts_code": "159558.SZ",
                    "name": "半导体设备ETF 易方达",
                    "weight": 0.6975,
                    "stance": "HOLD",
                    "reasons": ["当日收盘 0.817 元"],
                    "counter_evidence": ["集中度高"],
                    "research": {"quote": {"close_cny": 0.817}, "conditions": []},
                }
            ],
            "decision_comparison": {
                "focus": {"ts_code": "159558.SZ", "name": "半导体设备ETF 易方达", "weight": 0.6975},
                "options": [
                    {"action": "HOLD", "label": "继续持有，不交易", "executable": False},
                    {"action": "REDUCE", "label": "显式数量减仓研究", "executable": False},
                    {
                        "action": "ROTATE",
                        "label": "显式数量轮动研究",
                        "executable": False,
                        "alpha_track": {"evidence_verified": False, "status": "NOT_SUPPLIED"},
                    },
                    {"action": "DEFENSIVE", "label": "权益清零压力对照", "executable": False},
                    {"action": "NO_ACTION", "label": "没有充分证据时不操作", "executable": False},
                ],
            },
            "expected_next_trade_date": "20261109",
        },
        "portfolio_risk": {
            "drawdown": {
                "current_drawdown_pct": 8.95,
                "max_drawdown_pct": 20.25,
                "window": {"start": "20261016", "end": "20261106"},
            },
            "warning": {"triggered": False},
            "policy": {"tiers": [{"level": "L1", "drawdown_pct": 10}], "approved_on": "2026-10-22"},
        },
        "market": {
            "breadth": {"up": 758, "down": 4741, "amount_yi": 16716, "amount_chg_pct": -21.7},
            "regime_label": "弱势",
        },
        "watchlist": {
            "focused_candidates": [
                {"name": "贵州茅台", "industry": "白酒", "rank": 1, "score": 88.4, "status": "kept"},
                {"name": "今世缘", "industry": "白酒", "rank": 2, "score": 86.91, "status": "kept"},
            ]
        },
        "etf_candidates": {
            "data_coverage": {"status": "DEGRADED"},
            "candidates": [
                {"ts_code": "159558.SZ", "name": "半导体设备ETF 易方达", "held": True, "status": "READY"},
                {"ts_code": "511990.SH", "name": "华宝现金添益货币ETF-A", "held": False, "status": "DEGRADED", "score": 0.999},
            ],
        },
        "evidence_gaps": [{"module": "account_completeness", "reason": "unreported_trade_risk", "affected": ["executable_quantities"]}],
        "status": "READY",
        "judgement": {},
    }
    bundle.update(overrides)
    return bundle


def options_of(bundle):
    sections = build_sections(bundle, generated_at="2026-11-09 08:00")
    return sections, (sections["sections"]["是否存在更好的选择"]["options"] or [])


class TestSectionFiveOptions(unittest.TestCase):
    def test_all_engine_scenarios_are_visible(self):
        options = options_of(minimal_bundle())[1]
        self.assertEqual(len(options), 5)
        text = "".join(opt["name"] for opt in options)
        self.assertIn("继续持有", text)
        self.assertIn("减仓", text)
        self.assertIn("轮动", text)
        self.assertIn("权益清零", text)
        self.assertIn("不操作", text)

    def test_ranked_alternatives_are_not_guessed_as_rotation_targets(self):
        options = options_of(minimal_bundle())[1]
        rotate = next(opt for opt in options if "轮动" in opt["name"])
        self.assertIn("未形成满足资金条件", rotate["cost"])
        self.assertIn("尚未经独立验证", rotate["gap"])
        blob = "".join(f"{o['name']}{o['upside']}{o['cost']}{o['gap']}" for o in options)
        for ranked_candidate in ("贵州茅台", "今世缘", "华宝现金添益货币ETF-A"):
            self.assertNotIn(ranked_candidate, blob)
        self.assertNotIn("88.4", blob)
        self.assertNotIn("0.999", blob)

    def test_verified_rotation_drops_unverified_evidence_blocker(self):
        bundle = minimal_bundle()
        bundle["portfolio"]["decision_comparison"]["options"][2]["alpha_track"] = {
            "evidence_verified": True,
            "status": "SUPPLIED",
        }
        options = options_of(bundle)[1]
        rotate = next(opt for opt in options if "轮动" in opt["name"])
        self.assertNotIn("未经独立验证", rotate["gap"])

    def test_no_decision_comparison_falls_back_to_empty(self):
        bundle = minimal_bundle()
        bundle["portfolio"]["decision_comparison"] = {}
        options = options_of(bundle)[1]
        self.assertEqual(options, [])
        # Renderer fallback line still validates + renders.
        sections = build_sections(bundle, generated_at="2026-11-09 08:00")
        self.assertEqual(validate_sections(sections), [])
        xml = render_xml(sections)
        self.assertIn("本日未发现有足够证据支持调整的替代方案", xml)

    def test_full_sections_stay_valid_with_options(self):
        sections, options = options_of(minimal_bundle())
        self.assertEqual(len(options), 5)
        self.assertEqual(validate_sections(sections), [])
        self.assertEqual(check_forbidden(strip_tags(render_xml(sections))), [])

    def test_market_reasons_are_not_replaced_by_last_holding(self):
        bundle = minimal_bundle()
        bundle["portfolio"]["holdings"].append({
            "ts_code": "560390.SH", "name": "ETF-B", "weight": 0.1,
            "stance": "HOLD", "reasons": ["最后一只持仓的专属理由"],
            "counter_evidence": [], "research": {},
        })
        sections = build_sections(bundle)
        reasons = sections["sections"]["今日判断"]["reasons"]
        self.assertTrue(any(reason.startswith("市场广度") for reason in reasons))
        self.assertNotIn("最后一只持仓的专属理由", reasons)

    def test_no_trade_does_not_claim_holdings_are_best(self):
        bundle = minimal_bundle()
        bundle["research_stance"] = "HOLD_OBSERVE"
        bundle["portfolio"]["first_section"] = {
            "actions": [], "no_action_reason": "没有达到既有证据门槛的交易计划",
        }
        sections = build_sections(bundle)
        conclusion = sections["sections"]["今日判断"]["conclusion"]
        self.assertIn("首选为等待条件复核", conclusion)
        self.assertIn("不代表当前持仓已被证明最优", conclusion)
        self.assertNotIn("维持当前持仓观察", conclusion)

    def test_preferred_engine_plan_drives_the_conclusion(self):
        bundle = minimal_bundle()
        bundle["research_stance"] = "RELATIVE_ADVANTAGE"
        bundle["portfolio"]["first_section"] = {
            "actions": [{"code": "REDUCE-159558", "title": "降低集中暴露", "reasons": ["风险政策触发复核"]}],
        }
        sections = build_sections(bundle)
        conclusion = sections["sections"]["今日判断"]["conclusion"]
        self.assertIn("降低集中暴露", conclusion)
        self.assertIn("风险政策触发复核", conclusion)

    def test_missing_data_copy_reflects_payload(self):
        bundle = minimal_bundle()
        bundle["portfolio"]["gate"] = {"reported_events_through": "20261106", "last_user_reconciled_at": None}
        sections = build_sections(bundle)
        items = sections["sections"]["三项主要证据"]["items"]
        self.assertIn("前20个交易日成交额均值", items[0]["missing"])
        self.assertIn("不代表没有相关事件", items[1]["missing"])
        self.assertIn("用户声明与券商实际对账", items[2]["missing"])


if __name__ == "__main__":
    unittest.main()


class HumanizeTests(unittest.TestCase):
    def test_cents_amount_becomes_yuan(self):
        from sections_from_bundle import humanize_text
        self.assertEqual(humanize_text("现有现金154447分"), "现有现金1,544.47 元")
        self.assertEqual(humanize_text("需 20 分钟，百分点 5分"), "需 20 分钟，百分点 5分")

    def test_internal_tokens_are_translated(self):
        from sections_from_bundle import humanize_text
        out = humanize_text("cash_plan:NOT_PROVIDED；unreported_trade_risk: 风险；见 market_judgement.counter_evidence；UNVERIFIED")
        for bad in ("cash_plan", "unreported", "market_judgement", "UNVERIFIED", "NOT_PROVIDED"):
            self.assertNotIn(bad, out)

    def test_leftover_snake_case_is_removed(self):
        from sections_from_bundle import humanize_text
        self.assertNotIn("some_internal_field", humanize_text("x some_internal_field y"))

    def test_dedupe_lifts_repeated_sentences_but_keeps_numbers(self):
        from sections_from_bundle import dedupe_option_fragments
        shared_text = "卖出或换仓可能放弃后续上涨，并产生费用。"
        opts = [{"name": str(i), "upside": "u", "cost": f"{shared_text}；方案后现金 {i} 元", "gap": "g"} for i in range(4)]
        out, shared = dedupe_option_fragments(opts)
        self.assertEqual(shared, [shared_text])
        for i, o in enumerate(out):
            self.assertNotIn(shared_text, o["cost"])
            self.assertIn(f"方案后现金 {i} 元", o["cost"])

    def test_window_drawdown_crossing_is_disclosed(self):
        bundle = minimal_bundle()
        bundle["portfolio_risk"] = {
            "drawdown": {"current_drawdown_pct": 9.17, "max_drawdown_pct": 20.25},
            "policy": {"tiers": [{"level": "L1", "drawdown_pct": 10}, {"level": "L3", "drawdown_pct": 20}]},
            "warning": {"triggered": False},
        }
        sections = build_sections(bundle)
        self.assertIn("曾触及 L3 档", sections["sections"]["账户与风险"]["narrative"])
        self.assertEqual(validate_sections(sections), [])


class InternalTokenGuardTests(unittest.TestCase):
    def test_validator_rejects_snake_case_in_body(self):
        from feishu_render import check_internal_tokens
        self.assertEqual(check_internal_tokens("正常文字 cash_plan 与 NOT_PROVIDED"), ["NOT_PROVIDED", "cash_plan"])
        self.assertEqual(check_internal_tokens("159558.SZ 收盘 0.812 元，L1 档"), [])


class TestV3CockpitSections(unittest.TestCase):
    def _v3_bundle(self, *, actionable: bool = False):
        bundle = minimal_bundle()
        bundle["as_of_trade_date"] = "20261113"
        bundle["portfolio"]["expected_next_trade_date"] = "20261116"
        bundle["portfolio"]["gate"] = {
            "satisfied": True,
            "reported_events_through": "20261103",
            "last_user_reconciled_at": "2026-10-16T15:00:00+08:00",
            "unreported_trade_risk": True,
        }
        actions = []
        if actionable:
            actions = [{
                "priority": "P2",
                "code": "P2-DECONCENTRATE-159558",
                "kind": "REDUCE",
                "title": "执行 159558.SZ 四批换马（第1批）：卖出 11000 份",
                "reasons": ["收盘 0.885 元已达到自基准价反弹 +8% 目标（0.885 元），按计划减持 11000 份。"],
                "legs": [{
                    "side": "SELL",
                    "ts_code": "159558.SZ",
                    "name": "半导体设备ETF易方达",
                    "quantity": 11000,
                    "lot_size": 100,
                    "lots": 110,
                    "price_milli": 885,
                    "gross_cents": 973500,
                    "fees_cents": 500,
                    "net_cents": 973000,
                    "quote_trade_date": "20261113",
                    "executable": True,
                    "reason": "P2_REBOUND_8PCT",
                }],
                "fees_cents": 500,
            }]
        bundle["portfolio"]["actionable"] = bool(actions)
        bundle["portfolio"]["first_section"] = {"actions": actions, "observation_triggers": []}
        bundle["portfolio"]["v3_cockpit"] = {
            "schema": "v3-offensive-cockpit/1.0",
            "as_of_trade_date": "20261113",
            "principal": {
                "initial_principal_cents": 10000000,
                "current_nav_cents": 6860690,
                "to_principal_gap_cents": 3139310,
                "to_principal_return_needed_pct": 45.76,
                "loss_from_principal_pct": 31.39,
            },
            "market_regime": {
                "regime": "OFFENSIVE",
                "regime_label_zh": "进攻档（85%目标权益）",
                "raw_regime": "OFFENSIVE",
                "hysteresis_held": False,
                "crash_override": False,
                "style": "GROWTH_LEADING",
                "style_label_zh": "成长占优",
                "style_spread_20d_pp": 3.45,
                "target_equity_bps": 8500,
                "defensive_cash_bps": 1500,
                "target_equity_pct": 85,
                "defensive_cash_pct": 15,
                "pct_above_ma60": 0.62,
                "amount_vs_ma20": 1.15,
                "limit_down": 12,
                "hs300_above_ma60": True,
                "zz500_above_ma60": True,
                "cyb_above_ma60": True,
            },
            "router": {
                "effective_regime": "OFFENSIVE",
                "circuit_breaker_status": "NORMAL",
                "circuit_breaker_label_zh": "正常运作",
                "locked_until_trade_date": None,
                "hwm_nav_cents": 6860690,
                "hwm_date": "20261113",
                "hwm_drawdown_pct": 0.0,
                "lifeline_nav_cents": 5831587,
                "lifeline_buffer_cents": 1029103,
                "lifeline_buffer_pct": 15.0,
                "sub_strategies": {
                    "s_deconcentrate": "ACTIVE",
                    "s_base_super_etf": "ACTIVE",
                    "s_stock_swing": "LOCKED_PENDING_VALIDATION",
                },
                "sub_strategies_zh": {
                    "deconcentrate_label": "四批换马进行中",
                    "base_etf_label": "超级ETF配置运行中",
                    "stock_swing_label": "待第二阶段回测实验验证解锁",
                },
            },
            "deconcentration": {
                "plan_present": True,
                "ts_code": "159558.SZ",
                "plan_status": "ACTIVE",
                "initial_shares": 58900,
                "current_shares": 58900,
                "target_keep_bps": 1800,
                "target_keep_shares": 15000,
                "reference_price_cny": 0.819,
                "rebound_trigger_cny": 0.885,
                "ma60_cny": 0.84,
                "ma60_protect_cny": 0.827,
                "breakdown_ma60_2d": False,
                "next_monthly_trigger_date": "20261201",
                "recommended_sell_shares": 11000 if actionable else 0,
                "active_trigger_reason": "REBOUND_8PCT" if actionable else None,
                "tranches": [
                    {"tranche_no": 1, "planned_shares": 11000, "status": "TRIGGERED" if actionable else "PENDING"},
                    {"tranche_no": 2, "planned_shares": 11000, "status": "PENDING"},
                    {"tranche_no": 3, "planned_shares": 11000, "status": "PENDING"},
                    {"tranche_no": 4, "planned_shares": 10900, "status": "PENDING"},
                ],
                "status_summary_zh": "159558.SZ 四批换马已执行 0/4 批；下一观察条件：月度窗口 20261201 或反弹至 0.885 元。",
            },
            "reconciliation_reminder": {
                "lag_trade_days": 8,
                "needs_reminder": True,
                "message_zh": "提示：距离最近一次账本流水声明（20261103）已过 8 个交易日，若期间有手工成交请先补录再核对委托份数。",
            },
            "super_etf_candidates": [
                {
                    "ts_code": "159205.SZ",
                    "name": "科创创业50ETF",
                    "close_cny": 1.125,
                    "premium_pct": 0.12,
                    "fee_label_zh": "东财超级ETF（万分之0.5佣金，免5元低消）",
                    "style_match_zh": "契合当前成长占优风格",
                }
            ],
            "cross_border_monitor": [
                {
                    "ts_code": "513100.SH",
                    "name": "纳指ETF",
                    "unit_nav": 1.600,
                    "premium_pct": 3.12,
                    "buy_blocked": True,
                    "status_zh": "已拦截禁买（溢价 3.12% 高于 +2.5% 红线）",
                }
            ],
            "actions_summary": actions,
        }
        return bundle

    def test_v3_cockpit_actionable_and_hold_render_clean_xml(self):
        from feishu_render import check_forbidden, check_internal_tokens, check_markdown_leak, render_xml, strip_tags

        for actionable in (False, True):
            sections = build_sections(self._v3_bundle(actionable=actionable), generated_at="2026-11-13 18:00")
            self.assertEqual(validate_sections(sections), [], f"actionable={actionable}")
            xml = render_xml(sections)
            vis = strip_tags(xml)
            self.assertEqual(check_forbidden(vis), [])
            self.assertEqual(check_internal_tokens(vis), [])
            self.assertEqual(check_markdown_leak(vis), [])
            self.assertIn("100,000.00 元", vis)
            self.assertIn("159558.SZ", vis)
            self.assertIn("执行边界与触发条件：", vis)
            self.assertIn("账户仓位水位与增量资金预算", vis)
            self.assertNotIn("仍缺什么证据：", vis)
            self.assertNotIn("跨境基金净值折溢价红线", vis)
            self.assertNotIn("待减仓回款释放后按档位分配", vis)
            self.assertNotIn("没有经复核的相对优势证据", vis)
            self.assertIn("纳指ETF", vis)
            self.assertIn("已拦截禁买", vis)
            if actionable:
                self.assertIn("11000 份", vis)
                self.assertIn("已按规则生成可执行份数", sections["sections"]["今日判断"]["execution_note"])
            else:
                self.assertIn("已过 8 个交易日", sections["sections"]["账户与风险"]["narrative"])

    def test_v3_cockpit_right_side_inflection_watch_is_rendered_in_chinese(self):
        from feishu_render import check_forbidden, check_internal_tokens, check_markdown_leak, render_xml, strip_tags

        bundle = self._v3_bundle(actionable=False)
        cockpit = bundle["portfolio"]["v3_cockpit"]
        cockpit["right_side_inflection_watch"] = {
            "icepoint_lookback_days": 10,
            "min_pct_above_ma60_10d": 0.12,
            "min_pct_above_ma20_10d": 0.10,
            "icepoint_armed": True,
            "next_day_required_pct_above_ma20": 0.40,
            "required_amount_yi": 9200,
            "recovery_target_equity_pct": 40,
            "fvo_governance": {
                "effective_delta_bps": 500,
                "allowed_band_bps": 1000,
                "positive_fvo_unlocked": True,
                "blocking_reason_zh": None,
            },
        }
        sections = build_sections(bundle, generated_at="2026-11-30 19:30")
        self.assertEqual(validate_sections(sections), [])
        xml = render_xml(sections)
        vis = strip_tags(xml)
        self.assertEqual(check_forbidden(vis), [])
        self.assertEqual(check_internal_tokens(vis), [])
        self.assertEqual(check_markdown_leak(vis), [])
        self.assertIn("冰点底座", vis)
        self.assertIn("已上膛", vis)
        self.assertIn("站上20日线 ≥ 40.0%", vis)
        self.assertIn("9,200 亿", vis)
        self.assertIn("触发后目标权益仓位 40%", vis)
        self.assertIn("正向偏移已解锁", vis)

        cockpit["right_side_inflection_watch"]["fvo_governance"] = {
            "effective_delta_bps": 0,
            "allowed_band_bps": 500,
            "positive_fvo_unlocked": False,
            "blocking_reason_zh": "工作高水位回撤已达到 8% 警戒线，正向偏移暂不解锁",
        }
        blocked = strip_tags(render_xml(build_sections(bundle, generated_at="2026-11-30 19:30")))
        self.assertEqual(check_forbidden(blocked), [])
        self.assertEqual(check_internal_tokens(blocked), [])
        self.assertIn("正向偏移受阻", blocked)
        self.assertIn("±5.0%", blocked)

    def test_v3_cockpit_defensive_cash_and_stale_report_model_isolation(self):
        from feishu_render import check_forbidden, check_internal_tokens, check_markdown_leak, render_xml, strip_tags

        bundle = self._v3_bundle(actionable=False)
        bundle["portfolio"]["gate"]["satisfied"] = True
        bundle["portfolio"]["account_view"]["revalued_basis"] = {
            "total_assets_cents": 6792503,
            "cash_cents": 1780590,
            "wealth_cents": 33,
            "securities_mv_cents": 5011880,
        }
        cockpit = bundle["portfolio"]["v3_cockpit"]
        cockpit["market_regime"].update({
            "regime": "DEFENSIVE",
            "regime_label_zh": "空头防守档",
            "target_equity_bps": 1500,
            "target_equity_pct": 15,
            "defensive_cash_bps": 8500,
            "defensive_cash_pct": 85,
            "pct_above_ma60": 0.119,
            "amount_vs_ma20": 0.821,
        })
        cockpit["router"]["effective_regime"] = "DEFENSIVE"
        bundle["report_model"] = {
            "conclusion": "本期研究首选：继续持有，不交易。没有经复核的相对优势证据，账户尚未完成券商对账。"
        }

        sections = build_sections(bundle, generated_at="21:30")
        self.assertEqual(validate_sections(sections), [])
        self.assertEqual(sections["account_status"], "账户数据：已按最新交易增量确认（可执行规则已启用）")
        xml = render_xml(sections)
        vis = strip_tags(xml)
        self.assertEqual(check_forbidden(vis), [])
        self.assertEqual(check_internal_tokens(vis), [])
        self.assertEqual(check_markdown_leak(vis), [])
        self.assertNotIn("没有经复核的相对优势证据", vis)
        self.assertNotIn("账户尚未完成券商对账", vis)
        self.assertNotIn("仍缺什么证据", vis)
        self.assertNotIn("跨境基金净值折溢价红线", vis)
        self.assertNotIn("待减仓回款释放后按档位分配", vis)
        self.assertIn("17,805.90 元", vis)
        self.assertIn("执行边界与触发条件：", vis)
        self.assertIn("账户仓位水位与增量资金预算", vis)
        self.assertIn("当前处于空头防守档", vis)

    def test_v3_cockpit_phase3_stock_swing_and_preemptive_l2(self):
        from feishu_render import check_forbidden, check_internal_tokens, check_markdown_leak, render_xml, strip_tags

        bundle = self._v3_bundle(actionable=False)
        cockpit = bundle["portfolio"]["v3_cockpit"]
        cockpit["router"]["deconcentration_preemptive_active"] = True
        cockpit["router"]["l2_trigger_drawdown_bps"] = 1200
        cockpit["deconcentration"]["downside_protect_mode"] = "SUPPORT_FLOOR"
        cockpit["deconcentration"]["support_floor_cny"] = 0.78
        cockpit["deconcentration"]["downside_protect_cny"] = 0.78
        cockpit["router"]["sub_strategies"]["s_stock_swing"] = "ACTIVE"
        cockpit["router"]["sub_strategies_zh"]["stock_swing_label"] = "先锋主板强势股波段：强势股缩量回踩20日线买点已解锁运行"
        cockpit["stock_swing_candidates"] = [
            {
                "ts_code": "601001.SH",
                "name": "优质主板回踩",
                "industry": "电子化学品",
                "entry_ref_price_cny": 20.35,
                "max_chase_price_cny": 20.76,
                "hard_stop_price_cny": 19.33,
                "stop_loss_pct": -5.01,
                "reasons_zh": ["相对强度百分位达 92.5", "缩量回踩 20 日均线企稳收阳"],
            }
        ]
        sections = build_sections(bundle, generated_at="2026-11-15 16:30")
        self.assertEqual(validate_sections(sections), [])
        xml = render_xml(sections)
        vis = strip_tags(xml)
        self.assertEqual(check_forbidden(vis), [])
        self.assertEqual(check_internal_tokens(vis), [])
        self.assertEqual(check_markdown_leak(vis), [])
        self.assertIn("优质主板回踩", vis)
        self.assertIn("601001.SH", vis)
        self.assertIn("12% 前置熔断清零高波动权益", vis)
        self.assertIn("磨底箱体防守位 0.780 元", vis)

    def test_v3_bottom_grind_25_sections_and_hygiene(self):
        from feishu_render import check_forbidden, check_internal_tokens, check_markdown_leak, render_xml, strip_tags

        bundle = self._v3_bundle(actionable=False)
        cockpit = bundle["portfolio"]["v3_cockpit"]
        cockpit["router"]["deconcentration_preemptive_active"] = True
        cockpit["router"]["sub_strategies_zh"]["deconcentrate_label"] = "存量重仓 25%底仓与震荡磨底降本状态机：运行中"
        cockpit["deconcentration"].update({
            "plan_mode": "BOTTOM_GRIND_25",
            "initial_shares": 58900,
            "current_shares": 36900,
            "target_keep_bps": 2500,
            "target_keep_shares": 20600,
            "tactical_slot_bps": 1000,
            "tactical_shares": 0,
            "completed_swing_count": 0,
            "rebound_trigger_cny": 0.894,
            "support_floor_cny": 0.78,
            "downside_protect_cny": 0.78,
            "downside_protect_mode": "SUPPORT_FLOOR",
            "next_monthly_trigger_date": None,
            "tranches": [
                {"tranche_no": 1, "planned_shares": 11000, "status": "EXECUTED"},
                {"tranche_no": 2, "planned_shares": 11000, "status": "EXECUTED"},
                {"tranche_no": 3, "planned_shares": 8200, "status": "PENDING"},
                {"tranche_no": 4, "planned_shares": 8100, "status": "PENDING"},
            ],
            "grind_guards": {
                "ma60_slope10_pct": -4.25,
                "ma60_flat_ready": False,
                "reload_target_cny": 0.770,
                "discount_ready": False,
                "oversold_3d_ready": False,
                "right_side_turn_ready": False,
                "all_reload_guards_ready": False,
            },
            "status_summary_zh": "159558.SZ 已切换25%底仓磨底降本模式：目标保留 20600 份，已执行 2/4 批超额减仓；下一高抛条件为反弹 +8% 至 0.894 元，或连续2日跌破磨底防守位 0.780 元（已取消低位月度强卖）。",
        })
        sections = build_sections(bundle, generated_at="2026-11-18 20:00")
        self.assertEqual(validate_sections(sections), [])
        xml = render_xml(sections)
        vis = strip_tags(xml)
        self.assertEqual(check_forbidden(vis), [])
        self.assertEqual(check_internal_tokens(vis), [])
        self.assertEqual(check_markdown_leak(vis), [])
        self.assertIn("25%底仓与震荡磨底降本状态机", vis)
        self.assertIn("20600 份", vis)
        self.assertIn("8200份", vis)
        self.assertIn("已取消低位月度强卖", vis)
        self.assertIn("禁止左侧接飞刀", vis)
        self.assertIn("0.770 元", vis)

    def test_v330_gradual_drawdown_recovery_and_sector_pioneer_clean(self):
        from feishu_render import check_forbidden, check_internal_tokens, check_markdown_leak, render_xml, strip_tags

        bundle = self._v3_bundle(actionable=False)
        cockpit = bundle["portfolio"]["v3_cockpit"]
        cockpit["policy_release"] = {
            "version": "v3.3.0",
            "recovery_overlay_enabled": True,
            "defensive_bond_reservoir_etf": "159649.SZ",
        }
        cockpit["market_regime"].update({
            "regime": "RECOVERY",
            "regime_label_zh": "冰点复苏试探档（40%）",
            "target_equity_bps": 4000,
            "target_equity_pct": 40,
            "defensive_cash_bps": 6000,
            "defensive_cash_pct": 60,
        })
        cockpit["router"].update({
            "effective_regime": "RECOVERY",
            "policy_version": "v3.3.0",
            "drawdown_control_mode": "TWO_STAGE_GRADUAL",
            "deconcentration_preemptive_active": True,
            "l2_trigger_drawdown_bps": 1200,
        })
        cockpit["sector_pioneer_candidates"] = [
            {
                "ts_code": "159819.SZ",
                "name": "人工智能ETF易方达",
                "close_cny": 1.120,
                "ma60_cny": 1.050,
                "ret20_pct": 6.45,
                "ret60_pct": 14.20,
                "blend_score_pct": 10.33,
            }
        ]
        sections = build_sections(bundle, generated_at="2026-11-26 19:30")
        self.assertEqual(validate_sections(sections), [])
        xml = render_xml(sections)
        vis = strip_tags(xml)
        self.assertEqual(check_forbidden(vis), [])
        self.assertEqual(check_internal_tokens(vis), [])
        self.assertEqual(check_markdown_leak(vis), [])
        self.assertIn("v3.3.0", vis)
        self.assertIn("13.5%", vis)
        self.assertIn("12% 前置熔断清零高波动权益", vis)
        self.assertIn("冰点复苏试探档（40%）", vis)
        self.assertIn("两段渐进控撤", vis)
        self.assertIn("人工智能ETF易方达", vis)

        cockpit["router"]["deconcentration_preemptive_active"] = False
        cockpit["router"]["l2_trigger_drawdown_bps"] = 1350
        sections_normal = build_sections(bundle, generated_at="2026-11-26 19:30")
        self.assertEqual(validate_sections(sections_normal), [])
        vis_normal = strip_tags(render_xml(sections_normal))
        self.assertEqual(check_forbidden(vis_normal), [])
        self.assertEqual(check_internal_tokens(vis_normal), [])
        self.assertIn("13.5% 熔断生命线", vis_normal)

    def test_v331_cancelled_deconc_and_align_actions_clean(self):
        from feishu_render import check_forbidden, check_internal_tokens, check_markdown_leak, render_xml, strip_tags

        bundle = self._v3_bundle(actionable=True)
        cockpit = bundle["portfolio"]["v3_cockpit"]
        cockpit["policy_release"] = {
            "version": "v3.3.1",
            "deconcentration_plan_enabled": False,
            "regime_target_enforced_on_existing_holdings": True,
            "defensive_bond_reservoir_etf": "159649.SZ",
        }
        cockpit["router"].update({
            "policy_version": "v3.3.1",
            "deconcentration_preemptive_active": False,
            "l2_trigger_drawdown_bps": 1350,
            "drawdown_control_mode": "TWO_STAGE_GRADUAL",
        })
        cockpit["deconcentration"].update({
            "plan_present": False,
            "plan_status": "CANCELLED",
            "status_summary_zh": "集中度换马计划已终止，统一交由目标组合双向对齐引擎管理。",
        })
        cockpit["align_summary"] = {
            "enabled": True,
            "align_due": True,
            "carryover_cap_bps": 3500,
            "pre_sell_excess_cents": 7180000,
            "target_glide_sell_cents": 3680000,
            "p0_sold_cents": 0,
            "p3_sold_cents": 3680000,
            "unmanaged_legacy_before_cents": 7180000,
            "unmanaged_legacy_after_cents": 3500000,
            "post_action_risk_equity_bps": 3500,
            "target_equity_cap_bps": 1500,
            "chassis_target_count": 2,
            "target_slots": [],
        }
        bundle["portfolio"]["first_section"]["actions"] = [
            {
                "priority": "P0",
                "code": "P0-DRAWDOWN-CAP-SELL-159558.SZ",
                "kind": "REDUCE",
                "title": "触发渐进回撤降仓线（权益上限 50%）：减仓 半导体设备ETF（159558.SZ）",
                "reasons": ["按两段渐进风控将风险权益压降至 50% 以内。"],
                "legs": [
                    {
                        "side": "SELL",
                        "ts_code": "159558.SZ",
                        "quantity": 10000,
                        "price_milli": 1000,
                        "fees_cents": 500,
                        "reason": "P0_DRAWDOWN_GRADUAL_CAP",
                    }
                ],
                "fees_cents": 500,
            },
            {
                "priority": "P3",
                "code": "P3-REGIME-ALIGN-SELL-159241.SZ",
                "kind": "REDUCE",
                "title": "组合目标对齐清出非目标持仓：卖出 航空航天ETF（159241.SZ）",
                "reasons": ["当前档位下不在目标组合内，按单日换手平滑上限有序清出。"],
                "legs": [
                    {
                        "side": "SELL",
                        "ts_code": "159241.SZ",
                        "quantity": 1500,
                        "price_milli": 1000,
                        "fees_cents": 500,
                        "reason": "P3_REGIME_ALIGN_CLEAR_NON_TARGET",
                    }
                ],
                "fees_cents": 500,
            },
            {
                "priority": "P3",
                "code": "P3-SUPER-ETF-REBALANCE",
                "kind": "ROTATE",
                "title": "底盘超级基金与防御蓄水池配置：1 笔买入",
                "reasons": ["防御桶中尚未配置到国债基金的闲置资金转入 159649.SZ 蓄水池。"],
                "legs": [
                    {
                        "side": "BUY",
                        "ts_code": "159649.SZ",
                        "quantity": 30000,
                        "price_milli": 1000,
                        "fees_cents": 750,
                        "reason": "P3_DEFENSIVE_BOND_RESERVOIR",
                    }
                ],
                "fees_cents": 750,
            },
        ]
        sections = build_sections(bundle, generated_at="2026-11-27 19:30")
        self.assertEqual(validate_sections(sections), [])
        xml = render_xml(sections)
        vis = strip_tags(xml)
        self.assertEqual(check_forbidden(vis), [])
        self.assertEqual(check_internal_tokens(vis), [])
        self.assertEqual(check_markdown_leak(vis), [])
        self.assertIn("组合仓位与双向对齐进度", vis)
        self.assertNotIn("四批换马状态机", vis)
        self.assertNotIn("25%底仓与震荡磨底降本状态机", vis)
        self.assertNotIn("按四批换马持有观察", vis)
        self.assertNotIn("159649.SZ（免五", vis)
        self.assertNotIn("159649.SZ 免五", vis)

    def test_v340_three_pillar_cockpit_and_zero_fvo_clean(self):
        bundle = self._v3_bundle(actionable=False)
        cockpit = bundle["portfolio"]["v3_cockpit"]
        cockpit["market_regime"]["regime"] = "ICE_10"
        cockpit["market_regime"]["regime_label_zh"] = "冰点阻尼防守档"
        cockpit["market_regime"]["target_equity_bps"] = 3500
        cockpit["market_regime"]["target_equity_pct"] = 35
        cockpit["market_regime"]["defensive_cash_bps"] = 6500
        cockpit["market_regime"]["defensive_cash_pct"] = 65
        cockpit["router"]["effective_regime"] = "ICE_10"
        cockpit["fundamental_regime"] = {
            "available": True,
            "b1_state": "EXTREME_UNDERVAL",
            "b1_state_label_zh": "极度低估（756日风险溢价与市净率双确认）",
            "erp_pct_756": 0.85,
            "bp_pct_756": 0.75,
            "dv_lowvol_bps": 465,
            "term_spread_bps": 62,
            "edi_bps": 1420,
        }
        cockpit["fvo"] = {
            "raw_delta_bps": 0,
            "effective_delta_bps": 0,
            "zeroed_reason": None,
            "summary_zh": "0 主观偏移，纯系统运行",
        }
        sections = build_sections(bundle, generated_at="2026-11-30 19:30")
        self.assertEqual(validate_sections(sections), [])
        xml = render_xml(sections)
        vis = strip_tags(xml)
        self.assertEqual(check_forbidden(vis), [])
        self.assertEqual(check_internal_tokens(vis), [])
        self.assertEqual(check_markdown_leak(vis), [])
        self.assertIn("【技术面】", vis)
        self.assertIn("【基本面】", vis)
        self.assertIn("【未来预期】", vis)
        self.assertIn("0 主观偏移，纯系统运行", vis)
        self.assertIn("期限利差 +62 基点", vis)
        self.assertIn("盈利扩散度 +14.2%", vis)

        from feishu_notify import build_notification_markdown
        md, _ = build_notification_markdown(
            bundle,
            {"trade_date": "20261130", "document_url": "https://my.feishu.cn/docx/doc-v34"},
        )
        self.assertIn("【技术面】", md)
        self.assertIn("【基本面】", md)
        self.assertIn("【未来预期】", md)
        self.assertIn("0 主观偏移，纯系统运行", md)
        self.assertEqual(check_forbidden(md), [])
        self.assertEqual(check_internal_tokens(md), [])

    CASH_RESERVOIR_PHRASE = "东财天天宝自动货基停泊（0 佣金，周四可按需叠加 1 天期国债逆回购）"

    def _v341_reservoir_bundle(self, *, mode, regime):
        """Cancelled deconc plan + enabled align, with a v3.4.1 reservoir mode."""
        bundle = self._v3_bundle(actionable=False)
        cockpit = bundle["portfolio"]["v3_cockpit"]
        policy_release = {"version": "v3.4.1"}
        if mode is not None:
            policy_release["defensive_reservoir_mode"] = mode
        cockpit["policy_release"] = policy_release
        cockpit["router"]["policy_version"] = "v3.4.1"
        cockpit["deconcentration"].update({
            "plan_present": False,
            "plan_status": "CANCELLED",
            "status_summary_zh": "集中度换马计划已终止，统一交由目标组合双向对齐引擎管理。",
        })
        cockpit["align_summary"] = {
            "enabled": True,
            "unmanaged_legacy_before_cents": 7180000,
            "unmanaged_legacy_after_cents": 3500000,
            "post_action_risk_equity_bps": 3500,
            "target_equity_cap_bps": 1500,
            "chassis_target_count": 2,
        }
        if regime == "DEFENSIVE":
            cockpit["market_regime"].update({
                "regime": "DEFENSIVE",
                "regime_label_zh": "空头防守档",
                "target_equity_bps": 1500,
                "target_equity_pct": 15,
                "defensive_cash_bps": 8500,
                "defensive_cash_pct": 85,
            })
            cockpit["router"]["effective_regime"] = "DEFENSIVE"
        elif regime == "ICE_10":
            cockpit["market_regime"].update({
                "regime": "ICE_10",
                "regime_label_zh": "冰点阻尼防守档",
                "target_equity_bps": 3500,
                "target_equity_pct": 35,
                "defensive_cash_bps": 6500,
                "defensive_cash_pct": 65,
            })
            cockpit["router"]["effective_regime"] = "ICE_10"
        return bundle

    def test_v341_cash_equivalent_reservoir_uses_money_fund_phrase(self):
        from feishu_render import check_forbidden, check_internal_tokens, check_markdown_leak, render_xml, strip_tags

        phrase = self.CASH_RESERVOIR_PHRASE
        for regime in ("DEFENSIVE", "ICE_10"):
            with self.subTest(regime=regime):
                bundle = self._v341_reservoir_bundle(mode="CASH_EQUIVALENT", regime=regime)
                sections = build_sections(bundle, generated_at="2026-11-30 19:30")
                self.assertEqual(validate_sections(sections), [])
                items = sections["sections"]["三项主要证据"]["items"]
                align_note = items[1]["rule_note"]
                budget_note = items[2]["rule_note"]
                self.assertIn(phrase, align_note)
                self.assertNotIn("国债蓄水池", align_note)
                self.assertIn(phrase, budget_note)
                self.assertNotIn("国债蓄水池", budget_note)

                conditions = sections["sections"]["下一交易日关注"]["conditions"]
                self.assertIn(phrase, conditions[0])
                self.assertNotIn("国债蓄水池", conditions[0])

                vis = strip_tags(render_xml(sections))
                self.assertEqual(check_forbidden(vis), [])
                self.assertEqual(check_internal_tokens(vis), [])
                self.assertEqual(check_markdown_leak(vis), [])
                self.assertIn(phrase, vis)
                self.assertNotIn("国债蓄水池", vis)

        # Cash mode in the DEFENSIVE regime still forbids new equity buys.
        defensive = build_sections(
            self._v341_reservoir_bundle(mode="CASH_EQUIVALENT", regime="DEFENSIVE"),
            generated_at="2026-11-30 19:30",
        )
        defensive_note = defensive["sections"]["三项主要证据"]["items"][2]["rule_note"]
        self.assertIn("暂不新开权益仓位", defensive_note)

    def test_v341_treasury_or_missing_mode_keeps_legacy_reservoir_wording(self):
        from feishu_render import render_xml, strip_tags

        for mode in (None, "TREASURY_ETF"):
            for regime in ("DEFENSIVE", "ICE_10"):
                with self.subTest(mode=mode, regime=regime):
                    bundle = self._v341_reservoir_bundle(mode=mode, regime=regime)
                    sections = build_sections(bundle, generated_at="2026-11-30 19:30")
                    self.assertEqual(validate_sections(sections), [])
                    items = sections["sections"]["三项主要证据"]["items"]
                    self.assertIn("按目标权益上限分批配置底盘与国债蓄水池", items[1]["rule_note"])
                    if regime == "DEFENSIVE":
                        self.assertIn(
                            "现金留作防守安全垫（可参与盘后现金理财或国债逆回购），暂不新开权益仓位",
                            items[2]["rule_note"],
                        )
                    else:
                        self.assertIn("现金与国债蓄水池保持防御配置", items[2]["rule_note"])
                    self.assertNotIn(self.CASH_RESERVOIR_PHRASE, strip_tags(render_xml(sections)))


class TestS5ReportSections(unittest.TestCase):
    @staticmethod
    def _s5_report(*, mode="REBALANCE", empty_holdings=False):
        holdings = [] if empty_holdings else [
            {
                "ts_code": "159558.SZ",
                "quantity": 10000,
                "sellable_quantity": 8000,
                "t1_locked_quantity": 2000,
                "settlement_rule": "T+1",
                "close_cny": 0.85,
                "price_milli": 850,
                "market_value_cents": 850000,
                "current_weight": 0.2125,
                "target_weight": 0.0,
                "is_s5_risk": False,
                "is_defensive_treasury": False,
                "is_legacy": True,
            },
            {
                "ts_code": "510300.SH",
                "quantity": 5000,
                "sellable_quantity": 5000,
                "t1_locked_quantity": 0,
                "settlement_rule": "T+1",
                "close_cny": 4.10,
                "price_milli": 4100,
                "market_value_cents": 2050000,
                "current_weight": 0.5125,
                "target_weight": 0.35,
                "is_s5_risk": True,
                "is_defensive_treasury": False,
                "is_legacy": False,
            },
        ]
        is_fail = mode == "FAIL_CLOSED"
        is_reb = mode == "REBALANCE"
        return {
            "schema": "s5-dom-hrp-report/1.0",
            "provenance_tag": "RETROSPECTIVE_RESEARCH_DIAGNOSTIC_NOT_QUALIFIED_PIT_NOT_PROSPECTIVE_OOS",
            "report_id": "abc123",
            "as_of": "20261210",
            "expected_next_trade_date": "20261211",
            "generated_at": "2026-12-10T11:00:00Z",
            "account_id": "real-main",
            "account_id_source": "default",
            "status": "NOT_READY" if is_fail else "DEGRADED",
            "admission_status": "APPROVED_LIVE" if is_reb else "SHADOW_ONLY",
            "can_present_as_executable": is_reb,
            "broker_blocked": is_fail,
            "broker_blockers": [{"code": "UNREPORTED_TRADE_RISK", "detail": "unreported_trade_risk pending"}] if is_fail else [],
            "strategy": {
                "id": "S5_DOM_HRP_CAP35_CASH",
                "version": "1.0.0",
                "content_hash": "deadbeef",
                "implementation_sha256": "cafebabe",
                "admission_reason": "APPROVED_LIVE for real_main via SHADOW_ONLY check",
            },
            "config": {
                "lookback_trade_days": 252,
                "min_eligible_assets": 4,
                "max_single_asset_weight_bps": 3500,
                "rebalance_l1_deadband_bps": 500,
                "min_leg_notional_cny": 5000,
                "defensive_reservoir_mode": "CASH_EQUIVALENT",
                "defensive_key": "CASH_EQUIVALENT",
                "etf_premium_guard_bps": 250,
                "etf_nav_max_lag_trade_days": 3,
                "buy_chase_guard_bps": 200,
            },
            "cadence": {
                "month_end_check": {"last": is_reb, "lastSession": "20261210"},
                "is_month_end": is_reb,
                "has_legacy_holdings": not empty_holdings,
                "needs_initial_entry": empty_holdings,
                "rebalance_decision": mode,
            },
            "account": {
                "total_assets_cents": None if is_fail else 4000000,
                "securities_mv_cents": None if is_fail else 2900000,
                "cash_cents": 1000000,
                "wealth_cents": 100000,
                "settled_cash_cents": 1000000,
                "unsettled_cash_cents": 0,
                "buying_power_cents": 1100000,
                "account_verified": not is_fail,
                "state_basis": "ledger_replay",
                "unreported_trade_risk": is_fail,
                "reported_events_through": "20261209",
                "projected_cash_after_legs_cents": 1100000,
                "projected_defensive_weight_after_legs": 0.275,
            },
            "returns_panel": {
                "status": "NOT_READY" if is_fail else "OK",
                "eligible_assets": ["510300.SH", "510500.SH", "518880.SH"],
                "ineligible_assets": [],
                "aligned_dates_count": 252,
                "first_aligned_date": "20251201",
                "last_aligned_date": "20261210",
                "reasons": ["returns_panel: missing_data"] if is_fail else [],
            },
            "allocation": {
                "ordered_assets": ["510300.SH", "510500.SH", "518880.SH"],
                "raw_weights": {"510300.SH": 0.40, "510500.SH": 0.30, "518880.SH": 0.30},
                "target_weights": {"510300.SH": 0.35, "510500.SH": 0.30, "518880.SH": 0.30, "CASH_EQUIVALENT": 0.05},
                "current_weights": {"510300.SH": 0.5125, "CASH_EQUIVALENT": 0.275},
                "defensive_overflow_weight": 0.05,
                "l1_distance": None if is_fail else 0.425,
                "rebalance_triggered": is_reb,
            },
            "holdings": holdings,
            "legs": [
                {
                    "action": "EXIT_LEGACY",
                    "side": "SELL",
                    "ts_code": "159558.SZ",
                    "shares": 8000,
                    "lots": 80,
                    "ref_price_cny": 0.85,
                    "ref_price_milli": 850,
                    "gross_cents": 680000,
                    "fees": {"commission_cents": 170, "transfer_fee_cents": 0, "stamp_duty_cents": 0, "actual_fee_estimate_cents": 170},
                    "net_cash_delta_cents": 679830,
                    "funding_status": "SELL_PROCEEDS",
                    "buy_chase_guard_bps": None,
                    "max_buy_price_cny": None,
                    "nav_check": None,
                    "note": "EXIT_LEGACY via TREASURY_ETF or CASH_EQUIVALENT",
                },
                {
                    "action": "REBALANCE_ADD",
                    "side": "BUY",
                    "ts_code": "518880.SH",
                    "shares": 2000,
                    "lots": 20,
                    "ref_price_cny": 5.50,
                    "ref_price_milli": 5500,
                    "gross_cents": 1100000,
                    "fees": {"commission_cents": 55, "transfer_fee_cents": 0, "stamp_duty_cents": 0, "actual_fee_estimate_cents": 55},
                    "net_cash_delta_cents": -1100055,
                    "funding_status": "FUNDING_DEPENDENT_ON_SELLS",
                    "buy_chase_guard_bps": 200,
                    "max_buy_price_cny": 5.61,
                    "nav_check": None,
                    "note": "REBALANCE_ADD **markdown** `code`",
                },
            ] if is_reb else [],
            "blocked_buys": [
                {
                    "ts_code": "510500.SH",
                    "reason": "ETF_PREMIUM_ABOVE_250BPS",
                    "nav_check": {"premium_bps": 280, "lag_trade_days": 1},
                }
            ] if is_reb else [],
            "skipped_legs": [
                {
                    "ts_code": "159558.SZ",
                    "intended_action": "EXIT_LEGACY",
                    "reason": "SKIPPED_T1_LOCKED",
                    "intended_notional_cents": 170000,
                }
            ] if is_reb else [],
            "summary": {
                "total_sell_gross_cents": 680000 if is_reb else 0,
                "total_buy_gross_cents": 1100000 if is_reb else 0,
                "estimated_fees_total_cents": 225 if is_reb else 0,
                "projected_securities_mv_cents": 3320000,
                "legacy_holdings_count": 0 if empty_holdings else 1,
                "s5_risk_holdings_count": 0 if empty_holdings else 1,
            },
            "warnings": ["month_end_unverified: trade_cal check", "buy_blocked:510500.SH:ETF_PREMIUM_ABOVE_250BPS", "MCP hash report_id V1 V2"],
            "reasons": ["account_replay_failed:snapshot_get NO_ACTION"] if is_fail else [],
        }

    def test_s5_sections_hygiene_and_xml_render_across_modes(self):
        for mode, empty in (
            ("REBALANCE", False),
            ("HOLD_OFF_CADENCE", False),
            ("HOLD_DEADBAND", True),
            ("FAIL_CLOSED", True),
        ):
            with self.subTest(mode=mode, empty=empty):
                report = self._s5_report(mode=mode, empty_holdings=empty)
                sections = build_sections(report, generated_at="19:30")
                self.assertEqual(validate_sections(sections), [])
                self.assertGreaterEqual(len(sections["sections"]["持仓判断"]["holdings"]), 1)
                self.assertGreaterEqual(len(sections["sections"]["三项主要证据"]["items"]), 1)
                self.assertGreaterEqual(len(sections["sections"]["下一交易日关注"]["conditions"]), 1)
                self.assertGreaterEqual(len(sections["sections"]["账户与风险"]["metrics"]), 1)
                xml = render_xml(sections)
                vis = strip_tags(xml)
                self.assertEqual(check_forbidden(vis), [])
                self.assertEqual(check_internal_tokens(vis), [])
                self.assertEqual(check_markdown_leak(vis), [])
                if mode == "REBALANCE":
                    self.assertIn("159558.SZ（半导体设备ETF）", vis)
                    self.assertIn("518880.SH（黄金ETF）", vis)
                if empty:
                    self.assertIn("现金及天天宝货基蓄水池", vis)
