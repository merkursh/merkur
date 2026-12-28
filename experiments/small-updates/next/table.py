#!/usr/bin/env python3
"""Mean over seeds of a replay file made with SMALL_LABEL naming the arm.

    table.py REPLAYS.jsonl ARM...      bytes down, then mean, p95, p99 and max delay in ms
"""
import collections, json, sys

path, *arms = sys.argv[1:]
rows = collections.defaultdict(dict)
for line in open(path):
    run = json.loads(line)
    rows[run["loss"], run.get("link", "0"), run["name"]].setdefault(run["arm"], []).append(run)
for (loss, link, name), runs in sorted(rows.items()):
    print(f"{loss}%/{link} {name:22}", end="")
    for arm in arms:
        some = runs.get(arm)
        if not some:
            print(" | -", end="")
            continue
        mean = lambda key: sum(run[key] for run in some) / len(some)
        bad = sum(run["diverged"] + run["refused"] + run["unshown"] for run in some)
        print(f" | {mean('down'):8,.0f} {mean('mean'):5.1f} {mean('p95'):4.0f} {mean('p99'):4.0f} "
              f"{max(run['max'] for run in some):4.0f}{' WRONG' if bad else ''}", end="")
    print()
