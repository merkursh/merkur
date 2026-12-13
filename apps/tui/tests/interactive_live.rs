//! Invoked by the edge harness with a fresh linked account. This runs the
//! shipped executable in a controlling PTY and interprets its output with
//! alacritty, independently of the native viewer and composer.
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use alacritty_terminal::event::VoidListener;
use alacritty_terminal::index::{Column, Line, Point};
use alacritty_terminal::term::test::TermSize;
use alacritty_terminal::term::{Config, Term};
use alacritty_terminal::vte::ansi::Processor;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use zeroize::Zeroizing;

/// How the harness's client reaches its edge.
fn edge_flags() -> Vec<String> {
    let mut flags = Vec::new();
    if let Ok(port) = std::env::var("EDGE_PROXY_BROWSER_PORT") {
        flags.extend(["--edge-port".to_owned(), port]);
    }
    if std::env::var("FORCE_EDGE").as_deref() != Ok("0") {
        flags.push("--relay-only".to_owned());
    }
    flags
}

struct Pty {
    child: Child,
    input: Option<ChildStdin>,
    state_directory: std::path::PathBuf,
    binary: String,
    events: mpsc::Receiver<Value>,
    term: Term<VoidListener>,
    parser: Processor,
    bytes: Vec<u8>,
    cols: usize,
    rows: usize,
    exit: Option<i64>,
}
impl Pty {
    /// The shipped executable's `command` (`connect` or `login`) in a fresh account directory.
    fn open(command: &str) -> Self {
        let binary = std::env::var("MERKUR_TUI_TEST_BIN").expect("harness-built binary");
        // Short: the agent's socket lives in it, and a socket path holds about 100 bytes.
        let mut name = merkur_client::uuid_v4(&mut merkur_client_native::driver::OsEntropy);
        name.truncate(13);
        let state_directory = std::env::temp_dir().join(format!("merkur-live-{name}"));
        // The bridge travels inside this executable, which the harness runs from wherever its
        // build left it.
        let program = command;
        let mut command = Command::new("python3");
        command.args(["-c", include_str!("pty_bridge.py")]);
        command.arg(&binary).arg(program).args([
            "--state-dir",
            state_directory.to_str().expect("test path"),
            "--identity-seal",
            "software",
        ]);
        for (flag, var) in [
            ("--origin", "MERKUR_TUI_TEST_ORIGIN"),
            ("--opaque-server-key", "MERKUR_TUI_TEST_PIN"),
            ("--username", "MERKUR_TUI_TEST_USERNAME"),
            ("--machine", "MERKUR_TUI_TEST_MACHINE"),
        ] {
            command.args([flag, &std::env::var(var).expect(var)]);
        }
        command.args(edge_flags());
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("PTY bridge starts");
        let input = child.stdin.take().expect("bridge input");
        let output = child.stdout.take().expect("bridge output");
        let (send, events) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(output).lines() {
                let Ok(line) = line else { break };
                let Ok(event) = serde_json::from_str(&line) else {
                    break;
                };
                if send.send(event).is_err() {
                    break;
                }
            }
        });
        Self {
            child,
            input: Some(input),
            state_directory,
            binary,
            events,
            term: Term::new(Config::default(), &TermSize::new(80, 24), VoidListener),
            parser: Processor::new(),
            bytes: Vec::new(),
            cols: 80,
            rows: 24,
            exit: None,
        }
    }
    fn send(&mut self, bytes: &[u8]) {
        let encoded = Zeroizing::new(STANDARD.encode(bytes));
        // Write the encoded secret without materializing another JSON copy.
        writeln!(
            self.input.as_mut().expect("open bridge input"),
            "{{\"bytes\":\"{}\"}}",
            encoded.as_str()
        )
        .expect("host types");
        self.input
            .as_mut()
            .expect("open bridge input")
            .flush()
            .expect("host input flushes");
    }
    fn screen(&self) -> Vec<String> {
        (0..self.rows)
            .map(|row| {
                (0..self.cols)
                    .map(|col| self.term.grid()[Point::new(Line(row as i32), Column(col))].c)
                    .collect::<String>()
                    .trim_end()
                    .to_owned()
            })
            .collect()
    }
    fn until(&mut self, condition: impl Fn(&Self) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(30);
        while !condition(self) {
            let event = self
                .events
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap_or_else(|error| {
                    panic!("PTY did not reach state: {error}; {:?}", self.screen())
                });
            if let Some(encoded) = event.get("bytes").and_then(Value::as_str) {
                let bytes = STANDARD.decode(encoded).expect("PTY bytes");
                self.parser.advance(&mut self.term, &bytes);
                self.bytes.extend_from_slice(&bytes);
            }
            if let Some(code) = event.get("exit").and_then(Value::as_i64) {
                self.exit = Some(code);
            }
        }
    }
    fn command(&mut self, text: &str) {
        let mut bytes = Vec::new();
        for c in text.chars() {
            let code = u32::from(c);
            bytes.extend_from_slice(format!("\x1b[{code};;{code}u").as_bytes());
        }
        bytes.extend_from_slice(b"\x1b[13u");
        self.send(&bytes);
    }
    fn resize(&mut self, cols: usize, rows: usize) {
        writeln!(
            self.input.as_mut().expect("open bridge input"),
            "{}",
            json!({ "resize": [cols, rows] })
        )
        .expect("resize");
        self.input
            .as_mut()
            .expect("open bridge input")
            .flush()
            .expect("resize sent");
        self.term.resize(TermSize::new(cols, rows));
        self.cols = cols;
        self.rows = rows;
    }
}
impl Drop for Pty {
    fn drop(&mut self) {
        // EOF tells the bridge to terminate the native client, keep draining its
        // PTY, and wait until the controlling supervisor proved restoration.
        // It also waits out a committed sign-in's durable publication.
        drop(self.input.take());
        let _ = self.child.wait();
        // The account is this fixture's own delegation. Prefer its real logout
        // so a passing gate proves server revocation as well as local cleanup.
        let _ = Command::new(&self.binary)
            .args(["logout", "--state-dir"])
            .arg(&self.state_directory)
            .output();
        // A failed test still removes its exact local fixture credential; the
        // server fixture removes its isolated account after this process ends.
        if let Ok(Some(store)) = merkur_tui::account_store::Store::open(&self.state_directory)
            && let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
        {
            let _ = runtime.block_on(store.remove());
        }
        if self.state_directory.exists() {
            let _ = std::fs::remove_dir_all(&self.state_directory);
        }
    }
}

