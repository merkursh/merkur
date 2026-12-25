"""mosh_run.py OUT.jsonl RTT LOSS REPEATS PARALLEL [filter]: each recording through stock mosh behind a delaying UDP proxy."""
import sys, os, pty, time, struct, fcntl, termios, socket, select, heapq, random, subprocess, re, json, tempfile, glob, signal
import multiprocessing as mp
HERE = os.path.dirname(os.path.abspath(__file__)); REC = os.path.join(HERE, "..", "recordings")
def timed(path, at):
    d = open(path, "rb").read(); out = []
    while at < len(d):
        t, n = struct.unpack("<QI", d[at:at+12]); out.append((t / 1e6, d[at+12:at+12+n])); at += 12 + n
    return d, out
def run(job):
    rec, rtt, loss, rep, port = job
    d, chunks = timed(rec, 10); cols, rows = struct.unpack("<HH", d[6:10]); _, keys = timed(rec[:-6] + ".keys", 6)
    tmp = tempfile.mkdtemp(prefix="mosh"); log = tmp + "/late"; rng = random.Random(f"{rec}{loss}{rep}"); one = rtt / 2000
    env = {"PATH": "/usr/bin:/bin", "HOME": tmp, "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "TERM": "xterm-256color", "COLORTERM": "truecolor"}
    pid0, fd0 = pty.fork()
    if pid0 == 0: os.execvpe("mosh-server", ["mosh-server", "new", "-i", "127.0.0.1", "-p", str(port), "-c", "256", "--", sys.executable, os.path.join(HERE, "player.py"), rec, log], env)
    fcntl.ioctl(fd0, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0)); said = b""
    while True:
        try: said += os.read(fd0, 4096)
        except OSError: break
    os.waitpid(pid0, 0); m = re.search(rb"MOSH CONNECT (\d+) (\S+)", said); server = ("127.0.0.1", int(m[1])); srv = re.search(rb"pid = (\d+)", said)
    front = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); front.bind(("127.0.0.1", 0)); back = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); back.bind(("127.0.0.1", 0))
    pid, fd = pty.fork()
    if pid == 0:
        time.sleep(0.2); os.execvpe("mosh-client", ["mosh-client", "127.0.0.1", str(front.getsockname()[1])], {**env, "MOSH_KEY": m[2].decode(), "MOSH_PREDICTION_DISPLAY": "never"})
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    q, n, client, t_open = [], 0, None, time.monotonic(); start = None; k = 0; last = max([chunks[-1][0]] + [t for t, _ in keys]); c = dict(down=0, down_n=0, up=0, up_n=0); worst = 0.0; screen = 0
    while True:
        now = time.monotonic()
        if start is None and now - t_open > 2.5: os.write(fd, b"\x01"); start = now + one
        # Each key leaves one uplink early, so the player gets it at its recorded time.
        while start is not None and k < len(keys) and start + keys[k][0] - one <= now: os.write(fd, keys[k][1]); k += 1
        while q and q[0][0] <= now:
            due, _, to, pkt = heapq.heappop(q); worst = max(worst, now - due); (back if to == "up" else front).sendto(pkt, server if to == "up" else client)
        if start is not None and now > start + last + 1.0: break
        nxt = [now + 0.05] + ([q[0][0]] if q else []) + ([start + keys[k][0] - one] if start is not None and k < len(keys) else []) + ([start + last + 1.0] if start is not None else [t_open + 2.5])
        for s in select.select([front, back, fd], [], [], max(0, min(nxt) - time.monotonic()))[0]:
            if s == fd:
                try: screen += len(os.read(fd, 65536))
                except OSError: pass
                continue
            pkt, src = s.recvfrom(65536); to = "up" if s is front else "down"
            if s is front: client = src
            t = time.monotonic()
            if start is not None and t >= start - one: c[to] += len(pkt); c[to + "_n"] += 1
            if rng.random() * 100 >= loss: n += 1; heapq.heappush(q, (t + one, n, to, pkt))
    time.sleep(0.3)
    try: late, got = open(log).read().split()
    except (OSError, ValueError): late, got = "9", "0"
    for p in [pid] + ([int(srv[1])] if srv else []):
        try: os.kill(p, signal.SIGKILL)
        except ProcessLookupError: pass
    os.close(fd); os.waitpid(pid, 0); subprocess.run(["rm", "-rf", tmp])
    return dict(name=os.path.basename(rec)[:-6], rtt=rtt, loss=loss, rep=rep, late=float(late), proxy_late=worst, keys=len(keys), keys_got=int(got), key_bytes=sum(len(b) for _, b in keys), screen=screen, **c)
def one(job):
    # A run whose player or proxy fell behind measured the machine: run it again.
    for attempt in range(4):
        r = run(job)
        if r["late"] < 0.02 and r["proxy_late"] < 0.02: break
    r["attempts"] = attempt + 1; return r
if __name__ == "__main__":
    out, rtt, loss, reps, par = sys.argv[1], float(sys.argv[2]), float(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5]); only = sys.argv[6] if len(sys.argv) > 6 else ""
    recs = [r for r in sorted(glob.glob(REC + "/*.mzpty")) if any(o in r for o in only.split(","))]
    base = 61000 + random.randrange(500); jobs = [(r, rtt, loss, i, base + j * len(recs) + i) for j, r in enumerate(recs) for i in range(reps)]
    jobs = [(r, a, b, i, base + n) for n, (r, a, b, i, _) in enumerate(jobs)]
    with mp.Pool(par) as p, open(out, "a") as f:
        for r in p.imap_unordered(one, jobs, 1): f.write(json.dumps(r) + "\n"); f.flush()
