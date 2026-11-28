//! A daemon's end of an exec flow (`session-wire-spec.md` §13.7): the command's output, errors
//! and exit become the flow's outbound bytes, and the flow's inbound bytes become its input and
//! its terminal's size.

use std::future::Future;
use std::io;
use std::pin::Pin;
use std::task::{Context, Poll, ready};

use merkur_wire::tunnel::exec::{
    self, Control, DATA_FRAME_MAX_BYTES, Exit, FRAME_HEADER_BYTES, From, Parser, Stream,
};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::oneshot;

/// The command's output and errors as STDOUT and STDERR frames, then its EXIT once both ended
/// and it exited, then the direction's end. A command in a terminal has one stream, its output.
pub struct Output<O, E> {
    stdout: Option<O>,
    stderr: Option<E>,
    exit: Option<oneshot::Receiver<Exit>>,
    /// A frame's bytes not yet read: an EXIT, or data read into a buffer too short to frame it.
    pending: Vec<u8>,
    taken: usize,
    /// Which stream is read first next, so neither starves the other.
    stderr_first: bool,
}

impl<O, E> Output<O, E> {
    /// `stderr` is `None` for a command in a terminal; `exit` resolves once the command exited.
    pub fn new(stdout: O, stderr: Option<E>, exit: oneshot::Receiver<Exit>) -> Self {
        Self {
            stdout: Some(stdout),
            stderr,
            exit: Some(exit),
            pending: Vec::new(),
            taken: 0,
            stderr_first: false,
        }
    }
}

impl<O: AsyncRead + Unpin, E: AsyncRead + Unpin> Output<O, E> {
    /// Reads one data frame of `stream` into `buf`: `true` when it read one, `false` when the
    /// stream ended or has ended.
    fn poll_stream(
        &mut self,
        cx: &mut Context<'_>,
        stream: Stream,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<bool>> {
        let source: &mut (dyn AsyncRead + Unpin) = match stream {
            Stream::Stdout => match self.stdout.as_mut() {
                Some(stdout) => stdout,
                None => return Poll::Ready(Ok(false)),
            },
            Stream::Stderr => match self.stderr.as_mut() {
                Some(stderr) => stderr,
                None => return Poll::Ready(Ok(false)),
            },
            Stream::Stdin => return Poll::Ready(Ok(false)),
        };
        let room = buf.remaining();
        let read = if room > FRAME_HEADER_BYTES {
            let body = (room - FRAME_HEADER_BYTES).min(DATA_FRAME_MAX_BYTES);
            let unfilled = buf.initialize_unfilled_to(FRAME_HEADER_BYTES + body);
            let Some((head, body)) = unfilled.split_at_mut_checked(FRAME_HEADER_BYTES) else {
                return Poll::Ready(Err(io::Error::other("a frame's header")));
            };
            let mut inner = ReadBuf::new(body);
            ready!(Pin::new(source).poll_read(cx, &mut inner))?;
            let read = inner.filled().len();
            if read > 0 {
                head.copy_from_slice(&exec::data_header(stream, read));
                buf.advance(FRAME_HEADER_BYTES + read);
            }
            read
        } else {
            // Too short to frame in place: the frame waits in `pending`.
            let mut scratch = [0; 512];
            let mut inner = ReadBuf::new(&mut scratch);
            ready!(Pin::new(source).poll_read(cx, &mut inner))?;
            let read = inner.filled();
            if !read.is_empty() {
                self.pending.clear();
                self.pending
                    .extend_from_slice(&exec::data_header(stream, read.len()));
                self.pending.extend_from_slice(read);
                self.taken = 0;
                self.drain_pending(buf);
            }
            read.len()
        };
        if read == 0 {
            match stream {
                Stream::Stdout => self.stdout = None,
                Stream::Stderr => self.stderr = None,
                Stream::Stdin => {}
            }
            return Poll::Ready(Ok(false));
        }
        Poll::Ready(Ok(true))
    }

    fn drain_pending(&mut self, buf: &mut ReadBuf<'_>) {
        let rest = self.pending.get(self.taken..).unwrap_or_default();
        let count = rest.len().min(buf.remaining());
        buf.put_slice(rest.get(..count).unwrap_or_default());
        self.taken += count;
    }
}

impl<O: AsyncRead + Unpin, E: AsyncRead + Unpin> AsyncRead for Output<O, E> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        if this.taken < this.pending.len() {
            this.drain_pending(buf);
            return Poll::Ready(Ok(()));
        }
        while this.stdout.is_some() || this.stderr.is_some() {
            let order = if this.stderr_first {
                [Stream::Stderr, Stream::Stdout]
            } else {
                [Stream::Stdout, Stream::Stderr]
            };
            this.stderr_first = !this.stderr_first;
            let mut waiting = false;
            for stream in order {
                match this.poll_stream(cx, stream, buf)? {
                    Poll::Ready(true) => return Poll::Ready(Ok(())),
                    Poll::Ready(false) => {}
                    Poll::Pending => waiting = true,
                }
            }
            if waiting {
                return Poll::Pending;
            }
        }
        // Both streams ended: the exit, then the end of the direction.
        let Some(exit) = this.exit.as_mut() else {
            return Poll::Ready(Ok(()));
        };
        let exit = ready!(Pin::new(exit).poll(cx))
            .map_err(|_lost| io::Error::other("the command's exit was not reported"))?;
        this.exit = None;
        this.pending = exec::exit(exit).to_vec();
        this.taken = 0;
        this.drain_pending(buf);
        Poll::Ready(Ok(()))
    }
}

