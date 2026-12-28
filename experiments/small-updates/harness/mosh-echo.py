#!/usr/bin/env python3
"""Time each typed letter to the screen that shows it, through stock Mosh, predictions off.

A letter is typed every 300 ms into a program that writes back what it is typed. Both directions
lose LOSS_PCT; OUTAGE_S cuts them for that long, ten seconds in. `tools/sim/tests/census.rs`'s
`echo` is the same test of Merkur.

    mosh-echo.py RTT_MS LOSS_PCT SEED OUTAGE_S [KEYS]      one line of JSON
"""
import fcntl, heapq, json, os, pty, random, re, select, socket, struct, subprocess, sys, termios, time, tty

if sys.argv[1] == "play":
    tty.setraw(0)
    while data := os.read(0, 4096):
        os.write(1, data)
    sys.exit()

rtt, loss, seed, outage = float(sys.argv[1]) / 2000, float(sys.argv[2]) / 100, int(sys.argv[3]), float(sys.argv[4])
keys = int(sys.argv[5]) if len(sys.argv) > 5 else 100
STEP, CUT = 0.3, 10.0
env = {"PATH": "/usr/bin:/bin", "HOME": "/nonexistent", "TERM": "xterm-256color", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8",
       "MOSH_PREDICTION_DISPLAY": "never", "MOSH_SERVER_NETWORK_TMOUT": "200"}
out = subprocess.run(["mosh-server", "new", "-i", "127.0.0.1", "-c", "256", "-l", "LANG=C.UTF-8", "--",
                      sys.executable, os.path.abspath(__file__), "play"], env=env, capture_output=True, text=True)
port, key = re.search(r"MOSH CONNECT (\d+) (\S+)", out.stdout).groups()
inner, outer = (socket.socket(socket.AF_INET, socket.SOCK_DGRAM) for _ in range(2))
outer.bind(("127.0.0.1", 0))
inner.connect(("127.0.0.1", int(port)))
pid, fd = pty.fork()
if pid == 0:
    time.sleep(0.1)
    os.execvpe("mosh-client", ["mosh-client", "127.0.0.1", str(outer.getsockname()[1])], {**env, "MOSH_KEY": key})
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
start = time.monotonic() + 4.0
rng, queue, order, client, sent, late, text = random.Random(seed), [], 0, None, 0, [], b""
while len(late) < keys and (now := time.monotonic()) < start + keys * STEP + 140:
    while queue and queue[0][0] <= now:
        _, _, sock, data = heapq.heappop(queue)
        outer.sendto(data, client) if sock is outer else inner.send(data)
    if sent < keys and now >= start + sent * STEP:
        os.write(fd, bytes([97 + sent % 26]))
        sent += 1
    until = min(queue[0][0] if queue else now + 1, start + sent * STEP if sent < keys else now + 1)
    for ready in select.select([inner, outer, fd], [], [], max(0, until - time.monotonic()))[0]:
        at = time.monotonic()
        if ready is fd:
            text += os.read(fd, 1 << 20)
            if at >= start:
                # Mosh's own notice of a silent server is no echo, and neither is a control sequence.
                plain = re.sub(rb"mosh: .*?\)|\x1b\][^\x07]*\x07|\x1b\[[0-9;?]*[A-Za-z]|\x1b[()].|\x1b[=>78]", b"", text)
                want = bytes(97 + n % 26 for n in range(len(late), sent))
                for letter in plain:
                    if want and letter == want[0]:
                        want = want[1:]
                        late.append((at - start, at - start - len(late) * STEP))
            text = b""
            continue
        if ready is inner:
            data = inner.recv(65536)
        else:
            data, client = outer.recvfrom(65536)
        cut = at >= start and (rng.random() < loss or (outage and CUT <= at - start < CUT + outage))
        if not cut:
            order += 1
            heapq.heappush(queue, (at + rtt, order, outer if ready is inner else inner, data))
os.kill(pid, 9)
os.waitpid(pid, 0)
healed = CUT + outage
tail = late[int(healed / STEP)][0] - healed if outage and len(late) > healed / STEP else None
some = sorted(1000 * key[1] for key in late)
at = lambda share: round(some[int((len(some) - 1) * share)], 1)
print(json.dumps({"echo": "mosh", "rtt": round(rtt * 2000), "loss": round(loss * 100), "seed": seed, "outage": outage,
                  "shown": len(late), "p50": at(.5), "p95": at(.95), "p99": at(.99), "max": at(1),
                  "recovered_ms": tail and round(1000 * tail)}))
