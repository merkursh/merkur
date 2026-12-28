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


def build(seconds):
    """A build tool: finished steps scroll past above a bar and the steps now running."""
    rng, end, n = random.Random(12), time.monotonic() + seconds, 0
    crates = [f"{a}-{b}" for a in "queue index token frame shard batch".split() for b in "core macros store wire tests".split()]
    w("\x1b[?25l")
    while time.monotonic() < end:
        name = crates[n % len(crates)]
        if n % 9 == 8:
            w(f"\r\x1b[K\x1b[1m\x1b[33mwarning\x1b[0m\x1b[1m: unused variable: `{name[:5]}`\x1b[0m\r\n  \x1b[1m\x1b[94m--> \x1b[0msrc/{name}.rs:{rng.randint(1, 400)}:{rng.randint(1, 60)}\r\n"
              f"   \x1b[1m\x1b[94m|\x1b[0m\r\n\x1b[1m\x1b[94m{rng.randint(10, 99)} | \x1b[0m    let {name[:5]} = load();\r\n   \x1b[1m\x1b[94m|         \x1b[1m\x1b[33m^^^^^\x1b[0m\r\n")
        w(f"\r\x1b[K\x1b[1m\x1b[32m   Compiling\x1b[0m {name} v{rng.randint(0, 3)}.{rng.randint(0, 20)}.{rng.randint(0, 9)}\r\n")
        done = min(n, 199)
        w(f"\x1b[1m\x1b[36m    Building\x1b[0m [{('=' * (done // 8) + '>'):<26}] {done}/200: {', '.join(crates[(n + k) % len(crates)] for k in range(1, 4))}")
        n += 1
        time.sleep(rng.choice([0.05, 0.12, 0.3, 0.5]))
    w("\r\x1b[K\x1b[1m\x1b[32m    Finished\x1b[0m in 20.1s\r\n\x1b[?25h")


def logs(seconds):
    """A service's log: bursts of lines with times, levels, ids and fields."""
    rng, end, n = random.Random(31), time.monotonic() + seconds, 0
    parts = "http store queue auth mailer".split()
    while time.monotonic() < end:
        for _ in range(rng.choice([1, 1, 2, 5, 40])):
            n += rng.randint(1, 400)
            level, ink = rng.choice([("info ", 32), ("info ", 32), ("debug", 34), ("warn ", 33), ("error", 31)])
            ident = f"{rng.getrandbits(32):08x}-{rng.getrandbits(16):04x}-{rng.getrandbits(16):04x}"
            w(f"\x1b[90m2024-01-01T12:{n // 60000 % 60:02d}:{n // 1000 % 60:02d}.{n % 1000:03d}Z\x1b[0m \x1b[{ink}m{level}\x1b[0m \x1b[36m{rng.choice(parts)}\x1b[0m "
              f"{rng.choice(['request finished', 'job taken', 'cache miss', 'token renewed', 'retry later'])} \x1b[2mid=\x1b[0m{ident} \x1b[2mstatus=\x1b[0m{rng.choice([200, 201, 204, 404, 500])} \x1b[2mbytes=\x1b[0m{rng.randint(20, 90000)}\r\n")
        time.sleep(rng.choice([0.03, 0.1, 0.25]))


