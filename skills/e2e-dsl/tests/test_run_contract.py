import concurrent.futures
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path

import yaml

SKILL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SKILL / "scripts"))
from start_run import CONTRACT_FILE


class RunContractTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.bundle = Path(temp.name) / "checkout"
        shutil.copytree(SKILL / "assets/order-checkout", self.bundle)
        self.run = self.bundle / "runs/sample-run"

    def cli(self, script, run, bundle=None):
        return subprocess.run(
            [sys.executable, "-B", str(SKILL / "scripts" / script), str(bundle or self.bundle), str(run)],
            text=True, capture_output=True,
        )

    def test_run_cannot_be_redefined_by_removing_click_and_driver_event(self):
        scenario_file = self.bundle / "scenarios/checkout-ui.yaml"
        cases = yaml.safe_load(scenario_file.read_text(encoding="utf-8"))
        steps = cases[0]["steps"]
        steps[:] = [step for step in steps if step["id"] != "submit-order"]
        scenario_file.write_text(yaml.safe_dump(cases, allow_unicode=True), encoding="utf-8")
        trace_file = self.run / "trace.json"
        trace = json.loads(trace_file.read_text(encoding="utf-8"))
        trace["driverActions"] = [e for e in trace["driverActions"] if e["stepId"] != "submit-order"]
        trace_file.write_text(json.dumps(trace), encoding="utf-8")

        original = (self.run / CONTRACT_FILE).read_bytes()
        for script in ("verify_trace.py", "start_run.py"):
            with self.subTest(script=script):
                result = self.cli(script, self.run)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("differ from the pinned contract", result.stderr)
                self.assertEqual(original, (self.run / CONTRACT_FILE).read_bytes())

    def test_absent_pin_cannot_be_backfilled_after_recording(self):
        (self.run / CONTRACT_FILE).unlink()
        for script in ("verify_trace.py", "start_run.py"):
            result = self.cli(script, self.run)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse((self.run / CONTRACT_FILE).exists())

    def test_pin_is_stable_across_formatting_and_covers_fixtures(self):
        run = self.bundle / "runs/fresh"
        path = self.bundle / "fixtures/base.yaml"
        fixtures = yaml.safe_load(path.read_text(encoding="utf-8"))
        fields = fixtures["records"]["inStockProduct"]["values"]
        fields["availableOn"] = date(2026, 11, 29)
        path.write_text(yaml.safe_dump(fixtures, sort_keys=False), encoding="utf-8")
        initial = self.cli("start_run.py", run)
        self.assertEqual(initial.returncode, 0, initial.stderr)
        path.write_text(yaml.safe_dump(fixtures, sort_keys=True), encoding="utf-8")
        self.assertEqual(self.cli("start_run.py", run).returncode, 0)
        fields["availableOn"] = "2026-11-29"
        path.write_text(yaml.safe_dump(fixtures), encoding="utf-8")
        changed = self.cli("start_run.py", run)
        self.assertNotEqual(changed.returncode, 0)
        self.assertIn("differ from the pinned contract", changed.stderr)

    def test_concurrent_initializers_preserve_one_contract(self):
        run = self.bundle.parent / "shared-run"
        other = self.bundle.parent / "other"
        shutil.copytree(self.bundle, other)
        with (other / "fixtures/base.yaml").open("a", encoding="utf-8") as fixture:
            fixture.write("\nversion: 2\n")
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            jobs = [pool.submit(self.cli, "start_run.py", run, bundle) for bundle in (self.bundle, other)]
        results = [job.result() for job in jobs]
        self.assertEqual(sorted(result.returncode for result in results), [0, 1])
        winner, = (bundle for bundle, r in zip((self.bundle, other), results) if r.returncode == 0)
        self.assertEqual(self.cli("start_run.py", run, winner).returncode, 0)
