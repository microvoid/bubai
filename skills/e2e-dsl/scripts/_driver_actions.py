"""Match UI and CLI steps to completed actions recorded by the project runner."""

import re

from _bundle import UI_ACTION_KEYS, iter_scenarios, require


def _matches(planned, observed):
    if isinstance(planned, dict):
        return isinstance(observed, dict) and all(
            key in observed and _matches(value, observed[key]) for key, value in planned.items()
        )
    if isinstance(planned, str) and re.fullmatch(r"\$(fixtures|vars|response)(\.[^\s.]+)+", planned):
        return isinstance(observed, str)
    return planned == observed


def check_driver_actions(suite: dict, trace: dict, attempt_numbers: dict):
    events = trace.get("driverActions", [])
    require(isinstance(events, list), "trace.driverActions must be a list")
    recorded = {}
    for index, event in enumerate(events):
        require(isinstance(event, dict), "each driver action must be an object")
        key = (event.get("scenarioId"), event.get("stepId"))
        require(key[0] in attempt_numbers, f"unknown driver action scenario {key[0]!r}")
        attempt = event.get("attempt", 1)
        require(type(attempt) is int and 1 <= attempt <= attempt_numbers[key[0]],
                f"invalid driver attempt {attempt!r} for {key[0]!r}")
        if attempt < attempt_numbers[key[0]]:
            continue
        require(key not in recorded, f"duplicate driver action for {key!r}")
        recorded[key] = (index, event)

    for _, scenario in iter_scenarios(suite):
        previous_index = -1
        for step in scenario["steps"]:
            actions = (UI_ACTION_KEYS | {"runCli"}) & step.keys()
            if not actions:
                continue
            action, = actions
            key = (scenario["id"], step["id"])
            ctx = f"{key[0]}.{key[1]} ({action})"
            require(key in recorded, f"{ctx}: missing driver action")
            index, event = recorded.pop(key)
            require(index > previous_index, f"{ctx}: driver action is out of order")
            previous_index = index
            require(event.get("action") == action, f"{ctx}: recorded action was {event.get('action')!r}")
            planned = step[action]
            require(isinstance(planned, dict), f"{ctx}: action must declare its parameters")
            if action == "runCli":
                argv, actual = planned.get("argv"), event.get("argv")
                require(isinstance(argv, list) and argv and isinstance(actual, list) and len(actual) == len(argv)
                        and all(isinstance(arg, str) for arg in actual)
                        and all(_matches(arg, value) for arg, value in zip(argv, actual)),
                        f"{ctx}: captured argv differs from the declared command")
                exit_code = event.get("exitCode")
                require(type(exit_code) is int and exit_code == planned.get("exitCode", 0),
                        f"{ctx}: unexpected CLI exit code {exit_code!r}")
            elif action == "navigate":
                if "route" in planned:
                    require(_matches(planned["route"], event.get("route")), f"{ctx}: captured route differs")
            else:
                locator = planned.get("target", planned)
                identity = {field: locator[field] for field in ("role", "name", "scope") if field in locator}
                if identity:
                    require(_matches(identity, event.get("target")), f"{ctx}: captured locator differs")

    require(not recorded, f"unexpected driver action for {next(iter(recorded), None)!r}")
