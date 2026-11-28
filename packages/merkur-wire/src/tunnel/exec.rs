//! The exec stream (`session-wire-spec.md` §13.7): what an exec flow's bytes are. Each
//! direction is a sequence of frames, `u8(kind) || u16be(len(body)) || body`:
//!
//! | Kind | Frame | From | Body |
//! | --- | --- | --- | --- |
//! | `0x01` | STDIN | client | 1 to 65 535 bytes |
//! | `0x02` | STDOUT | daemon | 1 to 65 535 bytes |
//! | `0x03` | STDERR | daemon | 1 to 65 535 bytes |
//! | `0x04` | WINDOW | client | `u16be(cols) ‖ u16be(rows)`, each at least 1; terminal only |
//! | `0x05` | EXIT | daemon | `u8(0 status, 1 signal) ‖ u32be(value)`; last |
//!
//! The client's direction ending is the command's input ending. The daemon's direction ends after
//! its EXIT, once the command's output and errors both ended. A frame the direction does not carry,
//! an empty data frame, a body of the wrong length, or anything after EXIT, is a violation.

/// Wire fact: a frame's header.
pub const FRAME_HEADER_BYTES: usize = 3;
/// Wire fact: the longest data frame body.
pub const DATA_FRAME_MAX_BYTES: usize = u16::MAX as usize;

const STDIN: u8 = 0x01;
const STDOUT: u8 = 0x02;
const STDERR: u8 = 0x03;
const WINDOW: u8 = 0x04;
const EXIT: u8 = 0x05;
const WINDOW_BODY: u16 = 4;
const EXIT_BODY: u16 = 5;
const WINDOW_BODY_BYTES: usize = WINDOW_BODY as usize;
const EXIT_BODY_BYTES: usize = EXIT_BODY as usize;
/// The longest control body either direction carries.
const CONTROL_MAX_BYTES: usize = EXIT_BODY_BYTES;

/// Which end writes a direction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum From {
    Client,
    Daemon,
}

/// Which of the command's streams a data frame carries.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stream {
    Stdin,
    Stdout,
    Stderr,
}

impl Stream {
    fn kind(self) -> u8 {
        match self {
            Self::Stdin => STDIN,
            Self::Stdout => STDOUT,
            Self::Stderr => STDERR,
        }
    }
}

/// How the command ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Exit {
    Status(u32),
    Signal(u32),
}

/// A whole control frame.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Control {
    Window { cols: u16, rows: u16 },
    Exit(Exit),
}

/// A direction broke the exec stream's rules.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ExecViolation;

/// A data frame's header, for `len` bytes of `stream` (1 to [`DATA_FRAME_MAX_BYTES`]).
pub fn data_header(stream: Stream, len: usize) -> [u8; FRAME_HEADER_BYTES] {
    let length = u16::try_from(len).unwrap_or(u16::MAX).to_be_bytes();
    let [high, low] = length;
    [stream.kind(), high, low]
}

/// A WINDOW frame.
pub fn window(cols: u16, rows: u16) -> [u8; FRAME_HEADER_BYTES + WINDOW_BODY_BYTES] {
    let [high, low] = WINDOW_BODY.to_be_bytes();
    let [c0, c1] = cols.to_be_bytes();
    let [r0, r1] = rows.to_be_bytes();
    [WINDOW, high, low, c0, c1, r0, r1]
}

/// An EXIT frame.
pub fn exit(exit: Exit) -> [u8; FRAME_HEADER_BYTES + EXIT_BODY_BYTES] {
    let [high, low] = EXIT_BODY.to_be_bytes();
    let (kind, value) = match exit {
        Exit::Status(value) => (0, value),
        Exit::Signal(value) => (1, value),
    };
    let [v0, v1, v2, v3] = value.to_be_bytes();
    [EXIT, high, low, kind, v0, v1, v2, v3]
}

/// Reads one direction of an exec stream as it arrives, in pieces of any size. Data is never
/// buffered: [`Parser::data`] names the stream and how much of its frame is left, and the caller
/// writes what it can of the input and reports it with [`Parser::took`].
#[derive(Debug)]
pub struct Parser {
    from: From,
    state: State,
}

#[derive(Debug)]
enum State {
    /// Between frames, with the header bytes read so far.
    Header {
        bytes: [u8; FRAME_HEADER_BYTES],
        have: usize,
    },
    Data {
        stream: Stream,
        left: usize,
    },
    Control {
        kind: u8,
        bytes: [u8; CONTROL_MAX_BYTES],
        len: usize,
        have: usize,
    },
    /// After EXIT: nothing more may come.
    Exited,
}

impl Parser {
    pub fn new(from: From) -> Self {
        Self {
            from,
            state: State::Header {
                bytes: [0; FRAME_HEADER_BYTES],
                have: 0,
            },
        }
    }

