#!/usr/bin/env python3
"""The report's tables: tables.py RESULTS_DIR, which holds matrix/*.jsonl and mosh.jsonl."""
import json, sys, glob, collections, statistics as S
R = sys.argv[1]
ARMS = ["today", "1", "3", "1+3", "1+2+3", "phase 1", "final"]
runs = collections.defaultdict(list)
for path in glob.glob(f"{R}/matrix/*.jsonl"):
    for line in open(path):
        r = json.loads(line)
        runs[(r["name"], r["rtt"], r["loss"], r["arm"])].append(r)
mosh = collections.defaultdict(list)
for line in open(f"{R}/mosh.jsonl"):
    r = json.loads(line)
    mosh[(r["name"], r["loss"])].append(r)
names = sorted({k[0] for k in runs}, key=lambda n: (n.startswith("heavy"), n.split("-")[-1], n))
light = [n for n in names if not n.startswith("heavy")]
g = lambda n, rtt, loss, arm, f: S.mean(f(r) if callable(f) else r[f] for r in runs[(n, rtt, loss, arm)])
def m(n, loss, f):
    rs = mosh.get((n, loss))
    return S.median(r[f] for r in rs) if rs else None
num = lambda v: "–" if v is None else f"{v:,.0f}"
ratio = lambda a, b: "–" if not b else f"{a / b:.2f}"
def table(head, rows):
    print("| " + " | ".join(head) + " |\n|---|" + "--:|" * (len(head) - 1))
    for row in rows: print("| " + " | ".join(map(str, row)) + " |")
    print()
def packets(r):
    """Datagrams and records down that take a packet of their own: an input acknowledgement and
    its twin share the frame's, a pong and its twin each other's."""
    acks = 2 * r["input_ack"] / 63
    beats = r["messages"] - r["datagrams"] - r["fec_datagrams"] - r["digests"] - acks
    # beats = 2 pongs + pings, and their bytes = PONG pongs + 34 pings
    pong = 71 if r["arm"] in ("phase 1", "final") else 87
    pongs = (r["heartbeat"] + r["key_pong"] - 34 * beats) / (pong - 68)
    assert abs(pongs - round(pongs)) < 1e-6, r
    return r["datagrams"] + r["fec_datagrams"] + r["digests"] + beats - pongs
for loss in (0, 3):
    print(f"### Downstream encrypted bytes, 74 ms, {loss}% loss\n")
    rows = []
    for n in names:
        M = m(n, loss, "down")
        rows.append([n, num(M)] + [num(g(n, 74, loss, a, "down")) for a in ARMS] + [ratio(g(n, 74, loss, "today", "down"), M), ratio(g(n, 74, loss, "final", "down"), M)])
    table(["recording", "Mosh"] + ARMS + ["today/Mosh", "final/Mosh"], rows)
    for a in ("today", "phase 1", "final"):
        rs = [(n, g(n, 74, loss, a, "down") / m(n, loss, "down")) for n in light if m(n, loss, "down")]
        print(f"{a}: smaller than Mosh on {sum(r < 1 for _, r in rs)} of {len(rs)} light recordings, median {S.median(r for _, r in rs):.2f}")
        nb = [(n, g(n, 74, loss, a, lambda r: r["down"] - r["heartbeat"] - r["key_pong"]) / m(n, loss, "down")) for n in light if m(n, loss, "down")]
        print(f"{a} without heartbeats and pongs: {sum(r < 1 for _, r in nb)} of {len(nb)}, median {S.median(r for _, r in nb):.2f}\n")
print("### Where the final arm's and today's bytes go, 74 ms, 0% loss\n")
rows = []
for n in light:
    for a in ("today", "phase 1", "final"):
        rows.append([n, a] + [num(g(n, 74, 0, a, f)) for f in ("header", "counter", "tag", "content", "fec", "reliable_display", "digest", "input_ack", "key_pong", "heartbeat", "down")])
table(["recording", "arm", "header", "counter", "tag", "content", "FEC", "reliable display", "row check", "input ACK", "key pongs", "heartbeat", "total"], rows)
for loss in (1, 3, 5):
    print(f"### Light recordings by loss: mean per run, 74 ms, {loss}%\n")
    table(["arm", "down", "FEC", "up", "p50", "p95", "p99", "max", "refused", "diverged", "resync rows", "input resends"],
      [[a] + [num(S.mean(g(n, 74, loss, a, f) for n in light)) for f in ("down", "fec", "up")] + [f"{S.mean(g(n, 74, loss, a, f) for n in light):.2f}" for f in ("p50", "p95", "p99", "max")] + [sum(r[f] for n in light for r in runs[(n, 74, loss, a)]) for f in ("refused", "diverged", "resyncs", "input_resends")] for a in ARMS])