/// The endpoint is the independently interpreted host grid, after the real
/// remote raw-mode application echoes each input. Prediction cannot help here.
fn measure_authoritative_echo(pty: &mut Pty) {
    let path = if std::env::var("FORCE_EDGE").as_deref() == Ok("0") {
        "Direct"
    } else {
        "Relay"
    };
    pty.until(|pty| pty.screen().last().is_some_and(|row| row.contains(path)));
    let program = "import os,termios,tty\nold=termios.tcgetattr(0)\ntty.setraw(0)\nos.write(1,b'\\r\\necho-'+b'probe-ready\\r\\n')\ntry:\n for i in range(64):\n  key=os.read(0,1)\n  assert key==b'x',repr(key)\n  os.write(1,('\\r\\x1b[2Kecho-probe-%03d'%i).encode())\nfinally:\n termios.tcsetattr(0,termios.TCSANOW,old)\n os.write(1,b'\\r\\n')";
    let invocation = format!("exec({})", serde_json::to_string(program).unwrap());
    pty.command(&format!(
        "python3 -c '{}'",
        invocation.replace('\'', "'\\''")
    ));
    pty.until(|pty| {
        pty.screen()
            .iter()
            .any(|row| row.trim() == "echo-probe-ready")
    });
    let mut samples = Vec::with_capacity(64);
    for index in 0..64 {
        let marker = format!("echo-probe-{index:03}");
        let at = Instant::now();
        pty.send(b"x");
        pty.until(|pty| pty.screen().iter().any(|row| row.trim() == marker));
        samples.push(at.elapsed().as_secs_f64() * 1000.0);
        assert!(
            pty.screen().last().is_some_and(|row| row.contains(path)),
            "measured path changed"
        );
    }
    println!("{}", echo_report(&samples, path, &pty.binary));
}

