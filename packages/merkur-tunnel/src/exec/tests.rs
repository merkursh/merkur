use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use merkur_wire::tunnel::exec::{Control, Exit, From, Parser, Stream, data_header, window};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::sync::oneshot;

use super::{Input, Output};

/// Everything `reader` produces, read `chunk` bytes at a time.
async fn read_all(mut reader: impl AsyncRead + Unpin, chunk: usize) -> Vec<u8> {
    let mut all = Vec::new();
    let mut buffer = vec![0; chunk];
    loop {
        let read = reader.read(&mut buffer).await.unwrap();
        if read == 0 {
            return all;
        }
        all.extend_from_slice(buffer.get(..read).unwrap());
    }
}

/// A daemon direction's frames: its output, its errors and its controls.
fn frames(bytes: &[u8]) -> (Vec<u8>, Vec<u8>, Vec<Control>, bool) {
    let (mut stdout, mut stderr, mut controls) = (Vec::new(), Vec::new(), Vec::new());
    let mut parser = Parser::new(From::Daemon);
    let mut rest = bytes;
    while !rest.is_empty() {
        if let Some((stream, left)) = parser.data() {
            let (taken, after) = rest.split_at(left.min(rest.len()));
            match stream {
                Stream::Stdout => stdout.extend_from_slice(taken),
                Stream::Stderr => stderr.extend_from_slice(taken),
                Stream::Stdin => panic!("stdin from the daemon"),
            }
            parser.took(taken.len());
            rest = after;
        } else {
            let (taken, control) = parser.header(rest).unwrap();
            controls.extend(control);
            rest = rest.get(taken..).unwrap();
        }
    }
    (stdout, stderr, controls, parser.may_end())
}

#[tokio::test]
async fn output_and_errors_reach_the_flow_then_the_exit() {
    for chunk in [1, 2, 3, 4, 7, 64, 16 * 1024] {
        let (mut stdout_in, stdout) = tokio::io::duplex(64);
        let (mut stderr_in, stderr) = tokio::io::duplex(64);
        let (exited, exit) = oneshot::channel();
        let output = Output::new(stdout, Some(stderr), exit);
        let reading = tokio::spawn(read_all(output, chunk));
        stdout_in.write_all(b"hello ").await.unwrap();
        stderr_in.write_all(b"careful").await.unwrap();
        stdout_in.write_all(b"world").await.unwrap();
        drop((stdout_in, stderr_in));
        exited.send(Exit::Status(3)).unwrap();
        let (stdout, stderr, controls, may_end) = frames(&reading.await.unwrap());
        assert_eq!(stdout, b"hello world", "chunk {chunk}");
        assert_eq!(stderr, b"careful");
        assert_eq!(controls, [Control::Exit(Exit::Status(3))]);
        assert!(may_end);
    }
}

#[tokio::test]
async fn the_exit_waits_for_both_streams_to_end() {
    let (stdout_in, stdout) = tokio::io::duplex(64);
    let (mut stderr_in, stderr) = tokio::io::duplex(64);
    let (exited, exit) = oneshot::channel();
    exited.send(Exit::Signal(15)).unwrap();
    drop(stdout_in);
    let mut output = Output::new(stdout, Some(stderr), exit);
    let mut buffer = [0; 64];
    let pending = tokio::time::timeout(
        std::time::Duration::from_millis(20),
        output.read(&mut buffer),
    )
    .await;
    assert!(pending.is_err(), "no EXIT while the errors are open");
    stderr_in.write_all(b"last").await.unwrap();
    drop(stderr_in);
    let (_, stderr, controls, _) = frames(&read_all(output, 64).await);
    assert_eq!(stderr, b"last");
    assert_eq!(controls, [Control::Exit(Exit::Signal(15))]);
}

#[tokio::test]
async fn a_terminal_has_one_stream() {
    let (mut terminal, stdout) = tokio::io::duplex(64);
    let (exited, exit) = oneshot::channel();
    let output: Output<_, tokio::io::Empty> = Output::new(stdout, None, exit);
    let reading = tokio::spawn(read_all(output, 16));
    terminal.write_all(b"$ ").await.unwrap();
    drop(terminal);
    exited.send(Exit::Status(0)).unwrap();
    let (stdout, stderr, controls, _) = frames(&reading.await.unwrap());
    assert_eq!(
        (stdout.as_slice(), stderr.as_slice()),
        (&b"$ "[..], &b""[..])
    );
    assert_eq!(controls, [Control::Exit(Exit::Status(0))]);
}

