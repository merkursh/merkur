//! `merkur-dataplane ssh-session`: an SSH server on this process's standard input and output, one
//! process per SSH flow (`session-wire-spec.md` §13.5), so the SSH protocol is parsed outside the
//! dataplane. The flow already authenticated its client as a delegation of the machine's account,
//! so the server accepts the `none` method and runs everything as the daemon's user; its host key
//! is made for the session, as the flow, not the key, authenticates the machine.
//!
//! A session channel runs a login shell, a command, or the `sftp` subsystem, on pipes or in a
//! terminal; a `direct-tcpip` channel reaches a loopback port. Agent and X11 forwarding and remote
//! forwards are refused. A channel's command runs in a session of its own: a terminal's closes,
//! hanging it up, and a piped command's streams close, when the channel or the connection ends,
//! as `sshd` ends them.

use std::ffi::OsStr;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::os::fd::AsFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::process::CommandExt;
use std::sync::Arc;

use merkur_wire::tunnel::exec::Exit;
use russh::keys::PrivateKey;
use russh::server::{self, Auth, ChannelOpenHandle, Handle, Msg, Session};
use russh::{Channel, ChannelId, ChannelMsg, MethodKind, MethodSet, Sig};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio::net::unix::pipe;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use zeroize::Zeroizing;

use crate::child::{self, Reaper, Resize};

/// Wire fact: where an OpenSSH `sftp-server` is installed on the machines Merkur runs on, in the
/// order they are searched: Debian and Ubuntu, macOS, then Arch and Fedora.
const SFTP_SERVERS: [&str; 3] = [
    "/usr/lib/openssh/sftp-server",
    "/usr/libexec/sftp-server",
    "/usr/lib/ssh/sftp-server",
];
/// The bytes a channel may be sent before it takes them: OpenSSH's 2 MiB would hold an upload to
/// 2 MiB a round trip.
const CHANNEL_WINDOW: u32 = 16 * 1024 * 1024;

/// Runs the session on standard input and output until the client leaves; `args` are
/// `--shell <login shell>`.
pub(crate) fn run(args: &[String]) -> i32 {
    let [flag, shell] = args else {
        return 2;
    };
    if flag != "--shell" {
        return 2;
    }
    let shell: Arc<str> = Arc::from(shell.as_str());
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(_unbuilt) => return 1,
    };
    match runtime.block_on(serve(shell)) {
        Ok(()) => 0,
        Err(error) => {
            tracing::warn!(%error, "ssh session ended");
            1
        }
    }
}

async fn serve(shell: Arc<str>) -> io::Result<()> {
    let stdin = pipe::Receiver::from_owned_fd(io::stdin().as_fd().try_clone_to_owned()?)?;
    let stdout = pipe::Sender::from_owned_fd(io::stdout().as_fd().try_clone_to_owned()?)?;
    serve_on(tokio::io::join(stdin, stdout), shell).await
}

/// The session on `stream`, its client's connection.
async fn serve_on(
    stream: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    shell: Arc<str>,
) -> io::Result<()> {
    let mut methods = MethodSet::empty();
    methods.push(MethodKind::None);
    let config = server::Config {
        methods,
        keys: vec![host_key()?],
        auth_rejection_time: std::time::Duration::ZERO,
        auth_rejection_time_initial: Some(std::time::Duration::ZERO),
        window_size: CHANNEL_WINDOW,
        // The flow keeps the session alive and ends it: an idle session stays.
        inactivity_timeout: None,
        keepalive_interval: None,
        ..server::Config::default()
    };
    let running = server::run_stream(
        Arc::new(config),
        stream,
        Server {
            shell,
            channels: Arc::new(Semaphore::new(SESSION_CHANNELS_MAX)),
            terminals: Arc::new(Semaphore::new(SESSION_TERMINALS_MAX)),
            forwards: Arc::new(Semaphore::new(SESSION_FORWARDS_MAX)),
        },
    )
    .await
    .map_err(io::Error::other)?;
    running.await.map_err(io::Error::other)
}

/// An Ed25519 host key for this session alone.
fn host_key() -> io::Result<PrivateKey> {
    use ring::rand::SecureRandom;
    let mut seed = Zeroizing::new([0; 32]);
    ring::rand::SystemRandom::new()
        .fill(&mut *seed)
        .map_err(|_unspecified| io::Error::other("no system randomness"))?;
    let keypair = russh::keys::ssh_key::private::Ed25519Keypair::from_seed(&seed);
    PrivateKey::new(keypair.into(), "").map_err(io::Error::other)
}

