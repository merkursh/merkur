#!/usr/bin/env python3
"""Turn recordings into the same screens, one write each and far enough apart that no sender skips one.

    apart.py RECORDINGS OUT NAME...

A screen is what the recording wrote during one 60 Hz frame. Of plain scrolling output (`bat`, the
flood) only the lines that stay visible are kept: Mosh sends a write it reads in parts as two
screens. Run OUT through `mosh.py` and `replay.sh` (SMALL_HZ=60), then `apart_table.py`.
"""
import os, struct, sys

FRAME_US, APART_US, MOST = 16_667, 300_000, 60
SCROLLS = ("heavy-bat", "heavy-flood")


def screens(path):
    data = open(path, "rb").read()
    at, frames = 10, {}
    while at < len(data):
        us, size = struct.unpack_from("<QI", data, at)
        frames[us // FRAME_US] = frames.get(us // FRAME_US, b"") + data[at + 12:at + 12 + size]
        at += 12 + size
    return data[:10], [frames[key] for key in sorted(frames) if frames[key]][:MOST]


def main():
    source, out, *names = sys.argv[1:]
    os.makedirs(out, exist_ok=True)
    for name in names:
        head, shown = screens(f"{source}/{name}.mzpty")
        if name.startswith(SCROLLS):
            keep = struct.unpack_from("<H", head, 8)[0] + 3
            shown = [b"\n".join(screen.split(b"\n")[-keep:]) for screen in shown]
        with open(f"{out}/{name}.mzpty", "wb") as file:
            file.write(head)
            for index, screen in enumerate(shown + [b""]):
                file.write(struct.pack("<QI", APART_US * (index + 1), len(screen)) + screen)
        with open(f"{out}/{name}.keys", "wb") as file:
            file.write(b"MZKEY1" + head[6:])
        print(f"{name}: {len(shown)} screens")


main()