def picture(seconds):
    """Pictures in half blocks of true colour: smooth discs over noise, one after another."""
    rng, end = random.Random(17), time.monotonic() + seconds
    w("\x1b[?1049h\x1b[?25l")
    while time.monotonic() < end:
        discs = [(rng.uniform(0, cols), rng.uniform(0, 2 * rows), rng.uniform(8, 40), [rng.randint(0, 255) for _ in range(3)]) for _ in range(6)]

        def at(x, y):
            c = [30 + y // 2, 40 + x // 4, 70]
            for cx, cy, r, ink in discs:
                near = max(0.0, 1 - math.hypot(x - cx, y - cy) / r)
                c = [v + (i - v) * near for v, i in zip(c, ink)]
            return [max(0, min(255, int(v + rng.uniform(-3, 3)))) for v in c]
        out = ["\x1b[?2026h"]
        for y in range(rows - 1):
            out.append(f"\x1b[{y + 1};1H")
            for x in range(cols):
                (r, g, b), (r2, g2, b2) = at(x, 2 * y), at(x, 2 * y + 1)
                out.append(f"\x1b[38;2;{r};{g};{b};48;2;{r2};{g2};{b2}m▀")
        w("".join(out) + f"\x1b[0m\x1b[{rows};1Hpicture {rng.randint(1, 40)} of 40\x1b[?2026l")
        time.sleep(1.5)
    w("\x1b[?25h\x1b[?1049l")


def clouds(frames):
    """Film in half blocks of true colour: soft shapes that drift, brighten and carry grain."""
    rng = random.Random(23)
    grid = [[rng.random() for _ in range(64)] for _ in range(64)]

    def soft(x, y):
        i, j = int(x) & 63, int(y) & 63
        u, v = x % 1, y % 1
        u, v = u * u * (3 - 2 * u), v * v * (3 - 2 * v)
        i2, j2 = (i + 1) & 63, (j + 1) & 63
        return (grid[j][i] * (1 - u) + grid[j][i2] * u) * (1 - v) + (grid[j2][i] * (1 - u) + grid[j2][i2] * u) * v

    w("\x1b[?1049h\x1b[?25l")
    for n in range(int(frames)):
        def at(x, y):
            v = soft(x / 23 + n / 11, y / 17) * 0.7 + soft(x / 7 + n / 5, y / 9 + 31) * 0.3
            grain = rng.randint(-1, 1)
            return [max(0, min(255, int(c) + grain)) for c in (40 + 200 * v, 70 + 150 * v + n, 120 + 100 * v * v)]
        out = ["\x1b[?2026h\x1b[H"]
        for y in range(rows):
            out.append(f"\x1b[{y + 1};1H")
            for x in range(cols):
                (r, g, b), (r2, g2, b2) = at(x, 2 * y), at(x, 2 * y + 1)
                out.append(f"\x1b[38;2;{r};{g};{b};48;2;{r2};{g2};{b2}m▀")
        w("".join(out) + "\x1b[0m\x1b[?2026l")
        time.sleep(0.12)
    w("\x1b[?25h\x1b[?1049l")


def tunnel(frames):
    """Rings that run towards the viewer, their hue turning, with a caption over them."""
    from colorsys import hsv_to_rgb
    w("\x1b[?1049h\x1b[?25l")
    for n in range(int(frames)):
        out = ["\x1b[?2026h\x1b[H"]
        for y in range(rows):
            out.append(f"\x1b[{y + 1};1H")
            for x in range(cols):
                dx, dy = (x - cols / 2) / 2, y - rows / 2
                far = math.hypot(dx, dy) + 1
                light = 0.55 + 0.4 * math.sin(60 / far + n / 2 + math.atan2(dy, dx))
                r, g, b = (int(255 * c) for c in hsv_to_rgb((far / 90 + n / 40) % 1, 0.6, light))
                out.append(f"\x1b[48;2;{r};{g};{b}m ")
        w("".join(out) + f"\x1b[3;5H\x1b[1;97mframe {n:03d} of {int(frames):03d}\x1b[0m\x1b[?2026l")
        time.sleep(0.1)
    w("\x1b[?25h\x1b[?1049l")


def dashboard(seconds, light=0):
    """Boxes of meters, block graphs, a table and a log, each redrawn where it changed, in true colour."""
    rng = random.Random(21 + int(light))
    ink, dim, edge, back = ((60, 60, 70), (150, 150, 150), (180, 160, 120), (250, 246, 235)) if light else ((210, 210, 215), (110, 110, 120), (70, 100, 120), (20, 22, 30))
    fg, base = lambda c: f"\x1b[38;2;{c[0]};{c[1]};{c[2]}m", f"\x1b[48;2;{back[0]};{back[1]};{back[2]}m"
    ramp = lambda v: (int(60 + 190 * v), int(200 - 130 * v), int(90 - 30 * v))
    w("\x1b[?1049h\x1b[?25l" + base + "\x1b[2J")

    def box(x, y, wide, high, title):
        w(f"\x1b[{y};{x}H{fg(edge)}┌─{fg(ink)}\x1b[1m{title}\x1b[22m{fg(edge)}{'─' * (wide - 3 - len(title))}┐")
        for n in range(1, high - 1):
            w(f"\x1b[{y + n};{x}H│\x1b[{y + n};{x + wide - 1}H│")
        w(f"\x1b[{y + high - 1};{x}H└{'─' * (wide - 2)}┘")

    half, top = cols // 2, rows // 2
    for at in ((1, 1, half, top, "load"), (half + 1, 1, cols - half, top, "transfer"), (1, top + 1, half, rows - top, "jobs"), (half + 1, top + 1, cols - half, rows - top, "events")):
        box(*at)
    graph, jobs, log = [0.3] * (cols - half - 4), [[f"job-{n:02d}", rng.random()] for n in range(rows - top - 3)], []
    end, tick = time.monotonic() + seconds, 0
    while time.monotonic() < end:
        w("\x1b[?2026h")
        for n in range(min(top - 2, 12)):
            v = min(0.99, max(0.01, 0.5 + 0.4 * math.sin(tick / 5 + n) + rng.uniform(-0.1, 0.1)))
            long = half - 16
            w(f"\x1b[{n + 2};3H{fg(ink)}core {n:2d} " + "".join(fg(ramp(k / long)) + "■" for k in range(int(v * long))) + fg(dim) + "■" * (long - int(v * long)) + f"{fg(ramp(v))}{int(v * 100):4d}%")
        graph = graph[1:] + [min(1, max(0, graph[-1] + rng.uniform(-0.2, 0.2)))]
        high = top - 3
        for y in range(high):
            w(f"\x1b[{y + 2};{half + 3}H{fg(ramp(1 - y / high))}" + "".join(" ▁▂▃▄▅▆▇█"[max(0, min(8, int((v * high - (high - 1 - y)) * 8)))] for v in graph))
        w(f"\x1b[{top - 1};{half + 3}H{fg(dim)}now {fg(ink)}{graph[-1] * 90:5.1f} MB/s {fg(dim)}total {fg(ink)}{tick * 3.7:7.1f} MB")
        for job in rng.sample(jobs, 4):
            job[1] = rng.random()
        jobs.sort(key=lambda job: -job[1])
        for n, (name, v) in enumerate(jobs):
            bright = tuple(int(c * (1 - n / len(jobs) / 2)) for c in ink)
            w(f"\x1b[{top + 2 + n};3H{fg(bright)}{name:<12}{int(v * 1000):6d} req {fg(ramp(v))}{v * 100:5.1f}%")
        log = (log + [f"{12 + tick // 60:02d}:{tick % 60:02d} {rng.choice(['worker', 'reader', 'index'])} {rng.choice(['ready', 'slow', 'done'])} {rng.randint(1, 900)} ms"])[-(rows - top - 2):]
        for n, line in enumerate(log):
            w(f"\x1b[{top + 2 + n};{half + 3}H{fg(dim)}{line[:5]}{fg(ink)}{line[5:]:<{cols - half - 9}}")
        w("\x1b[?2026l")
        tick += 1
        time.sleep(0.5)
    w("\x1b[0m\x1b[?25h\x1b[?1049l")


def chat(seconds):
    """An assistant's transcript: text that streams in, code blocks, a tool line with a running clock."""
    rng, end, n = random.Random(8), time.monotonic() + seconds, 0
    words = "the reader keeps one token per shard and the writer waits until the index has moved so a retry never sends a frame twice".split()
    start = time.monotonic()
    clear = lambda: w("\r\x1b[2K")
    while time.monotonic() < end:
        w(f"\r\n\x1b[38;5;153m●\x1b[39m ")
        for _ in range(rng.randint(12, 40)):
            word = rng.choice(words)
            w(f"\x1b[1m{word}\x1b[22m " if rng.random() < 0.05 else f"\x1b[38;5;153m{word}\x1b[39m " if rng.random() < 0.08 else word + " ")
            time.sleep(0.03)
        w(f"\r\n\r\n\x1b[38;5;114m●\x1b[39m \x1b[1mUpdate\x1b[22m(src/{rng.choice(words)}.py)\r\n")
        at = rng.randint(10, 300)
        for k in range(4):
            sign, back = (("-", "\x1b[48;2;74;34;29m"), ("+", "\x1b[48;2;27;60;33m"), (" ", ""))[min(k, 2)]
            w(f"      \x1b[2m{at + k:4d}\x1b[22m {back}{sign}    {' '.join(rng.choice(words) for _ in range(5)):<48}\x1b[49m\r\n")
        for _ in range(18):
            glyph = "·✢✳✶✻✽"[n % 6]
            clear()
            w(f"\x1b[38;2;215;119;87m{glyph} Working… \x1b[38;5;246m({int(time.monotonic() - start)}s · ↓ {n * 11} tokens · esc to stop)\x1b[39m")
            n += 1
            time.sleep(0.12)
        clear()


def jobs(seconds):
    """Tables, bars and spinners of the Rich library."""
    from rich.console import Console, Group
    from rich.live import Live
    from rich.panel import Panel
    from rich.progress import BarColumn, Progress, SpinnerColumn, TimeElapsedColumn
    from rich.table import Table
    rng, bars = random.Random(4), Progress(SpinnerColumn(), "{task.description}", BarColumn(), "{task.percentage:>3.0f}%", TimeElapsedColumn())
    tasks = [bars.add_task(name, total=100) for name in ("fetch", "unpack", "index", "publish")]
    counts = {name: [0, 0] for name in ("north", "south", "east", "west", "centre")}

    def view():
        table = Table(title="Regions", expand=True)
        for name, style in (("region", "cyan"), ("done", "green"), ("failed", "red"), ("rate", "magenta")):
            table.add_column(name, style=style)
        for name, (done, failed) in counts.items():
            table.add_row(name, str(done), str(failed), f"{failed / max(1, done) * 100:.1f}%")
        return Group(Panel("Nightly import", style="bold white on blue"), table, bars)

    end = time.monotonic() + seconds
    with Live(view(), console=Console(force_terminal=True), refresh_per_second=8, screen=True) as live:
        while time.monotonic() < end:
            entry = counts[rng.choice(list(counts))]
            entry[0] += rng.randint(1, 30)
            entry[1] += rng.random() < 0.2
            bars.advance(rng.choice(tasks), rng.uniform(0.5, 4))
            live.update(view())
            time.sleep(0.15)


name, args = sys.argv[1], [float(a) for a in sys.argv[2:]]
globals()[name](*args)