print("### Downstream bytes at the loss rates and delay Mosh was not run at\n")
table(["recording", "today 1%", "final 1%", "today 5%", "final 5%", "today 10 ms 0%", "final 10 ms 0%"], [[n] + [num(g(n, 74, l, a, "down")) for l in (1, 5) for a in ("today", "final")] + [num(g(n, 10, 0, a, "down")) for a in ("today", "final")] for n in names])
print("### Latency by recording, ms: p50 / p95 / p99 / max\n")
lat = lambda n, rtt, loss, a: " / ".join(f"{g(n, rtt, loss, a, f):.0f}" for f in ("p50", "p95", "p99", "max"))
table(["recording"] + [f"{a} {rtt} ms {l}%" for rtt, l in ((74, 0), (74, 3), (74, 5), (10, 0)) for a in ("today", "final")], [[n] + [lat(n, rtt, l, a) for rtt, l in ((74, 0), (74, 3), (74, 5), (10, 0)) for a in ("today", "final")] for n in names])
diffs = []
for n in names:
    for loss in (1, 3, 5):
        base = {r["seed"]: r for r in runs[(n, 74, loss, "today")]}
        for r in runs[(n, 74, loss, "final")]:
            b = base[r["seed"]]
            diffs.append((n, loss, r["seed"], r["mean"] - b["mean"], r["p99"] - b["p99"], r["max"] - b["max"]))
print(f"same seed, final minus today: {len(diffs)} pairs; identical in mean {sum(abs(d[3]) < 0.0015 for d in diffs)}, p99 {sum(d[4] == 0 for d in diffs)}, max {sum(d[5] == 0 for d in diffs)}")
for tag, keep in (("light", lambda n: not n.startswith("heavy")), ("heavy", lambda n: n.startswith("heavy"))):
    d = [x for x in diffs if keep(x[0])]
    print(f"{tag}: mean difference in mean {S.mean(x[3] for x in d):+.3f} ms, p99 {S.mean(x[4] for x in d):+.3f}, max {S.mean(x[5] for x in d):+.3f}; largest p99 rise {max(x[4] for x in d):+.1f}, largest p99 fall {min(x[4] for x in d):+.1f}")
    spread = [S.pstdev([r["p99"] for r in runs[(n, 74, l, "today")]]) for n in names if keep(n) for l in (1, 3, 5)]
    print(f"{tag}: seed-to-seed standard deviation of today's p99, mean {S.mean(spread):.2f} ms, largest {max(spread):.2f}")
changed = [d for d in diffs if abs(d[3]) >= 0.0015 or d[4] or d[5]]
print("pairs that differ (recording, loss, seed, mean, p99, max):", changed, "\n")
print("### IP level, 74 ms, 0% loss\n")
rows = []
for n in light:
    M, P = m(n, 0, "down"), m(n, 0, "down_packets")
    row = [n, f"{num(P)} / {num(g(n, 74, 0, 'today', packets))} / {num(g(n, 74, 0, 'final', packets))}"]
    base = M and M + 28 * P
    row += [num(base)] + [num(g(n, 74, 0, a, lambda r: r["down"] + 48 * packets(r))) for a in ("today", "final")]
    row += [ratio(g(n, 74, 0, "final", lambda r: r["down"] + k * packets(r)), base) for k in (38, 48, 58)]
    row += [ratio(g(n, 74, 0, "final", lambda r: r["down"] + 48 * r["messages"]), base)]
    rows.append(row)
table(["recording", "packets Mosh / today / final", "Mosh IP bytes", "today +48", "final +48", "final/Mosh +38", "+48", "+58", "+48 on every datagram and record"], rows)
for loss in (0, 3):
    for k in (38, 48, 58):
        said = []
        for a in ("final", "phase 1", "today"):
            q = [g(n, 74, loss, a, lambda r: r["down"] + k * packets(r)) / (m(n, loss, "down") + 28 * m(n, loss, "down_packets")) for n in light]
            said.append(f"{a} on {sum(x < 1 for x in q)} of {len(q)}, median {S.median(q):.2f}")
        print(f"+{k}, {loss}% loss: smaller than Mosh: " + "; ".join(said))
print()
print("### Updates and upstream, 74 ms, 0% loss\n")
table(["recording", "PTY writes", "Mosh screens", "today frames", "final frames", "Mosh up", "today up", "phase 1 up", "final up"], [[n, num(g(n, 74, 0, "final", "writes")), num(m(n, 0, "screens"))] + [num(g(n, 74, 0, a, "frames")) for a in ("today", "final")] + [num(m(n, 0, "up"))] + [num(g(n, 74, 0, a, "up")) for a in ("today", "phase 1", "final")] for n in names])
total = lambda f: sum(sum(r[f] for r in rs) for rs in runs.values())
print("runs", sum(map(len, runs.values())), {f: total(f) for f in ("refused", "diverged", "unshown", "input_resends")})
for a in ARMS: print(a, {f: sum(r[f] for k, rs in runs.items() if k[3] == a for r in rs) for f in ("refused", "diverged", "unshown", "resyncs", "input_resends")})
