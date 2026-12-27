#!/usr/bin/env python3
"""Whole IPv4 packets of a census beside Mosh's: scoreboard.py MOSH.jsonl CENSUS.jsonl [LOSS]"""
import collections, json, statistics, sys
mosh, census = sys.argv[1:3]
want = float(sys.argv[3]) if len(sys.argv) > 3 else 0
runs = collections.defaultdict(list)
for line in open(mosh):
    run = json.loads(line)
    if run["rtt"] == 74 and run["loss"] == want: runs[run["name"]].append(run)
mid = lambda some, key: statistics.median(run[key] for run in some)
ours = collections.defaultdict(list)
for line in open(census):
    if line.startswith("{"):
        run = json.loads(line)
        if run["loss"] == want: ours[run["name"]].append(run)
print(f"{'recording':22} {'Mosh down':>16} {'edge>browser':>16} {'x':>5} {'Mosh up':>15} {'browser>edge':>16} {'x':>5}  screens")
for name, some in sorted(ours.items()):
    leg = lambda way, key: statistics.mean(run["legs"].get(way, {}).get(key, 0) for run in some)
    ip = lambda way: leg(way, "udp") + 28 * leg(way, "packets")
    m = runs.get(name)
    down, up = ip("edge>browser"), ip("browser>edge")
    if not m:
        print(name, down, up); continue
    md, mu = mid(m, "down") + 28 * mid(m, "down_packets"), mid(m, "up") + 28 * mid(m, "up_packets")
    print(f"{name:22} {md:9,.0f} {mid(m,'down_packets'):6,.0f} {down:9,.0f} {leg('edge>browser','packets'):6,.0f} {down/md:5.2f} "
          f"{mu:8,.0f} {mid(m,'up_packets'):6,.0f} {up:9,.0f} {leg('browser>edge','packets'):6,.0f} {up/mu:5.2f}  {mid(m,'screens'):.0f}/{statistics.mean(r['frames'] for r in some):.0f}")
