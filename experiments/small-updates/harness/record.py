#!/usr/bin/env python3
"""Record one scripted program under a PTY, at natural timing.

Writes NAME.mzpty (what the program wrote; "MZPTY1", u16 cols, u16 rows, then
u64 microseconds, u32 length, bytes) and NAME.keys (what was typed; "MZKEY1"
and the same record shape), little-endian. The program runs with a made-up
user, host and home, so nothing of the recording machine reaches the file.

    record.py OUT_DIR SCENARIO COLSxROWS [SEED]
"""
import fcntl, os, pty, random, select, struct, subprocess, sys, termios, time

HERE = os.path.dirname(os.path.abspath(__file__))
PS1 = r"\[\e[1;32m\]dev@box\[\e[0m\]:\[\e[1;34m\]\w\[\e[0m\]$ "


class Typist:
    """Human-shaped gaps: log-normal between keys, longer at word ends."""

    def __init__(self, seed, median=0.13, sigma=0.35, burst=0.0):
        self.rng, self.median, self.sigma, self.burst = random.Random(seed), median, sigma, burst
        self.events, self.at, self.fast = [], 1.0, 0

    def wait(self, seconds):
        self.at += seconds
        return self

    def key(self, data, gap=None):
        if gap is None:
            gap = self.median * self.rng.lognormvariate(0, self.sigma)
            if self.fast > 0:
                self.fast -= 1
                gap *= 0.45
            elif self.rng.random() < self.burst:
                self.fast = self.rng.randint(4, 12)
        self.at += gap
        self.events.append((self.at, data if isinstance(data, bytes) else data.encode()))
        return self

    def text(self, text, typos=0.0):
        for ch in text:
            if typos and ch.isalpha() and self.rng.random() < typos:
                self.key(self.rng.choice("asdfghjklertuio"))
                self.wait(0.18).key(b"\x7f")
            self.key(ch)
            if ch == " " and self.rng.random() < 0.2:
                self.wait(self.rng.uniform(0.1, 0.5))
        return self

    def line(self, text, typos=0.0, after=0.8):
        self.text(text, typos).key(b"\r", 0.25)
        return self.wait(after)


UP, DOWN, RIGHT, LEFT = b"\x1b[A", b"\x1b[B", b"\x1b[C", b"\x1b[D"


def bash_typing(t):
    t.line("ls", 0)
    t.line("cat notes.txt | head -5", 0.05)
    t.line("grep -n retry src/client.py", 0.06)
    t.text("git statsu").wait(0.4)
    for _ in range(2):
        t.key(b"\x7f")
    t.text("us").key(b"\r").wait(0.8)
    t.line("echo \"release notes for the next build\" >> notes.txt", 0.05)
    t.text("wc -l src/server.py").wait(0.3)
    for _ in range(9):
        t.key(LEFT, 0.06)
    t.text("lib/").wait(0.2).key(b"\x05").key(b"\r").wait(0.6)
    t.key(UP).wait(0.4).key(UP).wait(0.4).key(b"\x03").wait(0.5)
    t.line("for name in alpha beta gamma; do echo \"$name ready\"; done", 0.05)
    t.line("python3 src/report.py --since monday --limit 20", 0.05)
    t.line("sort notes.txt | uniq -c | sort -rn | head -3", 0.04, 1.5)


def fast_typist(t):
    t.line("cat > draft.txt")
    t.line("the quick update went out this morning and nobody noticed anything unusual about it", 0.02, 0.1)
    t.line("we should still write down what changed, why it changed and who has to know", 0.02, 0.1)
    t.line("the second part is harder because the old numbers were taken on another machine", 0.02, 0.1)
    t.line("so please run them again before the meeting and send me the table when it is done", 0.02, 0.1)
    t.line("if it takes longer than an hour then stop and we will look at it together tomorrow", 0.02, 0.1)
    t.key(b"\x04").wait(1.0)


def cyrillic(t):
    t.line("cat > заметки.txt")
    t.line("сегодня утром мы проверили новую сборку и всё прошло спокойно", 0, 0.3)
    t.line("нужно записать, что изменилось и кому об этом сказать", 0, 0.3)
    t.line("вторую часть лучше отложить до завтра, потому что цифры старые", 0, 0.3)
    t.key(b"\x04").wait(0.5)
    t.line("grep утром заметки.txt", 0, 0.8)
    t.line("echo \"готово\" >> заметки.txt", 0, 1.0)


