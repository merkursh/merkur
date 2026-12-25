"""Small full-screen programs the recorder runs: spinner, status, tuibox, password, gradient, flood."""
import sys, time, os, select, termios, tty, random, getpass
kind, secs = sys.argv[1], float(sys.argv[2]) if len(sys.argv) > 2 else 30.0
seed = int(sys.argv[3]) if len(sys.argv) > 3 else 1
rng = random.Random(seed)
out = lambda s: (sys.stdout.write(s), sys.stdout.flush())
cols, rows = os.get_terminal_size()
end = time.time() + secs
if kind == "spinner":
    frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏" if seed == 1 else "|/-\\"
    out("Installing packages\r\n\x1b[?25l")
    i = 0
    while time.time() < end:
        out(f"\r\x1b[36m{frames[i % len(frames)]}\x1b[0m Resolving dependencies"); i += 1; time.sleep(0.08)
    out("\r\x1b[2K\x1b[?25hdone\r\n")
elif kind == "status":
    out("\x1b[2J\x1b[H")
    for r in range(rows - 2): out(f"line {r}: worker {r*7%13} is ready\r\n")
    n = 0
    while time.time() < end:
        n += rng.randint(1, 9)
        clock = time.strftime("%H:%M:%S", time.gmtime(1_700_000_000 + (secs - (end - time.time()))))
        out(f"\x1b7\x1b[{rows};1H\x1b[7m {clock}  jobs {n:>6}  ok {n*97//100:>6} \x1b[0m\x1b8"); time.sleep(0.2)
elif kind == "tuibox":
    fd = sys.stdin.fileno(); old = termios.tcgetattr(fd); tty.setraw(fd)
    text, tick, tok, buf = "", 0, 0, b""
    spin = "✶✸✹✺✹✷"
    def draw(box):
        s = "\x1b[?2026h\x1b[?25l"
        s += f"\x1b[{rows-6};1H\x1b[38;2;215;119;87m{spin[tick % 6]} Thinking…\x1b[0m \x1b[2m({tick//10}s · ↓ {tok} tokens · esc to interrupt)\x1b[0m\x1b[K"
        if box:
            s += f"\x1b[{rows-4};1H\x1b[38;2;136;136;136m╭{'─'*(cols-2)}╮\x1b[0m"
            s += f"\x1b[{rows-3};1H\x1b[38;2;136;136;136m│\x1b[0m > {text}\x1b[K\x1b[{rows-3};{cols}H\x1b[38;2;136;136;136m│\x1b[0m"
            s += f"\x1b[{rows-2};1H\x1b[38;2;136;136;136m╰{'─'*(cols-2)}╯\x1b[0m"
            s += f"\x1b[{rows-1};3H\x1b[2m? for shortcuts\x1b[0m\x1b[K"
        s += f"\x1b[{rows-3};{5+len(text)}H\x1b[?25h\x1b[?2026l"
        os.write(1, s.encode())
    os.write(1, b"\x1b[2J\x1b[H"); 
    for r in range(rows - 8): os.write(1, f"  {'•' if r%5==0 else ' '} step {r}: reading module_{r*31%17}\r\n".encode())
    draw(True); nxt = time.time() + 0.1
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], max(0, nxt - time.time()))
        if r:
            for ch in os.read(fd, 64).decode("utf-8", "replace"):
                if ch == "\x7f": text = text[:-1]
                elif ch == "\r": text = ""
                elif ch >= " ": text = (text + ch)[-(cols - 8):]
            draw(True)
        else:
            tick += 1; tok += rng.randint(0, 40); nxt += 0.1; draw(tick % 3 == 0)
    termios.tcsetattr(fd, termios.TCSADRAIN, old); out("\r\n")
elif kind == "password":
    while time.time() < end:
        try: p = getpass.getpass("[sudo] password for dev: ")
        except EOFError: break
        time.sleep(0.4); out("Sorry, try again.\r\n")
elif kind == "gradient":
    f = 0
    while time.time() < end:
        s = "\x1b[H"
        for r in range(rows):
            s += f"\x1b[{r+1};1H" + "".join(f"\x1b[48;2;{(c*2+f*5)%256};{(r*6+f*3)%256};{(c+r+f*7)%256}m " for c in range(cols))
        out(s + "\x1b[0m"); f += 1; time.sleep(0.25)
elif kind == "flood":
    n = 0
    while time.time() < end:
        s = ""
        for _ in range(200):
            n += 1
            s += f"\x1b[3{rng.randint(1,7)}m[{n:>7}]\x1b[0m \x1b[1mmodule_{rng.randint(0,999)}\x1b[0m compiled in \x1b[32m{rng.random()*900:.1f} ms\x1b[0m hash {rng.getrandbits(48):012x}\r\n"
        out(s); time.sleep(0.05)
