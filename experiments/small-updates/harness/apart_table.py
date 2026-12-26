#!/usr/bin/env python3
"""Bytes per screen, Merkur against Mosh, from runs of `apart.py`'s recordings.

    apart_table.py MERKUR.jsonl MOSH.jsonl

Heartbeats and checks are left out: they follow the clock, and the screens are 300 ms apart.
"""
import json, statistics, sys


def runs(path):
    return [json.loads(line) for line in open(path) if line.strip()]


mosh = {}
for run in runs(sys.argv[2]):
    mosh.setdefault(run["name"], []).append(run)
print("| recording | screens | Mosh sent | Mosh | Merkur | with FEC | Merkur/Mosh | with FEC |")
print("|---|--:|--:|--:|--:|--:|--:|--:|")
for run in sorted(runs(sys.argv[1]), key=lambda run: run["name"]):
    count, others = run["writes"], mosh[run["name"]]
    # A screen Mosh sent in two parts counts once, as half of what it sent.
    sent = statistics.median(other["screens"] for other in others)
    each = statistics.median(other["down"] / other["screens"] for other in others)
    own = (run["counter"] + run["tag"] + run["header"] + run["content"]) / count
    fec = own + run["fec"] / count
    print(f"| {run['name']} | {count} | {sent:.0f} | {each:,.0f} | {own:,.0f} | {fec:,.0f} "
          f"| {own / each:.2f} | {fec / each:.2f} |")