fn echo_report(samples: &[f64], path: &str, binary: &str) -> Value {
    assert_eq!(samples.len(), 64);
    let mut ordered = samples.to_vec();
    ordered.sort_by(f64::total_cmp);
    json!({
        "benchmark": "tui-authoritative-echo",
        "binary": binary,
        "boundary": "host input to independently interpreted ANSI host grid",
        "prediction": false,
        "path": path,
        "quantile_method": "sorted[floor((n-1)*q)]",
        "samples_ms": samples,
        "p50_ms": ordered[31], "p95_ms": ordered[59], "p99_ms": ordered[62],
        "max_ms": ordered[63],
    })
}

#[test]
fn echo_report_preserves_sample_order_and_uses_lower_sample_quantiles() {
    let samples: Vec<f64> = (0..64).rev().map(f64::from).collect();
    let report = echo_report(&samples, "Direct", "fixture");
    assert_eq!(report["p50_ms"], 31.0);
    assert_eq!(report["p95_ms"], 59.0);
    assert_eq!(report["p99_ms"], 62.0);
    assert_eq!(report["max_ms"], 63.0);
    assert_eq!(report["samples_ms"], json!(samples));
}

fn paste_receiver(pasted: &str) -> String {
    let expected = STANDARD.encode(format!("\x1b[200~{pasted}\x1b[201~").as_bytes());
    let program = format!(
        "import os,termios,tty,base64\nold=termios.tcgetattr(0)\ntty.setraw(0)\nos.write(1,b'\\x1b[?2004h\\r\\n'+b'paste-'+b'receiver-ready\\r\\n')\ndata=b''\ntry:\n while not data.endswith(b'\\x1b[201~'):\n  data+=os.read(0,4096)\nfinally:\n termios.tcsetattr(0,termios.TCSANOW,old)\n os.write(1,b'\\x1b[?2004l')\nassert data==base64.b64decode('{expected}')\nprint('paste-'+'complete',flush=True)"
    );
    let invocation = format!("exec({})", serde_json::to_string(&program).unwrap());
    format!("python3 -c '{}'", invocation.replace('\'', "'\\''"))
}

