#!/usr/bin/env python3
"""Focused Feishu publishing & notification tests for S5 Dom HRP reports."""

from __future__ import annotations

import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from feishu_notify import build_notification_markdown  # noqa: E402
from feishu_render import (  # noqa: E402
    check_forbidden,
    check_internal_tokens,
    check_markdown_leak,
    render_xml,
    strip_tags,
    validate_sections,
)
from publish_and_notify import run_publish_and_notify  # noqa: E402
from sections_from_bundle import build_sections, s5_clean_text, s5_glide_tranche_line  # noqa: E402

_URL_RE = re.compile(r"https?://\S+")


def _base_config() -> dict:
    return {
        "enabled": True,
        "identity": "bot",
        "format": "docx",
        "name_prefix": "A股多资产策略日报",
        "folder_token": "fld-test-s5",
        "fallback_to_bot_root_on_permission_error": True,
        "notify_enabled": True,
        "notify_user_id": "ou_test_s5_001",
        "notify_fallback_chat_id": "oc_test_s5_001",
    }


def _s5_rebalance_report() -> dict:
    return {
        "schema": "s5-dom-hrp-report/1.0",
        "provenance_tag": "RETROSPECTIVE_RESEARCH_DIAGNOSTIC_NOT_QUALIFIED_PIT_NOT_PROSPECTIVE_OOS",
        "report_id": "a" * 64,
        "as_of": "20261210",
        "expected_next_trade_date": "20261211",
        "generated_at": "2026-12-10T11:30:00.000Z",
        "account_id": "real-main",
        "account_id_source": "default",
        "status": "OK",
        "admission_status": "APPROVED_LIVE",
        "can_present_as_executable": True,
        "broker_blocked": False,
        "broker_blockers": [],
        "strategy": {
            "id": "S5_DOM_HRP_CAP35_CASH",
            "version": "1.0.0",
            "content_hash": "b" * 64,
            "implementation_sha256": "c" * 64,
            "admission_reason": "admitted_by_GRANT",
        },
        "config": {
            "lookback_trade_days": 252,
            "min_eligible_assets": 4,
            "max_single_asset_weight_bps": 3500,
            "rebalance_l1_deadband_bps": 500,
            "min_leg_notional_cny": 1000,
            "defensive_reservoir_mode": "CASH_EQUIVALENT",
            "defensive_key": "CASH_EQUIVALENT",
            "etf_premium_guard_bps": 400,
            "etf_premium_hysteresis_unlock_bps": 150,
            "etf_nav_max_lag_trade_days": 3,
            "buy_chase_guard_bps": 200,
        },
        "cadence": {
            "month_end_check": {"last": True, "lastSession": "20261210"},
            "is_month_end": True,
            "has_legacy_holdings": True,
            "needs_initial_entry": False,
            "rebalance_decision": "REBALANCE",
        },
        "account": {
            "total_assets_cents": 6_905_200,
            "securities_mv_cents": 2_905_200,
            "cash_cents": 3_900_000,
            "wealth_cents": 100_000,
            "settled_cash_cents": 3_900_000,
            "unsettled_cash_cents": 0,
            "buying_power_cents": 4_000_000,
            "account_verified": True,
            "state_basis": "ledger_replay",
            "unreported_trade_risk": False,
            "reported_events_through": "20261210",
            "projected_cash_after_legs_cents": 2_267_000,
            "projected_defensive_weight_after_legs": 0.3283,
        },
        "returns_panel": {
            "status": "OK",
            "eligible_assets": ["510300.SH", "510500.SH", "518880.SH", "510880.SH"],
            "ineligible_assets": [],
            "aligned_dates_count": 252,
            "first_aligned_date": "20251201",
            "last_aligned_date": "20261210",
            "reasons": [],
        },
        "allocation": {
            "ordered_assets": ["518880.SH", "510300.SH", "510500.SH", "510880.SH"],
            "raw_weights": {"518880.SH": 0.40, "510300.SH": 0.25, "510500.SH": 0.20, "510880.SH": 0.15},
            "target_weights": {
                "518880.SH": 0.35,
                "510300.SH": 0.25,
                "510500.SH": 0.20,
                "510880.SH": 0.15,
                "CASH_EQUIVALENT": 0.05,
            },
            "current_weights": {"516080.SH": 0.4207, "CASH_EQUIVALENT": 0.5793},
            "defensive_overflow_weight": 0.05,
            "l1_distance": 1.69,
            "rebalance_triggered": True,
        },
        "holdings": [
            {
                "ts_code": "516080.SH",
                "quantity": 50000,
                "sellable_quantity": 50000,
                "t1_locked_quantity": 0,
                "settlement_rule": "T+1",
                "close_cny": 0.581,
                "price_milli": 581,
                "market_value_cents": 2_905_000,
                "current_weight": 0.4207,
                "target_weight": 0.0,
                "is_s5_risk": False,
                "is_defensive_treasury": False,
                "is_legacy": True,
            }
        ],
        "legs": [
            {
                "action": "EXIT_LEGACY",
                "side": "SELL",
                "ts_code": "516080.SH",
                "shares": 50000,
                "lots": 500,
                "ref_price_cny": 0.581,
                "ref_price_milli": 581,
                "gross_cents": 2_905_000,
                "fees": {"commission_cents": 726, "transfer_fee_cents": 0, "stamp_duty_cents": 0, "actual_fee_estimate_cents": 726},
                "net_cash_delta_cents": 2_904_274,
                "funding_status": "SELL_PROCEEDS",
                "buy_chase_guard_bps": None,
                "max_buy_price_cny": None,
                "nav_check": None,
                "note": "EXIT_LEGACY 516080.SH",
            },
            {
                "action": "REBALANCE_ADD",
                "side": "BUY",
                "ts_code": "518880.SH",
                "shares": 4000,
                "lots": 40,
                "ref_price_cny": 5.50,
                "ref_price_milli": 5500,
                "gross_cents": 2_200_000,
                "fees": {"commission_cents": 550, "transfer_fee_cents": 0, "stamp_duty_cents": 0, "actual_fee_estimate_cents": 550},
                "net_cash_delta_cents": -2_200_550,
                "funding_status": "CASH_READY",
                "buy_chase_guard_bps": 200,
                "max_buy_price_cny": 5.61,
                "nav_check": None,
                "note": "REBALANCE_ADD 518880.SH",
            },
            {
                "action": "REBALANCE_ADD",
                "side": "BUY",
                "ts_code": "510300.SH",
                "shares": 5000,
                "lots": 50,
                "ref_price_cny": 4.00,
                "ref_price_milli": 4000,
                "gross_cents": 2_000_000,
                "fees": {"commission_cents": 500, "transfer_fee_cents": 0, "stamp_duty_cents": 0, "actual_fee_estimate_cents": 500},
                "net_cash_delta_cents": -2_000_500,
                "funding_status": "FUNDING_DEPENDENT_ON_SELLS",
                "buy_chase_guard_bps": 200,
                "max_buy_price_cny": 4.08,
                "nav_check": None,
                "note": "REBALANCE_ADD 510300.SH",
            },
        ],
        "blocked_buys": [],
        "skipped_legs": [],
        "summary": {
            "total_sell_gross_cents": 2_905_000,
            "total_buy_gross_cents": 4_200_000,
            "estimated_fees_total_cents": 1776,
            "projected_securities_mv_cents": 4_200_000,
            "legacy_holdings_count": 1,
            "s5_risk_holdings_count": 0,
        },
        "warnings": [],
        "reasons": [],
    }


