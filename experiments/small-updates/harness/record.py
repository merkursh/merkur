"""Record a program under a PTY with scripted keys at natural timing.
Writes NAME.mzpty (MZPTY1 output) and NAME.keys (MZKEY1: u64 us, u32 len, bytes per key).
usage: record.py OUTDIR eval|train [name-filter]"""
import sys, os, pty, time, struct, fcntl, termios, select, random, subprocess, tempfile, shutil, threading, signal
HERE = os.path.dirname(os.path.abspath(__file__)); APPS = os.path.join(HERE, "apps.py")
outdir, which = sys.argv[1], sys.argv[2]; only = sys.argv[3] if len(sys.argv) > 3 else ""
TRAIN = which == "train"
def natural(rng, text, mean=0.17, start=1.2, burst=False):
    """Key times: lognormal gaps, longer after spaces and Enter. BACKSPACE is \\x7f."""
    t, keys = start, []
    for ch in text:
        keys.append((t, ch.encode()))
        g = rng.lognormvariate(0, 0.45) * mean
        if ch == " ": g += rng.random() * mean * 0.8
        if ch == "\r": g += 0.7 + rng.random() * 0.8
        if burst and rng.random() < 0.25: g *= 0.25
        t += max(0.012, g)
    return keys
def typo(rng, text, p=0.05):
    out = ""
    for ch in text:
        if ch.isalpha() and rng.random() < p: out += rng.choice("etaoinsr") + "\x7f"
        out += ch
    return out
CMDS = ["ls -ago\r", "echo hello world, this is a test of typing\r", "git status\r", "cat notes.txt | grep -n total | sort\r",
        "for i in 1 2 3; do echo item $i; done\r", "cd src && ls\r", "wc -l *.py; cd ..\r", "echo \"the quick brown fox jumps over the lazy dog\"\r"]
TCMDS = ["pwd\r", "mkdir -p build/out && touch build/out/log\r", "find . -name '*.txt' | head\r", "echo configure the server before restarting it\r",
         "history | tail -3\r", "grep -rn import src | wc -l\r", "date +%Y\r", "printf 'alpha\\nbeta\\n' | sort -r\r"]
PROSE = "The parser reads one record at a time and keeps only the fields it needs.\nWhen a line is too long, it is split at the last space before the limit.\nErrors are counted and reported at the end, never in the middle of the output."
TPROSE = "Every request gets an identifier that is logged with its result.\nIf the queue is full the caller waits, and a warning is written once per minute.\nRestarting the worker drains the queue first so that nothing is lost."
RU = ["echo привет, мир, это проверка набора текста\r", "echo сегодня хорошая погода и мы идём гулять\r", "ls\r", "echo программа работает быстро и без ошибок\r"]
TRU = ["echo новая строка для обучения модели\r", "echo когда сервер запущен, можно продолжать\r", "date +%Y\r", "echo завтра будет другой день\r"]
FAST = "the committee agreed that the report should be finished before the end of the week and sent to everyone who had asked for a copy so that they could read it in time for the next meeting where the budget would be discussed again in more detail "
TFAST = "a small change in the way we store these values makes the whole program easier to read and it also removes the need for the second pass that nobody liked because it was slow and hard to test on the older machines in the back room "
def jobs():
    r = lambda n: random.Random((7000 if TRAIN else 100) + n)
    c, p, ru, f = (TCMDS, TPROSE, TRU, TFAST) if TRAIN else (CMDS, PROSE, RU, FAST)
    s = "2" if TRAIN else "1"
    bash = ["bash", "--norc", "--noprofile", "-i"]; app = lambda k, secs: [sys.executable, APPS, k, str(secs), s]
    a = r(1); yield "light_bash_typing", bash, natural(a, "".join(typo(a, x) for x in c)), 1.5
    a = r(2); yield "light_nvim_insert", ["nvim", "-u", "NONE", "-i", "NONE", "new.txt"], natural(a, "i" + typo(a, p.replace("\n", "\r"))) , 1.5
    a = r(3); mot = [a.choice(["j", "j", "k", "l", "l", "l", "h", "w", "w", "b", "e", "0", "$", "}", "{"]) for _ in range(150)]
    yield "light_vim_motions", ["nvim", "-u", "NONE", "-i", "NONE", "src/lib.py"], natural(a, "".join(mot), 0.2), 1.0
    a = r(4); yield "light_password", app("password", 30), natural(a, ("Tr4inS3t!x9\rblue-kettle-7\r" if TRAIN else "hunter2-made-up\rcorrect horse 42\rnot.a.real.pw\r"), 0.2), 1.0
    a = r(5); yield "light_fast_typist", bash, natural(a, "echo " + f + "\r" + "echo " + f[:120] + "\r", 0.085, burst=True), 1.0
    yield "light_spinner", app("spinner", 25), [], 0.5
    yield "light_status_clock", app("status", 30), [], 0.5
    a = r(8); yield "light_tui_input", app("tuibox", 32), natural(a, typo(a, "please refactor the parser module and add tests\rthen update the readme with the new options\r" if not TRAIN else "explain how the cache works and why it is slow\rfix the failing build first\r"), 0.19), 0.5
    yield "light_idle_prompt", bash, [], 60.0
    a = r(10); yield "light_cyrillic", bash, natural(a, "".join(typo(a, x) if x.startswith("echo") else x for x in ru), 0.18), 1.5
    a = r(11); yield "heavy_gitlog_less", ["git", "log", "-p", "--color=always"], natural(a, " " * 14 + "j" * 40 + "b" * 5 + "/def\r" + "nnn" + "q", 0.22), 0.5
    yield "heavy_bat", ["batcat", "--paging=never", "--color=always", "src/lib.py"], [], 0.5
    yield "heavy_btop", ["btop"], [(12.0, b"q")], 0.5
    yield "heavy_flood", app("flood", 6), [], 0.5
    yield "heavy_gradient", app("gradient", 6), [], 0.5
