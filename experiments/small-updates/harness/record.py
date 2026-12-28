#!/usr/bin/env python3
"""Record one scripted program under a PTY, at natural timing.

Writes NAME.mzpty (what the program wrote; "MZPTY1", u16 cols, u16 rows, then
u64 microseconds, u32 length, bytes) and NAME.keys (what was typed; "MZKEY1"
and the same record shape), little-endian. The program runs with a made-up
user, host and home, so nothing of the recording machine reaches the file.

    record.py OUT_DIR SCENARIO COLSxROWS [SEED]
"""
import fcntl, os, pty, random, select, shutil, struct, subprocess, sys, termios, time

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


# More programs for the MZ prior: `train-` ones are trained on, `held-` ones only choose between models.
def presses(*steps):
    """Keys by name or as text, each step `(keys, gap, pause after)`."""
    names = {"up": UP, "down": DOWN, "left": LEFT, "right": RIGHT, "enter": b"\r", "esc": b"\x1b", "tab": b"\t", "appdown": b"\x1bOB", "appright": b"\x1bOC",
             "pgdn": b"\x1b[6~", "pgup": b"\x1b[5~", "f3": b"\x1bOR", "f4": b"\x1bOS", "f9": b"\x1b[20~", "f10": b"\x1b[21~"}

    def script(t):
        t.wait(1.0)
        for keys, gap, pause in steps:
            for key in ([names[keys[1:]]] if keys[1:] in names else keys):
                t.key(key, gap)
            t.wait(pause)
        t.wait(0.5)
    return script


def times(count, step):
    return [step] * count


def train_tools(t):
    t.line("ls -la --color=always", 0, 1.0)
    t.line("tree -C ..", 0, 1.0)
    t.line("make test", 0, 0.8)
    t.line("python3 -m pytest -q --color=yes -p no:cacheprovider tests", 0.02, 4.0)
    t.line("grep -rn --color=always retry src | head -30", 0.02, 1.0)
    t.line("colordiff -u src/server.py src/client.py | head -60", 0.02, 1.0)
    t.line("cc -fdiagnostics-color=always -Wall -c bad.c", 0, 1.5)
    t.line("hexyl notes.txt | head -40", 0, 1.0)


def train_sql(t):
    t.line("sqlite3 -box stock.db", 0, 0.8)
    t.line("select * from parts limit 12;", 0.02, 0.8)
    t.line("select kind, count(*), avg(price) from parts group by kind;", 0.02, 0.8)
    t.line(".mode table", 0, 0.4)
    t.line("select name, price from parts where price > 50 order by price desc limit 20;", 0.02, 1.0)
    t.line(".quit", 0, 0.5)


def train_emacs(t):
    t.wait(2.0)
    for _ in range(12):
        t.key(b"\x0e", 0.12)
    t.key(b"\x05").key(b"\r").text("limit = 40  # keep it low", 0.03).key(b"\r").wait(0.5)
    for _ in range(4):
        t.key(b"\x16", 0.6)
    t.key(b"\x13").text("reader", 0).wait(0.5).key(b"\x13", 0.4).key(b"\x13", 0.4).key(b"\r").wait(0.4)
    t.key(b"\x18", 0.2).key("2", 0.2).key(b"\x18", 0.4).key("o", 0.2)
    for _ in range(3):
        t.key(b"\x16", 0.6)
    t.wait(1.0)


def train_tmux(t):
    t.wait(1.0)
    t.line("ls --color=always src", 0, 0.6)
    t.key(b"\x02", 0.2).key("%", 0.2).wait(1.0)
    t.line("head -30 src/server.py", 0.02, 0.8)
    t.key(b"\x02", 0.2).key('"', 0.2).wait(1.0)
    t.line("for n in 1 2 3 4 5 6; do echo step $n of 6; sleep 0.4; done", 0.02, 3.0)
    t.key(b"\x02", 0.2).key(LEFT, 0.2).wait(0.4)
    t.line("git log --oneline --color=always | cat", 0.02, 1.0)


def held_tools(t):
    t.line("git diff --stat --color=always HEAD~6 | cat", 0.02, 1.0)
    t.line("git show --color=always HEAD | delta --paging=never --line-numbers", 0.02, 1.2)
    t.line("jq -C . data.json | head -50", 0.02, 1.0)
    t.line("python3 -m unittest -v tests/test_words.py 2>&1 | tail -20", 0.02, 2.0)
    t.line("column -t notes.txt | head -20", 0.02, 0.8)
    t.line("cal -y 2024", 0, 0.8)
    t.line("diff -y -W 100 src/server.py src/client.py | head -40", 0.02, 1.0)