def _s5_hold_off_cadence_report(*, all_cash: bool) -> dict:
    holdings = [] if all_cash else [
        {
            "ts_code": "518880.SH",
            "quantity": 4000,
            "sellable_quantity": 4000,
            "t1_locked_quantity": 0,
            "settlement_rule": "T+1",
            "close_cny": 5.50,
            "price_milli": 5500,
            "market_value_cents": 2_200_000,
            "current_weight": 0.3186,
            "target_weight": 0.35,
            "is_s5_risk": True,
            "is_defensive_treasury": False,
            "is_legacy": False,
        }
    ]
    sec_mv = 0 if all_cash else 2_200_000
    cash = 6_905_200 if all_cash else 4_705_200
    return {
        "schema": "s5-dom-hrp-report/1.0",
        "provenance_tag": "RETROSPECTIVE_RESEARCH_DIAGNOSTIC_NOT_QUALIFIED_PIT_NOT_PROSPECTIVE_OOS",
        "report_id": "d" * 64,
        "as_of": "20261209",
        "expected_next_trade_date": "20261210",
        "generated_at": "2026-12-09T11:30:00.000Z",
        "account_id": "real-main",
        "account_id_source": "default",
        "status": "OK",
        "admission_status": "SHADOW_ONLY",
        "can_present_as_executable": False,
        "broker_blocked": False,
        "broker_blockers": [],
        "strategy": {
            "id": "S5_DOM_HRP_CAP35_CASH",
            "version": "1.0.0",
            "content_hash": "b" * 64,
            "implementation_sha256": "c" * 64,
            "admission_reason": "no_admission_grant_for_scope",
        },
        "config": {
            "lookback_trade_days": 252,
            "min_eligible_assets": 4,
            "max_single_asset_weight_bps": 3500,
            "rebalance_l1_deadband_bps": 500,
            "min_leg_notional_cny": 1000,
            "defensive_reservoir_mode": "CASH_EQUIVALENT",
            "defensive_key": "CASH_EQUIVALENT",
            "etf_premium_guard_bps": 400,
            "etf_premium_hysteresis_unlock_bps": 150,
            "etf_nav_max_lag_trade_days": 3,
            "buy_chase_guard_bps": 200,
        },
        "cadence": {
            "month_end_check": {"last": False, "lastSession": "20261231"},
            "is_month_end": False,
            "has_legacy_holdings": False,
            "needs_initial_entry": all_cash,
            "rebalance_decision": "HOLD_OFF_CADENCE",
        },
        "account": {
            "total_assets_cents": 6_905_200,
            "securities_mv_cents": sec_mv,
            "cash_cents": cash,
            "wealth_cents": 0,
            "settled_cash_cents": cash,
            "unsettled_cash_cents": 0,
            "buying_power_cents": cash,
            "account_verified": True,
            "state_basis": "ledger_replay",
            "unreported_trade_risk": False,
            "reported_events_through": "20261209",
            "projected_cash_after_legs_cents": cash,
            "projected_defensive_weight_after_legs": round(cash / 6_905_200, 4),
        },
        "returns_panel": {
            "status": "OK",
            "eligible_assets": ["510300.SH", "510500.SH", "518880.SH", "510880.SH"],
            "ineligible_assets": [],
            "aligned_dates_count": 252,
            "first_aligned_date": "20251128",
            "last_aligned_date": "20261209",
            "reasons": [],
        },
        "allocation": {
            "ordered_assets": ["518880.SH", "510300.SH", "510500.SH", "510880.SH"],
            "raw_weights": {"518880.SH": 0.40, "510300.SH": 0.25, "510500.SH": 0.20, "510880.SH": 0.15},
            "target_weights": {"518880.SH": 0.35, "510300.SH": 0.25, "510500.SH": 0.20, "510880.SH": 0.15, "CASH_EQUIVALENT": 0.05},
            "current_weights": {"CASH_EQUIVALENT": 1.0} if all_cash else {"518880.SH": 0.3186, "CASH_EQUIVALENT": 0.6814},
            "defensive_overflow_weight": 0.05,
            "l1_distance": 1.9 if all_cash else 1.26,
            "rebalance_triggered": False,
        },
        "holdings": holdings,
        "legs": [],
        "blocked_buys": [],
        "skipped_legs": [],
        "summary": {
            "total_sell_gross_cents": 0,
            "total_buy_gross_cents": 0,
            "estimated_fees_total_cents": 0,
            "projected_securities_mv_cents": sec_mv,
            "legacy_holdings_count": 0,
            "s5_risk_holdings_count": 0 if all_cash else 1,
        },
        "warnings": [],
        "reasons": [],
    }


