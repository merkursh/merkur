//! Tunnel sessions' flows at this daemon (`session-wire-spec.md` §13.6): the hub
//! `merkur_tunnel::daemon` runs, over WebTransport carriers, reaching loopback TCP and commands.
//!
//! The owner authenticates each tunnel session with the hub as its Noise transport installs,
//! sends the session's `TUNNEL_READY` once its interactive carrier links, and passes on every
//! `FLOW_RELEASE`; the carriers hand the hub every flow segment they accept. Nothing a flow
//! carries passes through the owner.

use std::ffi::OsStr;
use std::io;
use std::os::fd::OwnedFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::process::CommandExt;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use std::task::{Context, Poll, ready};

use merkur_tunnel::Budgets;
use merkur_tunnel::daemon::{Connector, Hub};
use merkur_tunnel::exec::{Input, Output};
use merkur_wire::protocol::{
    MSG_TYPE_TUNNEL_READY, MSG_TYPE_TUNNEL_SUPERSEDED, encode_proto_frame,
};
use merkur_wire::tunnel::TunnelReady;
use merkur_wire::tunnel::exec::Exit;
use merkur_wire::tunnel::flow::{Exec, ResetCode, Target, Terminal};
use rustix::process::Pid;
use tokio::io::unix::AsyncFd;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::process::{ChildStderr, ChildStdin, ChildStdout};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, oneshot};
use wtransport::{Connection, RecvStream};

/// Resource bound on what this daemon's flows keep for resending, all together.
const RETAINED_BYTES: u64 = 256 * 1024 * 1024;
/// Resource bound on what this daemon's flows may be sent before their sockets take it.
const RECEIVED_BYTES: u64 = 256 * 1024 * 1024;
/// Resource bound on the commands this daemon runs in terminals at once: each holds one of the
/// machine's terminals, which its terminal sessions need as well. A genesis past it is refused
/// with `Limit`.
const TERMINALS_MAX: usize = 64;

pub(crate) type TunnelHub = Hub<Arc<Connection>, RecvStream, Targets>;

/// The hub; an exec runs in `shell`, the login shell terminal sessions start.
pub(crate) fn hub(shell: Arc<str>) -> TunnelHub {
    Hub::new(
        Budgets::new(RETAINED_BYTES, RECEIVED_BYTES),
        Targets {
            shell,
            terminals: Arc::new(Semaphore::new(TERMINALS_MAX)),
        },
    )
}

/// What a flow's target reaches: a loopback TCP listener, or a command the daemon's user's
/// shell runs as `ssh` runs one.
#[derive(Clone)]
pub(crate) struct Targets {
    shell: Arc<str>,
    terminals: Arc<Semaphore>,
}

pub(crate) enum TargetRead {
    Tcp(OwnedReadHalf),
    Exec(ExecOutput),
}

pub(crate) enum TargetWrite {
    Tcp(OwnedWriteHalf),
    Exec(ExecInput, Reaper),
}

type Resize = Box<dyn FnMut(u16, u16) -> io::Result<()> + Send + Unpin>;

pub(crate) enum ExecOutput {
    Piped(Output<ChildStdout, ChildStderr>),
    Terminal(Output<TerminalOutput, tokio::io::Empty>),
}

pub(crate) enum ExecInput {
    Piped(Input<ChildStdin, Resize>),
    Terminal {
        input: Input<TerminalInput, Resize>,
        /// One of [`TERMINALS_MAX`], held while the terminal is.
        _terminal: OwnedSemaphorePermit,
    },
}

impl Connector for Targets {
    type Read = TargetRead;
    type Write = TargetWrite;

    async fn connect(&self, target: Target) -> Result<(Self::Read, Self::Write), ResetCode> {
        match target {
            Target::Connect { address, port } => {
                let stream = TcpStream::connect((address, port))
                    .await
                    .map_err(|_unreached| ResetCode::Refused)?;
                stream
                    .set_nodelay(true)
                    .map_err(|_unreached| ResetCode::Refused)?;
                let (read, write) = stream.into_split();
                Ok((TargetRead::Tcp(read), TargetWrite::Tcp(write)))
            }
            Target::Exec(exec) => match exec.terminal() {
                None => self.piped(&exec).map_err(|_unstarted| ResetCode::Refused),
                Some(terminal) => {
                    let permit = Arc::clone(&self.terminals)
                        .try_acquire_owned()
                        .map_err(|_bound| ResetCode::Limit)?;
                    self.terminal(&exec, terminal, permit)
                        .map_err(|_unstarted| ResetCode::Refused)
                }
            },
        }
    }

