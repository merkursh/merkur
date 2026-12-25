#!/usr/bin/env python3
"""Replay one recording inside stock Mosh and count its UDP payload bytes.

mosh-client <-> this proxy (half the RTT each way, seeded downstream loss) <-> mosh-server,
which runs this same file as a player: it writes the recorded chunks at their times and
discards what it is sent. The recorded keys are typed into mosh-client half an RTT before
their recorded time, so Mosh sends and acknowledges them as it would. Only traffic from the
first recorded instant to 1.5 s after the last is counted.

    mosh.py RECORDING.mzpty RTT_MS LOSS_PCT SEED      one line of JSON
"""
import fcntl, heapq, json, os, pty, random, re, select, socket, struct, subprocess, sys, termios, time, tty


def load(path, magic):
    data = open(path, "rb").read()
    assert data[:6] == magic
    size, at, out = struct.unpack_from("<HH", data, 6), 10, []
    while at < len(data):
        t, n = struct.unpack_from("<QI", data, at)
        out.append((t / 1e6, data[at + 12:at + 12 + n]))
        at += 12 + n
    return size, out


def play(path, start, late_path):
    tty.setraw(0)
    _, chunks = load(path, b"MZPTY1")
    late = 0.0
    for at, data in chunks:
        while True:
            wait = start + at - time.monotonic()
            if wait <= 0:
                break
            # The kernel may end a wait late by a thousandth of its length.
            if select.select([0], [], [], min(wait, 1.0))[0]:
                os.read(0, 65536)
        late = max(late, time.monotonic() - start - at)
        while data:
            data = data[os.write(1, data):]
    with open(late_path, "w") as f:
        f.write(str(late))
    time.sleep(3)


def main():
    path, rtt, loss, seed = sys.argv[1], float(sys.argv[2]) / 2000, float(sys.argv[3]) / 100, int(sys.argv[4])
    (cols, rows), chunks = load(path, b"MZPTY1")
    _, keys = load(path[:-5] + "keys", b"MZKEY1")
    env = {"PATH": "/usr/bin:/bin", "HOME": "/nonexistent", "TERM": "xterm-256color", "COLORTERM": "truecolor",
           "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "MOSH_PREDICTION_DISPLAY": "never", "MOSH_SERVER_NETWORK_TMOUT": "20"}
    start = time.monotonic() + 4.0
    late_path = f"/tmp/mosh-late-{os.getpid()}"
    out = subprocess.run(["mosh-server", "new", "-i", "127.0.0.1", "-c", "256", "-l", "LANG=C.UTF-8", "--",
                          sys.executable, os.path.abspath(__file__), "play", path, str(start), late_path],
                         env=env, capture_output=True, text=True)
    port, key = re.search(r"MOSH CONNECT (\d+) (\S+)", out.stdout).groups()
    inner, outer = (socket.socket(socket.AF_INET, socket.SOCK_DGRAM) for _ in range(2))
    outer.bind(("127.0.0.1", 0))
    inner.connect(("127.0.0.1", int(port)))
    pid, fd = pty.fork()
    if pid == 0:
        time.sleep(0.1)
        os.execvpe("mosh-client", ["mosh-client", "127.0.0.1", str(outer.getsockname()[1])], {**env, "MOSH_KEY": key})
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    rng, queue, order, client = random.Random(seed), [], 0, None
    end = start + max(chunks[-1][0], keys[-1][0] if keys else 0) + 1.5
    typed = [(start + at - rtt, data) for at, data in keys]
    count = {"down": 0, "down_packets": 0, "up": 0, "up_packets": 0, "lost": 0, "screens": 0}
    sizes, shown_at = [], 0.0
    while (now := time.monotonic()) < end:
        while queue and queue[0][0] <= now:
            _, _, sock, data = heapq.heappop(queue)
            outer.sendto(data, client) if sock is outer else inner.send(data)
        while typed and typed[0][0] <= now:
            os.write(fd, typed.pop(0)[1])
        until = min(end, queue[0][0] if queue else end, typed[0][0] if typed else end)
        for ready in select.select([inner, outer, fd], [], [], max(0, until - time.monotonic()))[0]:
            at = time.monotonic()
            if ready is fd:
                os.read(fd, 1 << 20)
                if at >= start:
                    count["screens"] += at - shown_at > 0.001
                    shown_at = at
                continue
            down = ready is inner
            if down:
                data = inner.recv(65536)
            else:
                data, client = outer.recvfrom(65536)
            if at >= start:
                way = "down" if down else "up"
                count[way] += len(data)
                count[way + "_packets"] += 1
                if down:
                    sizes.append(len(data))
                if down and rng.random() < loss:
                    count["lost"] += 1
                    continue
            order += 1
            heapq.heappush(queue, (at + rtt, order, outer if down else inner, data))
    os.kill(pid, 9)
    os.waitpid(pid, 0)
    late = float(open(late_path).read()) if os.path.exists(late_path) else 9.0
    if os.path.exists(late_path):
        os.remove(late_path)
    print(json.dumps({"name": os.path.basename(path)[:-6], "rtt": round(rtt * 2000), "loss": round(loss * 100), "seed": seed,
                      **count, "smallest": min(sizes, default=0), "late_ms": round(late * 1000, 1)}))


if __name__ == "__main__":
    if sys.argv[1] == "play":
        play(sys.argv[2], float(sys.argv[3]), sys.argv[4])
    else:
        main()
