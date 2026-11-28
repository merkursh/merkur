//! Tunnel sessions' flows at this daemon (`session-wire-spec.md` §13.6): the hub
//! `merkur_tunnel::daemon` runs, over WebTransport carriers, reaching loopback TCP and commands.
//!
//! The owner authenticates each tunnel session with the hub as its Noise transport installs,
//! sends the session's `TUNNEL_READY` once its interactive carrier links, and passes on every
//! `FLOW_RELEASE`; the carriers hand the hub every flow segment they accept. Nothing a flow
//! carries passes through the owner.

use std::ffi::OsStr;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use merkur_tunnel::Budgets;
use merkur_tunnel::daemon::{Connector, Hub};
use merkur_tunnel::exec::{Input, Output};
use merkur_wire::protocol::{
    MSG_TYPE_TUNNEL_READY, MSG_TYPE_TUNNEL_SUPERSEDED, encode_proto_frame,
};
use merkur_wire::tunnel::TunnelReady;
use merkur_wire::tunnel::flow::{Exec, ResetCode, Target, Terminal};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::process::{ChildStderr, ChildStdin, ChildStdout};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use wtransport::{Connection, RecvStream};

use crate::child::{self, Resize};

/// Resource bound on what this daemon's flows keep for resending, all together.
const RETAINED_BYTES: u64 = 256 * 1024 * 1024;
/// Resource bound on what this daemon's flows may be sent before their sockets take it.
const RECEIVED_BYTES: u64 = 256 * 1024 * 1024;
/// Resource bound on the commands this daemon runs in terminals at once: each holds one of the
/// machine's terminals, which its terminal sessions need as well. A genesis past it is refused
/// with `Limit`.
const TERMINALS_MAX: usize = 64;
/// Resource bound on the SSH sessions this daemon runs at once, each a process holding at most
/// eight terminals (`ssh_session`): with exec's, well under the terminals a machine has. A genesis
/// past it is refused with `Limit`.
const SSH_SESSIONS_MAX: usize = 16;

pub(crate) type TunnelHub = Hub<Arc<Connection>, RecvStream, Targets>;

/// The hub; an exec runs in `shell`, the login shell terminal sessions start.
pub(crate) fn hub(shell: Arc<str>) -> TunnelHub {
    Hub::new(
        Budgets::new(RETAINED_BYTES, RECEIVED_BYTES),
        Targets {
            shell,
            terminals: Arc::new(Semaphore::new(TERMINALS_MAX)),
            ssh_sessions: Arc::new(Semaphore::new(SSH_SESSIONS_MAX)),
        },
    )
}

/// What a flow's target reaches: a loopback TCP listener, or a command the daemon's user's
/// shell runs as `ssh` runs one.
#[derive(Clone)]
pub(crate) struct Targets {
    shell: Arc<str>,
    terminals: Arc<Semaphore>,
    ssh_sessions: Arc<Semaphore>,
}

pub(crate) enum TargetRead {
    Tcp(OwnedReadHalf),
    Exec(ExecOutput),
    /// An SSH session's output: the server's side of the connection.
    Ssh(ChildStdout),
}

pub(crate) enum TargetWrite {
    Tcp(OwnedWriteHalf),
    Exec(ExecInput, child::Reaper),
    /// An SSH session's input, closed when the client's side of the connection ends, and its
    /// place among [`SSH_SESSIONS_MAX`].
    Ssh(Option<ChildStdin>, child::Reaper, OwnedSemaphorePermit),
}

pub(crate) enum ExecOutput {
    Piped(Output<ChildStdout, ChildStderr>),
    Terminal(Output<child::TerminalOutput, tokio::io::Empty>),
}

