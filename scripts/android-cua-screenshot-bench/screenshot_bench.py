#!/usr/bin/env python3
"""Summarize paired, on-device Android screenshot timings (JSONL input)."""
import argparse
from collections import defaultdict
import json
import math
from pathlib import Path
from statistics import median


def percentile90(values):
    return sorted(values)[math.ceil(0.9 * len(values)) - 1]


def summarize(rows, min_pairs):
    groups = defaultdict(lambda: defaultdict(dict))
    for row in rows:
        if (row.get("mode") not in {"cold", "warm"}
                or row.get("format") not in {"jpeg", "png"}
                or type(row.get("pair")) is not int or row["pair"] < 1
                or type(row.get("ok")) is not bool):
            raise ValueError("expected mode cold|warm, format jpeg|png, positive integer pair, boolean ok")
        pair = groups[row["mode"]][row["pair"]]
        if row["format"] in pair:
            raise ValueError(f"duplicate {row['mode']} pair {row['pair']} {row['format']}")
        if row["ok"]:
            for k in ("width", "height", "bytes", "capture_ns", "encode_ns", "total_ns"):
                if type(row.get(k)) is not int or row[k] <= 0:
                    raise ValueError(f"{k} must be a positive integer for every successful trial")
            if row["capture_ns"] + row["encode_ns"] > row["total_ns"]:
                raise ValueError("capture plus encode exceeds native total")
        pair[row["format"]] = row
    if not groups:
        raise ValueError("no samples")
    result = {}
    for mode, pairs in sorted(groups.items()):
        complete = []
        backends = {row["backend"] for pair in pairs.values() for row in pair.values()
                    if row["ok"] and row.get("backend")}
        if len(backends) > 1:
            raise ValueError(f"mixed screenshot backends in {mode}; split results by backend")
        counts = {fmt: {"attempts": 0, "successes": 0} for fmt in ("jpeg", "png")}
        missing = failures = 0
        for pair in pairs.values():
            for fmt, row in pair.items():
                counts[fmt]["attempts"] += 1
                counts[fmt]["successes"] += row["ok"]
            if len(pair) != 2:
                missing += 1
                continue
            a, b = pair["jpeg"], pair["png"]
            if not a["ok"] or not b["ok"]:
                failures += 1
                continue
            if (a["width"], a["height"]) != (b["width"], b["height"]):
                raise ValueError(f"image sizes differ for {mode} pair {a['pair']}")
            complete.append((a, b))
        summary = dict(counts=counts, matched_successes=len(complete), missing_pairs=missing,
                       failed_pairs=failures, status="insufficient")
        if complete:
            for fmt, i in (("jpeg", 0), ("png", 1)):
                stats = {}
                for k in ("capture_ns", "encode_ns", "total_ns", "bytes"):
                    values = [p[i][k] for p in complete]
                    unit = 1 if k == "bytes" else 1_000_000
                    label = k if k == "bytes" else k.replace("_ns", "_ms")
                    stats[label] = dict(median=median(values) / unit, p90=percentile90(values) / unit)
                summary[fmt] = stats
            deltas = [b["total_ns"] - a["total_ns"] for a, b in complete]
            summary["paired_png_minus_jpeg_total_ms"] = median(deltas) / 1_000_000
        if len(complete) >= min_pairs and not missing:
            a, b = (summary[f]["total_ms"] for f in ("jpeg", "png"))
            parity = (counts["png"]["successes"] >= counts["jpeg"]["successes"]
                      and summary["paired_png_minus_jpeg_total_ms"] <= 0
                      and b["median"] <= a["median"] and b["p90"] <= a["p90"])
            summary["status"] = "observed_parity" if parity else "regression"
        result[mode] = summary
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("--min-pairs", type=int, default=20)
    args = parser.parse_args()
    if args.min_pairs < 2:
        parser.error("--min-pairs must be at least 2")
    try:
        with args.input.open(encoding="utf-8") as stream:
            result = summarize((json.loads(line) for line in stream if line.strip()), args.min_pairs)
    except (ValueError, OSError) as exc:
        parser.error(str(exc))
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if set(result) == {"cold", "warm"} and all(
        stats["status"] == "observed_parity" for stats in result.values()
    ) else 1


if __name__ == "__main__":
    raise SystemExit(main())