def held_nano(t):
    t.wait(1.0)
    for _ in range(10):
        t.key(DOWN, 0.1)
    t.text("# the limit below is per request", 0.03).key(b"\r").wait(0.3)
    for _ in range(4):
        t.key(b"\x16", 0.5)
    t.key(b"\x17", 0.3).text("shard", 0).key(b"\r").wait(0.5)
    for _ in range(3):
        t.key(b"\x19", 0.5)
    t.key(b"\x0b", 0.3).key(b"\x0b", 0.3).key(b"\x15", 0.3).wait(1.0)


MORE = {
    "train-tools": (["bash", "--noprofile", "--norc", "-i"], train_tools, {}),
    "train-sql": (["bash", "--noprofile", "--norc", "-i"], train_sql, {}),
    "train-emacs": (["emacs", "-nw", "-Q", "src/server.py"], train_emacs, {}),
    "train-tmux": (["tmux", "-f", "tmux.conf", "-L", "rec", "new-session", "bash --noprofile --norc -i"], train_tmux, {}),
    "train-mc": (["mc", "-b", "-u"], presses(*times(6, (":appdown", 0.15, 0)), (":enter", 0.3, 0.6), *times(5, (":appdown", 0.15, 0)),
                 (":f3", 0.4, 0.8), *times(4, (":pgdn", 0.4, 0)), (":f10", 0.4, 0.5), (":tab", 0.3, 0.3), *times(5, (":appdown", 0.15, 0)),
                 (":f9", 0.4, 0.5), *times(3, (":appright", 0.3, 0)), *times(4, (":appdown", 0.2, 0)), (":esc", 0.3, 1.0)), {}),
    "train-mc-colour": (["mc", "-u", "-S", "modarin256"], presses(*times(9, (":appdown", 0.15, 0)), (":f3", 0.4, 0.8), *times(3, (":pgdn", 0.4, 0)),
                 (":f10", 0.4, 0.5), (":f4", 0.4, 1.0), *times(6, (":appdown", 0.15, 0)), ("abc", 0.2, 0.5), (":f10", 0.4, 0.6)), {}),
    "train-tig": (["tig"], presses(*times(6, (":down", 0.2, 0)), (":enter", 0.4, 0.8), *times(6, (":down", 0.2, 0)), *times(8, (":down", 0.1, 0)),
                 ("q", 0.4, 0.4), ("t", 0.4, 0.8), *times(3, (":down", 0.2, 0)), (":enter", 0.3, 0.8), ("q", 0.3, 0.3)), {}),
    "train-vim-light": (["vim", "-u", "vimrc", "-c", "set background=light termguicolors cursorline | colorscheme morning", "src/server.py"],
                 presses(*times(3, ("\x06", 0.5, 0)), ("jjjjjjwwww", 0.12, 0.4), ("/retry\r", 0.12, 0.4), ("nnnn", 0.4, 0.3), ("Vjjjj>", 0.2, 0.5),
                 ("\x17s", 0.2, 0.4), ("\x06\x06", 0.5, 0.8), *times(3, ("\x04", 0.4, 0)), ("jjjjkkk", 0.12, 0.5)), {}),
    "train-nvim-diff": (["nvim", "-u", "vimrc", "-d", "-c", "set termguicolors | colorscheme habamax", "src/server.py", "src/client.py"],
                 presses(("jjjjjj", 0.15, 0.3), ("]c]c]c", 0.3, 0.3), *times(4, ("\x04", 0.4, 0)), ("\x17l", 0.3, 0.3), ("kkkkkkk", 0.12, 0.5)), {}),
    "train-fzf": (["sh", "-c", "grep -n . src/*.py big.py | fzf --ansi --border --height=100% --preview 'batcat --color=always -p src/server.py'"],
                 presses(("reader", 0.2, 0.5), ("\x7f\x7f\x7f", 0.2, 0.4), *times(8, (":up", 0.15, 0)), (" token", 0.2, 0.6), *times(5, (":up", 0.15, 0))), {}),
    "train-dialog": (["sh", "-c", "dialog --colors --menu 'Pick a task' 18 60 9 1 'Check the queue' 2 'Restart a worker' 3 'Write the index' 4 'Read the log' 5 'Exit'; "
                 "dialog --checklist 'Parts to install' 18 60 9 a 'Reader' on b 'Writer' off c 'Index' off d 'Docs' on; "
                 "for n in $(seq 0 8 100); do echo $n; sleep 0.25; done | dialog --gauge 'Installing' 10 60; dialog --form 'Contact' 14 60 5 Name 1 1 '' 1 12 30 30 Street 2 1 '' 2 12 30 30"],
                 presses(*times(3, (":down", 0.25, 0)), (":enter", 0.4, 0.8), (":down", 0.3, 0), (" ", 0.3, 0), (":down", 0.3, 0), (" ", 0.3, 0.3), (":enter", 0.3, 4.5),
                 ("Alex Example", 0.12, 0.3), (":down", 0.3, 0), ("12 Sample Street", 0.12, 0.5)), {}),
    "train-ncdu": (["ncdu", "--color", "dark", "--apparent-size", "."], presses(*times(4, (":down", 0.2, 0)), ("n", 0.3, 0.4), ("s", 0.3, 0.4), ("g", 0.3, 0.4), (":up", 0.2, 0.3), ("i", 0.3, 0.6)), {}),
    "train-build": (["python3", SCREENS, "build", "20"], quiet(21), {}),
    "train-dashboard": (["python3", SCREENS, "dashboard", "25"], quiet(26), {}),
    "train-dashboard-light": (["python3", SCREENS, "dashboard", "20", "1"], quiet(21), {}),
    "train-logs": (["python3", SCREENS, "logs", "12"], quiet(13), {}),
    "train-picture": (["python3", SCREENS, "picture", "8"], quiet(9), {}),
    "train-chat": (["python3", SCREENS, "chat", "25"], quiet(26), {}),
    "train-clouds": (["python3", SCREENS, "clouds", "8"], quiet(6), {}),
    "held-tools": (["bash", "--noprofile", "--norc", "-i"], held_tools, {}),
    "held-nano": (["nano", "-l", "src/server.py"], held_nano, {}),
    "held-micro": (["micro", "src/report.py"], presses(*times(8, (":down", 0.12, 0)), ("total = 0", 0.15, 0.3), (":enter", 0.3, 0.3), *times(3, (":pgdn", 0.5, 0)), ("\x06", 0.3, 0.3), ("retry", 0.15, 0.5), (":enter", 0.3, 0.5)), {}),
    "held-ranger": (["python3.12", "/usr/bin/ranger", "--clean"], presses(*times(4, (":down", 0.3, 0)), (":up", 0.3, 0), (":up", 0.3, 0.3), *times(3, (":up", 0.3, 0)), (":right", 0.4, 0.8), *times(4, (":down", 0.4, 0)), (":left", 0.4, 0.8)), {}),
    "held-visidata": (["python3.12", "-c", "from visidata.main import vd_cli; vd_cli()", "stock.csv"], presses(*times(8, (":down", 0.15, 0)), *times(3, (":right", 0.25, 0)), ("[", 0.4, 0.6), ("]", 0.4, 0.6), *times(3, (":pgdn", 0.5, 0)), ("F", 0.4, 1.0), *times(4, (":down", 0.2, 0))), {}),
    "held-calcurse": (["calcurse", "-D", "cal"], presses(*times(4, (":down", 0.3, 0)), *times(4, (":right", 0.3, 0)), (":tab", 0.4, 0.5), ("t", 0.4, 0.5), *times(3, (":down", 0.3, 0)), (":tab", 0.4, 0.5)), {}),
    "held-lynx": (["lynx", "page.html"], presses(*times(6, (":down", 0.25, 0)), *times(3, (" ", 0.6, 0)), *times(3, (":up", 0.25, 0)), ("b", 0.5, 0.6)), {}),
    "held-rich": (["python3", SCREENS, "jobs", "25"], quiet(26), {}),
    "held-tunnel": (["python3", SCREENS, "tunnel", "16"], quiet(6), {}),
    # Of the machine they run on: record these with `btop-isolated.sh` and keep them out of the repository.
    "train-btop": (["btop"], presses(("", 0, 6.0), *times(6, (":down", 0.4, 0)), ("", 0, 6.0), ("4", 0.5, 3.0), ("3", 0.5, 4.0)), {}),
    "train-htop": (["htop"], presses(("", 0, 6.0), *times(6, (":down", 0.4, 0)), ("", 0, 8.0)), {}),
    "held-btop-long": (["btop"], quiet(100), {}),
    "held-top": (["top", "-d", "1"], quiet(20), {}),
    "held-glances": (["python3.12", "/usr/bin/glances", "-t", "1"], quiet(22), {}),
}
SCENARIOS.update(MORE)