/// Resource bounds on one session: the channels that each run a process, the terminals they hold,
/// which are the machine's and its terminal sessions' too, and the local forwards, each a socket.
const SESSION_CHANNELS_MAX: usize = 32;
const SESSION_TERMINALS_MAX: usize = 8;
const SESSION_FORWARDS_MAX: usize = 256;
/// Resource bound on the variables one channel sets.
const CHANNEL_VARIABLES_MAX: usize = 64;

struct Server {
    shell: Arc<str>,
    channels: Arc<Semaphore>,
    terminals: Arc<Semaphore>,
    forwards: Arc<Semaphore>,
}

impl server::Handler for Server {
    type Error = russh::Error;

    async fn auth_none(&mut self, _user: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }

    /// A session channel past the bound is refused: dropping `reply` refuses it.
    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let Ok(permit) = Arc::clone(&self.channels).try_acquire_owned() else {
            return Ok(());
        };
        reply.accept().await;
        tokio::spawn(serve_channel(
            channel,
            session.handle(),
            Arc::clone(&self.shell),
            Arc::clone(&self.terminals),
            permit,
        ));
        Ok(())
    }

    /// A local forward reaches only this machine's loopback, `localhost` being 127.0.0.1, then
    /// ::1, never a name looked up. It connects on a task of its own, so a slow connect stalls no
    /// other channel; dropping `reply` refuses it.
    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host: &str,
        port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let Ok(port) = u16::try_from(port) else {
            return Ok(());
        };
        let addresses: Vec<IpAddr> = if host == "localhost" {
            vec![Ipv4Addr::LOCALHOST.into(), Ipv6Addr::LOCALHOST.into()]
        } else {
            match host.parse::<IpAddr>() {
                Ok(address) if address.is_loopback() => vec![address],
                Ok(_) | Err(_) => return Ok(()),
            }
        };
        let Ok(permit) = Arc::clone(&self.forwards).try_acquire_owned() else {
            return Ok(());
        };
        tokio::spawn(async move {
            let mut reached = None;
            for address in addresses {
                if let Ok(stream) = TcpStream::connect((address, port)).await {
                    reached = Some(stream);
                    break;
                }
            }
            let Some(mut stream) = reached else {
                return;
            };
            reply.accept().await;
            let mut channel = channel.into_stream();
            // Either end closing is how a forward ends.
            let _ended = tokio::io::copy_bidirectional(&mut channel, &mut stream).await;
            drop(permit);
        });
        Ok(())
    }
}

/// What a session channel runs.
enum Run {
    Shell,
    Command(Vec<u8>),
    Sftp,
}

/// Takes a session channel's requests until it names what it runs, then runs it. A terminal past
/// the session's bound, a variable past the channel's, and forwarding are refused.
#[expect(
    clippy::wildcard_enum_match_arm,
    reason = "ChannelMsg is non_exhaustive: a request this server does not know is ignored"
)]
async fn serve_channel(
    mut channel: Channel<Msg>,
    handle: Handle,
    shell: Arc<str>,
    terminals: Arc<Semaphore>,
    _place: OwnedSemaphorePermit,
) {
    let id = channel.id();
    let mut terminal = None;
    let mut env = Vec::new();
    let run = loop {
        let Some(request) = channel.wait().await else {
            return;
        };
        match request {
            ChannelMsg::RequestPty {
                want_reply,
                term,
                col_width,
                row_height,
                ..
            } => {
                let held = match terminal.take() {
                    Some((_, _, _, held)) => Some(held),
                    None => Arc::clone(&terminals).try_acquire_owned().ok(),
                };
                let granted = held.is_some();
                if let Some(held) = held {
                    terminal = Some((term, size(col_width), size(row_height), held));
                }
                answer(&handle, id, want_reply, granted).await;
            }
            ChannelMsg::SetEnv {
                want_reply,
                variable_name,
                variable_value,
            } => {
                let granted = env.len() < CHANNEL_VARIABLES_MAX;
                if granted {
                    env.push((variable_name, variable_value));
                }
                answer(&handle, id, want_reply, granted).await;
            }
            ChannelMsg::RequestShell { want_reply } => {
                answer(&handle, id, want_reply, true).await;
                break Run::Shell;
            }
            ChannelMsg::Exec {
                want_reply,
                command,
            } => {
                answer(&handle, id, want_reply, true).await;
                break Run::Command(command);
            }
            ChannelMsg::RequestSubsystem { want_reply, name } => {
                let sftp = name == "sftp";
                answer(&handle, id, want_reply, sftp).await;
                if sftp {
                    break Run::Sftp;
                }
            }
            ChannelMsg::RequestX11 { want_reply, .. } | ChannelMsg::AgentForward { want_reply } => {
                answer(&handle, id, want_reply, false).await;
            }
            ChannelMsg::Eof | ChannelMsg::Close => return,
            _ => {}
        }
    };
    let command = command(&shell, &run, &env);
    let started = match &terminal {
        Some((term, cols, rows, _)) => {
            child::in_terminal(command, *cols, *rows, term).map(|child| {
                (
                    Input::Terminal(child.input, child.resize),
                    Output::Terminal(child.output),
                    None,
                    child.exit,
                    child.reaper,
                )
            })
        }
        None => child::piped(command).map(|child| {
            (
                Input::Piped(child.stdin),
                Output::Piped(child.stdout),
                Some(child.stderr),
                child.exit,
                child.reaper,
            )
        }),
    };
    match started {
        Ok((input, output, errors, exit, reaper)) => {
            relay(channel, &handle, input, output, errors, exit, reaper).await;
        }
        Err(_unstarted) => {
            // A command that could not start ends its channel as `sshd` does, with status 127.
            let _told = handle.exit_status_request(id, 127).await;
            let _closed = (handle.eof(id).await, handle.close(id).await);
        }
    }
    drop(terminal);
}

