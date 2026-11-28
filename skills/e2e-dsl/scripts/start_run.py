#!/usr/bin/env python3
# /// script
# requires-python = ">=3.9"
# dependencies = ["PyYAML>=6.0"]
# ///
"""Pin the expanded E2E suite and fixtures before recording the first attempt."""

import argparse
import hashlib
import os
from pathlib import Path
from tempfile import NamedTemporaryFile

import yaml

from _bundle import load_suite, require
from check_e2e import validate_suite

CONTRACT_FILE = "contract.sha256"
_STAGING_PREFIX = ".contract-sha256-"


def contract_digest(suite, fixtures):
    # Canonical YAML retains scalar types, including unquoted fixture dates.
    payload = yaml.safe_dump({"suite": suite, "fixtures": fixtures}, canonical=True, sort_keys=True,
                             allow_unicode=True, line_break="\n")
    return (hashlib.sha256(payload.encode("utf-8")).hexdigest() + "\n").encode("ascii")


def check_contract(suite, fixtures, run_dir):
    path = run_dir / CONTRACT_FILE
    require(path.is_file(), f"run unverified: missing {CONTRACT_FILE}; start a fresh run with start_run.py")
    require(path.read_bytes() == contract_digest(suite, fixtures),
            "run unverified: the suite or fixtures differ from the pinned contract; "
            "restore the original contract for this retry or start a new run")


def start_run(bundle_dir, run_dir):
    _, suite, fixtures = load_suite(bundle_dir)
    validate_suite(suite, fixtures)
    run_dir.mkdir(parents=True, exist_ok=True)
    path = run_dir / CONTRACT_FILE
    occupied = any(item.name != CONTRACT_FILE and not item.name.startswith(_STAGING_PREFIX)
                   for item in run_dir.iterdir())
    if not path.exists():
        require(not occupied, "cannot pin a contract after recording started; choose an empty run directory")
        # Publish a complete file exactly once, including when runners start concurrently.
        with NamedTemporaryFile(dir=run_dir, prefix=_STAGING_PREFIX) as staging:
            staging.write(contract_digest(suite, fixtures))
            staging.flush()
            os.fsync(staging.fileno())
            try:
                os.link(staging.name, path)
            except FileExistsError:
                pass
    check_contract(suite, fixtures, run_dir)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("run_dir", type=Path)
    args = parser.parse_args()
    try:
        start_run(args.bundle, args.run_dir)
    except (KeyError, ValueError, TypeError, OSError) as error:
        parser.exit(1, f"Could not start E2E run: {error}\n")
    print(f"E2E contract pinned at {args.run_dir / CONTRACT_FILE}")


if __name__ == "__main__":
    main()