def nvim_insert(t):
    t.wait(1.0).key("G").wait(0.3).key("o").wait(0.3)
    t.text("def retry(call, attempts=3):", 0.03).key(b"\r")
    t.text("    for attempt in range(attempts):").key(b"\r")
    t.text("try:", 0.0).key(b"\r")
    t.text("    return call()").key(b"\r")
    t.key(b"\x7f", 0.2)
    t.text("except TimeoutError as error:", 0.04).key(b"\r")
    t.text("    last = error").key(b"\r")
    t.key(b"\x1b", 0.3).wait(0.8).key("k").key("k").key("A").wait(0.3)
    t.text("  # one more round", 0.05)
    t.key(b"\x1b", 0.3).wait(0.6).text(":w").key(b"\r").wait(0.8)
    t.key("G").key("o").text("print(retry(lambda: 42))", 0.04).key(b"\x1b", 0.3).wait(1.0)


def vim_motions(t):
    t.median = 0.16
    t.wait(1.0)
    for burst in ("jjjjjjj", "wwwww", "bbb", "kkkk", "$", "0", "llllll", "}", "}", "{", "fe", ";", ";",
                  "jjjjjj", "eeee", "^", "hhh", "G", "gg", "jjjjjjjjjj", "wwww", "%", "kkk", "ll"):
        for ch in burst:
            t.key(ch)
        t.wait(t.rng.uniform(0.2, 0.7))
    for _ in range(12):
        t.key(DOWN, 0.05)
    for _ in range(10):
        t.key(RIGHT, 0.05)
    t.wait(1.0)


def password(t):
    t.line("python3 login.py", 0, 0.6)
    t.line("correct-horse-battery", 0, 1.2)
    t.line("python3 login.py", 0, 0.6)
    t.line("Tr0ub4dor-and-3-more", 0, 1.2)


def tui_input(t):
    t.wait(1.0)
    t.line("please add a retry around the upload call and keep the old error text", 0.03, 5.0)
    t.line("now run the tests again and show me the first failure", 0.03, 5.0)
    t.text("looks good, thanks", 0.03).wait(1.0).key(b"\x03").wait(0.5)


def quiet(seconds):
    def script(t):
        t.at = seconds
    return script


def idle(t):
    t.text("ls").key(b"\r")
    t.at = 60.0


def less_log(t):
    t.wait(1.0)
    for _ in range(14):
        t.key(" ", 0.6)
    for _ in range(25):
        t.key("j", 0.09)
    for _ in range(4):
        t.key("b", 0.5)
    t.wait(0.5).key("q")


# The training set types other text into other programs, with other seeds.
def train_shell(t):
    t.line("pwd | wc -c", 0.03)
    t.line("mkdir -p build/output && touch build/output/log", 0.05)
    t.line("find . -name '*.py' | sort | head", 0.05)
    t.line("tail -n 3 notes.txt", 0.05)
    t.text("make tset").key(b"\x7f").key(b"\x7f").key(b"\x7f").text("est").key(b"\r").wait(0.8)
    t.line("export LEVEL=debug; env | grep LEVEL", 0.04)
    t.line("diff notes.txt src/client.py | head -12", 0.05)
    t.key(UP).key(UP).key(DOWN).key(b"\x15").wait(0.4)
    t.line("printf '%s\\n' one two three | tac", 0.05, 1.0)


def train_repl(t):
    t.wait(0.5)
    t.line("import math, statistics", 0.03)
    t.line("values = [math.sqrt(n) for n in range(12)]", 0.04)
    t.line("statistics.mean(values)", 0.03)
    t.line("print('{:.3f}'.format(max(values)))", 0.04)
    t.line("[round(v, 1) for v in values if v > 2]", 0.04)
    t.line("exit()", 0, 0.5)


def train_vim(t):
    t.wait(1.0)
    for ch in "jjjjllllwwbb":
        t.key(ch)
    t.key("O").text("# keep this helper small, it runs on every request", 0.04).key(b"\x1b", 0.3)
    for ch in "jjjj0wwdwx":
        t.key(ch)
    t.key("i").text("total = ", 0.0).key(b"\x1b", 0.3).text("Go")
    t.text("def summary(rows):", 0.03).key(b"\r").text("    return len(rows), sum(rows)").key(b"\x1b", 0.3)
    t.text("kkkk$bbb").wait(1.0)