fn client_frames() -> Vec<u8> {
    let mut bytes = data_header(Stream::Stdin, 5).to_vec();
    bytes.extend_from_slice(b"hello");
    bytes.extend(window(120, 40));
    bytes.extend(data_header(Stream::Stdin, 6));
    bytes.extend_from_slice(b" world");
    bytes
}

type Resize = Box<dyn FnMut(u16, u16) -> io::Result<()> + Send>;

#[tokio::test]
async fn input_reaches_the_command_and_windows_its_terminal() {
    let sizes = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&sizes);
    let resize: Resize = Box::new(move |cols, rows| {
        seen.lock().unwrap().push((cols, rows));
        Ok(())
    });
    let (stdin, mut command) = tokio::io::duplex(64);
    let mut input = Input::new(stdin, Some(resize));
    for piece in client_frames().chunks(2) {
        input.write_all(piece).await.unwrap();
    }
    input.shutdown().await.unwrap();
    drop(input);
    let mut got = Vec::new();
    command.read_to_end(&mut got).await.unwrap();
    assert_eq!(got, b"hello world");
    assert_eq!(*sizes.lock().unwrap(), [(120, 40)]);
}

#[tokio::test]
async fn a_window_for_a_command_without_a_terminal_is_a_violation() {
    let (stdin, _command) = tokio::io::duplex(64);
    let mut input: Input<_, Resize> = Input::new(stdin, None);
    let error = input.write_all(&window(80, 24)).await.unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::InvalidData);
}

#[tokio::test]
async fn ending_inside_a_frame_is_a_violation() {
    let (stdin, _command) = tokio::io::duplex(64);
    let mut input: Input<_, Resize> = Input::new(stdin, None);
    input
        .write_all(&data_header(Stream::Stdin, 4))
        .await
        .unwrap();
    input.write_all(b"ab").await.unwrap();
    assert_eq!(
        input.shutdown().await.unwrap_err().kind(),
        io::ErrorKind::InvalidData
    );
}

/// A command's input that it already closed.
struct Closed;

impl AsyncWrite for Closed {
    fn poll_write(self: Pin<&mut Self>, _: &mut Context<'_>, _: &[u8]) -> Poll<io::Result<usize>> {
        Poll::Ready(Err(io::ErrorKind::BrokenPipe.into()))
    }

    fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

#[tokio::test]
async fn input_after_the_command_closed_its_input_is_dropped() {
    let mut input: Input<_, Resize> = Input::new(Closed, None);
    let mut bytes = data_header(Stream::Stdin, 3).to_vec();
    bytes.extend_from_slice(b"one");
    bytes.extend(data_header(Stream::Stdin, 3));
    bytes.extend_from_slice(b"two");
    input.write_all(&bytes).await.unwrap();
    input.shutdown().await.unwrap();
}

/// A reader that is read through a `ReadBuf` with a little room at a time.
#[tokio::test]
async fn a_read_with_no_room_for_a_header_still_frames_every_byte() {
    let (mut stdout_in, stdout) = tokio::io::duplex(64);
    let (exited, exit) = oneshot::channel();
    let mut output: Output<_, tokio::io::Empty> = Output::new(stdout, None, exit);
    stdout_in.write_all(b"abcdef").await.unwrap();
    drop(stdout_in);
    exited.send(Exit::Status(1)).unwrap();
    let mut all = Vec::new();
    loop {
        let mut room = [0; 2];
        let mut buf = ReadBuf::new(&mut room);
        std::future::poll_fn(|cx| Pin::new(&mut output).poll_read(cx, &mut buf))
            .await
            .unwrap();
        if buf.filled().is_empty() {
            break;
        }
        all.extend_from_slice(buf.filled());
    }
    let (stdout, _, controls, may_end) = frames(&all);
    assert_eq!(stdout, b"abcdef");
    assert_eq!(controls, [Control::Exit(Exit::Status(1))]);
    assert!(may_end);
}