    /// A clean end drops the socket, which sends its FIN, or leaves the command that exited; an
    /// abort sends RST instead, or kills the command's process group, so the application sees
    /// the flow cut short. Either way a command's process is reaped once its group has been
    /// dealt with, never before: until then its id cannot name another process.
    fn close(&self, (read, write): (Self::Read, Self::Write), clean: bool) {
        match write {
            TargetWrite::Tcp(write) => {
                if !clean
                    && let TargetRead::Tcp(read) = read
                    && let Ok(stream) = read.reunite(write)
                {
                    // A socket that cannot take the option is dropped as it is.
                    let _unset = stream.set_zero_linger();
                }
            }
            TargetWrite::Exec(input, reaper) => {
                if !clean {
                    reaper.kill();
                }
                // The terminal closes with its halves, which hangs it up.
                drop((read, input, reaper));
            }
        }
    }
}

impl Targets {
    /// `shell -c command` in the daemon user's home, as `ssh` runs a command, in a session and
    /// process group of its own.
    fn command(&self, exec: &Exec) -> std::process::Command {
        let mut command = std::process::Command::new(&*self.shell);
        command
            .arg("-c")
            .arg(OsStr::from_bytes(exec.command()))
            .env("SHELL", &*self.shell)
            .current_dir(std::env::var_os("HOME").unwrap_or_else(|| "/".into()));
        command
    }

    fn piped(&self, exec: &Exec) -> io::Result<(TargetRead, TargetWrite)> {
        let mut command = self.command(exec);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // SAFETY: setsid takes no arguments, touches no memory and is async-signal-safe.
        unsafe {
            command.pre_exec(|| {
                rustix::process::setsid()?;
                Ok(())
            });
        }
        let mut child = command.spawn()?;
        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            return Err(io::Error::other("a command without its pipes"));
        };
        let (reaper, exit, _exited) = Reaper::watch(&child)?;
        let output = Output::new(
            ChildStdout::from_std(stdout)?,
            Some(ChildStderr::from_std(stderr)?),
            exit,
        );
        let input = Input::new(ChildStdin::from_std(stdin)?, None::<Resize>);
        Ok((
            TargetRead::Exec(ExecOutput::Piped(output)),
            TargetWrite::Exec(ExecInput::Piped(input), reaper),
        ))
    }

    fn terminal(
        &self,
        exec: &Exec,
        terminal: &Terminal,
        permit: OwnedSemaphorePermit,
    ) -> io::Result<(TargetRead, TargetWrite)> {
        use rustix::fs::{Mode, OFlags};
        use rustix::pty::OpenptFlags;
        let master = rustix::pty::openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY)?;
        // Before any spawn: the master is the flow's, and no command inherits it.
        rustix::io::fcntl_setfd(&master, rustix::io::FdFlags::CLOEXEC)?;
        rustix::pty::grantpt(&master)?;
        rustix::pty::unlockpt(&master)?;
        let name = rustix::pty::ptsname(&master, Vec::new())?;
        let slave: OwnedFd = rustix::fs::open(
            name.as_c_str(),
            OFlags::RDWR | OFlags::NOCTTY | OFlags::CLOEXEC,
            Mode::empty(),
        )?;
        resize(&master, terminal.cols(), terminal.rows())?;
        let mut command = self.command(exec);
        command
            .env("TERM", terminal.term())
            .stdin(Stdio::from(slave.try_clone()?))
            .stdout(Stdio::from(slave.try_clone()?))
            .stderr(Stdio::from(slave));
        // Standard input is already the terminal when this runs, and the new session takes it as
        // its controlling terminal.
        let take_terminal = || -> io::Result<()> {
            rustix::process::setsid()?;
            // SAFETY: descriptor 0 is open, the terminal set up for the child, for the call.
            let terminal = unsafe { std::os::fd::BorrowedFd::borrow_raw(0) };
            rustix::process::ioctl_tiocsctty(terminal)?;
            Ok(())
        };
        // SAFETY: setsid and TIOCSCTTY take no pointers into this process's memory and are
        // async-signal-safe.
        unsafe {
            command.pre_exec(take_terminal);
        }
        let child = command.spawn()?;
        let (reaper, exit, exited) = Reaper::watch(&child)?;
        // The flow owns the master: unlike a terminal session's, nothing else reads or writes
        // it, so it is read and written without blocking, and closing it hangs the terminal up.
        rustix::io::ioctl_fionbio(&master, true)?;
        // SAFETY: an `OwnedFd` owns its descriptor, which stays open, and the same, until it is
        // dropped with the `AsyncFd`.
        let master = Arc::new(
            unsafe { AsyncFd::register(master) }
                .map_err(|unregistered| io::Error::other(unregistered.to_string()))?,
        );
        let resized = Arc::clone(&master);
        let resize: Resize = Box::new(move |cols, rows| resize(resized.get_ref(), cols, rows));
        let output = Output::new(
            TerminalOutput {
                master: Arc::clone(&master),
                exited: Some(exited),
            },
            None,
            exit,
        );
        let input = Input::new(TerminalInput { master }, Some(resize));
        Ok((
            TargetRead::Exec(ExecOutput::Terminal(output)),
            TargetWrite::Exec(
                ExecInput::Terminal {
                    input,
                    _terminal: permit,
                },
                reaper,
            ),
        ))
    }
}