def train_fast(t):
    t.line("cat > minutes.txt")
    t.line("everyone agreed that the first draft was too long and that the order of the chapters is wrong", 0.02, 0.1)
    t.line("move the summary up, cut the history, and keep only the three charts people asked for", 0.02, 0.1)
    t.line("nobody has read the appendix yet so leave it alone until someone complains", 0.02, 0.1)
    t.key(b"\x04").wait(0.6)


def train_accents(t):
    t.line("cat > carta.txt")
    t.line("mañana por la mañana revisaremos la versión que llegó ayer, según el índice", 0, 0.2)
    t.line("größere Änderungen müssen wir später prüfen", 0, 0.2)
    t.line("αύριο θα δούμε τα υπόλοιπα", 0, 0.2)
    t.key(b"\x04").wait(0.5)


def train_form(t):
    t.wait(1.0)
    t.line("Alex Example", 0.03, 0.5)
    t.line("12 Sample Street", 0.03, 0.5)
    t.line("call before noon if possible", 0.03, 1.5)
    t.key(b"\x03").wait(0.4)


BASH = ["bash", "--noprofile", "--norc", "-i"]
SCREENS = HERE + "/screens.py"
SCENARIOS = {
    "bash-typing": (BASH, bash_typing, {}),
    "nvim-insert": (["nvim", "-u", "vimrc", "src/client.py"], nvim_insert, {}),
    "vim-motions": (["vim", "-u", "vimrc", "src/server.py"], vim_motions, {}),
    "password": (BASH, password, {}),
    "fast-typist": (BASH, fast_typist, {"median": 0.095, "burst": 0.12}),
    "spinner": (["python3", SCREENS, "spinner", "30"], quiet(31), {}),
    "status-clock": (["python3", SCREENS, "status", "40"], quiet(41), {}),
    "tui-input": (["python3", SCREENS, "agent"], tui_input, {}),
    "idle-prompt": (BASH, idle, {}),
    "cyrillic": (BASH, cyrillic, {"median": 0.15}),
    "heavy-gitlog": (["sh", "-c", "exec less -R history.txt"], less_log, {}),
    "heavy-bat": (["sh", "-c", "cat big.py | batcat -l python --color=always --paging=never --style=numbers,grid"], quiet(3), {}),
    "heavy-btop": (["btop"], quiet(20), {}),
    "heavy-flood": (["python3", SCREENS, "flood"], quiet(4), {}),
    "heavy-gradient": (["python3", SCREENS, "gradient", "3"], quiet(4), {}),
    "train-shell": (BASH, train_shell, {}),
    "train-repl": (["python3", "-q"], train_repl, {}),
    "train-vim": (["vim", "-u", "vimrc", "src/report.py"], train_vim, {}),
    "train-fast": (BASH, train_fast, {"median": 0.1, "burst": 0.12}),
    "train-accents": (BASH, train_accents, {"median": 0.16}),
    "train-progress": (["python3", SCREENS, "progress", "25"], quiet(26), {}),
    "train-dots": (["python3", SCREENS, "dots", "20"], quiet(21), {}),
    "train-monitor": (["python3", SCREENS, "monitor", "30"], quiet(31), {}),
    "train-form": (["python3", SCREENS, "form"], train_form, {}),
}


