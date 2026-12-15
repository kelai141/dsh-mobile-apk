#!/usr/bin/env python3
"""Join opt-in Android CUA click markers; no prompts, coordinates or pixels."""
import collections
import json
import math
import re
import statistics
import sys

MODES = {"click-only", "input-then-click", "reset"}
PHASES = {"tool-entry-authorization", "first-capabilities", "bridge-preflight",
          "dispatch-receipt", "tool-return"}
NATIVE = {"native-total", "node-resolve", "action-return"}


def finite(value):
    return not isinstance(value, bool) and isinstance(value, (float, int)) and math.isfinite(value) and value >= 0


def rows_for(trials, raw):
    """Keep every attempted trial. Post-action success needs a device observation."""
    times = collections.defaultdict(dict)
    for row in raw:
        test_id, phase = row["testId"], row["phase"]
        if phase not in PHASES or not finite(row["ms"]) or not finite(row["atMs"]):
            raise ValueError("invalid tool marker")
        if phase in times[test_id]:
            raise ValueError("multiple same-phase operations in one tool call")
        times[test_id][phase] = row
    seen = set()
    for trial in trials:
        test_id, mode, outcome = trial["testId"], trial["mode"], trial["outcome"]
        if test_id in seen or mode not in MODES or outcome not in {"applied", "not-applied", "refused", "unknown"}:
            raise ValueError("invalid or duplicate trial")
        seen.add(test_id)
        markers = times.pop(test_id, {})
        native = trial.get("nativeMs", {})
        if native and (not markers.get("dispatch-receipt") or
                       trial.get("nativeCallId") != markers["dispatch-receipt"].get("nativeCallId") or
                       set(native) - NATIVE or not all(map(finite, native.values()))):
            raise ValueError("unverified native span or incorrect call ID")
        post = trial.get("nextModelAtMs")
        if post is not None:
            if not finite(post) or "tool-return" not in markers or post < markers["tool-return"]["atMs"]:
                raise ValueError("next model request must be observed after tool return on the same clock")
        phase_ms = {p: row["ms"] for p, row in markers.items()} | native
        if post is not None:
            phase_ms["tool-return-to-next-model"] = post - markers["tool-return"]["atMs"]
        yield {"testId": test_id, "mode": mode, "outcome": outcome, "phaseMs": phase_ms,
               "missingPhases": sorted(PHASES - markers.keys())}
    if times:
        raise ValueError("orphan markers: make a trial row for each click attempt")


def summary(rows):
    result = {}
    for mode in sorted(MODES):
        trials = [row for row in rows if row["mode"] == mode]
        ms = collections.defaultdict(list)
        for row in trials:
            for phase, value in row["phaseMs"].items():
                ms[phase].append(value)
        result[mode] = {"attempted": len(trials),
                        "outcomes": dict(collections.Counter(row["outcome"] for row in trials)),
                        "phaseMs": {phase: {"samples": len(values), "median": statistics.median(values),
                                             "max": max(values)} for phase, values in sorted(ms.items())}}
    return result


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("trials")
    parser.add_argument("tool_log")
    args = parser.parse_args()
    with open(args.trials) as t, open(args.tool_log) as logs:
        trial_rows = [json.loads(line) for line in t if line.strip()]
        markers = [json.loads(line.split("DSH_CUA_TIMING ", 1)[1]) for line in logs if "DSH_CUA_TIMING " in line]
    # Output contains evidence only for the submitted test IDs, not whole device logs.
    linked = list(rows_for(trial_rows, (row for row in markers if row.get("testId") in {t["testId"] for t in trial_rows})))
    json.dump({"summary": summary(linked), "trials": linked}, sys.stdout, indent=2)
    print()