def project(home):
    import textwrap as tw
    d = os.path.join(home, "project"); os.makedirs(d + "/src")
    lib = open(tw.__file__).read(); alt = open(shutil.__file__).read()
    g = lambda *a: subprocess.run(["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", *a], cwd=d, check=True, capture_output=True, env={**os.environ, "HOME": home, "GIT_AUTHOR_DATE": "2024-01-01T00:00:00Z", "GIT_COMMITTER_DATE": "2024-01-01T00:00:00Z", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"})
    g("init", "-q", "-b", "main"); lines = [l for l in (alt if TRAIN else lib).splitlines(True) if '@' not in l and 'Written by' not in l and 'Copyright' not in l and 'root' not in l]; rng = random.Random(5)
    open(d + "/notes.txt", "w").write("".join(f"entry {i} total {i*37%101}\n" for i in range(12)))
    for n in range(12):
        for _ in range(12): lines[rng.randrange(len(lines))] = f"    value_{rng.randrange(999)} = compute({n}, 'step')\n"
        open(d + "/src/lib.py", "w").write("".join(lines)); g("add", "."); g("commit", "-qm", f"Change {n}: adjust compute steps")
    return d
def run(name, argv, keys, tail, cols, rows, path):
    tmp = tempfile.mkdtemp(prefix="rec"); home = os.path.join(tmp, "dev"); os.makedirs(home); cwd = project(home)
    env = {"HOME": home, "PATH": "/usr/bin:/bin:/usr/local/bin", "TERM": "xterm-256color", "COLORTERM": "truecolor", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8",
           "PS1": "\\[\\e[32m\\]dev@box\\[\\e[0m\\]:\\[\\e[34m\\]\\W\\[\\e[0m\\]$ ", "GIT_CONFIG_NOSYSTEM": "1", "LESS": "R", "USER": "dev", "HISTFILE": "/dev/null"}
    pid, fd = pty.fork()
    if pid == 0:
        time.sleep(0.15); os.chdir(cwd); os.execvpe(argv[0], argv, env)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    t0 = time.monotonic(); out, ink, k = [], [], 0; end = None
    while True:
        now = time.monotonic() - t0
        while k < len(keys) and keys[k][0] <= now:
            os.write(fd, keys[k][1]); ink.append((int((time.monotonic() - t0) * 1e6), keys[k][1])); k += 1
        if k == len(keys) and end is None and (keys or tail >= 10): end = now + tail
        if end is not None and now >= end: break
        if now > 100: break
        wait = min(0.05, keys[k][0] - now) if k < len(keys) else 0.05
        if select.select([fd], [], [], max(0, wait))[0]:
            try: data = os.read(fd, 65536)
            except OSError: break
            if not data: break
            out.append((int((time.monotonic() - t0) * 1e6), data))
    try: os.kill(pid, signal.SIGKILL)
    except ProcessLookupError: pass
    os.close(fd); os.waitpid(pid, 0); shutil.rmtree(tmp, ignore_errors=True)
    with open(path + ".mzpty", "wb") as f:
        f.write(b"MZPTY1" + struct.pack("<HH", cols, rows))
        for t, d in out: f.write(struct.pack("<QI", t, len(d)) + d)
        if tail >= 10: f.write(struct.pack("<QI", int(end * 1e6), 0))
    with open(path + ".keys", "wb") as f:
        f.write(b"MZKEY1")
        for t, d in ink: f.write(struct.pack("<QI", t, len(d)) + d)
    print(f"{name} {cols}x{rows}: {len(out)} chunks {sum(len(d) for _, d in out)} bytes {len(ink)} keys", flush=True)
import multiprocessing as mp
if __name__ == "__main__":
    os.makedirs(outdir, exist_ok=True); ps = []
    for cols, rows in ((120, 40), (200, 60)):
        for name, argv, keys, tail in jobs():
            if any(o in name for o in only.split(',')):
                ps.append((name.startswith("heavy"), mp.Process(target=run, args=(name, argv, keys, tail, cols, rows, f"{outdir}/{name}_{cols}x{rows}"))))
    for h in (False, True):  # the heavy ones run after, so they do not disturb typing times
        for hv, p in ps:
            if hv == h: p.start()
        for hv, p in ps:
            if hv == h: p.join()