pub(crate) enum ExecInput {
    Piped(Input<ChildStdin, Resize>),
    Terminal {
        input: Input<child::TerminalInput, Resize>,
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
            Target::Ssh => {
                let permit = Arc::clone(&self.ssh_sessions)
                    .try_acquire_owned()
                    .map_err(|_bound| ResetCode::Limit)?;
                self.ssh(permit).map_err(|_unstarted| ResetCode::Refused)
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
            // Ending the session closes its channels' terminals and streams, as `sshd` does.
            TargetWrite::Ssh(input, reaper, permit) => {
                if !clean {
                    reaper.kill();
                }
                drop((read, input, reaper, permit));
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

    /// `merkur-dataplane ssh-session` on the flow's bytes: this program, in a session and process
    /// group of its own, its errors in the dataplane's log.
    fn ssh(&self, permit: OwnedSemaphorePermit) -> io::Result<(TargetRead, TargetWrite)> {
        let mut command = std::process::Command::new(std::env::current_exe()?);
        command
            .arg("ssh-session")
            .arg("--shell")
            .arg(&*self.shell)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::inherit());
        // SAFETY: setsid takes no arguments, touches no memory and is async-signal-safe.
        unsafe {
            std::os::unix::process::CommandExt::pre_exec(&mut command, || {
                rustix::process::setsid()?;
                Ok(())
            });
        }
        let mut session = command.spawn()?;
        let (Some(stdin), Some(stdout)) = (session.stdin.take(), session.stdout.take()) else {
            return Err(io::Error::other("an SSH session without its pipes"));
        };
        let (reaper, _exit, _exited) = child::Reaper::watch(&session)?;
        Ok((
            TargetRead::Ssh(ChildStdout::from_std(stdout)?),
            TargetWrite::Ssh(Some(ChildStdin::from_std(stdin)?), reaper, permit),
        ))
    }

    fn piped(&self, exec: &Exec) -> io::Result<(TargetRead, TargetWrite)> {
        let child = child::piped(self.command(exec))?;
        let output = Output::new(child.stdout, Some(child.stderr), child.exit);
        let input = Input::new(child.stdin, None::<Resize>);
        Ok((
            TargetRead::Exec(ExecOutput::Piped(output)),
            TargetWrite::Exec(ExecInput::Piped(input), child.reaper),
        ))
    }

    fn terminal(
        &self,
        exec: &Exec,
        terminal: &Terminal,
        permit: OwnedSemaphorePermit,
    ) -> io::Result<(TargetRead, TargetWrite)> {
        let child = child::in_terminal(
            self.command(exec),
            terminal.cols(),
            terminal.rows(),
            terminal.term(),
        )?;
        let output = Output::new(child.output, None, child.exit);
        let input = Input::new(child.input, Some(child.resize));
        Ok((
            TargetRead::Exec(ExecOutput::Terminal(output)),
            TargetWrite::Exec(
                ExecInput::Terminal {
                    input,
                    _terminal: permit,
                },
                child.reaper,
            ),
        ))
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
            Self::Ssh(output) => Pin::new(output).poll_read(cx, buf),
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
            Self::Ssh(Some(input), ..) => Pin::new(input).poll_write(cx, buf),
            Self::Ssh(None, ..) => Poll::Ready(Err(io::ErrorKind::BrokenPipe.into())),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Tcp(write) => Pin::new(write).poll_flush(cx),
            Self::Exec(ExecInput::Piped(input), _) => Pin::new(input).poll_flush(cx),
            Self::Exec(ExecInput::Terminal { input, .. }, _) => Pin::new(input).poll_flush(cx),
            Self::Ssh(Some(input), ..) => Pin::new(input).poll_flush(cx),
            Self::Ssh(None, ..) => Poll::Ready(Ok(())),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Tcp(write) => Pin::new(write).poll_shutdown(cx),
            Self::Exec(ExecInput::Piped(input), _) => Pin::new(input).poll_shutdown(cx),
            Self::Exec(ExecInput::Terminal { input, .. }, _) => Pin::new(input).poll_shutdown(cx),
            // Dropping the session's input closes it, which the server reads as the client gone.
            Self::Ssh(input, ..) => {
                drop(input.take());
                Poll::Ready(Ok(()))
            }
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
