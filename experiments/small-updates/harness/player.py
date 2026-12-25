"""Runs inside mosh-server: waits for the start byte, then writes a recording's chunks at their times.
Reads and discards the keys, as the recorded program did the echoing itself. Logs its worst lateness."""
import sys, struct, time, os, termios, tty, select
data = open(sys.argv[1], "rb").read(); log = sys.argv[2]; chunks = []; a = 10
while a < len(data):
    t, n = struct.unpack("<QI", data[a:a+12]); chunks.append((t / 1e6, data[a+12:a+12+n])); a += 12 + n
old = termios.tcgetattr(0); tty.setraw(0)
while b"\x01" not in os.read(0, 64): pass
t0 = time.monotonic(); late = 0.0; keys = 0
for t, d in chunks:
    while (left := t0 + t - time.monotonic()) > 0:
        if select.select([0], [], [], left)[0]: keys += len(os.read(0, 4096))
    late = max(late, time.monotonic() - t0 - t)
    while d: d = d[os.write(1, d):]
with open(log, "w") as f: f.write(f"{late} {keys}")
end = time.monotonic() + 3
while time.monotonic() < end:
    if select.select([0], [], [], 0.2)[0]: os.read(0, 4096)
