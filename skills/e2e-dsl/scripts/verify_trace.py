#!/usr/bin/env python3
# /// script
# requires-python = ">=3.9"
# dependencies = ["PyYAML>=6.0"]
# ///
"""Verify E2E outcomes, recorded attempts, driver actions and trace artifacts against the original scenario."""

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _bundle import VALID_ENTRYPOINTS, VALID_PROTOCOLS, iter_scenarios, load_suite, require  # noqa: E402
from _driver_actions import check_driver_actions  # noqa: E402
from check_e2e import validate_suite  # noqa: E402
from record_attempt import read_attempts  # noqa: E402
from start_run import check_contract  # noqa: E402

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
JPEG_MAGIC = b"\xff\xd8\xff"


def check_image_file(path: Path):
    require(path.is_file(), f"missing screenshot file: {path}")
    data = path.read_bytes()
    require(len(data) >= 16, f"screenshot file too small/empty: {path}")
    if path.suffix.lower() == ".png":
        require(data.startswith(PNG_MAGIC), f"invalid PNG header in {path.name}")
    elif path.suffix.lower() in {".jpg", ".jpeg"}:
        require(data.startswith(JPEG_MAGIC), f"invalid JPEG header in {path.name}")


def check_redacted(headers: dict, redact_headers: set[str], ctx: str):
    if not isinstance(headers, dict):
        return
    for key, val in headers.items():
        if key.lower() in redact_headers and val not in (None, "", "<REDACTED>"):
            raise ValueError(f"{ctx}: sensitive header {key!r} is not redacted (expected '<REDACTED>')")


def build_cassette(suite: dict, trace: dict, entries: list) -> dict:
    scenarios_map = {}
    for entry in entries:
        sc_id = entry["scenarioId"]
        scenarios_map.setdefault(sc_id, {"interactions": []})
        req = entry["request"]
        resp = entry["response"]
        proto = entry["protocol"]

        if proto == "http":
            match = {
                "method": req.get("method"),
                "url": req.get("url"),
                "query": req.get("query", {}),
                "body": req.get("body"),
            }
            reply = {
                "status": resp.get("status"),
                "headers": resp.get("headers", {}),
                "body": resp.get("body"),
            }
        else:
            match = req
            reply = resp

        interaction = {
            "seq": entry["seq"],
            "stepId": entry["stepId"],
            "from": entry["from"],
            "to": entry["to"],
            "protocol": proto,
            "operation": entry["operation"],
            "match": match,
            "reply": reply,
        }
        if entry.get("stateDiff") is not None:
            interaction["stateDiff"] = entry["stateDiff"]
        scenarios_map[sc_id]["interactions"].append(interaction)

    return {
        "schemaVersion": 1,
        "format": suite["recording"]["mock"].get("format", "e2e-cassette-v1"),
        "suiteId": suite["id"],
        "sourceRunId": trace["runId"],
        "scenarios": scenarios_map,
    }


def check_run_outcomes(suite: dict, manifest: dict, attempts: dict) -> dict:
    require(manifest.get("status") == "passed",
            f"run unverified: manifest.status={manifest.get('status')!r}; expected 'passed'")

    results = manifest.get("scenarios")
    require(isinstance(results, list) and results, "run unverified: manifest.scenarios must list the scenario results")
    manifest_scenarios = {}
    for result in results:
        require(isinstance(result, dict), "run unverified: invalid scenario result in manifest")
        sc_id = result.get("id")
        require(isinstance(sc_id, str) and sc_id, "run unverified: scenario result missing id")
        require(sc_id not in manifest_scenarios, f"run unverified: duplicate manifest scenario {sc_id!r}")
        manifest_scenarios[sc_id] = result

    declared = set()
    for _, scenario in iter_scenarios(suite):
        sc_id = scenario["id"]
        declared.add(sc_id)
        require(sc_id in manifest_scenarios, f"{sc_id}: unverified; scenario missing from manifest.json")
        result = manifest_scenarios[sc_id]
        require(result.get("status") == "passed",
                f"{sc_id}: unverified; scenario.status={result.get('status')!r}, expected 'passed'")
        expected = scenario.get("entrypoint")
        actual = result.get("entrypoint")
        require(actual in VALID_ENTRYPOINTS, f"{sc_id}: unverified; record the actual entrypoint in the manifest")
        require(actual == expected,
                f"{sc_id}: unverified; recorded entrypoint {actual!r}, rerun through the declared {expected!r} entrypoint")
        history = attempts.get(sc_id)
        require(history, f"{sc_id}: unverified; missing runner attempt")
        last = history[-1]
        require(last["entrypoint"] == expected and last["status"] == "passed",
                f"{sc_id}: unverified; latest attempt was {last['entrypoint']} {last['status']}; "
                f"rerun the original {expected} scenario")

    extra = manifest_scenarios.keys() - declared
    require(not extra, f"run unverified: undeclared manifest scenarios {sorted(extra)}")
    require(not attempts.keys() - declared, "run unverified: attempt journal contains an undeclared scenario")
    return manifest_scenarios