/// The flow's inbound bytes as the command's input, and as its terminal's size when it has one.
/// Input that comes after the command closed its input is dropped, as `ssh` drops it, so the flow
/// still carries the command's exit.
pub struct Input<I, R> {
    stdin: Option<I>,
    resize: Option<R>,
    parser: Parser,
}

impl<I, R: FnMut(u16, u16) -> io::Result<()>> Input<I, R> {
    /// `resize` is the terminal's, for a command in one; a WINDOW for a command without one is a
    /// violation.
    pub fn new(stdin: I, resize: Option<R>) -> Self {
        Self {
            stdin: Some(stdin),
            resize,
            parser: Parser::new(From::Client),
        }
    }
}

fn violation() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "exec stream violation")
}

impl<I: AsyncWrite + Unpin, R: FnMut(u16, u16) -> io::Result<()> + Unpin> AsyncWrite
    for Input<I, R>
{
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        if let Some((_stdin, left)) = this.parser.data() {
            let count = left.min(buf.len());
            let bytes = buf.get(..count).unwrap_or_default();
            let Some(stdin) = this.stdin.as_mut() else {
                this.parser.took(count);
                return Poll::Ready(Ok(count));
            };
            let written = match ready!(Pin::new(stdin).poll_write(cx, bytes)) {
                Ok(written) => written,
                // The command closed its input: what follows is dropped.
                Err(error) if error.kind() == io::ErrorKind::BrokenPipe => {
                    this.stdin = None;
                    count
                }
                Err(error) => return Poll::Ready(Err(error)),
            };
            this.parser.took(written);
            return Poll::Ready(Ok(written));
        }
        let (taken, control) = this.parser.header(buf).map_err(|_broken| violation())?;
        match control {
            Some(Control::Window { cols, rows }) => match this.resize.as_mut() {
                Some(resize) => resize(cols, rows)?,
                None => return Poll::Ready(Err(violation())),
            },
            Some(Control::Exit(_)) | None => {}
        }
        Poll::Ready(Ok(taken))
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut().stdin.as_mut() {
            Some(stdin) => Pin::new(stdin).poll_flush(cx),
            None => Poll::Ready(Ok(())),
        }
    }

    /// The client's direction ended: the command's input ends with it.
    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        if !this.parser.may_end() {
            return Poll::Ready(Err(violation()));
        }
        if let Some(stdin) = this.stdin.as_mut() {
            ready!(Pin::new(stdin).poll_shutdown(cx))?;
        }
        // Dropping the input closes it, which is what the command reads as its end.
        this.stdin = None;
        Poll::Ready(Ok(()))
    }
}

#[cfg(test)]
mod tests;
