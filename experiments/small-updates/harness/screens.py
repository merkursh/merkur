#!/usr/bin/env python3
"""Small full-screen programs for the recordings (see record.py)."""
import math, os, random, select, sys, termios, time, tty

w = lambda s: (sys.stdout.write(s), sys.stdout.flush())
SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
cols, rows = os.get_terminal_size()


def spinner(seconds):
    w("\x1b[?25l$ build --all\r\n")
    end, n = time.monotonic() + seconds, 0
    while time.monotonic() < end:
        w(f"\r\x1b[36m{SPIN[n % 10]}\x1b[0m Building the project...")
        n += 1
        time.sleep(0.08)
    w("\r\x1b[2K\x1b[32m✔\x1b[0m Built\r\n\x1b[?25h")


def status(seconds):
    w("\x1b[2J\x1b[H\x1b[?25l")
    for n in range(rows - 1):
        w(f"\x1b[{n + 1};1Hworker {n:02d}  \x1b[2mwaiting for jobs\x1b[0m")
    start, jobs, rng = time.time(), 0, random.Random(1)
    while time.time() - start < seconds:
        jobs += rng.randint(0, 3)
        clock = 12 * 3600 + int(time.time() - start)
        text = f" jobs {jobs:5d} "
        now = f" {clock // 3600:02d}:{clock // 60 % 60:02d}:{clock % 60:02d} "
        w(f"\x1b[{rows};1H\x1b[7m main {text}{' ' * (cols - len(text) - len(now) - 6)}{now}\x1b[0m")
        time.sleep(0.25)


def raw_keys(timeout):
    if select.select([0], [], [], timeout)[0]:
        return os.read(0, 4096).decode("utf-8", "ignore")
    return ""


def agent():
    """An input box at the bottom, a working line above it that repaints."""
    old = termios.tcgetattr(0)
    tty.setraw(0)
    rng = random.Random(3)
    log, text, busy, frame = ["Welcome. Type a request."], "", 0.0, 0
    words = "reading the upload module and checking how errors travel to the caller then editing one file".split()
    w("\x1b[?1049h\x1b[2J")
    last = {}

    def put(row, body):
        if last.get(row) != body:
            last[row] = body
            w(f"\x1b[{row};1H\x1b[2K{body}")

    def draw():
        w("\x1b[?2026h\x1b[?25l")
        top = rows - 5
        for n, line in enumerate(log[-(top - 1):]):
            put(n + 1, line)
        now = time.monotonic()
        if busy > now:
            left = busy - now
            put(top, f"\x1b[38;2;215;119;87m{SPIN[frame % 10]} Thinking…\x1b[0m \x1b[2m({4 - int(left)}s · {frame * 7} tokens · esc to interrupt)\x1b[0m")
        else:
            put(top, "")
        put(top + 1, "\x1b[2m╭" + "─" * (cols - 2) + "╮\x1b[0m")
        put(top + 2, "\x1b[2m│\x1b[0m > " + text + " " * (cols - 5 - len(text)) + "\x1b[2m│\x1b[0m")
        put(top + 3, "\x1b[2m╰" + "─" * (cols - 2) + "╯\x1b[0m")
        put(top + 4, f"  \x1b[2m? for shortcuts\x1b[0m{' ' * (cols - 40)}\x1b[2mcontext {90 - len(log) % 60}% left\x1b[0m")
        w(f"\x1b[{top + 2};{5 + len(text)}H\x1b[?25h\x1b[?2026l")

    draw()
    try:
        while True:
            keys = raw_keys(0.1 if busy > time.monotonic() else 0.5)
            for ch in keys:
                if ch == "\x03":
                    return
                if ch == "\r":
                    log.extend(["", "\x1b[1m> " + text + "\x1b[0m"])
                    text, busy = "", time.monotonic() + 4.5
                elif ch == "\x7f":
                    text = text[:-1]
                else:
                    text += ch
            if busy > time.monotonic():
                frame += 1
                if frame % 6 == 0:
                    log.append("  " + " ".join(rng.choice(words) for _ in range(rng.randint(5, 12))))
            draw()
    finally:
        w("\x1b[?1049l")
        termios.tcsetattr(0, termios.TCSANOW, old)