#[test]
#[ignore = "needs the edge harness's fresh account, linked daemon and release binary"]
fn authenticated_interactive_session() {
    let mut password = Zeroizing::new(String::new());
    std::io::stdin()
        .lock()
        .read_line(&mut password)
        .expect("password on stdin");
    let mut pty = Pty::open("connect");
    pty.until(|pty| pty.screen().iter().any(|row| row.contains("Password")));
    pty.send(password.trim_end_matches(['\r', '\n']).as_bytes());
    // A traditional host sends DEL for the Mac Delete key and CR for Enter.
    // The extra character must be erased before submitting the real password.
    pty.send(b"x\x7f\r");
    pty.until(|pty| pty.screen().iter().any(|row| row.contains("Ready")));
    assert!(
        !pty.bytes
            .windows(password.trim().len())
            .any(|part| part == password.trim().as_bytes()),
        "the password must never reach host output"
    );
    // This host states no cell pixels. The machine still takes its content
    // area at connect, leaving one row for client chrome.
    pty.command("stty size; printf '%s%s\\n' connect- sized");
    pty.until(|pty| {
        let screen = pty.screen();
        screen.iter().any(|row| row.trim() == "23 80")
            && screen.iter().any(|row| row.trim() == "connect-sized")
    });
    measure_authoritative_echo(&mut pty);
    // The receiving program owns raw mode and checks the exact remote bytes.
    // Ctrl-b must reach an inner tmux; double Ctrl-\ sends Merkur's own prefix.
    let receiver = "import os,termios,tty\nold=termios.tcgetattr(0)\ntty.setraw(0)\nos.write(1,b'\\r\\nraw-'+b'keys-ready\\r\\n')\ndata=b''\ntry:\n while len(data)<8:\n  data+=os.read(0,8-len(data))\nfinally:\n termios.tcsetattr(0,termios.TCSANOW,old)\nassert data==b'\\r\\x7f\\x1b[3~\\x02\\x1c',repr(data)\nprint('raw-'+'keys-complete',flush=True)";
    let invocation = format!("exec({})", serde_json::to_string(receiver).unwrap());
    pty.command(&format!(
        "python3 -c '{}'",
        invocation.replace('\'', "'\\''")
    ));
    pty.until(|pty| {
        pty.screen()
            .iter()
            .any(|row| row.trim() == "raw-keys-ready")
    });
    pty.send(b"\r\x7f\x1b[3~\x02\x1c\x1c");
    pty.until(|pty| {
        pty.screen()
            .iter()
            .any(|row| row.trim() == "raw-keys-complete")
    });
    // The receiver explicitly requests bracketed paste. A shell that happens
    // to inherit 2004h is not a paste consumer (notably macOS Bash 3.2).
    let pasted = "first line\nhéllo 世界\nlast line";
    pty.command(&paste_receiver(pasted));
    pty.until(|pty| {
        pty.screen()
            .iter()
            .any(|row| row.trim() == "paste-receiver-ready")
    });
    pty.send(format!("\x1b[200~{pasted}\x1b[201~").as_bytes());
    pty.until(|pty| {
        pty.screen()
            .iter()
            .any(|row| row.trim() == "paste-complete")
    });
    let marker = format!("interactive-{}", std::process::id());
    let half = marker.len() / 2;
    let print = format!(
        "seq 1 400; printf '%s%s\\n' {} {}",
        &marker[..half],
        &marker[half..]
    );
    pty.command(&print);
    pty.until(|pty| pty.screen().iter().any(|row| row.trim() == marker));
    // The machine adopts the content area, leaving one row for client chrome.
    pty.resize(100, 30);
    pty.command("stty size; printf '%s%s\\n' resize- complete");
    pty.until(|pty| {
        let screen = pty.screen();
        screen.iter().any(|row| row.trim() == "29 100")
            && screen.iter().any(|row| row.trim() == "resize-complete")
    });
    assert!(
        pty.screen()[29].contains("Ctrl-\\"),
        "content cannot overwrite chrome"
    );
    // Exercise the shifted shortcut through the real host parser, then return
    // to the same independently interpreted remote screen.
    pty.send(b"\x1c\x1b[47:63;2;63u\x1b[47:63;2:3u");
    pty.until(|pty| {
        pty.screen()
            .iter()
            .any(|row| row.contains("MERKUR / SHORTCUTS"))
    });
    pty.resize(36, 10);
    pty.until(|pty| {
        pty.screen()
            .last()
            .is_some_and(|row| row.contains("Esc return"))
    });
    pty.send(b"\x1b[27u");
    pty.until(|pty| pty.screen().last().is_some_and(|row| row.contains("Ready")));
    pty.resize(100, 30);
    pty.command("stty size; printf '%s%s\\n' guide- returned");
    pty.until(|pty| {
        let screen = pty.screen();
        screen.iter().any(|row| row.trim() == "29 100")
            && screen.iter().any(|row| row.trim() == "guide-returned")
    });
    pty.send(b"\x1b[92;5u\x1b[113;;113u");
    pty.until(|pty| pty.exit.is_some());
    assert_eq!(pty.exit, Some(0));
    assert!(
        pty.bytes
            .windows(b"HOST_RESTORED".len())
            .any(|part| part == b"HOST_RESTORED")
    );
    let logout = Command::new(&pty.binary)
        .args(["logout", "--state-dir"])
        .arg(&pty.state_directory)
        .output()
        .expect("native logout starts");
    assert!(
        logout.status.success(),
        "logout failed: {}",
        String::from_utf8_lossy(&logout.stderr)
    );
    assert!(!pty.state_directory.join("account.json").exists());
}

