import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from _driver_actions import check_driver_actions


class DriverActionTests(unittest.TestCase):
    def test_click_requires_the_original_control_and_attempt(self):
        target = {"role": "button", "name": "Approve", "scope": {"role": "dialog"}}
        step = {"id": "approve", "click": target}
        suite = {"suites": {"browser": [{"id": "login", "steps": [step]}]}}
        event = {"scenarioId": "login", "stepId": "approve", "action": "click", "target": target}
        attempts = {"login": 3}
        with self.assertRaisesRegex(ValueError, "missing driver action"):
            check_driver_actions(suite, {"driverActions": [event]}, attempts)
        current = {**event, "attempt": 3}
        for change in (
            {"action": "request"}, {"stepId": "open"}, {"scenarioId": "other"},
            {"target": {"role": "button", "name": "Approve"}},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                check_driver_actions(suite, {"driverActions": [event, {**current, **change}]}, attempts)
        check_driver_actions(suite, {"driverActions": [event, current]}, attempts)

    def test_cli_requires_actual_executable_and_literal_arguments(self):
        step = {"id": "send", "runCli": {"argv": ["bubai", "send", "$vars.message.body.id"]}}
        suite = {"suites": {"cli": [{"id": "notify", "steps": [step]}]}}
        event = {"scenarioId": "notify", "stepId": "send", "action": "runCli", "exitCode": 0}
        for argv in (["python", "send", "123"], ["bubai", "mock", "123"], ["bubai", "send"]):
            with self.subTest(argv=argv), self.assertRaisesRegex(ValueError, "captured argv"):
                check_driver_actions(suite, {"driverActions": [{**event, "argv": argv}]}, {"notify": 1})
        trace = {"driverActions": [{**event, "argv": ["bubai", "send", "123"]}]}
        check_driver_actions(suite, trace, {"notify": 1})
        trace["driverActions"][0]["exitCode"] = 1
        with self.assertRaisesRegex(ValueError, "exit code"):
            check_driver_actions(suite, trace, {"notify": 1})

    def test_records_must_match_route_and_step_order(self):
        case = {"id": "read", "steps": [
            {"id": "open", "navigate": {"route": "/account"}},
            {"id": "inspect", "expectText": {"target": {"role": "heading"}, "text": "Profile"}},
        ]}
        suite = {"suites": {"browser": [case]}}
        open_page = {"scenarioId": "read", "stepId": "open", "action": "navigate", "route": "/account"}
        inspect = {"scenarioId": "read", "stepId": "inspect", "action": "expectText", "target": {"role": "heading"}}
        for events in ([{**open_page, "route": "/help"}, inspect], [inspect, open_page]):
            with self.assertRaises(ValueError):
                check_driver_actions(suite, {"driverActions": events}, {"read": 1})
        check_driver_actions(suite, {"driverActions": [open_page, inspect]}, {"read": 1})

    def test_api_only_scenario_needs_no_driver_actions(self):
        suite = {"suites": {"api": [{"id": "fetch", "steps": [{"id": "load", "request": {"path": "/"}}]}]}}
        check_driver_actions(suite, {}, {"fetch": 1})