def make_more(demo):
    """The files only the programs in MORE read."""
    rng, w = random.Random(6), lambda name, text: (os.makedirs(os.path.dirname(f"{demo}/{name}"), exist_ok=True), open(f"{demo}/{name}", "w").write(text))
    kinds = "bolt screw plate hinge valve gasket".split()
    parts = [(n, f"{rng.choice(kinds)}-{rng.randint(100, 999)}", rng.choice(kinds), rng.randint(0, 400), round(rng.uniform(1, 120), 2)) for n in range(1, 121)]
    w("stock.csv", "id,name,kind,count,price\n" + "".join(",".join(map(str, p)) + "\n" for p in parts))
    import sqlite3
    db = sqlite3.connect(demo + "/stock.db")
    db.execute("create table parts (id, name, kind, count, price)")
    db.executemany("insert into parts values (?,?,?,?,?)", parts)
    db.commit()
    db.close()
    import json
    w("data.json", json.dumps({"service": "queue", "limits": {"retry": 3, "wait": 0.5, "strict": True, "owner": None},
                               "workers": [{"id": n, "state": rng.choice(["idle", "busy"]), "jobs": rng.randint(0, 99)} for n in range(12)]}))
    w("bad.c", "#include <stdio.h>\nint total(int n) {\n    int left;\n    char *name = n;\n    printf(\"%s\\n\", n);\n    return left + nmae;\n}\n")
    w("tests/test_words.py", "import unittest\n\nclass Words(unittest.TestCase):\n" + "".join(
        f"    def test_{k}_{n}(self):\n        self.assertEqual({n} % 5 == 4, False)\n" for n, k in enumerate(kinds * 3)))
    w("tmux.conf", "set -g status-right '%H:%M:%S'\nset -g status-interval 1\nset -g default-terminal tmux-256color\n")
    w("page.html", "<html><title>Queue guide</title><body><h1>Queue guide</h1>" + "".join(
        f"<h2>{k} {n}</h2><p>Each <a href='#{n}'>{k}</a> waits for <b>its turn</b>, then the {rng.choice(kinds)} moves on and the <i>{rng.choice(kinds)}</i> is checked again before it is written down.</p>"
        f"<ul><li>count {rng.randint(1, 90)}</li><li><a href='#x'>read more</a></li></ul>" for n, k in enumerate(kinds * 3)) + "</body></html>")
    w("cal/todo", "[3] Check the reader\n[1] Call the writer\n[5] Clean the index\n")
    w("cal/apts", "")
    home = os.path.dirname(demo)
    # Nothing of the machine's disks or names.
    for name, text in {".config/mc/ini": "[Midnight-Commander]\nuse_internal_edit=true\n[Layout]\nfree_space=false\n",
                       ".config/ranger/rc.conf": "set display_free_space_in_status_bar false\nset hostname_in_titlebar false\n",
                       ".config/btop/btop.conf": os.environ.get("RECORD_BTOP", "").replace(";", "\n")}.items():
        os.makedirs(os.path.dirname(f"{home}/{name}"), exist_ok=True)
        if text:
            open(f"{home}/{name}", "w").write(text)


