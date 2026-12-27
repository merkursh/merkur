#!/usr/bin/env python3
"""Replays of several arms: mean over the seeds, one line a recording.

    replays.py CUTOFF DIR ARM...     DIR/replay-ARM-*.jsonl; CUTOFF is 0, 40 or 85

Bytes down and display datagrams, then mean, p95, p99 and worst delay in ms until the frame that
shows an update, on a display that takes arrivals until that hundredth of a frame.
"""
import collections, glob, json, sys

cutoff, out, *arms = sys.argv[1:]
rows = collections.defaultdict(dict)
for path in glob.glob(f"{out}/replay-*.jsonl"):
    for line in open(path):
        run = json.loads(line)
        rows[run["rtt"], run["loss"], run["name"]].setdefault(run["arm"], []).append(run)
for (rtt, loss, name), runs in sorted(rows.items()):
    print(f"{rtt} ms {loss}% {name}")
    for arm in arms:
        some = runs.get(arm)
        if not some:
            continue
        mean = lambda pick: sum(map(pick, some)) / len(some)
        late = lambda i: mean(lambda run: run["screen" + cutoff][i])
        bad = sum(run["diverged"] + run["refused"] + run["unshown"] for run in some)
        print(f"  {arm:9} {mean(lambda r: r['down']):9,.0f} B {mean(lambda r: r['datagrams'] + r['fec_datagrams']):6.0f} dg"
              f"  {late(0):6.1f} {late(1):5.0f} {late(2):5.0f} {max(run['screen' + cutoff][3] for run in some):5.0f}"
              f"{'  WRONG ' + str(bad) if bad else ''}  n {len(some)}")