def _extract_holdings_table(xml_text: str) -> str:
    match = re.search(r"<h1>4、持仓判断</h1>(<table>.*?</table>)", xml_text, re.S)
    assert match is not None, "holdings table not found after section 4 heading"
    return match.group(1)


class TestS5Feishu(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def _assert_clean_s5_render_and_notify(self, report: dict, *, label: str) -> tuple[dict, str, str]:
        sections = build_sections(report, generated_at="18:45")
        self.assertEqual(validate_sections(sections), [], f"{label}: validate_sections failed")

        xml_text = render_xml(sections)
        vis = strip_tags(xml_text)
        self.assertEqual(check_forbidden(vis), [], f"{label}: forbidden terms in XML")
        self.assertEqual(check_internal_tokens(vis), [], f"{label}: internal token leak in XML")
        self.assertEqual(check_markdown_leak(vis), [], f"{label}: markdown leak in XML")

        holdings_tbl = _extract_holdings_table(xml_text)
        self.assertEqual(len(re.findall(r"<col\b", holdings_tbl)), 3, f"{label}: holdings table must have 3 cols")
        self.assertEqual(len(re.findall(r"<th\b", holdings_tbl)), 3, f"{label}: holdings table must have 3 headers")
        tbody = re.search(r"<tbody>(.*?)</tbody>", holdings_tbl, re.S)
        self.assertIsNotNone(tbody)
        rows = re.findall(r"<tr>(.*?)</tr>", tbody.group(1), re.S)
        self.assertGreaterEqual(len(rows), 1)
        for row in rows:
            self.assertEqual(len(re.findall(r"<td>", row)), 3, f"{label}: each holdings row must have 3 cells")

        pub_entry = {
            "trade_date": report["as_of"],
            "document_id": f"doc-s5-{report['as_of']}",
            "document_url": f"https://my.feishu.cn/docx/doc-s5-{report['as_of']}",
        }
        md, digest = build_notification_markdown(report, pub_entry)
        self.assertEqual(len(digest), 64)
        md_vis = _URL_RE.sub("", md)
        self.assertEqual(check_forbidden(md_vis), [], f"{label}: forbidden terms in IM markdown")
        self.assertEqual(check_internal_tokens(md_vis), [], f"{label}: internal token leak in IM markdown")
        self.assertIn(pub_entry["document_url"], md)
        return sections, xml_text, md

    def test_rebalance_approved_live_legacy_exit_and_buys(self):
        report = _s5_rebalance_report()
        sections, xml_text, md = self._assert_clean_s5_render_and_notify(report, label="REBALANCE")
        vis = strip_tags(xml_text)

        self.assertIn("516080.SH（创新药ETF）", vis)
        self.assertIn("518880.SH（黄金ETF）", vis)
        self.assertIn("510300.SH（沪深300ETF）", vis)
        self.assertIn("已批准实盘执行", md)
        self.assertIn("516080.SH（创新药ETF）", md)
        self.assertIn("518880.SH（黄金ETF）", md)
        self.assertIn("510300.SH（沪深300ETF）", md)
        self.assertEqual(len(sections["sections"]["持仓判断"]["holdings"]), 1)

        bundle_path = self.root / "s5-rebalance-20261210.json"
        bundle_path.write_text(json.dumps(report, ensure_ascii=False), encoding="utf-8")
        receipt = run_publish_and_notify(
            root=self.root,
            bundle_path=bundle_path,
            config=_base_config(),
            generated_at="18:45",
            dry_run=True,
        )
        self.assertEqual(receipt["status"], "dry_run")
        self.assertEqual(receipt["trade_date"], "20261210")
        self.assertEqual(receipt["notify"]["status"], "dry_run")
        sections_path = self.root / "data/feishu/20261210/sections.json"
        xml_path = self.root / "data/feishu/20261210/report.xml"
        self.assertTrue(sections_path.is_file())
        self.assertTrue(xml_path.is_file())
        written_sections = json.loads(sections_path.read_text(encoding="utf-8"))
        self.assertEqual(written_sections["title"], sections["title"])

    def test_hold_off_cadence_shadow_only_all_cash_and_held_s5(self):
        for all_cash in (True, False):
            label = "HOLD_OFF_CADENCE_ALL_CASH" if all_cash else "HOLD_OFF_CADENCE_HELD_S5"
            with self.subTest(all_cash=all_cash):
                report = _s5_hold_off_cadence_report(all_cash=all_cash)
                _, xml_text, md = self._assert_clean_s5_render_and_notify(report, label=label)
                vis = strip_tags(xml_text)

                self.assertIn("影子观察模式", md)
                self.assertIn("本日无调仓委托", md)
                if all_cash:
                    self.assertIn("现金及天天宝货基蓄水池", vis)
                else:
                    self.assertIn("518880.SH（黄金ETF）", vis)

                sub_root = self.root / ("cash" if all_cash else "held")
                sub_root.mkdir(parents=True, exist_ok=True)
                bundle_path = sub_root / "s5-hold-20261209.json"
                bundle_path.write_text(json.dumps(report, ensure_ascii=False), encoding="utf-8")
                receipt = run_publish_and_notify(
                    root=sub_root,
                    bundle_path=bundle_path,
                    config=_base_config(),
                    generated_at="18:45",
                    dry_run=True,
                )
                self.assertEqual(receipt["status"], "dry_run")
                self.assertEqual(receipt["trade_date"], "20261209")
                self.assertEqual(receipt["notify"]["status"], "dry_run")
                self.assertTrue((sub_root / "data/feishu/20261209/sections.json").is_file())
                self.assertTrue((sub_root / "data/feishu/20261209/report.xml").is_file())

    def test_p0_enums_exit_legacy_only_redemption_hysteresis_and_substitutes_clean(self):
        report = _s5_rebalance_report()
        report["cadence"]["rebalance_decision"] = "EXIT_LEGACY_ONLY"
        report["strategy"]["release_production_admission"] = "NOT_APPROVED"
        report["strategy"]["live_override"] = True
        report["strategy"]["prospective_oos_days"] = 12
        report["holdings"] = [
            {
                "ts_code": "516080.SH",
                "quantity": 50050,
                "sellable_quantity": 50050,
                "t1_locked_quantity": 0,
                "settlement_rule": "T+1",
                "close_cny": 0.581,
                "price_milli": 581,
                "market_value_cents": 2_907_905,
                "current_weight": 0.42,
                "target_weight": 0.0,
                "is_s5_risk": False,
                "is_s5_substitute": False,
                "is_defensive_treasury": False,
                "is_legacy": True,
                "is_unmanaged": False,
                "is_transition_proxy": False,
                "is_deferred_legacy": False,
                "suspended_frozen": False,
            },
            {
                "ts_code": "159330.SZ",
                "quantity": 1000,
                "sellable_quantity": 1000,
                "t1_locked_quantity": 0,
                "settlement_rule": "T+1",
                "close_cny": 1.15,
                "price_milli": 1150,
                "market_value_cents": 115_000,
                "current_weight": 0.02,
                "target_weight": 0.25,
                "is_s5_risk": False,
                "is_s5_substitute": True,
                "is_defensive_treasury": False,
                "is_legacy": False,
                "is_unmanaged": False,
                "is_transition_proxy": False,
                "is_deferred_legacy": False,
                "suspended_frozen": False,
            },
            {
                "ts_code": "159549.SZ",
                "quantity": 2000,
                "sellable_quantity": 2000,
                "t1_locked_quantity": 0,
                "settlement_rule": "T+1",
                "close_cny": 1.05,
                "price_milli": 1050,
                "market_value_cents": 210_000,
                "current_weight": 0.03,
                "target_weight": 0.03,
                "is_s5_risk": False,
                "is_s5_substitute": False,
                "is_defensive_treasury": False,
                "is_legacy": False,
                "is_unmanaged": False,
                "is_transition_proxy": True,
                "is_deferred_legacy": False,
                "suspended_frozen": False,
            },
            {
                "ts_code": "159558.SZ",
                "quantity": 3000,
                "sellable_quantity": 3000,
                "t1_locked_quantity": 0,
                "settlement_rule": "T+1",
                "close_cny": 1.20,
                "price_milli": 1200,
                "market_value_cents": 360_000,
                "current_weight": 0.05,
                "target_weight": 0.05,
                "is_s5_risk": False,
                "is_s5_substitute": False,
                "is_defensive_treasury": False,
                "is_legacy": True,
                "is_unmanaged": False,
                "is_transition_proxy": False,
                "is_deferred_legacy": True,
                "suspended_frozen": False,
            },
            {
                "ts_code": "159241.SZ",
                "quantity": 1000,
                "sellable_quantity": 1000,
                "t1_locked_quantity": 0,
                "settlement_rule": "T+1",
                "close_cny": 1.10,
                "price_milli": 1100,
                "market_value_cents": 110_000,
                "current_weight": None,
                "target_weight": 0.0,
                "is_s5_risk": False,
                "is_s5_substitute": False,
                "is_defensive_treasury": False,
                "is_legacy": False,
                "is_unmanaged": True,
                "is_transition_proxy": False,
                "is_deferred_legacy": False,
                "suspended_frozen": True,
            },
        ]
        report["legs"] = [
            {
                "action": "EXIT_LEGACY",
                "side": "SELL",
                "ts_code": "516080.SH",
                "shares": 50050,
                "lots": 501,
                "ref_price_cny": 0.581,
                "ref_price_milli": 581,
                "gross_cents": 2_907_905,
                "fees": {"commission_cents": 727, "transfer_fee_cents": 0, "stamp_duty_cents": 0, "actual_fee_estimate_cents": 727},
                "net_cash_delta_cents": 2_907_178,
                "funding_status": "SELL_PROCEEDS",
                "execution_window": "09:15-09:25_OPEN_OR_CONTINUOUS",
                "buy_chase_guard_bps": None,
                "max_buy_price_cny": None,
                "nav_check": None,
                "note": "清退非策略存量持仓",
            },
            {
                "action": "REBALANCE_ADD",
                "side": "BUY",
                "ts_code": "159330.SZ",
                "shares": 2000,
                "lots": 20,
                "ref_price_cny": 1.15,
                "ref_price_milli": 1150,
                "gross_cents": 230_000,
                "fees": {"commission_cents": 12, "transfer_fee_cents": 0, "stamp_duty_cents": 0, "actual_fee_estimate_cents": 12},
                "net_cash_delta_cents": -230_012,
                "funding_status": "FUNDING_DEPENDENT_ON_REDEMPTION",
                "execution_window": "AFTER_WEALTH_REDEMPTION_LIMIT",
                "buy_chase_guard_bps": 200,
                "max_buy_price_cny": 1.173,
                "nav_check": None,
                "note": "同指数免五替代增持",
            },
        ]
        report["blocked_buys"] = [
            {
                "ts_code": "518880.SH",
                "reason": "ETF_PREMIUM_HYSTERESIS_LOCKED",
                "nav_check": {"premium_bps": 120, "lag_trade_days": 0},
            }
        ]
        report["skipped_legs"] = [
            {
                "ts_code": "510500.SH",
                "intended_action": "REBALANCE_ADD",
                "reason": "SKIPPED_TRANCHE_LEG_CAP",
                "intended_notional_cents": 1_500_000,
            }
        ]
        report["warnings"] = [
            "buy_blocked:518880.SH:ETF_PREMIUM_HYSTERESIS_LOCKED",
            "suspended_asset_frozen:159241.SZ:valued_at_20261209",
        ]

        sections, xml_text, md = self._assert_clean_s5_render_and_notify(report, label="P0_ENUMS")
        vis = strip_tags(xml_text)
        self.assertIn("存量清退", vis)
        self.assertIn("159330.SZ（东财沪深300ETF）", vis)
        self.assertIn("需先赎回天天宝货基后买入", vis)
        self.assertIn("非策略托管持仓", vis)
        self.assertIn("过渡期因子代理持有", vis)
        self.assertIn("分批清退顺延存量", vis)
        self.assertIn("停牌按前收盘冻结", vis)
        self.assertIn("需先赎回天天宝货基后买入", md)
        self.assertIn("盘间仅清退非策略存量持仓", md)
        self.assertIn("+4.0%", vis)
        self.assertIn("+1.5%", vis)
        self.assertEqual(len(sections["sections"]["持仓判断"]["holdings"]), 5)

    def test_glide_tranche_executed_pending_advance_status_is_humanized(self):
        report = _s5_rebalance_report()
        report["legs"] = []
        report["blocked_buys"] = []
        report["skipped_legs"] = [
            {
                "ts_code": "510300.SH",
                "intended_action": "REBALANCE_ADD",
                "reason": "SKIPPED_BELOW_MIN_LEG_NOTIONAL",
                "intended_notional_cents": 40_000,
            }
        ]
        report["transition_glide"] = {
            "transition_id": "S5TR-real-main-20261208-abcdef012345",
            "account_id": "real-main",
            "status": "ACTIVE",
            "tranche_index": 1,
            "total_tranches": 3,
            "is_tranche_due": True,
            "scheduled_date": "20261208",
            "dates": ["20261208", "20261215", "20261222"],
            "proxy_map": {"159549.SZ": "512890.SH"},
            "legacy_schedule": {"1": ["159558.SZ"], "2": [], "3": []},
            "legacy_exits_this_tranche": ["159558.SZ"],
            "deferred_legacy_codes": [],
            "last_action": "START",
            "recorded_at": "2026-12-08T10:00:00.000Z",
            "note": "start",
            "tranche_target_weights": {"510300.SH": 0.08},
            "anchor_date": "20261208",
            "base_weights": {"510300.SH": 0.0},
            "tranche_status": "TRANCHE_EXECUTED_PENDING_ADVANCE",
        }
        report["warnings"] = [
            "glide_tranche_executed_pending_advance: 第 1/3 批已执行完毕（无待执行订单），请人工运行 portfolio-s5-glide advance 推进下一批",
            "glide_anchor_unavailable:20261208:missing_anchor_price:159558.SZ: 已回退为当日持仓权重作为分批基准",
            "tranche_status=TRANCHE_EXECUTED_PENDING_ADVANCE; prior=TRANCHE_DUE",
        ]

        _, xml_text, md = self._assert_clean_s5_render_and_notify(report, label="GLIDE_PENDING_ADVANCE")
        vis = strip_tags(xml_text)
        for text, label in ((vis, "xml"), (_URL_RE.sub("", md), "md")):
            self.assertNotIn("TRANCHE_", text, f"{label}: raw tranche status token leaked")
            self.assertNotIn("glide_", text, f"{label}: raw glide warning token leaked")
            self.assertNotIn("portfolio-s5-glide", text, f"{label}: raw CLI command leaked")
            self.assertNotRegex(text, r"\b[a-z]+(?:_[a-z0-9]+)+\b", f"{label}: snake_case leaked")
        self.assertIn("本批过渡委托已执行完毕，等待推进至下一批次", vis)
        self.assertNotIn("受最小交易金额、当日锁仓或溢价风控拦截约束", vis)
        self.assertIn("本批过渡委托已执行完毕，等待推进至下一批次", md)
        self.assertNotIn("溢价拦截、锁仓或最小交易金额限制", md)
        self.assertIn("本批已执行完毕，待人工确认推进下一批", vis)
        self.assertIn("过渡期分批：第 1/3 批", vis)
        self.assertIn("2026-12-08", vis)
        self.assertIn("确认推进下一批", vis)
        self.assertIn("过渡期分批", md)
        self.assertIn("本批已执行完毕，待人工确认推进下一批", md)

        report["transition_glide"]["tranche_status"] = "TRANCHE_DUE"
        report["warnings"] = []
        _, xml_due, md_due = self._assert_clean_s5_render_and_notify(report, label="GLIDE_DUE")
        self.assertIn("本批分批调仓已到期待执行", strip_tags(xml_due))
        self.assertIn("本批分批调仓已到期待执行", md_due)

    def test_notify_renders_up_to_12_legs_and_truncates_beyond_12_explicitly(self):
        codes = [
            "516080.SH", "510300.SH", "510500.SH", "159915.SZ",
            "510880.SH", "512890.SH", "518880.SH", "159980.SZ",
            "159985.SZ", "511010.SH", "159330.SZ", "159337.SZ",
            "159205.SZ", "159549.SZ",
        ]

        def _make_leg(code: str, idx: int) -> dict:
            return {
                "action": "EXIT_LEGACY" if idx == 0 else "REBALANCE_ADD",
                "side": "SELL" if idx == 0 else "BUY",
                "ts_code": code,
                "shares": 1000 * (idx + 1),
                "lots": 10 * (idx + 1),
                "ref_price_cny": 1.25,
                "ref_price_milli": 1250,
                "gross_cents": 125_000 * (idx + 1),
                "fees": {"commission_cents": 50, "transfer_fee_cents": 0, "stamp_duty_cents": 0, "actual_fee_estimate_cents": 50},
                "net_cash_delta_cents": -125_050,
                "funding_status": "SELL_PROCEEDS" if idx == 0 else "CASH_READY",
                "execution_window": "09:15-09:25_OPEN_OR_CONTINUOUS" if idx == 0 else "09:30+_LIMIT_AT_OR_BELOW_MAX_BUY",
                "buy_chase_guard_bps": None if idx == 0 else 200,
                "max_buy_price_cny": None if idx == 0 else 1.275,
                "nav_check": None,
                "note": f"leg {idx}",
            }

        # 9 legs (> 6, <= 12): all 9 must render, no truncation banner
        report_9 = _s5_rebalance_report()
        report_9["legs"] = [_make_leg(code, i) for i, code in enumerate(codes[:9])]
        _, _, md_9 = self._assert_clean_s5_render_and_notify(report_9, label="LEGS_9")
        for code in codes[:9]:
            self.assertIn(code, md_9)
        self.assertNotIn("……等共", md_9)

        # 14 legs (> 12): first 12 render + explicit summary line
        report_14 = _s5_rebalance_report()
        report_14["legs"] = [_make_leg(code, i) for i, code in enumerate(codes)]
        _, _, md_14 = self._assert_clean_s5_render_and_notify(report_14, label="LEGS_14")
        for code in codes[:12]:
            self.assertIn(code, md_14)
        self.assertNotIn("159205.SZ", md_14)
        self.assertNotIn("159549.SZ", md_14)
        self.assertIn("……等共 14 笔委托（完整计划详见飞书文档）", md_14)

    def test_final_tranche_proxy_exit_shows_sell_order_not_proxy_hold(self):
        report = _s5_rebalance_report()
        report["holdings"] = [
            {
                "ts_code": "159549.SZ",
                "quantity": 2000,
                "sellable_quantity": 2000,
                "t1_locked_quantity": 0,
                "settlement_rule": "T+1",
                "close_cny": 1.05,
                "price_milli": 1050,
                "market_value_cents": 210_000,
                "current_weight": 0.03,
                "target_weight": 0.0,
                "is_s5_risk": False,
                "is_s5_substitute": False,
                "is_defensive_treasury": False,
                "is_legacy": False,
                "is_unmanaged": False,
                "is_transition_proxy": True,
                "is_deferred_legacy": False,
                "suspended_frozen": False,
            }
        ]
        report["legs"] = [
            {
                "action": "EXIT_LEGACY",
                "side": "SELL",
                "ts_code": "159549.SZ",
                "shares": 2000,
                "lots": 20,
                "ref_price_cny": 1.05,
                "ref_price_milli": 1050,
                "gross_cents": 210_000,
                "fees": {"commission_cents": 50, "transfer_fee_cents": 0, "stamp_duty_cents": 0, "actual_fee_estimate_cents": 50},
                "net_cash_delta_cents": 209_950,
                "funding_status": "SELL_PROCEEDS",
                "execution_window": "09:15-09:25_OPEN_OR_CONTINUOUS",
                "buy_chase_guard_bps": None,
                "max_buy_price_cny": None,
                "nav_check": None,
                "note": "末批清退过渡代理",
            }
        ]
        sections, xml_text, _ = self._assert_clean_s5_render_and_notify(report, label="FINAL_TRANCHE_PROXY_EXIT")
        holding_row = sections["sections"]["持仓判断"]["holdings"][0]
        self.assertEqual(holding_row["judgment"], "按计划清退卖出")
        self.assertNotIn("过渡期因子代理持有", strip_tags(xml_text))

    def test_non_final_tranche_proxy_rebalance_trim_renders_cleanly(self):
        report = _s5_rebalance_report()
        report["holdings"] = [
            {
                "ts_code": "159207.SZ",
                "quantity": 2050,
                "sellable_quantity": 2050,
                "t1_locked_quantity": 0,
                "settlement_rule": "T+1",
                "close_cny": 1.268,
                "price_milli": 1268,
                "market_value_cents": 259_940,
                "current_weight": 0.026,
                "target_weight": 0.0,
                "is_s5_risk": False,
                "is_s5_substitute": False,
                "canonical_signal_code": "510880.SH",
                "is_defensive_treasury": False,
                "is_legacy": False,
                "is_unmanaged": False,
                "is_transition_proxy": True,
                "is_deferred_legacy": False,
                "suspended_frozen": False,
            }
        ]
        report["legs"] = [
            {
                "action": "REBALANCE_TRIM",
                "side": "SELL",
                "ts_code": "159207.SZ",
                "canonical_signal_code": "510880.SH",
                "shares": 2050,
                "lots": 21,
                "ref_price_cny": 1.268,
                "ref_price_milli": 1268,
                "gross_cents": 259_940,
                "fees": {"commission_cents": 65, "transfer_fee_cents": 0, "stamp_duty_cents": 0, "actual_fee_estimate_cents": 65},
                "net_cash_delta_cents": 259_875,
                "funding_status": "SELL_PROCEEDS",
                "execution_window": "09:15-09:25_OPEN_OR_CONTINUOUS",
                "buy_chase_guard_bps": None,
                "max_buy_price_cny": None,
                "nav_check": None,
                "note": "非末批净减仓优先减持过渡期代理（全额清退含零股），再动规范主品",
            }
        ]
        sections, xml_text, _ = self._assert_clean_s5_render_and_notify(report, label="NON_FINAL_PROXY_TRIM")
        holding_row = sections["sections"]["持仓判断"]["holdings"][0]
        self.assertEqual(holding_row["judgment"], "按计划减仓")
        self.assertIn("广发智选高股息ETF", holding_row["symbol"])
        self.assertNotIn("过渡期因子代理持有", strip_tags(xml_text))

    def test_state_basis_engine_keys_action_mode_and_min_leg_fallback(self):
        for basis_key, expected_zh in (
            ("ledger_reconstruction", "账本流水重建"),
            ("same_day_snapshot", "当日确认快照"),
            ("ledger_replay", "账本流水重放"),
            ("snapshot_only", "快照估值"),
        ):
            with self.subTest(state_basis=basis_key):
                report = _s5_rebalance_report()
                report["account"]["state_basis"] = basis_key
                report["config"].pop("min_leg_notional_cny", None)
                sections, xml_text, _ = self._assert_clean_s5_render_and_notify(report, label=f"BASIS_{basis_key}")
                self.assertIn(expected_zh, sections["sections"]["账户与风险"]["narrative"])
                self.assertIn("单笔最小交易额 1,000 元", sections["sections"]["是否存在更好的选择"]["common_note"])
                self.assertNotIn("5,000 元", strip_tags(xml_text))

        # Explicit action_mode == TRANCHE_EXECUTED_PENDING_ADVANCE with empty legs
        report_am = _s5_rebalance_report()
        report_am["legs"] = []
        report_am["action_mode"] = "TRANCHE_EXECUTED_PENDING_ADVANCE"
        sections_am, _, md_am = self._assert_clean_s5_render_and_notify(report_am, label="ACTION_MODE_PENDING_ADVANCE")
        self.assertEqual(
            sections_am["sections"]["今日判断"]["conclusion"],
            "本批过渡委托已执行完毕，等待推进至下一批次。",
        )
        self.assertIn("本批过渡委托已执行完毕，等待推进至下一批次", md_am)

    def test_p2_2_glide_overdue_alert_survives_warnings_truncation_and_new_tokens_humanized(self):
        # Verify explicit Chinese mappings in _S5_TEXT_REPLACEMENTS
        self.assertEqual(s5_clean_text("GLIDE_TRANCHE_OVERDUE"), "过渡期分批推进已逾期")
        self.assertEqual(s5_clean_text("glide_anchor_target_unavailable"), "过渡期分批目标权重基准不可用")
        self.assertEqual(s5_clean_text("pending_settlement_settles_by_next_open"), "待交割资金将于下一开盘前到账")

        report = _s5_rebalance_report()
        report["legs"] = []
        report["transition_glide"] = {
            "transition_id": "S5TR-real-main-20261208-overdue",
            "account_id": "real-main",
            "status": "ACTIVE",
            "tranche_index": 1,
            "total_tranches": 3,
            "is_tranche_due": True,
            "is_tranche_overdue": True,
            "next_tranche_date": "20261215",
            "scheduled_date": "20261208",
            "dates": ["20261208", "20261215", "20261222"],
            "anchor_date": "20261208",
            "tranche_status": "TRANCHE_EXECUTED_PENDING_ADVANCE",
        }
        # Put 4 warnings ahead of GLIDE_TRANCHE_OVERDUE so warnings[:4] drops index 4.
        report["warnings"] = [
            "glide_anchor_target_unavailable:20261208: 已回退为当日目标权重",
            "pending_settlement_settles_by_next_open:516080.SH",
            "t1_locked_legacy:516080.SH",
            "month_end_unverified:20261210",
            "GLIDE_TRANCHE_OVERDUE: next_tranche_date=20261215",
        ]

        sections, xml_text, md = self._assert_clean_s5_render_and_notify(report, label="GLIDE_OVERDUE")
        vis = strip_tags(xml_text)

        # Overdue alert with next_tranche_date must be present in both Docx and IM via s5_glide_tranche_line
        # even though the 5th warning was truncated by warnings[:4].
        glide_line = s5_glide_tranche_line(report["transition_glide"])
        self.assertIn("逾期提醒", glide_line)
        self.assertIn("2026-12-15", glide_line)
        self.assertIn("2026-12-15", vis)
        self.assertIn("逾期提醒", vis)
        self.assertIn("2026-12-15", md)
        self.assertIn("逾期提醒", md)

        # Translated warning tokens in notes
        notes_text = "\n".join(sections["sections"]["数据说明与参考来源"]["notes"])
        self.assertIn("过渡期分批目标权重基准不可用", notes_text)
        self.assertIn("待交割资金将于下一开盘前到账", notes_text)

        # Also verify GLIDE_TRANCHE_OVERDUE inside warnings[:4] renders cleanly in Chinese
        report["warnings"] = ["GLIDE_TRANCHE_OVERDUE: 请确认推进"]
        sections_w, xml_w, _ = self._assert_clean_s5_render_and_notify(report, label="GLIDE_OVERDUE_IN_WARNINGS")
        self.assertIn("过渡期分批推进已逾期", strip_tags(xml_w))
        self.assertNotIn("GLIDE_TRANCHE_OVERDUE", strip_tags(xml_w))
        self.assertIn("过渡期分批推进已逾期", "\n".join(sections_w["sections"]["数据说明与参考来源"]["notes"]))

    def test_implicit_no_new_trades_and_premium_gap_tracking_render_clean(self):
        report = _s5_hold_off_cadence_report(all_cash=False)
        report["as_of"] = "20261218"
        report["expected_next_trade_date"] = "20261221"
        report["account"]["unreported_trade_risk"] = True
        report["account"]["effective_unreported_trade_risk"] = False
        report["account"]["reported_events_through"] = "20261215"
        report["account"]["declaration"] = {
            "policy": "implicit_no_new_trades_unless_reported",
            "risk_basis": "expired",
            "blocks_execution": False,
            "implicit_no_new_trades_assumed": True,
            "reported_events_through": "20261215",
            "note": "默认自 20261215 之后无新增交易（不阻断执行，无需每日重复确认；仅发生新成交/资金变动时补录）",
        }
        report["premium_gap_tracking"] = {
            "observational_only": True,
            "summary": {
                "tracked_count": 1,
                "watch_count": 0,
                "prolonged_gap_count": 1,
                "max_consecutive_blocked_trade_days": 25,
                "max_missed_month_end_rebalances": 2,
                "total_final_weight_gap": 0.115,
            },
            "items": [
                {
                    "ts_code": "159985.SZ",
                    "name": "豆粕ETF",
                    "final_target_weight": 0.115,
                    "tranche_target_weight": 0.115,
                    "current_weight": 0.0,
                    "weight_gap": 0.115,
                    "tranche_weight_gap": 0.115,
                    "final_weight_gap": 0.115,
                    "final_gap_notional_cny": 7940.98,
                    "block_reason": "ETF_PREMIUM_ABOVE_LIMIT",
                    "current_premium_bps": 458,
                    "hysteresis_locked": False,
                    "consecutive_blocked_trade_days": 25,
                    "first_blocked_date": "20261113",
                    "missed_month_end_rebalances": 2,
                    "missed_nav_return_pct": 10.0,
                    "missed_price_return_pct": 10.53,
                    "alert_level": "PROLONGED_GAP",
                    "lookback_truncated": False,
                }
            ],
        }

        sections, xml_text, _ = self._assert_clean_s5_render_and_notify(
            report, label="IMPLICIT_NO_NEW_TRADES_AND_PREMIUM_GAP"
        )
        vis = strip_tags(xml_text)

        # Implicit no-new-trades wording rendered calmly without unreported-risk alarm
        self.assertIn("默认无新增交易（最近确认至 2026年12月15日）", vis)
        self.assertIn("默认无新增交易（最近确认至 2026年12月15日）", sections["sections"]["账户与风险"]["narrative"])
        self.assertNotIn("未上报风险", vis)

        # Observational premium gap tracking rendered cleanly in Chinese (zero raw enums)
        self.assertIn("持续溢价缺口观察（持续缺口预警，仅观测不改权重）", vis)
        self.assertIn("159985.SZ（豆粕ETF）", vis)
        self.assertIn("连续拦截 25 个交易日", vis)
        self.assertIn("错过月末调仓 2 次", vis)
        self.assertIn("净值涨跌 +10.00%", vis)
        self.assertIn("场内价涨跌 +10.53%", vis)
        self.assertNotIn("PROLONGED_GAP", vis)
        self.assertNotIn("implicit_no_new_trades", vis)


if __name__ == "__main__":
    unittest.main()
