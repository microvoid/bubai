import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml


SKILL = Path(__file__).resolve().parents[1]


class VerifyAcceptanceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.bundle = Path(temp.name) / "order-checkout"
        shutil.copytree(SKILL / "assets" / "order-checkout", self.bundle)
        self.run = self.bundle / "runs" / "sample-run"
        self.manifest_file = self.run / "manifest.json"
        self.manifest = json.loads(self.manifest_file.read_text(encoding="utf-8"))
        self.ui_result = next(s for s in self.manifest["scenarios"] if s["id"] == "checkout-happy-path-ui")

    def verify(self):
        self.manifest_file.write_text(json.dumps(self.manifest), encoding="utf-8")
        return subprocess.run(
            [sys.executable, "-B", str(SKILL / "scripts" / "verify_trace.py"), str(self.bundle), str(self.run)],
            capture_output=True,
            text=True,
        )

    def assert_rejected(self):
        result = self.verify()
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("Traceback (most recent call last)", result.stderr)

    def test_example_run_passes(self):
        result = self.verify()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_failed_run_with_complete_artifacts_is_rejected(self):
        self.manifest["status"] = "failed"
        self.assert_rejected()

    def test_failed_or_skipped_scenario_in_passing_run_is_rejected(self):
        for status in ("failed", "skipped"):
            with self.subTest(status=status):
                self.ui_result["status"] = status
                self.assert_rejected()

    def test_api_result_cannot_pass_ui_scenario(self):
        self.ui_result["entrypoint"] = "api"
        self.assert_rejected()

    def test_successful_order_requests_cannot_replace_the_submit_click(self):
        trace_file = self.run / "trace.json"
        trace = json.loads(trace_file.read_text(encoding="utf-8"))
        submit = next(event for event in trace["driverActions"] if event["stepId"] == "submit-order")
        trace["driverActions"].remove(submit)
        trace_file.write_text(json.dumps(trace), encoding="utf-8")
        self.assert_rejected()

    def test_missing_observed_entrypoint_is_rejected(self):
        self.ui_result.pop("entrypoint", None)
        self.assert_rejected()

    def test_missing_planned_entrypoint_is_rejected(self):
        scenario_file = self.bundle / "scenarios" / "checkout-ui.yaml"
        scenarios = yaml.safe_load(scenario_file.read_text(encoding="utf-8"))
        scenarios[0].pop("entrypoint", None)
        scenario_file.write_text(yaml.safe_dump(scenarios, allow_unicode=True), encoding="utf-8")
        self.assert_rejected()


if __name__ == "__main__":
    unittest.main()
