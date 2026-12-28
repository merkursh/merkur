#!/usr/bin/env python3
"""How long programs take from a key to their first output: echo_delay.py"""
import fcntl, os, pty, select, shutil, signal, struct, tempfile, termios, time

TEXT = [bytes([c]) for c in b"the quick brown fox jumps over the lazy dog and runs away"] * 2


def run(argv, keys, setup_s=1.5):
    pid, terminal = pty.fork()
    if pid == 0:
        os.environ["TERM"] = "xterm-256color"
        os.execvp(argv[0], argv)
    fcntl.ioctl(terminal, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))

    def drain(quiet_s):
        while select.select([terminal], [], [], quiet_s)[0]:
            try:
                os.read(terminal, 65536)
            except OSError:
                return

    end = time.time() + setup_s
    while time.time() < end:
        drain(0.1)
    took = []
    for key in keys:
        drain(0.06)
        at = time.perf_counter()
        os.write(terminal, key)
        if select.select([terminal], [], [], 0.4)[0]:
            took.append((time.perf_counter() - at) * 1e3)
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
    os.close(terminal)
    if took:
        took.sort()
        late = sum(ms > 1 for ms in took) / len(took)
        print(
            f"{argv[0]:8} {len(took)}/{len(keys)} keys: median {took[len(took) // 2]:.2f}, "
            f"p90 {took[int(len(took) * 0.9)]:.2f}, max {took[-1]:.2f} ms; {late:.0%} over 1 ms"
        )


with tempfile.NamedTemporaryFile("w", suffix=".py") as source:
    source.write("def add(first, second):\n    return first + second\n" * 500)
    source.flush()
    for argv, keys in [
        (["bash", "-i"], TEXT),
        (["zsh", "-i"], TEXT),
        (["fish"], TEXT),
        (["python3"], TEXT),
        (["node"], TEXT),
        (["nano", source.name], TEXT),
        (["vim", source.name], [b"i", *TEXT]),
        (["nvim", source.name], [b"i", *TEXT]),
    ]:
        if shutil.which(argv[0]):
            run(argv, keys)