    /// The data frame being read and the bytes left of it, when one is.
    pub fn data(&self) -> Option<(Stream, usize)> {
        match self.state {
            State::Data { stream, left } => Some((stream, left)),
            State::Header { .. } | State::Control { .. } | State::Exited => None,
        }
    }

    /// `count` bytes of the current data frame were written.
    pub fn took(&mut self, count: usize) {
        if let State::Data { left, .. } = &mut self.state {
            *left = left.saturating_sub(count);
            if *left == 0 {
                self.state = State::Header {
                    bytes: [0; FRAME_HEADER_BYTES],
                    have: 0,
                };
            }
        }
    }

    /// Reads header and control bytes from the start of `input` while no data frame is being
    /// read: how many it took, and the control frame they completed, if one. Takes at least one
    /// byte of a non-empty input.
    pub fn header(&mut self, input: &[u8]) -> Result<(usize, Option<Control>), ExecViolation> {
        match &mut self.state {
            State::Data { .. } => Ok((0, None)),
            State::Exited => {
                if input.is_empty() {
                    Ok((0, None))
                } else {
                    Err(ExecViolation)
                }
            }
            State::Header { bytes, have } => {
                let take = (FRAME_HEADER_BYTES - *have).min(input.len());
                let (slot, source) = (
                    bytes.get_mut(*have..*have + take).ok_or(ExecViolation)?,
                    input.get(..take).ok_or(ExecViolation)?,
                );
                slot.copy_from_slice(source);
                *have += take;
                if *have == FRAME_HEADER_BYTES {
                    let [kind, high, low] = *bytes;
                    self.state = self.frame(kind, usize::from(u16::from_be_bytes([high, low])))?;
                }
                Ok((take, None))
            }
            State::Control {
                kind,
                bytes,
                len,
                have,
            } => {
                let take = (*len - *have).min(input.len());
                let (slot, source) = (
                    bytes.get_mut(*have..*have + take).ok_or(ExecViolation)?,
                    input.get(..take).ok_or(ExecViolation)?,
                );
                slot.copy_from_slice(source);
                *have += take;
                if *have < *len {
                    return Ok((take, None));
                }
                let control = control(*kind, bytes.get(..*len).ok_or(ExecViolation)?)?;
                self.state = match control {
                    Control::Exit(_) => State::Exited,
                    Control::Window { .. } => State::Header {
                        bytes: [0; FRAME_HEADER_BYTES],
                        have: 0,
                    },
                };
                Ok((take, Some(control)))
            }
        }
    }

    /// Whether the direction may end here: between frames, or after EXIT for the daemon's.
    pub fn may_end(&self) -> bool {
        match (&self.state, self.from) {
            (State::Header { have: 0, .. }, From::Client) | (State::Exited, From::Daemon) => true,
            (State::Header { .. } | State::Data { .. } | State::Control { .. }, _)
            | (State::Exited, From::Client) => false,
        }
    }

    fn frame(&self, kind: u8, len: usize) -> Result<State, ExecViolation> {
        let stream = match (kind, self.from) {
            (STDIN, From::Client) => Some(Stream::Stdin),
            (STDOUT, From::Daemon) => Some(Stream::Stdout),
            (STDERR, From::Daemon) => Some(Stream::Stderr),
            (WINDOW, From::Client) | (EXIT, From::Daemon) => None,
            _ => return Err(ExecViolation),
        };
        match stream {
            Some(_) if len == 0 => Err(ExecViolation),
            Some(stream) => Ok(State::Data { stream, left: len }),
            None if len > CONTROL_MAX_BYTES => Err(ExecViolation),
            None => Ok(State::Control {
                kind,
                bytes: [0; CONTROL_MAX_BYTES],
                len,
                have: 0,
            }),
        }
    }
}

fn control(kind: u8, body: &[u8]) -> Result<Control, ExecViolation> {
    match (kind, body) {
        (WINDOW, &[c0, c1, r0, r1]) => {
            let (cols, rows) = (u16::from_be_bytes([c0, c1]), u16::from_be_bytes([r0, r1]));
            if cols == 0 || rows == 0 {
                return Err(ExecViolation);
            }
            Ok(Control::Window { cols, rows })
        }
        (EXIT, &[0, v0, v1, v2, v3]) => Ok(Control::Exit(Exit::Status(u32::from_be_bytes([
            v0, v1, v2, v3,
        ])))),
        (EXIT, &[1, v0, v1, v2, v3]) => Ok(Control::Exit(Exit::Signal(u32::from_be_bytes([
            v0, v1, v2, v3,
        ])))),
        _ => Err(ExecViolation),
    }
}

#[cfg(test)]
mod tests;
