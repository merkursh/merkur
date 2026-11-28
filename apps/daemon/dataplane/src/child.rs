//! The commands the daemon runs for its peers: an exec flow's, and an SSH session's. Each runs in a
//! session and process group of its own, on pipes or in a terminal the caller alone reads and
//! writes, and is reaped only once its caller lets it go.

use std::io;
use std::os::fd::OwnedFd;
use std::os::unix::process::CommandExt;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use std::task::{Context, Poll, ready};

use merkur_wire::tunnel::exec::Exit;
use rustix::process::Pid;
use tokio::io::unix::AsyncFd;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::process::{ChildStderr, ChildStdin, ChildStdout};
use tokio::sync::oneshot;

/// Changes a terminal's size.
pub(crate) type Resize = Box<dyn FnMut(u16, u16) -> io::Result<()> + Send + Unpin>;

/// A command on pipes.
pub(crate) struct Piped {
    pub(crate) stdin: ChildStdin,
    pub(crate) stdout: ChildStdout,
    pub(crate) stderr: ChildStderr,
    pub(crate) reaper: Reaper,
    pub(crate) exit: oneshot::Receiver<Exit>,
}

/// A command in a terminal: its one stream, its input, and the terminal's size.
pub(crate) struct InTerminal {
    pub(crate) output: TerminalOutput,
    pub(crate) input: TerminalInput,
    pub(crate) resize: Resize,
    pub(crate) reaper: Reaper,
    pub(crate) exit: oneshot::Receiver<Exit>,
}

/// Runs `command` on pipes, in a session and process group of its own.
pub(crate) fn piped(mut command: std::process::Command) -> io::Result<Piped> {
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
    Ok(Piped {
        stdin: ChildStdin::from_std(stdin)?,
        stdout: ChildStdout::from_std(stdout)?,
        stderr: ChildStderr::from_std(stderr)?,
        reaper,
        exit,
    })
}

/// Runs `command` in a new terminal of `cols` by `rows` named `term`, which becomes the
/// controlling terminal of its own session.
pub(crate) fn in_terminal(
    mut command: std::process::Command,
    cols: u16,
    rows: u16,
    term: &str,
) -> io::Result<InTerminal> {
    use rustix::fs::{Mode, OFlags};
    use rustix::pty::OpenptFlags;
    let master = rustix::pty::openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY)?;
    // Before any spawn: the master is the caller's, and no command inherits it.
    rustix::io::fcntl_setfd(&master, rustix::io::FdFlags::CLOEXEC)?;
    rustix::pty::grantpt(&master)?;
    rustix::pty::unlockpt(&master)?;
    let name = rustix::pty::ptsname(&master, Vec::new())?;
    let slave: OwnedFd = rustix::fs::open(
        name.as_c_str(),
        OFlags::RDWR | OFlags::NOCTTY | OFlags::CLOEXEC,
        Mode::empty(),
    )?;
    resize(&master, cols, rows)?;
    command
        .env("TERM", term)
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
    // The caller owns the master: unlike a terminal session's, nothing else reads or writes it,
    // so it is read and written without blocking, and closing it hangs the terminal up.
    rustix::io::ioctl_fionbio(&master, true)?;
    // SAFETY: an `OwnedFd` owns its descriptor, which stays open, and the same, until it is
    // dropped with the `AsyncFd`.
    let master = Arc::new(
        unsafe { AsyncFd::register(master) }
            .map_err(|unregistered| io::Error::other(unregistered.to_string()))?,
    );
    let resized = Arc::clone(&master);
    Ok(InTerminal {
        output: TerminalOutput {
            master: Arc::clone(&master),
            exited: Some(exited),
        },
        input: TerminalInput { master },
        resize: Box::new(move |cols, rows| resize(resized.get_ref(), cols, rows)),
        reaper,
        exit,
    })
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
    pub(crate) fn watch(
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

    /// The command's process group, whose id stays its own until it is reaped.
    #[cfg(test)]
    pub(crate) fn group(&self) -> Pid {
        self.group
    }

    /// Sends `signal` to the command's process group, which is still its own.
    pub(crate) fn signal(&self, signal: rustix::process::Signal) {
        // A group whose processes all exited takes no signal.
        let _gone = rustix::process::kill_process_group(self.group, signal);
    }

    /// Kills the command's process group: its process has not been reaped, so the group is
    /// still its own.
    pub(crate) fn kill(&self) {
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