/// A command's process, watched until it exits and reaped once its flow is closed: the exited
/// process keeps its id, and with it its group's, from being given to another until then.
pub(crate) struct Reaper {
    group: Pid,
    release: Option<std::sync::mpsc::Sender<()>>,
}

impl Reaper {
    /// Watches `child` on a thread of its own: its exit, and that it exited, are told once it
    /// has, without reaping it.
    fn watch(
        child: &std::process::Child,
    ) -> io::Result<(Self, oneshot::Receiver<Exit>, oneshot::Receiver<()>)> {
        let group = i32::try_from(child.id())
            .ok()
            .and_then(Pid::from_raw)
            .ok_or_else(|| io::Error::other("a command without its process"))?;
        let (told, exit) = oneshot::channel();
        let (tell_exited, exited) = oneshot::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        std::thread::Builder::new()
            .name("merkur-exec-wait".into())
            .spawn(move || {
                let options =
                    rustix::process::WaitIdOptions::EXITED | rustix::process::WaitIdOptions::NOWAIT;
                let status = loop {
                    match rustix::process::waitid(rustix::process::WaitId::Pid(group), options) {
                        Err(rustix::io::Errno::INTR) | Ok(None) => {}
                        Ok(Some(status)) => break Some(status),
                        Err(_unwaitable) => break None,
                    }
                };
                let exit = match status {
                    Some(status) => match (status.exit_status(), status.terminating_signal()) {
                        (Some(code), _) => Exit::Status(u32::try_from(code).unwrap_or(u32::MAX)),
                        (None, Some(signal)) => {
                            Exit::Signal(u32::try_from(signal).unwrap_or(u32::MAX))
                        }
                        (None, None) => Exit::Status(u32::MAX),
                    },
                    None => Exit::Status(u32::MAX),
                };
                // A flow that already ended no longer listens.
                let _unheard = (told.send(exit), tell_exited.send(()));
                // Released when the flow is closed, after any kill of the group; a dropped
                // sender releases it all the same.
                let _released = released.recv();
                let _reaped =
                    rustix::process::waitpid(Some(group), rustix::process::WaitOptions::empty());
            })?;
        Ok((
            Self {
                group,
                release: Some(release),
            },
            exit,
            exited,
        ))
    }

    /// Kills the command's process group: its process has not been reaped, so the group is
    /// still its own.
    fn kill(&self) {
        // A group whose processes all exited has nothing left to kill.
        let _gone = rustix::process::kill_process_group(self.group, rustix::process::Signal::KILL);
    }
}

impl Drop for Reaper {
    fn drop(&mut self) {
        if let Some(release) = self.release.take() {
            // A watcher that already ended has nothing to release.
            let _gone = release.send(());
        }
    }
}

fn resize(master: &OwnedFd, cols: u16, rows: u16) -> io::Result<()> {
    rustix::termios::tcsetwinsize(
        master,
        rustix::termios::Winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        },
    )?;
    Ok(())
}