fn size(cells: u32) -> u16 {
    u16::try_from(cells).unwrap_or(u16::MAX).max(1)
}

async fn answer(handle: &Handle, id: ChannelId, want_reply: bool, granted: bool) {
    if !want_reply {
        return;
    }
    // A connection that went has nobody to answer.
    let _answered = if granted {
        handle.channel_success(id).await
    } else {
        handle.channel_failure(id).await
    };
}

/// The command a channel runs, as `sshd` runs it: a login shell, `shell -c`, or the `sftp-server`
/// this machine has, in the user's home with the variables the client set.
fn command(shell: &str, run: &Run, env: &[(String, String)]) -> std::process::Command {
    let mut command = match run {
        Run::Shell => {
            let mut command = std::process::Command::new(shell);
            let name = std::path::Path::new(shell)
                .file_name()
                .map_or_else(|| shell.into(), OsStr::to_string_lossy);
            command.arg0(format!("-{name}"));
            command
        }
        Run::Command(line) => {
            let mut command = std::process::Command::new(shell);
            command.arg("-c").arg(OsStr::from_bytes(line));
            command
        }
        Run::Sftp => {
            let server = SFTP_SERVERS
                .iter()
                .find(|server| std::path::Path::new(server).exists())
                .unwrap_or(&SFTP_SERVERS[0]);
            std::process::Command::new(server)
        }
    };
    command
        .envs(env.iter().map(|(name, value)| (name, value)))
        .env("SHELL", shell)
        .current_dir(std::env::var_os("HOME").unwrap_or_else(|| "/".into()));
    command
}

/// Where a channel's data goes: a command's input, or its terminal's, with the terminal's size;
/// `Closed` once the command closed it, after which what the client sends is dropped.
enum Input {
    Piped(tokio::process::ChildStdin),
    Terminal(child::TerminalInput, Resize),
    Closed,
}

/// A command's output: its pipe, or its terminal.
enum Output {
    Piped(tokio::process::ChildStdout),
    Terminal(child::TerminalOutput),
}

impl tokio::io::AsyncRead for Output {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Piped(output) => std::pin::Pin::new(output).poll_read(cx, buf),
            Self::Terminal(output) => std::pin::Pin::new(output).poll_read(cx, buf),
        }
    }
}

impl Input {
    /// Hands the command `data`: a command that closed its input, or whose terminal is gone,
    /// takes nothing more, and the channel goes on to its exit.
    async fn give(&mut self, data: &[u8]) {
        let given = match self {
            Self::Piped(stdin) => stdin.write_all(data).await,
            Self::Terminal(terminal, _) => terminal.write_all(data).await,
            Self::Closed => return,
        };
        if given.is_err() {
            *self = Self::Closed;
        }
    }
}

