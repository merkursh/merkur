#!/usr/bin/env python3
"""Burst endings of several arms, case by case against the first.

    tails.py DIR ARM...      DIR/tail-ARM.jsonl, one line a case, the same cases in each

A figure is milliseconds from the burst's last write until its last screen is on the display, for a
display that still takes an arrival at the start of a frame, 0.4 and 0.85 of the way into it.
"""
import collections, json, sys

out, *arms = sys.argv[1:]
runs = {arm: [json.loads(line) for line in open(f"{out}/tail-{arm}.jsonl")] for arm in arms}
paths = collections.OrderedDict()
for i, case in enumerate(runs[arms[0]]):
    paths.setdefault((case["rtt"], case["mbit"], case["loss"], case["outage"], case["jitter"], case["hz"]), []).append(i)


def at(values, q):
    values = sorted(values)
    return values[min(len(values) - 1, int(q * len(values)))]


for (rtt, mbit, loss, outage, jitter, hz), cases in paths.items():
    print(f"rtt {rtt} mbit {mbit} loss {loss}% silence {outage} jitter {jitter} {hz} Hz, {len(cases)} cases")
    for arm in arms:
        print(f"  {arm:10}", end="")
        for cutoff in ("screen0", "screen40", "screen85"):
            mine = [runs[arm][i][cutoff] for i in cases]
            first = [runs[arms[0]][i][cutoff] for i in cases]
            gap = [a - b for a, b in zip(mine, first)]
            never = sum(value < 0 for value in mine)
            print(f" | {sum(mine)/len(mine):6.1f} {at(mine, .95):4.0f} {at(mine, .99):4.0f} {max(mine):4.0f}"
                  f" later {sum(g > 1 for g in gap):3}{' NEVER ' + str(never) if never else ''}", end="")
        print(f" | {sum(runs[arm][i]['bytes'] for i in cases)/len(cases):7,.0f} B"
              f" {sum(runs[arm][i]['datagrams'] for i in cases)/len(cases):5.1f} dg")
