#!/usr/bin/env python3
# /// script
# requires-python = ">=3.9"
# dependencies = ["PyYAML>=6.0"]
# ///
"""Record a scenario result from the runner's pass/fail hook, before any retry."""

import argparse
import json
import os
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path
from tempfile import mkdtemp

from _bundle import VALID_ENTRYPOINTS, require
from start_run import CONTRACT_FILE

JOURNAL = "attempts.jsonl"
SURFACES = VALID_ENTRYPOINTS | {"mock"}
STATUSES = {"passed", "failed", "skipped", "blocked"}


def evidence_file(run_dir, relative):
    require(isinstance(relative, str) and relative and not Path(relative).is_absolute(),
            "evidence must be a file path relative to the run directory")
    path = (run_dir / relative).resolve(strict=True)
    require(path.is_relative_to(run_dir) and path.is_file() and path.stat().st_size,
            f"missing or empty evidence in the run directory: {relative}")
    return path


def validate_event(run_dir, event):
    require(isinstance(event, dict), "invalid attempt record")
    require(isinstance(event.get("scenarioId"), str) and event["scenarioId"].strip(), "missing scenario ID")
    require(event.get("entrypoint") in SURFACES, "invalid actual entrypoint")
    require(event.get("status") in STATUSES, "invalid attempt status")
    if event["status"] != "passed":
        for key in ("stepId", "error"):
            require(isinstance(event.get(key), str) and event[key].strip(), f"missing {key} on non-passing attempt")
    evidence_file(run_dir, event.get("evidence"))


def record(args):
    run_dir = args.run_dir.resolve()
    if args.status != "passed":
        print(f"{args.scenario} [{args.entrypoint}] {args.status} at {args.step}: {args.error}",
              file=sys.stderr, flush=True)
    require((run_dir / CONTRACT_FILE).is_file(), "initialize this run with start_run.py before recording attempts")
    event = {"scenarioId": args.scenario, "entrypoint": args.entrypoint, "status": args.status,
             "recordedAt": datetime.now(timezone.utc).isoformat(), "evidence": args.evidence}
    if args.status != "passed":
        require(args.step and args.error, "supply --step and the original --error before retrying")
        source = evidence_file(run_dir, args.evidence) if args.evidence else None
        # Preserve the original before the runner reuses a screenshot or log path.
        folder = Path(mkdtemp(prefix="failure-", dir=run_dir))
        snapshot = folder / (source.name if source else "error.txt")
        if source:
            shutil.copyfile(source, snapshot)
        else:
            snapshot.write_text(args.error + "\n", encoding="utf-8")
        event.update(stepId=args.step, error=args.error, evidence=str(snapshot.relative_to(run_dir)))
    validate_event(run_dir, event)
    line = (json.dumps(event, ensure_ascii=False) + "\n").encode("utf-8")
    # One append per event, including when different scenarios finish concurrently.
    with (run_dir / JOURNAL).open("ab", buffering=0) as journal:
        if journal.write(line) != len(line):
            raise OSError("incomplete write to attempt journal")
        os.fsync(journal.fileno())
    if args.status != "passed":
        print(f"Evidence: {run_dir / event['evidence']}", file=sys.stderr, flush=True)
        return 1
    return 0


def read_attempts(run_dir):
    journal = run_dir / JOURNAL
    require(journal.is_file(), f"run unverified: missing {journal.name}; rerun with attempt recording enabled")
    attempts = {}
    with journal.open(encoding="utf-8") as stream:
        for index, line in enumerate(stream, 1):
            try:
                event = json.loads(line)
                validate_event(run_dir, event)
            except (ValueError, TypeError, OSError) as error:
                raise ValueError(f"{JOURNAL} line {index}: {error}") from error
            attempts.setdefault(event["scenarioId"], []).append(event)
    return attempts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run_dir", type=Path)
    parser.add_argument("scenario")
    parser.add_argument("entrypoint", choices=sorted(SURFACES))
    parser.add_argument("status", choices=sorted(STATUSES))
    parser.add_argument("--step", help="step that failed, or setup/teardown")
    parser.add_argument("--error", help="original redacted error or skip/block reason")
    parser.add_argument("--evidence", help="existing redacted artifact relative to run_dir")
    try:
        return record(parser.parse_args())
    except (OSError, ValueError, TypeError) as error:
        parser.exit(2, f"Could not record attempt: {error}\n")


if __name__ == "__main__":
    sys.exit(main())