def make_home(home):
    os.makedirs(home + "/demo/src/lib")
    words = "queue worker shard index reader writer token frame batch cursor".split()
    rng = random.Random(5)
    with open(home + "/demo/notes.txt", "w") as f:
        f.writelines(f"{n}. check the {rng.choice(words)} before the {rng.choice(words)}\n" for n in range(1, 30))
    def module(name, count, seed):
        rng = random.Random(seed)
        out = ['"""Example module used only for recordings."""', "import time", ""]
        for n in range(count):
            a, b = rng.choice(words), rng.choice(words)
            out += [f"def {a}_{b}_{n}({a}, retry={rng.randint(1, 9)}):", f'    """Move one {a} to the {b}."""',
                    f"    if {a} is None:", f"        return {rng.randint(10, 999)}",
                    f"    for {b} in range(retry):", f"        time.sleep(0.{rng.randint(1, 9)})  # wait for the {b}",
                    f"    return {a} * {rng.randint(2, 40)}", ""]
        with open(home + "/demo/" + name, "w") as f:
            f.write("\n".join(out))
    module("src/client.py", 6, 1)
    module("src/server.py", 14, 2)
    module("src/lib/server.py", 14, 2)
    module("src/report.py", 8, 3)
    module("big.py", 260, 4)
    with open(home + "/demo/src/report.py", "a") as f:
        f.write("\nif __name__ == '__main__':\n    for n in range(6):\n        print(f'week {n}: {n * 37 % 11} open, {n * 53 % 17} closed')\n")
    with open(home + "/demo/login.py", "w") as f:
        f.write("import getpass\nsecret = getpass.getpass('Password: ')\nprint('Signed in.' if len(secret) > 8 else 'Try again.')\n")
    with open(home + "/demo/Makefile", "w") as f:
        f.write("test:\n\t@echo 12 passed, 1 skipped\n")
    with open(home + "/demo/vimrc", "w") as f:
        f.write("syntax on\nset number ruler showcmd laststatus=2 shiftwidth=4 expandtab autoindent noswapfile\n")
    env = {"HOME": home, "PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_DATE": "2024-01-01T00:00:00Z", "GIT_COMMITTER_DATE": "2024-01-01T00:00:00Z"}
    run = lambda *a: subprocess.run(["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "-c", "commit.gpgsign=false", *a],
                                    cwd=home + "/demo", env=env, check=True, capture_output=True)
    run("init", "-q", "-b", "main")
    run("add", "src/client.py")
    run("commit", "-qm", "Start the client")
    for step, name in enumerate(["src/server.py", "src/report.py", "big.py", "notes.txt", "Makefile"]):
        run("add", name)
        run("commit", "-qm", f"Step {step + 1}: add {name}")
    for step in range(12):
        path = home + "/demo/" + ["big.py", "src/server.py", "src/client.py"][step % 3]
        lines = open(path).read().split("\n")
        for _ in range(10):
            at = rng.randrange(3, len(lines))
            lines[at] = lines[at].replace("return", f"return {rng.randint(1, 9)} +").replace("wait for", "then wait for")
        lines.insert(rng.randrange(3, len(lines)), f"# revision {step + 2}")
        with open(path, "w") as f:
            f.write("\n".join(lines))
        run("commit", "-qam", f"Tune the {rng.choice(words)} path")
    log = subprocess.run(["git", "log", "-p", "--color=always", "--format=%C(yellow)commit %h%C(reset)%n%n    %s%n"], cwd=home + "/demo", env=env, check=True, capture_output=True)
    open(home + "/demo/history.txt", "wb").write(log.stdout)


def main():
    out, name, size = sys.argv[1:4]
    seed = int(sys.argv[4]) if len(sys.argv) > 4 else sum(name.encode())
    cols, rows = map(int, size.split("x"))
    argv, script, opts = SCENARIOS[name]
    typist = Typist(seed + cols, **opts)
    script(typist)
    home = os.environ["RECORD_HOME"] + f"/{name}-{size}/home"
    make_home(home)
    env = {"HOME": home, "USER": "dev", "LOGNAME": "dev", "SHELL": "/bin/bash", "PATH": "/usr/local/bin:/usr/bin:/bin",
           "TERM": "xterm-256color", "COLORTERM": "truecolor", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "TZ": "UTC",
           "PS1": PS1, "HISTFILE": "/dev/null", "PYTHON_HISTORY": "/dev/null"}
    pid, fd = pty.fork()
    if pid == 0:
        time.sleep(0.05)  # the size is set by then
        os.chdir(home + "/demo")
        os.execvpe(argv[0], argv, env)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    start = time.monotonic()
    stem = f"{out}/{name}-{size}"
    pty_file, key_file = open(stem + ".mzpty", "wb"), open(stem + ".keys", "wb")
    pty_file.write(b"MZPTY1" + struct.pack("<HH", cols, rows))
    key_file.write(b"MZKEY1" + struct.pack("<HH", cols, rows))
    pending, end = list(typist.events), typist.at + 0.5
    while True:
        now = time.monotonic() - start
        if now >= end:
            break
        while pending and pending[0][0] <= now:
            data = pending.pop(0)[1]
            try:
                os.write(fd, data)
            except OSError:
                pending = []
                break
            key_file.write(struct.pack("<QI", int((time.monotonic() - start) * 1e6), len(data)) + data)
        until = min(end, pending[0][0] if pending else end) - (time.monotonic() - start)
        if select.select([fd], [], [], max(0, until))[0]:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            pty_file.write(struct.pack("<QI", int((time.monotonic() - start) * 1e6), len(chunk)) + chunk)
    # An empty last record says how long the session ran.
    pty_file.write(struct.pack("<QI", int((time.monotonic() - start) * 1e6), 0))
    pty_file.close()
    key_file.close()
    try:
        os.kill(pid, 9)
    except ProcessLookupError:
        pass


if __name__ == "__main__":
    main()
