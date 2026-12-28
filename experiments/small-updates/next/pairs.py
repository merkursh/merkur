#!/usr/bin/env python3
"""What arms do to delay and bytes, seed by seed against the first.

    pairs.py DIR BASE ARM...     DIR/replay-ARM-*.jsonl; more seeds than one

Bytes down as a share, then the change of the mean, p95, p99 and worst delay in ms (cutoff 0.85), each
with two standard errors. Arms that send a different number of datagrams meet different losses under one
seed, so few seeds say little about a worst case: four called luck a change here, and 24 undid it.
"""
import collections, glob, json, statistics as st, sys

out, base, *arms = sys.argv[1:]
runs = collections.defaultdict(dict)
for path in glob.glob(f"{out}/replay-*.jsonl"):
    for line in open(path):
        run = json.loads(line)
        runs[run["rtt"], run["loss"], run["name"]][run["arm"], run["seed"]] = run
for (rtt, loss, name), some in sorted(runs.items()):
    for arm in arms:
        both = [(run, some[base, seed]) for (mine, seed), run in some.items() if mine == arm and (base, seed) in some]
        if len(both) < 2:
            continue
        bytes_ = sum(a["down"] for a, _ in both) / sum(b["down"] for _, b in both) - 1
        print(f"{rtt:3} ms {loss}% {name:22} {arm:8} n {len(both):3} {bytes_:+5.0%}", end="")
        for i, what in enumerate(("mean", "p95", "p99", "max")):
            gap = [a["screen85"][i] - b["screen85"][i] for a, b in both]
            print(f"  {what} {st.mean(gap):+7.2f} ±{2 * st.stdev(gap) / len(gap) ** .5:6.2f}", end="")
        print()