/// A terminal's output, read from its master. It ends when the terminal does, and once the
/// command has exited and the terminal holds nothing more: a process the command left behind on
/// the terminal does not keep the flow open.
pub(crate) struct TerminalOutput {
    master: Arc<AsyncFd<OwnedFd>>,
    /// Resolves once the command has exited; `None` once it has.
    exited: Option<oneshot::Receiver<()>>,
}

/// Reads what the terminal holds now: `None` when it holds nothing.
fn read_now(master: &OwnedFd, buf: &mut ReadBuf<'_>) -> io::Result<Option<()>> {
    match rustix::io::read(master, buf.initialize_unfilled()) {
        Ok(read) => {
            buf.advance(read);
            Ok(Some(()))
        }
        // The terminal ended: Linux answers a closed terminal so, and macOS with an end.
        Err(rustix::io::Errno::IO) => Ok(Some(())),
        Err(rustix::io::Errno::AGAIN) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

impl AsyncRead for TerminalOutput {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        loop {
            if let Poll::Ready(mut guard) = this.master.poll_read_ready(cx)? {
                match guard.try_io(|master| {
                    read_now(master.get_ref(), buf)?
                        .ok_or_else(|| io::Error::from(io::ErrorKind::WouldBlock))
                }) {
                    Ok(read) => return Poll::Ready(read),
                    // Not readable after all: the readiness is cleared, and polled again.
                    Err(_would_block) => continue,
                }
            }
            if let Some(exited) = this.exited.as_mut()
                && Pin::new(exited).poll(cx).is_ready()
            {
                this.exited = None;
            }
            if this.exited.is_none() {
                // What the command wrote before it exited is in the terminal now: read it as it
                // is, without waiting for a readiness the reactor may not have seen yet, then end.
                return Poll::Ready(read_now(this.master.get_ref(), buf).map(|_ended| ()));
            }
            return Poll::Pending;
        }
    }
}

/// A terminal's input, written to its master.
pub(crate) struct TerminalInput {
    master: Arc<AsyncFd<OwnedFd>>,
}

impl AsyncWrite for TerminalInput {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        loop {
            let mut guard = ready!(self.master.poll_write_ready(cx))?;
            match guard.try_io(|master| Ok(rustix::io::write(master.get_ref(), buf)?)) {
                Ok(written) => return Poll::Ready(written),
                Err(_would_block) => {}
            }
        }
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    /// A terminal has no half to close: the command reads its input's end as the user types it.
    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

impl AsyncRead for TargetRead {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Tcp(read) => Pin::new(read).poll_read(cx, buf),
            Self::Exec(ExecOutput::Piped(output)) => Pin::new(output).poll_read(cx, buf),
            Self::Exec(ExecOutput::Terminal(output)) => Pin::new(output).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for TargetWrite {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            Self::Tcp(write) => Pin::new(write).poll_write(cx, buf),
            Self::Exec(ExecInput::Piped(input), _) => Pin::new(input).poll_write(cx, buf),
            Self::Exec(ExecInput::Terminal { input, .. }, _) => Pin::new(input).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Tcp(write) => Pin::new(write).poll_flush(cx),
            Self::Exec(ExecInput::Piped(input), _) => Pin::new(input).poll_flush(cx),
            Self::Exec(ExecInput::Terminal { input, .. }, _) => Pin::new(input).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Tcp(write) => Pin::new(write).poll_shutdown(cx),
            Self::Exec(ExecInput::Piped(input), _) => Pin::new(input).poll_shutdown(cx),
            Self::Exec(ExecInput::Terminal { input, .. }, _) => Pin::new(input).poll_shutdown(cx),
        }
    }
}

/// A tunnel session's first CTRL frame.
pub(crate) fn ready_frame(ready: &TunnelReady) -> Vec<u8> {
    encode_proto_frame(MSG_TYPE_TUNNEL_READY, &ready.encode())
}

/// The CTRL frame telling a tunnel session a newer one of its delegation replaced it.
pub(crate) fn superseded_frame() -> Vec<u8> {
    encode_proto_frame(MSG_TYPE_TUNNEL_SUPERSEDED, &[])
}

#[cfg(test)]
#[path = "tunnel_tests.rs"]
mod tests;
