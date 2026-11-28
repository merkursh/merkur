use super::{
    Control, DATA_FRAME_MAX_BYTES, ExecViolation, Exit, From, Parser, Stream, data_header, exit,
    window,
};

/// What a direction's bytes decode to, fed `chunk` bytes at a time, with every data frame's
/// bytes joined per stream.
#[derive(Debug, Default, PartialEq, Eq)]
struct Decoded {
    stdin: Vec<u8>,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    controls: Vec<Control>,
}

fn decode(from: From, bytes: &[u8], chunk: usize) -> Result<(Decoded, bool), ExecViolation> {
    let mut parser = Parser::new(from);
    let mut decoded = Decoded::default();
    for mut piece in bytes.chunks(chunk) {
        while !piece.is_empty() {
            if let Some((stream, left)) = parser.data() {
                // A sink that takes at most 3 bytes a write, as a slow one would.
                let take = left.min(piece.len()).min(3);
                let (taken, rest) = piece.split_at(take);
                match stream {
                    Stream::Stdin => decoded.stdin.extend_from_slice(taken),
                    Stream::Stdout => decoded.stdout.extend_from_slice(taken),
                    Stream::Stderr => decoded.stderr.extend_from_slice(taken),
                }
                parser.took(take);
                piece = rest;
            } else {
                let (taken, control) = parser.header(piece)?;
                // A header step that took nothing of a non-empty input would never end.
                if taken == 0 {
                    return Err(ExecViolation);
                }
                decoded.controls.extend(control);
                piece = piece.get(taken..).unwrap_or_default();
            }
        }
    }
    Ok((decoded, parser.may_end()))
}

fn data(stream: Stream, bytes: &[u8]) -> Vec<u8> {
    let mut frame = data_header(stream, bytes.len()).to_vec();
    frame.extend_from_slice(bytes);
    frame
}

#[test]
fn a_daemon_direction_decodes_in_any_split() {
    let mut bytes = data(Stream::Stdout, b"hello ");
    bytes.extend(data(Stream::Stderr, b"warning"));
    bytes.extend(data(Stream::Stdout, b"world"));
    bytes.extend(exit(Exit::Status(3)));
    for chunk in 1..=bytes.len() {
        let (decoded, may_end) = decode(From::Daemon, &bytes, chunk).unwrap();
        assert_eq!(decoded.stdout, b"hello world", "chunk {chunk}");
        assert_eq!(decoded.stderr, b"warning");
        assert_eq!(decoded.controls, [Control::Exit(Exit::Status(3))]);
        assert!(may_end, "a daemon direction ends after its EXIT");
    }
}

#[test]
fn a_client_direction_carries_input_and_windows_and_ends_between_frames() {
    let mut bytes = data(Stream::Stdin, b"ls\n");
    bytes.extend(window(120, 40));
    bytes.extend(data(Stream::Stdin, b"exit\n"));
    let (decoded, may_end) = decode(From::Client, &bytes, 2).unwrap();
    assert_eq!(decoded.stdin, b"ls\nexit\n");
    assert_eq!(
        decoded.controls,
        [Control::Window {
            cols: 120,
            rows: 40
        }]
    );
    assert!(may_end);
    let (_, cut) = bytes.split_last().unwrap();
    assert!(!decode(From::Client, cut, 4).unwrap().1, "inside a frame");
}

#[test]
fn the_longest_data_frame_and_a_signal_decode() {
    let body = vec![7; DATA_FRAME_MAX_BYTES];
    let mut bytes = data(Stream::Stdout, &body);
    bytes.extend(exit(Exit::Signal(9)));
    let (decoded, may_end) = decode(From::Daemon, &bytes, 4096).unwrap();
    assert_eq!(decoded.stdout, body);
    assert_eq!(decoded.controls, [Control::Exit(Exit::Signal(9))]);
    assert!(may_end);
}

#[test]
fn what_a_direction_does_not_carry_is_a_violation() {
    let cases: &[(From, Vec<u8>)] = &[
        // Each direction's frames from the other.
        (From::Daemon, data(Stream::Stdin, b"x")),
        (From::Client, data(Stream::Stdout, b"x")),
        (From::Client, data(Stream::Stderr, b"x")),
        (From::Daemon, window(80, 24).to_vec()),
        (From::Client, exit(Exit::Status(0)).to_vec()),
        // An empty data frame, an unknown kind, controls of the wrong length or value.
        (From::Daemon, vec![0x02, 0, 0]),
        (From::Daemon, vec![0x09, 0, 1, 0]),
        (From::Client, vec![0x04, 0, 3, 0, 80, 0]),
        (From::Client, window(0, 24).to_vec()),
        (From::Client, window(80, 0).to_vec()),
        (From::Daemon, vec![0x05, 0, 5, 2, 0, 0, 0, 0]),
        (From::Daemon, vec![0x05, 0, 6, 0, 0, 0, 0, 0, 0]),
    ];
    for (from, bytes) in cases {
        assert_eq!(
            decode(*from, bytes, 1),
            Err(ExecViolation),
            "{from:?} {bytes:?}"
        );
    }
    let mut after_exit = exit(Exit::Status(0)).to_vec();
    after_exit.extend(data(Stream::Stdout, b"late"));
    assert_eq!(decode(From::Daemon, &after_exit, 3), Err(ExecViolation));
}

#[test]
fn a_daemon_direction_may_not_end_before_its_exit() {
    let bytes = data(Stream::Stdout, b"done");
    assert_eq!(
        decode(From::Daemon, &bytes, 2).map(|(_, may_end)| may_end),
        Ok(false)
    );
    assert_eq!(
        decode(From::Daemon, &[], 1).map(|(_, may_end)| may_end),
        Ok(false)
    );
}
