import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SKILL = Path(__file__).resolve().parents[1]
SCENARIO = "checkout-happy-path-ui"
SCREENSHOT = "screenshots/04-order-confirmed.png"


class AttemptHistoryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.bundle = Path(temp.name) / "order-checkout"
        shutil.copytree(SKILL / "assets" / "order-checkout", self.bundle)
        self.run = self.bundle / "runs" / "sample-run"
        self.journal = self.run / "attempts.jsonl"

    def script(self, name, *args):
        return subprocess.run(
            [sys.executable, "-B", str(SKILL / "scripts" / name), *args],
            capture_output=True,
            text=True,
        )

    def record(self, entrypoint, status, *args):
        return self.script("record_attempt.py", self.run, SCENARIO, entrypoint, status, *args)

    def verify(self):
        return self.script("verify_trace.py", self.bundle, self.run)

    def assert_unverified(self):
        result = self.verify()
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("Traceback (most recent call last)", result.stderr)

    def test_first_error_is_reported_before_retry_and_survives_a_successful_rerun(self):
        history = self.journal.read_text(encoding="utf-8").splitlines()
        error = "Could not find the Submit order button"
        failure_log = "submit-order.log"
        (self.run / failure_log).write_text(error, encoding="utf-8")
        failed = self.record("ui", "failed", "--step", "submit-order", "--error", error, "--evidence", failure_log)
        self.assertNotEqual(failed.returncode, 0)
        for detail in ("submit-order", error, failure_log):
            self.assertIn(detail, failed.stderr)
        history_after_failure = self.journal.read_text(encoding="utf-8").splitlines()
        self.assertEqual(history_after_failure[:-1], history)
        first_failure = json.loads(history_after_failure[-1])
        self.assertEqual(first_failure["error"], error)
        (self.run / failure_log).write_text("rerun started", encoding="utf-8")
        self.assertEqual((self.run / first_failure["evidence"]).read_text(encoding="utf-8"), error)
        self.assert_unverified()

        diagnostic = self.record("api", "passed", "--evidence", "trace.json")
        self.assertEqual(diagnostic.returncode, 0, diagnostic.stderr)
        self.assert_unverified()

        retry = self.record("ui", "passed", "--evidence", SCREENSHOT)
        self.assertEqual(retry.returncode, 0, retry.stderr)
        self.assert_unverified()

        trace_path = self.run / "trace.json"
        trace = json.loads(trace_path.read_text(encoding="utf-8"))
        for event in trace["driverActions"]:
            if event["scenarioId"] == SCENARIO:
                event["attempt"] = 4
        trace_path.write_text(json.dumps(trace), encoding="utf-8")
        self.assert_unverified()
        for entry in trace["entries"]:
            if entry["scenarioId"] == SCENARIO:
                entry["attempt"] = 4
        trace_path.write_text(json.dumps(trace), encoding="utf-8")
        final = self.verify()
        self.assertEqual(final.returncode, 0, final.stderr)
        report = final.stdout + final.stderr
        self.assertIn("passed on retry", report.lower())
        self.assertIn(error, report)
        self.assertEqual(self.journal.read_text(encoding="utf-8").splitlines()[:-2], history_after_failure)

    def test_missing_journal_prevents_acceptance(self):
        self.journal.unlink()
        self.assert_unverified()

    def test_corrupt_journal_prevents_acceptance(self):
        with self.journal.open("a", encoding="utf-8") as journal:
            journal.write('{"entrypoint":"ui"')
        self.assert_unverified()


if __name__ == "__main__":
    unittest.main()
