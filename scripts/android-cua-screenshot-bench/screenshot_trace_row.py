#!/usr/bin/env python3
"""Combine one recorded screenshot's Perfetto CSV slices with the trial receipt."""
import argparse
import csv
import json
from pathlib import Path

TOTAL = "dsh-screenshot-native-total"
ENCODE = "dsh-screenshot-encode"
CAPTURE = {
    "dsh-screenshot-capture-a11y": "a11y",
    "dsh-screenshot-capture-shizuku": "shizuku",
}


def combine(trial, slices):
    if trial.get("ok") is False:
        return trial  # A real refusal or timeout stays in the denominator.
    if trial.get("ok") is not True:
        raise ValueError("provide a real boolean ok from the trial receipt")
    stages = {}
    for item in slices:
        name = item["name"]
        stage = "capture" if name in CAPTURE else "encode" if name == ENCODE else "total" if name == TOTAL else None
        if stage is None:
            continue
        if stage in stages:
            raise ValueError("expected one isolated screenshot with no fallback or overlap")
        start, duration = int(item["ts"]), int(item["dur"])
        if start < 0 or duration <= 0:
            raise ValueError("incomplete trace interval")
        stages[stage] = (start, start + duration, CAPTURE.get(name))
    try:
        start, end, _ = stages["total"]
        capture_start, capture_end, backend = stages["capture"]
        encode_start, encode_end, _ = stages["encode"]
    except KeyError as exc:
        raise ValueError(f"incomplete screenshot trace: missing {exc}") from exc
    if not start <= capture_start < capture_end <= encode_start < encode_end <= end:
        raise ValueError("capture and encode must be inside the same total and non-overlapping")
    if trial.get("backend") not in (None, backend):
        raise ValueError("actual capture backend differs from receipt")
    return trial | dict(backend=backend, capture_ns=capture_end-capture_start,
                        encode_ns=encode_end-encode_start, total_ns=end-start)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("receipt", type=Path)
    parser.add_argument("slices", type=Path, nargs="?")
    args = parser.parse_args()
    try:
        trial = json.loads(args.receipt.read_text(encoding="utf-8"))
        if args.slices is None:
            if trial.get("ok") is not False:
                raise ValueError("successful trials require a Perfetto slice CSV")
            result = combine(trial, ())
        else:
            with args.slices.open(encoding="utf-8", newline="") as stream:
                result = combine(trial, csv.DictReader(stream))
        print(json.dumps(result, ensure_ascii=False))
    except (OSError, ValueError, KeyError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
