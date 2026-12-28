"""How often a datagram that leaves anyway follows a screen's last update, over the recordings.

The last update is the last owner turn of output before a presentation period of silence. What
follows it anyway is the next output or the answer to the next key, whichever is first. Nothing
else goes down: the daemon sends no acknowledgement of its own accord. Usage: riders.py [HZ]"""
import collections, glob, struct, sys

period = 1000 / float(sys.argv[1] if len(sys.argv) > 1 else 60)
WITHIN = (1, 2, 3)
RTTS = (30, 74, 200)


def times(path):
    data, at, out = open(path, "rb").read(), 10, []
    while at < len(data):
        us, size = struct.unpack_from("<QI", data, at)
        if size:
            out.append(us / 1000)
        at += 12 + size
    return out


print("share of last updates with such a datagram within N frames, and before a lost one would")
print("go again by itself (round trip + 1 ms)")
for folder in ("recordings", "heldout", "training"):
    seen, total = collections.Counter(), 0
    for path in sorted(glob.glob(f"{folder}/*.mzpty")):
        if folder == "training" and any(f"train-{n}" in path for n in ("monitor", "dots")):
            continue
        out = times(path)
        going = sorted(out + times(path[:-5] + "keys"))
        for ms, later in zip(out, out[1:] + [float("inf")]):
            if later - ms < period:
                continue
            total += 1
            wait = next((other - ms for other in going if other > ms + 1), float("inf"))
            seen.update(n for n in WITHIN if wait <= n * period)
            seen.update(-rtt for rtt in RTTS if wait <= rtt + 1)
    shares = [f"{n}: {seen[n] / total:.1%}" for n in WITHIN]
    shares += [f"{rtt} ms: {seen[-rtt] / total:.1%}" for rtt in RTTS]
    print(f"{folder:11s} {total:6d}   {'  '.join(shares)}")