#[test]
fn paste_receiver_runs_in_bash_and_checks_exact_multiline_utf8() {
    let pasted = "first line\nhéllo 世界\nlast line";
    let input = STANDARD.encode(format!("\x1b[200~{pasted}\x1b[201~").as_bytes());
    let script = r#"
import base64, os, pty, select, subprocess, sys, termios, time
master, slave = pty.openpty()
original = termios.tcgetattr(slave)
child = subprocess.Popen(['/bin/bash', '-c', sys.argv[1]], stdin=slave, stdout=slave, stderr=slave)
seen = bytearray()
sent = False
deadline = time.monotonic() + 10
try:
    while child.poll() is None:
        assert time.monotonic() < deadline, bytes(seen)
        if select.select([master], [], [], .1)[0]:
            seen.extend(os.read(master, 65536))
            if not sent and b'paste-receiver-ready' in seen:
                os.write(master, base64.b64decode(sys.argv[2]))
                sent = True
    while select.select([master], [], [], 0)[0]:
        seen.extend(os.read(master, 65536))
    assert child.returncode == 0, bytes(seen)
    assert sent and b'paste-complete' in seen, bytes(seen)
    # Darwin schedules canonical reprocessing (PENDIN) when raw mode ends.
    # A read consumes that kernel work before comparing all termios bits.
    os.set_blocking(slave, False)
    try:
        assert os.read(slave, 1) == b''
    except BlockingIOError:
        pass
    assert termios.tcgetattr(slave) == original, (original, termios.tcgetattr(slave))
finally:
    if child.poll() is None: child.kill()
    child.wait()
    os.close(master)
    os.close(slave)
"#;
    let result = Command::new("python3")
        .args(["-c", script, &paste_receiver(pasted), &input])
        .output()
        .expect("paste receiver fixture");
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

/// A loopback listener on this machine that sends back every byte it takes, then ends.
fn echo_listener() -> u16 {
    let echo = std::net::TcpListener::bind("127.0.0.1:0").expect("echo listener");
    let port = echo.local_addr().expect("echo address").port();
    std::thread::spawn(move || {
        for stream in echo.incoming() {
            let Ok(stream) = stream else { break };
            std::thread::spawn(move || {
                let (mut from, mut to) = (stream.try_clone().expect("echo stream"), stream);
                if std::io::copy(&mut from, &mut to).is_ok() {
                    // The client may already be gone; the copy ended either way.
                    let _closed = to.shutdown(std::net::Shutdown::Write);
                }
            });
        }
    });
    port
}

/// The first line a child prints on its standard output.
fn first_line(child: &mut Child) -> String {
    let mut line = String::new();
    BufReader::new(child.stdout.take().expect("child output"))
        .read_line(&mut line)
        .expect("child's first line");
    line
}

/// Sends 8 MiB through the forward at `loopback`:`port` and checks they come back in order.
fn echo_through(loopback: std::net::IpAddr, port: u16, round: u8) {
    let started = Instant::now();
    let payload: Vec<u8> = (0..8 << 20)
        .map(|index: u32| index.wrapping_mul(31).to_le_bytes()[0] ^ round)
        .collect();
    let stream = std::net::TcpStream::connect((loopback, port)).expect("forwarded port");
    stream
        .set_read_timeout(Some(Duration::from_secs(60)))
        .expect("read timeout");
    let mut writer = stream.try_clone().expect("forwarded stream");
    let sent = payload.clone();
    let writing = std::thread::spawn(move || {
        writer.write_all(&sent).expect("bytes reach the forward");
        writer
            .shutdown(std::net::Shutdown::Write)
            .expect("the forward takes our end");
    });
    let mut received = Vec::with_capacity(payload.len());
    let mut reader = stream;
    std::io::Read::read_to_end(&mut reader, &mut received).expect("the echo comes back");
    writing.join().expect("writer");
    assert!(
        received == payload,
        "round {round}: {} of {} bytes",
        received.len(),
        payload.len()
    );
    println!(
        "{}",
        json!({ "benchmark": "tunnel-forward-echo", "round": round, "loopback": loopback.to_string(), "bytes": payload.len(), "ms": started.elapsed().as_millis() })
    );
}

/// Signs in with `login`, then forwards a local port through the agent's tunnel session to an
/// echo listener on the linked machine (this one, in the harness) and checks that every byte
/// comes back in order, on two connections, one per loopback: the second rides the session the
/// first opened. Ctrl-C stops the forward and `agent stop` the agent.
#[test]
#[ignore = "needs the edge harness's fresh account, linked daemon and release binary"]
fn authenticated_tunnel_forward() {
    let mut password = Zeroizing::new(String::new());
    std::io::stdin()
        .lock()
        .read_line(&mut password)
        .expect("password on stdin");
    let mut pty = Pty::open("login");
    pty.until(|pty| pty.screen().iter().any(|row| row.contains("Password")));
    pty.send(password.trim_end_matches(['\r', '\n']).as_bytes());
    pty.send(b"\r");
    pty.until(|pty| pty.exit.is_some());
    assert_eq!(pty.exit, Some(0), "login: {:?}", pty.screen());
    let echo_port = echo_listener();

    let directory = pty.state_directory.to_str().expect("test path").to_owned();
    let mut agent = Command::new(&pty.binary)
        .args(["agent", "--state-dir", &directory])
        .args(edge_flags())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("agent starts");
    assert_eq!(first_line(&mut agent).trim_end(), "ready");

    let machine = std::env::var("MERKUR_TUI_TEST_MACHINE").expect("MERKUR_TUI_TEST_MACHINE");
    let (forward, port) = start_forward(&pty.binary, &machine, echo_port, &directory);
    echo_through(std::net::Ipv4Addr::LOCALHOST.into(), port, 0);
    echo_through(std::net::Ipv6Addr::LOCALHOST.into(), port, 1);
    interrupt(forward);
    exec_reports_streams_and_status(&pty.binary, &directory, &machine);
    stop_agent(&pty.binary, &directory);
    assert!(agent.wait().expect("the agent exits").success());

    // Straight after a stop, a command starts its own agent: the stopped one gave up its socket
    // and its lock before it said so.
    let (forward, port) = start_forward(&pty.binary, &machine, echo_port, &directory);
    echo_through(std::net::Ipv4Addr::LOCALHOST.into(), port, 2);
    interrupt(forward);
    stop_agent(&pty.binary, &directory);
}

/// `merkur-tui forward` from a free local port to `echo_port` on the machine, and that port.
fn start_forward(binary: &str, machine: &str, echo_port: u16, directory: &str) -> (Child, u16) {
    let mut forward = Command::new(binary)
        .args(["forward", machine, &format!("0:{echo_port}")])
        .args(["--state-dir", directory])
        .args(edge_flags())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("forward starts");
    let listening = first_line(&mut forward);
    assert!(
        listening.starts_with("Forwarding localhost:"),
        "forward's first line: {listening:?}"
    );
    let port = listening
        .strip_prefix("Forwarding localhost:")
        .and_then(|rest| rest.split_once(' '))
        .map(|(port, _)| port)
        .expect("forward's port")
        .parse()
        .expect("forward port");
    (forward, port)
}

/// `merkur-tui exec` on the machine: separate output and errors, the command's status, its input
/// to the end, and a signal's status.
fn exec_reports_streams_and_status(binary: &str, directory: &str, machine: &str) {
    let exec = |words: &[&str], input: &[u8]| {
        let mut child = Command::new(binary)
            .args(["exec", "--state-dir", directory])
            .args(edge_flags())
            .arg(machine)
            .args(words)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("exec starts");
        let mut stdin = child.stdin.take().expect("exec input");
        let input = input.to_vec();
        let writing = std::thread::spawn(move || stdin.write_all(&input));
        let started = Instant::now();
        let output = child.wait_with_output().expect("exec ends");
        writing
            .join()
            .expect("writer")
            .expect("exec takes its input");
        (output, started.elapsed())
    };
    let (output, took) = exec(&["printf out; printf err >&2; exit 3"], b"");
    assert_eq!(
        (
            output.stdout.as_slice(),
            output.stderr.as_slice(),
            output.status.code()
        ),
        (&b"out"[..], &b"err"[..], Some(3))
    );
    println!(
        "{}",
        json!({ "benchmark": "tunnel-exec-first", "ms": took.as_millis() })
    );
    let input: Vec<u8> = (0..4u32 << 20)
        .map(|index| index.to_le_bytes()[1])
        .collect();
    let (output, took) = exec(&["cat"], &input);
    assert!(
        output.stdout == input,
        "{} of {} bytes",
        output.stdout.len(),
        input.len()
    );
    assert_eq!(output.status.code(), Some(0));
    println!(
        "{}",
        json!({ "benchmark": "tunnel-exec-cat", "bytes": input.len(), "ms": took.as_millis() })
    );
    let (output, _) = exec(&["kill -9 $$"], b"");
    assert_eq!(output.status.code(), Some(137), "{output:?}");
    client_ends_with_its_command(binary, directory, machine);
    command_ends_with_its_client(binary, directory, machine);
    git_through_the_ssh_front_end(binary, directory, machine);
    openssh_through_the_proxy(binary, directory, machine);
}

/// OpenSSH's own `ssh` and `sftp` reach the machine through `merkur-tui ssh-proxy`, with the options
/// `merkur ssh --setup` writes for `Host *.merkur`.
fn openssh_through_the_proxy(binary: &str, directory: &str, machine: &str) {
    let proxy = format!(
        "ProxyCommand={binary} ssh-proxy --state-dir {directory} {} %n",
        edge_flags().join(" ")
    );
    let options = [
        "-F",
        "/dev/null",
        "-o",
        proxy.as_str(),
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        "UserKnownHostsFile=/dev/null",
        "-o",
        "LogLevel=ERROR",
    ];
    let host = format!("{machine}.merkur");
    let started = Instant::now();
    let output = Command::new("ssh")
        .args(options)
        .arg(&host)
        .arg("printf ok; printf err >&2; exit 4")
        .stdin(Stdio::null())
        .output()
        .expect("ssh runs");
    assert_eq!(
        (
            output.stdout.as_slice(),
            output.stderr.as_slice(),
            output.status.code()
        ),
        (&b"ok"[..], &b"err"[..], Some(4)),
        "{output:?}"
    );
    println!(
        "{}",
        json!({ "benchmark": "tunnel-openssh-command", "ms": started.elapsed().as_millis() })
    );

    let root = std::path::PathBuf::from(directory).join("sftp");
    std::fs::create_dir_all(&root).expect("sftp root");
    let sent: Vec<u8> = (0..1u32 << 20)
        .map(|index| index.to_le_bytes()[2])
        .collect();
    std::fs::write(root.join("sent"), &sent).expect("local file");
    std::fs::write(
        root.join("batch"),
        format!(
            "put {} {}\n",
            root.join("sent").display(),
            root.join("received").display()
        ),
    )
    .expect("sftp batch");
    let output = Command::new("sftp")
        .args(options)
        .arg("-b")
        .arg(root.join("batch"))
        .arg(&host)
        .stdin(Stdio::null())
        .output()
        .expect("sftp runs");
    assert!(output.status.success(), "sftp: {output:?}");
    assert!(
        std::fs::read(root.join("received")).expect("the uploaded file") == sent,
        "the upload arrives whole"
    );
}

/// git clones and pushes over `merkur-tui ssh` as it would over `ssh`: its upload-pack and
/// receive-pack run on the machine (this one, in the harness) as exec flows.
fn git_through_the_ssh_front_end(binary: &str, directory: &str, machine: &str) {
    let root = std::path::PathBuf::from(directory).join("git");
    let git = |args: &[&str]| {
        let output = Command::new("git")
            .args([
                "-c",
                "user.name=Merkur",
                "-c",
                "user.email=merkur@example.invalid",
            ])
            .args(args)
            .env(
                "GIT_SSH_COMMAND",
                format!(
                    "{binary} ssh --state-dir {directory} {}",
                    edge_flags().join(" ")
                ),
            )
            .output()
            .expect("git runs");
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).into_owned()
    };
    let path = |name: &str| root.join(name).to_str().expect("test path").to_owned();
    std::fs::create_dir_all(&root).expect("git root");
    git(&["init", "-q", "--bare", "-b", "main", &path("origin.git")]);
    git(&["init", "-q", "-b", "main", &path("seed")]);
    std::fs::write(root.join("seed/hello"), "from the seed\n").expect("seed file");
    git(&["-C", &path("seed"), "add", "hello"]);
    git(&["-C", &path("seed"), "commit", "-q", "-m", "seed"]);
    git(&[
        "-C",
        &path("seed"),
        "push",
        "-q",
        &path("origin.git"),
        "main",
    ]);

    let url = format!("ssh://{machine}{}", path("origin.git"));
    let started = Instant::now();
    git(&["ls-remote", &url]);
    println!(
        "{}",
        json!({ "benchmark": "tunnel-git-ls-remote", "ms": started.elapsed().as_millis() })
    );
    let started = Instant::now();
    git(&["clone", "-q", &url, &path("clone")]);
    let cloned = Instant::now().duration_since(started);
    assert_eq!(
        std::fs::read_to_string(root.join("clone/hello")).expect("cloned file"),
        "from the seed\n"
    );
    std::fs::write(root.join("clone/reply"), "from the clone\n").expect("reply file");
    git(&["-C", &path("clone"), "add", "reply"]);
    git(&["-C", &path("clone"), "commit", "-q", "-m", "reply"]);
    git(&["-C", &path("clone"), "push", "-q", "origin", "main"]);
    let log = git(&["-C", &path("origin.git"), "log", "--format=%s", "main"]);
    assert_eq!(log, "reply\nseed\n");
    println!(
        "{}",
        json!({ "benchmark": "tunnel-git-clone", "ms": cloned.as_millis() })
    );
}