/// Relays a channel to its command until its output, errors and exit have been sent, then sends
/// its exit and ends the channel. The client's input is taken all the while, as `sshd` takes it;
/// a channel the client closes first closes the command's streams instead.
#[expect(
    clippy::wildcard_enum_match_arm,
    reason = "ChannelMsg is non_exhaustive: a message this server does not know is ignored"
)]
async fn relay(
    channel: Channel<Msg>,
    handle: &Handle,
    mut input: Input,
    output: Output,
    errors: Option<tokio::process::ChildStderr>,
    exit: tokio::sync::oneshot::Receiver<Exit>,
    reaper: Reaper,
) {
    let id = channel.id();
    let (mut requests, writer) = channel.split();
    let finishing = async {
        let errors = async {
            if let Some(errors) = errors {
                // A channel the client closed takes nothing more.
                let _sent = writer.extended_data(1, errors).await;
            }
        };
        let (_sent, ()) = tokio::join!(writer.data(output), errors);
        // A command whose exit went unreported is told as one that could not run.
        let exit = exit.await.unwrap_or(Exit::Status(127));
        // A connection that went has nobody to tell.
        let _told = match exit {
            Exit::Status(status) => handle.exit_status_request(id, status).await,
            Exit::Signal(signal) => {
                handle
                    .exit_signal_request(id, sig_of(signal), false, String::new(), String::new())
                    .await
            }
        };
        let _ended = (handle.eof(id).await, handle.close(id).await);
    };
    let taking = async {
        while let Some(message) = requests.wait().await {
            match message {
                ChannelMsg::Data { data } => input.give(&data).await,
                // The client's input ended: the command's does.
                ChannelMsg::Eof => {
                    if let Input::Piped(_) = input {
                        input = Input::Closed;
                    }
                }
                ChannelMsg::WindowChange {
                    col_width,
                    row_height,
                    ..
                } => {
                    if let Input::Terminal(_, resize) = &mut input
                        && resize(size(col_width), size(row_height)).is_err()
                    {
                        // A terminal that cannot be resized is gone.
                        input = Input::Closed;
                    }
                }
                ChannelMsg::Signal { signal } => {
                    if let Some(signal) = signal_of(&signal) {
                        reaper.signal(signal);
                    }
                }
                _ => {}
            }
        }
    };
    tokio::select! {
        () = finishing => {}
        // The client closed the channel: closing the command's streams ends it as `sshd` would.
        () = taking => {}
    }
    drop(reaper);
}

/// The signals a client may send its command (RFC 4254 §6.10).
fn signal_of(signal: &Sig) -> Option<rustix::process::Signal> {
    use rustix::process::Signal;
    Some(match signal {
        Sig::ABRT => Signal::ABORT,
        Sig::ALRM => Signal::ALARM,
        Sig::FPE => Signal::FPE,
        Sig::HUP => Signal::HUP,
        Sig::ILL => Signal::ILL,
        Sig::INT => Signal::INT,
        Sig::KILL => Signal::KILL,
        Sig::PIPE => Signal::PIPE,
        Sig::QUIT => Signal::QUIT,
        Sig::SEGV => Signal::SEGV,
        Sig::TERM => Signal::TERM,
        Sig::USR1 => Signal::USR1,
        Sig::Custom(_) => return None,
    })
}

/// The name a client is told a signal that ended its command by.
fn sig_of(signal: u32) -> Sig {
    let named = [
        (libc::SIGABRT, Sig::ABRT),
        (libc::SIGALRM, Sig::ALRM),
        (libc::SIGFPE, Sig::FPE),
        (libc::SIGHUP, Sig::HUP),
        (libc::SIGILL, Sig::ILL),
        (libc::SIGINT, Sig::INT),
        (libc::SIGKILL, Sig::KILL),
        (libc::SIGPIPE, Sig::PIPE),
        (libc::SIGQUIT, Sig::QUIT),
        (libc::SIGSEGV, Sig::SEGV),
        (libc::SIGTERM, Sig::TERM),
        (libc::SIGUSR1, Sig::USR1),
        (libc::SIGUSR2, Sig::Custom("USR2".into())),
        (libc::SIGBUS, Sig::Custom("BUS".into())),
        (libc::SIGSYS, Sig::Custom("SYS".into())),
        (libc::SIGTRAP, Sig::Custom("TRAP".into())),
        (libc::SIGXCPU, Sig::Custom("XCPU".into())),
        (libc::SIGXFSZ, Sig::Custom("XFSZ".into())),
        (libc::SIGVTALRM, Sig::Custom("VTALRM".into())),
        (libc::SIGPROF, Sig::Custom("PROF".into())),
    ];
    named
        .into_iter()
        .find(|(number, _)| u32::try_from(*number).is_ok_and(|number| number == signal))
        .map_or_else(|| Sig::Custom(signal.to_string()), |(_, sig)| sig)
}

#[cfg(test)]
#[path = "ssh_session_tests.rs"]
mod tests;
