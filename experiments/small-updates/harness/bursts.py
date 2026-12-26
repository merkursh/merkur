#!/usr/bin/env python3
"""bursts.py heavy|tails BEFORE.jsonl AFTER.jsonl

Compare two sets of runs. `heavy` takes what replay.sh writes, with "hz" and "turn" added to each
line, and prints the mean over seeds. `tails` takes what `small_updates_burst_tail` writes and
prints, per path and burst length, how much later a burst's last screen is.
"""

import collections
import json
import sys
from statistics import mean

CASE = {
    "heavy": ("hz", "turn", "name", "rtt", "loss", "seed"),
    "tails": ("rtt", "mbit", "loss", "hz", "burst", "turn", "warm", "phase"),
}


def load(path, kind):
    with open(path) as lines:
        return {tuple(run[key] for key in CASE[kind]): run for run in map(json.loads, lines)}


def heavy(before, after):
    cells = collections.defaultdict(list)
    for case, run in before.items():
        cells[case[:5]].append((run, after[case]))
    print("| Hz | turn ms | recording | RTT | loss | bytes | frames | p50 | p95 | max |")
    print("|--:|--:|---|--:|--:|--:|--:|--:|--:|--:|")
    for cell, runs in sorted(cells.items()):
        shown = []
        for key, form in (("down", ",.0f"), ("frames", ".0f"), ("p50", ".1f"), ("p95", ".1f"), ("max", ".1f")):
            old, new = (mean(pair[side][key] for pair in runs) for side in (0, 1))
            shown.append(f"{old:{form}} → {new:{form}}")
        print("|", " | ".join([*map(str, cell), *shown]), "|")


def tails(before, after):
    cells = collections.defaultdict(list)
    for case, run in before.items():
        cells[case[:5]].append((run, after[case]))
    print("| RTT | Mbit/s | loss | Hz | burst ms | arrives | added, mean | added, worst | shown, mean | shown, worst | bytes |")
    print("|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|")
    for cell, runs in sorted(cells.items()):
        old, new = (mean(pair[side]["arrived"] for pair in runs) for side in (0, 1))
        grid, screen = ([b[key] - a[key] for a, b in runs] for key in ("arrived", "screen"))
        sizes = [mean(pair[side]["bytes"] for pair in runs) for side in (0, 1)]
        shown = [f"{old:.1f} → {new:.1f}", *(f"{v:+.1f}" for v in (mean(grid), max(grid), mean(screen), max(screen)))]
        print("|", " | ".join([*map(str, cell), *shown, f"{sizes[0]:,.0f} → {sizes[1]:,.0f}"]), "|")


if __name__ == "__main__":
    kind, before, after = sys.argv[1:]
    {"heavy": heavy, "tails": tails}[kind](load(before, kind), load(after, kind))