def verify_run(bundle_dir: Path, run_dir: Path, emit_mock: bool = False):
    run_dir = run_dir.resolve(strict=True)

    manifest_path = run_dir / "manifest.json"
    trace_path = run_dir / "trace.json"
    cassette_path = run_dir / "mock-cassette.json"

    attempts = read_attempts(run_dir)
    retries = []
    for sc_id, history in attempts.items():
        first = next((event for event in history if event["status"] == "failed"), None)
        if first is None:
            first = next((event for event in history if event["status"] != "passed"), None)
        if first:
            print(f"{sc_id}: first {first['status']} on {first['entrypoint']} at {first['stepId']}: "
                  f"{first['error']} (evidence: {run_dir / first['evidence']})", file=sys.stderr, flush=True)
            retries.append(sc_id)
    _, suite, fixtures = load_suite(bundle_dir)
    check_contract(suite, fixtures, run_dir)
    validate_suite(suite, fixtures)
    require(manifest_path.is_file(), f"missing {manifest_path}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    require(manifest.get("suiteId") == suite["id"], "manifest.suiteId does not match e2e.suite.yaml")
    manifest_scenarios = check_run_outcomes(suite, manifest, attempts)

    require(trace_path.is_file(), f"missing {trace_path}")
    trace = json.loads(trace_path.read_text(encoding="utf-8"))
    require(trace.get("suiteId") == suite["id"], "trace.suiteId does not match e2e.suite.yaml")
    require(manifest.get("runId") == trace.get("runId"), "manifest.runId differs from trace.runId")
    attempt_numbers = {sc_id: len(history) for sc_id, history in attempts.items()}
    check_driver_actions(suite, trace, attempt_numbers)

    participant_ids = {p["id"] for p in suite["participants"]}
    redact_headers = {h.lower() for h in suite["recording"]["trace"].get("redactHeaders", [])}

    # 1. Validate trace entries structure, ordering, redaction, and replay completeness
    entries = trace.get("entries")
    require(isinstance(entries, list), "trace.entries must be a list")
    last_seq = 0
    trace_index = {}
    final_entries = []
    for entry in entries:
        seq = entry.get("seq")
        require(isinstance(seq, int) and seq > last_seq, f"trace entry seq must strictly increase (got {seq!r})")
        last_seq = seq
        ctx = f"trace[{seq}]"
        require(entry.get("from") in participant_ids, f"{ctx}: unknown participant from={entry.get('from')!r}")
        require(entry.get("to") in participant_ids, f"{ctx}: unknown participant to={entry.get('to')!r}")
        require(entry.get("protocol") in VALID_PROTOCOLS, f"{ctx}: invalid protocol {entry.get('protocol')!r}")
        require(entry.get("operation"), f"{ctx}: missing operation")
        require(isinstance(entry.get("request"), dict), f"{ctx}: missing request payload (required for mock replay)")
        require(isinstance(entry.get("response"), dict), f"{ctx}: missing response payload (required for mock replay)")
        check_redacted(entry["request"].get("headers", {}), redact_headers, f"{ctx}.request")
        check_redacted(entry["response"].get("headers", {}), redact_headers, f"{ctx}.response")

        sc_id = entry["scenarioId"]
        require(sc_id in attempt_numbers, f"{ctx}: unknown scenario {sc_id!r}")
        attempt = entry.get("attempt", 1)
        require(type(attempt) is int and 1 <= attempt <= attempt_numbers[sc_id], f"{ctx}: invalid attempt")
        if attempt < attempt_numbers[sc_id]:
            continue
        final_entries.append(entry)
        key = (sc_id, entry["stepId"])
        trace_index.setdefault(key, []).append(entry)

    # 2. Validate every DSL scenario's screenshots and declared exchanges against run artifacts
    verified_shots = 0
    verified_exchanges = 0

    for _, scenario in iter_scenarios(suite):
        sc_id = scenario["id"]
        m_sc = manifest_scenarios[sc_id]
        shot_by_step = {s["stepId"]: s["file"] for s in m_sc.get("screenshots", [])}
        if scenario["entrypoint"] == "api":
            require(any(trace_index.get((sc_id, s["id"])) for s in scenario["steps"] if "request" in s or "wsSend" in s),
                    f"{sc_id}: missing trace for the API request in the accepted attempt")

        for step in scenario["steps"]:
            step_id = step["id"]

            # Screenshot check
            if "screenshot" in step:
                expected_rel = f"screenshots/{step['screenshot']}"
                actual_rel = shot_by_step.get(step_id)
                require(actual_rel == expected_rel,
                        f"{sc_id}.{step_id}: manifest missing screenshot {expected_rel!r} (got {actual_rel!r})")
                check_image_file(run_dir / actual_rel)
                verified_shots += 1

            # Exchange coverage check
            recorded = trace_index.get((sc_id, step_id), [])
            for ex in step.get("exchanges", []):
                matched = [
                    e for e in recorded
                    if e["from"] == ex["from"]
                    and e["to"] == ex["to"]
                    and e["protocol"] == ex["protocol"]
                    and e["operation"] == ex["operation"]
                ]
                require(matched,
                        f"{sc_id}.{step_id}: declared exchange {ex['from']}->{ex['to']} [{ex['protocol']}] "
                        f"{ex['operation']!r} not found in trace.json")
                if ex.get("status") is not None:
                    expected_status = str(ex["status"])
                    require(
                        any(str(e["response"].get("status")) == expected_status for e in matched),
                        f"{sc_id}.{step_id}: exchange {ex['operation']!r} expected status {expected_status!r}",
                    )
                verified_exchanges += 1

    # 3. Emit or validate mock-cassette.json
    expected_cassette = build_cassette(suite, trace, final_entries)
    if emit_mock:
        cassette_path.write_text(json.dumps(expected_cassette, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    else:
        require(cassette_path.is_file(), f"missing {cassette_path} (run with --emit-mock to generate)")
        actual_cassette = json.loads(cassette_path.read_text(encoding="utf-8"))
        require(actual_cassette == expected_cassette,
                "mock-cassette.json is out of sync with trace.json (re-run with --emit-mock)")

    return {
        "retries": retries,
        "scenarios": len(manifest_scenarios),
        "screenshots": verified_shots,
        "exchanges": verified_exchanges,
        "trace_entries": len(final_entries),
        "cassette": cassette_path.name,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path, help="directory containing e2e.suite.yaml")
    parser.add_argument("run_dir", type=Path, help="directory containing manifest.json, trace.json, screenshots/")
    parser.add_argument("--emit-mock", action="store_true", help="generate/update mock-cassette.json from trace.json")
    args = parser.parse_args()
    try:
        stats = verify_run(args.bundle, args.run_dir, emit_mock=args.emit_mock)
    except (KeyError, ValueError, TypeError, OSError, json.JSONDecodeError) as error:
        parser.exit(1, f"E2E acceptance failed: {error}\n")
    for sc_id in stats["retries"]:
        print(f"{sc_id}: passed on retry through the declared entrypoint.")
    print(
        f"E2E acceptance passed: {stats['scenarios']} scenarios, {stats['screenshots']} screenshots, "
        f"{stats['exchanges']} DSL exchanges matched ({stats['trace_entries']} total trace entries), "
        f"replayable mock ready at {stats['cassette']}."
    )


if __name__ == "__main__":
    main()
