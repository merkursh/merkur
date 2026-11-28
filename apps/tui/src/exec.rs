//! `merkur-tui exec`: a command on a machine, through the agent's tunnel session. This process's
//! standard streams become the command's: its input and its terminal's size go out as the exec
//! stream (`session-wire-spec.md` §13.7), and the command's output, errors and exit come back.

use std::io;

use merkur_wire::tunnel::exec::{
    Control, DATA_FRAME_MAX_BYTES, Exit, FRAME_HEADER_BYTES, From, Parser, Stream, data_header,
    window,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};

use crate::account_store;
use crate::agent::{self, Ask, Options, Reply, Request, Run, RunTerminal};

/// What a command whose flow was lost, or that never ran, exits with, as `ssh` exits.
const LOST: u8 = 255;

/// Runs `command` on `machine` and returns the status this process exits with: the command's,
/// 128 and its signal's number when a signal ended it, or 255 when it never ran or its flow was
/// lost. With `terminal`, the command runs in a terminal of this one's size, which follows it.
pub async fn exec(
    options: Options,
    machine: String,
    command: String,
    terminal: bool,
) -> io::Result<u8> {
    let directory = account_store::prepare(&options.state_directory)?;
    let size = if terminal {
        let stdin = io::stdin();
        if !rustix::termios::isatty(&stdin) {
            return Err(io::Error::other("-t needs a terminal on standard input"));
        }
        let size = rustix::termios::tcgetwinsize(&stdin)?;
        Some(RunTerminal {
            cols: size.ws_col.max(1),
            rows: size.ws_row.max(1),
            term: std::env::var("TERM").unwrap_or_else(|_unset| "xterm-256color".to_owned()),
        })
    } else {
        None
    };
    let request = Request {
        link: options.link,
        ask: Ask::Exec(Run {
            machine: machine.clone(),
            command,
            terminal: size,
        }),
    };
    let (first, replies, write) = agent::ask(&directory, &options, &request).await?;
    match first {
        Reply::Running => {}
        Reply::Error(error) | Reply::Ended(error) => {
            eprintln!("merkur: {error}");
            return Ok(LOST);
        }
        Reply::Stopped | Reply::Listening(_) | Reply::Ports(_) => {
            return Err(io::Error::other("the agent answered something else"));
        }
    }
    let raw = if terminal { Some(Raw::enter()?) } else { None };
    let input = tokio::spawn(relay_input(write, terminal));
    let exit = relay_output(replies.into_inner()).await;
    input.abort();
    drop(raw);
    match exit {
        Ok(Some(Exit::Status(status))) => Ok(status.to_le_bytes()[0]),
        Ok(Some(Exit::Signal(signal))) => {
            Ok(128u8.saturating_add(u8::try_from(signal).unwrap_or(u8::MAX)))
        }
        Ok(None) => {
            eprintln!("merkur: the connection to {machine} was lost");
            Ok(LOST)
        }
        Err(error) => {
            eprintln!("merkur: {error}");
            Ok(LOST)
        }
    }
}

/// This process's input as STDIN frames, and its terminal's size as WINDOW frames when the
/// command has a terminal; the end of its input ends the direction.
async fn relay_input(mut write: OwnedWriteHalf, terminal: bool) -> io::Result<()> {
    let mut stdin = tokio::io::stdin();
    let mut resized = if terminal {
        Some(tokio::signal::unix::signal(
            tokio::signal::unix::SignalKind::window_change(),
        )?)
    } else {
        None
    };
    // Each read lands after room for its frame's header, so a frame leaves in one write.
    let mut frame = vec![0; FRAME_HEADER_BYTES + DATA_FRAME_MAX_BYTES];
    loop {
        let body = frame.get_mut(FRAME_HEADER_BYTES..).unwrap_or_default();
        tokio::select! {
            read = stdin.read(body) => {
                let read = read?;
                if read == 0 {
                    return write.shutdown().await;
                }
                if let Some(header) = frame.get_mut(..FRAME_HEADER_BYTES) {
                    header.copy_from_slice(&data_header(Stream::Stdin, read));
                }
                write.write_all(frame.get(..FRAME_HEADER_BYTES + read).unwrap_or_default()).await?;
            }
            Some(()) = async {
                match resized.as_mut() {
                    Some(resized) => resized.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                let size = rustix::termios::tcgetwinsize(io::stdin())?;
                if size.ws_col > 0 && size.ws_row > 0 {
                    write.write_all(&window(size.ws_col, size.ws_row)).await?;
                }
            }
        }
    }
}

/// Writes the command's output and errors to this process's, and returns its exit: `None` when
/// the connection ended before it.
async fn relay_output(mut read: BufReader<OwnedReadHalf>) -> io::Result<Option<Exit>> {
    let (mut stdout, mut stderr) = (tokio::io::stdout(), tokio::io::stderr());
    let mut parser = Parser::new(From::Daemon);
    let mut exit = None;
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let count = read.read(&mut buffer).await?;
        if count == 0 {
            return Ok(exit.filter(|_| parser.may_end()));
        }
        let mut rest = buffer.get(..count).unwrap_or_default();
        while !rest.is_empty() {
            if let Some((stream, left)) = parser.data() {
                let (bytes, after) = rest.split_at(left.min(rest.len()));
                match stream {
                    Stream::Stdout => stdout.write_all(bytes).await?,
                    Stream::Stderr => stderr.write_all(bytes).await?,
                    Stream::Stdin => return Err(violation()),
                }
                parser.took(bytes.len());
                rest = after;
            } else {
                let (taken, control) = parser.header(rest).map_err(|_broken| violation())?;
                if let Some(Control::Exit(ended)) = control {
                    exit = Some(ended);
                }
                rest = rest.get(taken..).unwrap_or_default();
            }
        }
        stdout.flush().await?;
        stderr.flush().await?;
    }
}

fn violation() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "the machine broke the exec stream",
    )
}

/// The host terminal in raw mode while a command in a terminal runs: every key reaches the
/// command, which echoes and interprets it. Dropping it restores the terminal.
struct Raw {
    saved: rustix::termios::Termios,
}

impl Raw {
    fn enter() -> io::Result<Self> {
        let stdin = io::stdin();
        let saved = rustix::termios::tcgetattr(&stdin)?;
        let mut raw = saved.clone();
        raw.make_raw();
        rustix::termios::tcsetattr(&stdin, rustix::termios::OptionalActions::Now, &raw)?;
        Ok(Self { saved })
    }
}

impl Drop for Raw {
    fn drop(&mut self) {
        // A terminal that went away has nothing to restore.
        let _restored = rustix::termios::tcsetattr(
            io::stdin(),
            rustix::termios::OptionalActions::Now,
            &self.saved,
        );
    }
}