/// `merkur-tui exec` ends with its command's status while its own input is still open, as a
/// terminal's is: the command's end is the client's, as it is `ssh`'s.
fn client_ends_with_its_command(binary: &str, directory: &str, machine: &str) {
    let mut client = Command::new(binary)
        .args(["exec", "--state-dir", directory])
        .args(edge_flags())
        .args([machine, "printf done; exit 5"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("exec starts");
    // Held open, never written, until the client has ended.
    let input = client.stdin.take();
    let deadline = Instant::now() + Duration::from_secs(30);
    let status = loop {
        if let Some(status) = client.try_wait().expect("the client is waited for") {
            break status;
        }
        let late = Instant::now() >= deadline;
        if late {
            let _killed = client.kill();
        }
        assert!(
            !late,
            "exec outlived its command while its input stayed open"
        );
        std::thread::sleep(Duration::from_millis(20));
    };
    drop(input);
    let mut printed = String::new();
    std::io::Read::read_to_string(
        &mut client.stdout.take().expect("exec output"),
        &mut printed,
    )
    .expect("exec output reads");
    assert_eq!((printed.as_str(), status.code()), ("done", Some(5)));
}

/// A killed `merkur-tui exec` takes its command with it: the machine (this one, in the harness)
/// kills the command once the client is gone.
fn command_ends_with_its_client(binary: &str, directory: &str, machine: &str) {
    let mut client = Command::new(binary)
        .args(["exec", "--state-dir", directory])
        .args(edge_flags())
        .args([machine, "printf '%s\\n' $$; exec sleep 300"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("exec starts");
    let pid: i32 = first_line(&mut client)
        .trim()
        .parse()
        .expect("the command's pid");
    client.kill().expect("the client dies");
    client.wait().expect("the client is reaped");
    let deadline = Instant::now() + Duration::from_secs(10);
    // SAFETY: signal 0 only asks whether a process exists.
    while unsafe { libc::kill(pid, 0) } == 0 {
        assert!(
            Instant::now() < deadline,
            "the command {pid} outlived its client"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Ctrl-C stops a forward cleanly.
fn interrupt(mut forward: Child) {
    let pid = i32::try_from(forward.id()).expect("forward's pid");
    // SAFETY: a live child's pid, and a signal number; no memory is touched.
    assert_eq!(unsafe { libc::kill(pid, libc::SIGINT) }, 0);
    assert!(forward.wait().expect("forward exits").success());
}

fn stop_agent(binary: &str, directory: &str) {
    let stopped = Command::new(binary)
        .args(["agent", "stop", "--state-dir", directory])
        .output()
        .expect("agent stop runs");
    assert!(
        stopped.status.success(),
        "agent stop: {}",
        String::from_utf8_lossy(&stopped.stderr)
    );
}
