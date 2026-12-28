"""How many owner turns one redraw takes, over the recordings: a run of output that starts after a
presentation period of silence and is over within one. Usage: redraws.py [HZ]"""
import collections, glob, struct, sys

period = 1000 / float(sys.argv[1] if len(sys.argv) > 1 else 60)


def turns(path):
    data, at, out = open(path, "rb").read(), 10, []
    while at < len(data):
        us, size = struct.unpack_from("<QI", data, at)
        if size:
            out.append(us / 1000)
        at += 12 + size
    # An owner turn takes in what was written within a millisecond of its first read.
    runs, last, turn = [], -1e9, -1e9
    for ms in out:
        if ms - last >= period:
            runs.append([])
        if not runs[-1] or ms - turn >= 1:
            turn = ms
            runs[-1].append(ms)
        last = ms
    return [len(run) for run in runs if run[-1] - run[0] < period]


print(f"redraws over within {period:.1f} ms, and the share that takes at most N owner turns")
for folder in ("recordings", "heldout", "training"):
    seen = collections.Counter()
    for path in sorted(glob.glob(f"{folder}/*.mzpty")):
        if folder == "training" and any(f"train-{n}" in path for n in ("monitor", "dots")):
            continue
        seen.update(turns(path))
    total = sum(seen.values())
    shares = "  ".join(
        f"{n}: {sum(c for k, c in seen.items() if k <= n) / total:.2%}" for n in range(1, 9)
    )
    print(f"{folder:11s} {total:6d} redraws, longest {max(seen)}   {shares}")