def flood():
    rng = random.Random(2)
    for n in range(12000):
        w(f"\x1b[2m{n:06d}\x1b[0m \x1b[3{rng.randint(1, 7)}m{rng.choice(['INFO', 'WARN', 'DEBUG'])}\x1b[0m "
          f"\x1b[38;5;{rng.randint(17, 230)}mrequest {rng.getrandbits(48):012x}\x1b[0m took {rng.randint(1, 900)} ms\r\n")


def gradient(seconds):
    w("\x1b[?1049h\x1b[?25l")
    end, t = time.monotonic() + seconds, 0
    while time.monotonic() < end:
        out = ["\x1b[?2026h\x1b[H"]
        for y in range(rows):
            out.append(f"\x1b[{y + 1};1H")
            for x in range(cols):
                r = int(127 + 127 * math.sin((x + t) / 17))
                g = int(127 + 127 * math.sin((y * 2 + t) / 13))
                b = int(127 + 127 * math.sin((x + y + t) / 23))
                out.append(f"\x1b[48;2;{r};{g};{b}m ")
        out.append("\x1b[0m\x1b[?2026l")
        w("".join(out))
        t += 3
        time.sleep(0.1)
    w("\x1b[?25h\x1b[?1049l")


def progress(seconds):
    end, n = time.monotonic() + seconds, 0
    while time.monotonic() < end:
        done = min(100, n * 100 // int(seconds * 8))
        bar = "█" * (done * 40 // 100)
        w(f"\r\x1b[35mdownload\x1b[0m [{bar:<40}] {done:3d}% {n * 13 / 10:6.1f} MB {'|/-' [n % 3]}")
        n += 1
        time.sleep(0.125)
    w("\r\n")


def dots(seconds):
    end, n = time.monotonic() + seconds, 0
    w("\x1b[?25lfetching\r\n")
    while time.monotonic() < end:
        w(f"\r\x1b[33m{'⣾⣽⣻⢿⡿⣟⣯⣷'[n % 8]}\x1b[0m index {'◐◓◑◒'[n // 3 % 4]}")
        n += 1
        time.sleep(0.1)
    w("\r\x1b[2Kdone\r\n\x1b[?25h")


def monitor(seconds):
    rng = random.Random(9)
    w("\x1b[2J\x1b[H\x1b[?25l")
    names = "gateway billing search mailer reports".split()
    start = time.time()
    while time.time() - start < seconds:
        up = int(time.time() - start) + 3000
        w(f"\x1b[1;1H\x1b[44;97m services   up {up // 3600}:{up // 60 % 60:02d}:{up % 60:02d} \x1b[0m")
        n = rng.randrange(len(names))
        load = rng.randint(1, 99)
        w(f"\x1b[{n + 3};1H{names[n]:<10} \x1b[{32 if load < 70 else 31}m{load:3d}%\x1b[0m {rng.randint(10, 900):5d} req/s")
        time.sleep(rng.choice([0.2, 0.3, 0.5]))


def form():
    old = termios.tcgetattr(0)
    tty.setraw(0)
    fields, values, at, n = ["Name", "Address", "Note"], ["", "", ""], 0, 0
    w("\x1b[?1049h\x1b[2J\x1b[2;4H\x1b[1mNew contact\x1b[0m")
    for i, f in enumerate(fields):
        w(f"\x1b[{4 + 2 * i};4H\x1b[36m{f:<9}\x1b[0m\x1b[4m{' ' * 40}\x1b[0m")
    try:
        while at < 3:
            w(f"\x1b[{4 + 2 * at};{13 + len(values[at])}H")
            for ch in raw_keys(0.4):
                if ch == "\x03":
                    return
                if ch == "\r":
                    at = min(at + 1, 2)
                elif ch == "\x7f":
                    values[at] = values[at][:-1]
                    w("\b\x1b[4m \x1b[0m\b")
                else:
                    values[at] += ch
                    w("\x1b[4m" + ch + "\x1b[0m")
            n += 1
            w(f"\x1b[12;4H\x1b[2m{'saved' if n % 5 else 'saving'} \x1b[0m\x1b[12;14H{sum(map(len, values)):3d}/120")
    finally:
        w("\x1b[?1049l")
        termios.tcsetattr(0, termios.TCSANOW, old)


name, args = sys.argv[1], [float(a) for a in sys.argv[2:]]
globals()[name](*args)