def make_home(home, name):
    os.makedirs(home + "/demo/src/lib")
    words = "queue worker shard index reader writer token frame batch cursor".split()
    rng = random.Random(5)
    with open(home + "/demo/notes.txt", "w") as f:
        f.writelines(f"{n}. check the {rng.choice(words)} before the {rng.choice(words)}\n" for n in range(1, 30))
    def module(path, count, seed):
        rng = random.Random(seed)
        out = ['"""Example module used only for recordings."""', "import time", ""]
        for n in range(count):
            a, b = rng.choice(words), rng.choice(words)
            out += [f"def {a}_{b}_{n}({a}, retry={rng.randint(1, 9)}):", f'    """Move one {a} to the {b}."""',
                    f"    if {a} is None:", f"        return {rng.randint(10, 999)}",
                    f"    for {b} in range(retry):", f"        time.sleep(0.{rng.randint(1, 9)})  # wait for the {b}",
                    f"    return {a} * {rng.randint(2, 40)}", ""]
        with open(home + "/demo/" + path, "w") as f:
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
    if name in MORE:
        make_more(home + "/demo")
    env = {"HOME": home, "PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_DATE": "2024-01-01T00:00:00Z", "GIT_COMMITTER_DATE": "2024-01-01T00:00:00Z"}
    run = lambda *a: subprocess.run(["git", "-c", "user.name=Dev", "-c", "user.email=dev@example.invalid", "-c", "commit.gpgsign=false", *a],
                                    cwd=home + "/demo", env=env, check=True, capture_output=True)
    run("init", "-q", "-b", "main")
    run("add", "src/client.py")
    run("commit", "-qm", "Start the client")
    for step, path in enumerate(["src/server.py", "src/report.py", "big.py", "notes.txt", "Makefile"]):
        run("add", path)
        run("commit", "-qm", f"Step {step + 1}: add {path}")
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
    shutil.rmtree(home, ignore_errors=True)
    make_home(home, name)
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
