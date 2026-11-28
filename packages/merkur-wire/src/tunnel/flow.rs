//! The flow layer: what a flow's segments carry after record 0 (`session-wire-spec.md` §13.5).
//!
//! A flow is one forwarded connection or one exec (and, as it lands, one SSH connection). Each
//! direction is a stream of items. Counted items (OPEN, DATA, END) occupy the direction's offset
//! space by their encoded length and are retained by their sender until the receiver's CREDIT
//! says it delivered them, so a successor segment resends exactly what may be missing. CREDIT and
//! RESET are not counted: the latest CREDIT wins, and RESET ends the flow.
//!
//! [`Flow`] is one end of one flow and owns no transport, clock or key. A caller seals each
//! [`Flow::next_plaintext`] as the next record of the flow's current outbound segment, and hands
//! each record it opens to [`Flow::receive`]. The client alone decides when a flow is gone: a
//! daemon holds every flow it accepted until the client releases it (§13.6).

use std::collections::VecDeque;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// The largest record plaintext a segment carries (`merkur_e2e::FLOW_RECORD_PLAINTEXT_MAX_BYTES`).
pub const RECORD_PLAINTEXT_MAX_BYTES: usize = 16 * 1024 + 64;
/// An item's kind byte and `u16be` body length.
pub const ITEM_HEADER_BYTES: usize = 3;
/// The largest DATA body: one item filling one record.
pub const DATA_MAX_BYTES: usize = RECORD_PLAINTEXT_MAX_BYTES - ITEM_HEADER_BYTES;
/// What each direction may send before its receiver's first CREDIT, so a flow's OPEN and its
/// first bytes leave together.
pub const INITIAL_WINDOW: u64 = 256 * 1024;
/// The least window an end grants: a few full records, so a CREDIT is always due before the
/// sender runs dry.
pub const WINDOW_FLOOR: u32 = 64 * 1024;
/// Resource bound on what one flow keeps unacknowledged, whatever window its peer grants.
pub const RETAINED_MAX_BYTES: u64 = 64 * 1024 * 1024;

const OPEN: u8 = 0x01;
const DATA: u8 = 0x02;
const END: u8 = 0x03;
const CREDIT: u8 = 0x10;
const RESET: u8 = 0x11;
const BLOCKED: u8 = 0x12;

const CONNECT: u8 = 0x01;
const EXEC: u8 = 0x02;
const SSH: u8 = 0x03;
const CREDIT_BODY_BYTES: usize = 12;
const RESET_BODY_BYTES: usize = 4;

/// What a flow reaches on the daemon's machine, named by its OPEN.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    /// A TCP connection to a loopback listener. A forward never leaves the machine: an address
    /// that is not loopback does not decode.
    Connect { address: IpAddr, port: u16 },
    /// A command the daemon's user's login shell runs, as `ssh` runs one. Its input, output,
    /// errors and exit ride the flow's bytes as an exec stream ([`super::exec`]).
    Exec(Exec),
    /// An SSH server, which the flow's bytes are a connection to.
    Ssh,
}

/// Wire fact: the longest command an exec target names. An OPEN shares its record with the
/// segment's first CREDIT, and this leaves room for both and the terminal.
pub const COMMAND_MAX_BYTES: usize = 8 * 1024;
/// Wire fact: the longest `TERM` an exec terminal names.
pub const TERM_MAX_BYTES: usize = 64;

/// An exec target: the command, and the terminal it runs in when it has one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Exec {
    command: Vec<u8>,
    terminal: Option<Terminal>,
}

/// The terminal an exec runs in: its size, and its `TERM`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Terminal {
    cols: u16,
    rows: u16,
    term: String,
}

impl Exec {
    /// `command` (1 to [`COMMAND_MAX_BYTES`] bytes, none NUL) in `terminal`, or `None` when
    /// either cannot be sent.
    pub fn new(command: Vec<u8>, terminal: Option<Terminal>) -> Option<Self> {
        (!command.is_empty() && command.len() <= COMMAND_MAX_BYTES && !command.contains(&0))
            .then_some(Self { command, terminal })
    }

    pub fn command(&self) -> &[u8] {
        &self.command
    }

    pub fn terminal(&self) -> Option<&Terminal> {
        self.terminal.as_ref()
    }
}

impl Terminal {
    /// A terminal of `cols` by `rows` cells (each at least 1) named `term` (1 to
    /// [`TERM_MAX_BYTES`] of `[A-Za-z0-9._+-]`), or `None`.
    pub fn new(cols: u16, rows: u16, term: String) -> Option<Self> {
        let named = !term.is_empty()
            && term.len() <= TERM_MAX_BYTES
            && term
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._+-".contains(&byte));
        (cols > 0 && rows > 0 && named).then_some(Self { cols, rows, term })
    }

    pub fn cols(&self) -> u16 {
        self.cols
    }

    pub fn rows(&self) -> u16 {
        self.rows
    }

    pub fn term(&self) -> &str {
        &self.term
    }
}

/// Why a flow ended without both of its directions completing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResetCode {
    /// The daemon could not reach or start the target.
    Refused,
    /// The daemon holds no such flow: it was released, or the daemon restarted.
    UnknownFlow,
    /// An application on either end abandoned the flow.
    Aborted,
    /// The peer broke this layer's rules.
    Violation,
    /// The daemon is at its flow bound.
    Limit,
}

impl ResetCode {
    const fn wire(self) -> u32 {
        match self {
            Self::Refused => 1,
            Self::UnknownFlow => 2,
            Self::Aborted => 3,
            Self::Violation => 4,
            Self::Limit => 5,
        }
    }

    const fn from_wire(code: u32) -> Option<Self> {
        match code {
            1 => Some(Self::Refused),
            2 => Some(Self::UnknownFlow),
            3 => Some(Self::Aborted),
            4 => Some(Self::Violation),
            5 => Some(Self::Limit),
            _ => None,
        }
    }
}

/// The peer broke this layer's rules: the flow resets with [`ResetCode::Violation`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FlowViolation;

/// Why an inbound segment is refused alone (§13.4), the flow unchanged.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SegmentRefused {
    /// Its start is above what this end received: it would leave a gap.
    Gap,
    /// A segment with a higher number is already current.
    Superseded,
}

/// Which inbound segment a record belongs to: the receiver's own count of the sessions whose
/// keys admitted the flow's segments, then the segment number within that session. Numbers
/// start again at 1 in every session, so a later session's segments are newer whatever their
/// numbers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct SegmentId {
    pub session: u64,
    pub number: u64,
}

/// What one received record hands the application, in order.
#[derive(Debug, PartialEq, Eq)]
pub enum Delivery<'a> {
    /// The flow's target; only the first item of a daemon-side flow.
    Open { target: Target, end: u64 },
    /// Bytes to write to the application; [`Flow::delivered`] with `end` once they are written.
    Data { bytes: &'a [u8], end: u64 },
    /// The peer sends nothing more; [`Flow::delivered`] with `end` once the application's write
    /// half is shut.
    End { end: u64 },
    /// The flow is over, and nothing after this is delivered.
    Reset(ResetCode),
}

/// Where a flow stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FlowState {
    Open,
    /// Both directions ended, each end delivered the other's END, and this end told the peer
    /// so: a client releases the flow.
    Complete,
    /// Ended by a RESET either end sent: a client releases the flow.
    Reset(ResetCode),
}

/// Which end of a flow this is: only a client opens one, so only a daemon receives OPEN.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Client,
    Daemon,
}

/// One end of one flow.
#[derive(Debug)]
pub struct Flow {
    side: Side,
    out: Outbound,
    inbound: Inbound,
    reset: Reset,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Reset {
    None,
    /// To be sent as the next record.
    Queued(ResetCode),
    /// Sent on the current segment; a successor sends it again.
    Sent(ResetCode),
    Received(ResetCode),
}

#[derive(Debug)]
struct Outbound {
    /// The peer's delivered offset: a successor segment starts here.
    acked: u64,
    /// Index into `items` of the item that starts at `acked`.
    acked_index: usize,
    /// The highest offset the peer allows.
    limit: u64,
    /// Encoded counted items from `base`, whole and in order.
    items: VecDeque<Vec<u8>>,
    /// The offset of `items.front()`; at most `acked`, below it only while the current segment
    /// still has to write the items between (a segment's items are contiguous).
    base: u64,
    /// The offset after the last item queued.
    end: u64,
    /// Index into `items` of the next item the current segment writes, and its offset.
    cursor: usize,
    cursor_offset: u64,
    /// The highest offset any segment wrote: a CREDIT past it is a lie, and an item that starts
    /// at or past it has never left this end.
    written: u64,
    /// The offset after this direction's END, once queued.
    ended: Option<u64>,
    /// Whether this end told the peer its own bounds stopped it, since the peer last
    /// acknowledged anything.
    blocked: Blocked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Blocked {
    No,
    /// To go with the next record.
    Due,
    /// Sent on the current segment; a successor sends it again.
    Sent,
}

#[derive(Debug)]
struct Inbound {
    /// The offset after the last item handed to the application: a segment's items below it are
    /// resends and are skipped.
    received: u64,
    /// The offset the application confirmed it wrote: what CREDIT reports.
    delivered: u64,
    /// The highest offset this end has allowed the peer.
    granted: u64,
    window: u64,
    /// The delivered offset the last CREDIT carried.
    credited: u64,
    credit_due: bool,
    /// The peer said its own bounds stopped it: the next delivery is credited at once.
    peer_blocked: bool,
    /// The current inbound segment's number and the offset of its next item.
    segment: Option<(SegmentId, u64)>,
    /// The offset after the peer's END.
    ended: Option<u64>,
}

impl Flow {
    /// A client's new flow to `target`: its OPEN is queued at offset 0.
    pub fn open(target: Target) -> Self {
        let mut flow = Self::new(Side::Client);
        let mut item = Vec::with_capacity(ITEM_HEADER_BYTES + 20);
        encode_open(&mut item, &target);
        flow.out.queue(item);
        flow
    }

    /// The daemon's end of a flow a client opened. Hand it the genesis segment's records.
    pub fn accept() -> Self {
        Self::new(Side::Daemon)
    }

    fn new(side: Side) -> Self {
        Self {
            side,
            out: Outbound {
                acked: 0,
                acked_index: 0,
                limit: INITIAL_WINDOW,
                items: VecDeque::new(),
                base: 0,
                end: 0,
                cursor: 0,
                cursor_offset: 0,
                written: 0,
                ended: None,
                blocked: Blocked::No,
            },
            inbound: Inbound {
                received: 0,
                delivered: 0,
                granted: INITIAL_WINDOW,
                window: INITIAL_WINDOW,
                credited: 0,
                // The first outbound record tells the peer this end is there.
                credit_due: true,
                peer_blocked: false,
                segment: None,
                ended: None,
            },
            reset: Reset::None,
        }
    }

    pub fn state(&self) -> FlowState {
        match self.reset {
            Reset::Sent(code) | Reset::Received(code) => FlowState::Reset(code),
            Reset::None | Reset::Queued(_) => {
                let own_end_acked = self.out.ended.is_some_and(|end| self.out.acked >= end);
                let peer_end_credited = self.inbound.ended.is_some_and(|end| {
                    self.inbound.delivered >= end && self.inbound.credited >= end
                });
                if own_end_acked && peer_end_credited {
                    FlowState::Complete
                } else {
                    FlowState::Open
                }
            }
        }
    }

    /// How many DATA bytes the application may queue now: what the peer allows past what is
    /// queued, within this end's own retention bound, net of the items' headers.
    pub fn room(&self) -> usize {
        if self.out.ended.is_some() || self.reset != Reset::None {
            return 0;
        }
        let limit = self
            .out
            .limit
            .min(self.out.acked.saturating_add(RETAINED_MAX_BYTES));
        let room = limit.saturating_sub(self.out.end);
        let item = (ITEM_HEADER_BYTES + DATA_MAX_BYTES) as u64;
        let body = room / item * DATA_MAX_BYTES as u64
            + (room % item).saturating_sub(ITEM_HEADER_BYTES as u64);
        usize::try_from(body).unwrap_or(usize::MAX)
    }

    /// Queue `bytes` as DATA, at most [`Self::room`] of them; returns how many were taken.
    /// Bytes join the last DATA item while no segment has written it.
    pub fn push_data(&mut self, bytes: &[u8]) -> usize {
        let take = bytes.len().min(self.room());
        let Some(mut rest) = bytes.get(..take) else {
            return 0;
        };
        if let Some(last) = self.out.unsent_data() {
            let join = rest
                .len()
                .min(DATA_MAX_BYTES + ITEM_HEADER_BYTES - last.len());
            let (joined, after) = rest.split_at(join);
            last.extend_from_slice(joined);
            let body = last.len() - ITEM_HEADER_BYTES;
            if let (Some(length), Ok(body)) = (last.get_mut(1..3), u16::try_from(body)) {
                length.copy_from_slice(&body.to_be_bytes());
            }
            self.out.end += join as u64;
            rest = after;
        }
        for chunk in rest.chunks(DATA_MAX_BYTES) {
            let mut item = Vec::with_capacity(ITEM_HEADER_BYTES + DATA_MAX_BYTES);
            put_item(&mut item, DATA, chunk);
            self.out.queue(item);
        }
        take
    }

    /// The application sends nothing more in this direction.
    pub fn push_end(&mut self) {
        if self.out.ended.is_some() || self.reset != Reset::None {
            return;
        }
        let mut item = Vec::with_capacity(ITEM_HEADER_BYTES);
        put_item(&mut item, END, &[]);
        self.out.queue(item);
        self.out.ended = Some(self.out.end);
    }

    /// End an open flow: a RESET is the next record, nothing is delivered after it, and nothing
    /// retained is sent again. A flow whose two ENDs were both exchanged, this end's written and
    /// the peer's delivered, has nothing left to abandon, and stays as it is.
    pub fn reset(&mut self, code: ResetCode) {
        if self.reset == Reset::None && self.state() == FlowState::Open && !self.ends_exchanged() {
            self.reset = Reset::Queued(code);
            self.out.release();
        }
    }

    /// Whether the peer's END reached this end's application: its direction is over here.
    pub fn peer_end_delivered(&self) -> bool {
        self.inbound
            .ended
            .is_some_and(|end| self.inbound.delivered >= end)
    }

    /// Whether both ENDs were exchanged, this end's written and the peer's delivered, with no
    /// RESET either way: both directions of the application's socket ended cleanly.
    pub fn ends_exchanged(&self) -> bool {
        !matches!(self.reset, Reset::Sent(_) | Reset::Received(_))
            && self.out.ended.is_some_and(|end| self.out.written >= end)
            && self
                .inbound
                .ended
                .is_some_and(|end| self.inbound.delivered >= end)
    }

    /// Whether either end reset the flow, its RESET sent, received or still queued: nothing is
    /// delivered from then on.
    pub fn is_reset(&self) -> bool {
        self.reset != Reset::None
    }

    /// Whether a finished flow owes the peer a successor segment when one of the peer's arrives:
    /// its own RESET, which every successor carries again, or the last CREDIT of a complete
    /// flow. A flow the peer reset owes nothing: a RESET is never answered.
    pub fn owes_successor(&self) -> bool {
        matches!(self.reset, Reset::Sent(_)) || self.state() == FlowState::Complete
    }

    /// Whether any segment ever carried this end's items: a client flow that never sent its
    /// OPEN can wait for a daemon that has not heard of it.
    pub fn has_sent(&self) -> bool {
        self.out.written > 0
    }

    /// What this end keeps: every encoded item it still holds, including those the peer
    /// acknowledged that the current segment has yet to write past.
    pub fn unacknowledged(&self) -> u64 {
        self.out.end - self.out.base
    }

    /// The window this end grants the peer from now on, at least [`WINDOW_FLOOR`].
    pub fn set_window(&mut self, window: u32) {
        let window = u64::from(window.max(WINDOW_FLOOR));
        if window > self.inbound.window {
            self.inbound.credit_due = true;
        }
        self.inbound.window = window;
    }

    /// A new outbound segment: its record 0 carries the returned offset, and its records resend
    /// everything from there, and a RESET this end sent.
    pub fn start_segment(&mut self) -> u64 {
        let out = &mut self.out;
        while out.base < out.acked {
            let Some(item) = out.items.pop_front() else {
                break;
            };
            out.base += item.len() as u64;
            out.acked_index = out.acked_index.saturating_sub(1);
        }
        out.cursor = 0;
        out.cursor_offset = out.base;
        if let Reset::Sent(code) = self.reset {
            self.reset = Reset::Queued(code);
        }
        if out.blocked == Blocked::Sent {
            out.blocked = Blocked::Due;
        }
        self.inbound.credit_due = true;
        out.base
    }

    /// Whether [`Self::next_plaintext`] has a record to give.
    pub fn has_output(&self) -> bool {
        matches!(self.reset, Reset::Queued(_))
            || (self.reset == Reset::None
                && (self.inbound.credit_due
                    || self.out.blocked == Blocked::Due
                    || self.out.next_item_fits().is_some()))
    }

    /// The current segment's next record plaintext into `out`: a due CREDIT and the queued items
    /// the peer allows, whole, or a queued RESET alone. `false` when there is nothing to send.
    pub fn next_plaintext(&mut self, out: &mut Vec<u8>) -> bool {
        out.clear();
        match self.reset {
            Reset::Queued(code) => {
                encode_reset(out, code);
                self.reset = Reset::Sent(code);
                return true;
            }
            Reset::Sent(_) | Reset::Received(_) => return false,
            Reset::None => {}
        }
        if self.inbound.credit_due {
            let inbound = &mut self.inbound;
            let mut body = [0; CREDIT_BODY_BYTES];
            let (delivered, window) = body.split_at_mut(8);
            delivered.copy_from_slice(&inbound.delivered.to_be_bytes());
            let window_bytes = u32::try_from(inbound.window).unwrap_or(u32::MAX);
            window.copy_from_slice(&window_bytes.to_be_bytes());
            put_item(out, CREDIT, &body);
            inbound.credited = inbound.delivered;
            inbound.granted = inbound
                .granted
                .max(inbound.delivered.saturating_add(inbound.window));
            inbound.credit_due = false;
        }
        if self.out.blocked == Blocked::Due {
            put_item(out, BLOCKED, &[]);
            self.out.blocked = Blocked::Sent;
        }
        while let Some(item) = self.out.next_item_fits() {
            if out.len() + item.len() > RECORD_PLAINTEXT_MAX_BYTES {
                break;
            }
            out.extend_from_slice(item);
            let length = item.len() as u64;
            self.out.cursor += 1;
            self.out.cursor_offset += length;
            self.out.written = self.out.written.max(self.out.cursor_offset);
        }
        !out.is_empty()
    }

    /// The peer's segment `segment` begins at `offset` (its record 0). It becomes the current
    /// inbound segment unless a higher-numbered one already is, or it would leave a gap; a
    /// refused segment changes nothing.
    pub fn begin_segment(&mut self, segment: SegmentId, offset: u64) -> Result<(), SegmentRefused> {
        if self
            .inbound
            .segment
            .is_some_and(|(current, _)| current >= segment)
        {
            return Err(SegmentRefused::Superseded);
        }
        if offset > self.inbound.received {
            return Err(SegmentRefused::Gap);
        }
        self.inbound.segment = Some((segment, offset));
        Ok(())
    }

    /// One record of inbound segment `segment`. Each item is handed to `deliver` in order; a
    /// violation ends the flow, and the caller resets it. Records of a segment that is no longer
    /// current, records after a RESET either end queued or received, and records once the flow
    /// is complete change nothing.
    pub fn receive<'a>(
        &mut self,
        segment: SegmentId,
        mut record: &'a [u8],
        deliver: &mut impl FnMut(Delivery<'a>),
    ) -> Result<(), FlowViolation> {
        if self.reset != Reset::None || self.state() == FlowState::Complete {
            return Ok(());
        }
        let Some((current, mut cursor)) = self.inbound.segment else {
            return Ok(());
        };
        if current != segment {
            return Ok(());
        }
        let result = loop {
            if record.is_empty() {
                break Ok(());
            }
            let (kind, body, rest) = match split_item(record) {
                Ok(item) => item,
                Err(violation) => break Err(violation),
            };
            record = rest;
            match kind {
                CREDIT => {
                    if let Err(violation) = self.credit(body) {
                        break Err(violation);
                    }
                }
                BLOCKED if body.is_empty() => {
                    let inbound = &mut self.inbound;
                    if inbound.delivered > inbound.credited {
                        inbound.credit_due = true;
                    } else {
                        inbound.peer_blocked = true;
                    }
                }
                RESET => {
                    let code = match decode_reset(body) {
                        Ok(code) => code,
                        Err(violation) => break Err(violation),
                    };
                    self.reset = Reset::Received(code);
                    self.out.release();
                    deliver(Delivery::Reset(code));
                    break Ok(());
                }
                OPEN | DATA | END => {
                    let start = cursor;
                    let end = start + (ITEM_HEADER_BYTES + body.len()) as u64;
                    cursor = end;
                    if end <= self.inbound.received {
                        // A resend of an item this end already handed on.
                        continue;
                    }
                    if start != self.inbound.received
                        || end > self.inbound.granted
                        || self.inbound.ended.is_some()
                    {
                        break Err(FlowViolation);
                    }
                    let delivery = match (kind, self.side) {
                        (OPEN, Side::Daemon) if start == 0 => match decode_target(body) {
                            Ok(target) => Delivery::Open { target, end },
                            Err(violation) => break Err(violation),
                        },
                        (DATA, _) if !body.is_empty() && self.opened(start) => {
                            Delivery::Data { bytes: body, end }
                        }
                        (END, _) if body.is_empty() && self.opened(start) => {
                            self.inbound.ended = Some(end);
                            Delivery::End { end }
                        }
                        _ => break Err(FlowViolation),
                    };
                    self.inbound.received = end;
                    deliver(delivery);
                }
                _ => break Err(FlowViolation),
            }
        };
        if let Some((_, next)) = self.inbound.segment.as_mut() {
            *next = cursor;
        }
        result
    }

    /// A daemon's direction from the client starts with its OPEN; the client's from the daemon
    /// has none.
    fn opened(&self, start: u64) -> bool {
        self.side == Side::Client || start > 0
    }

    /// The application wrote everything through `end`, an offset a [`Delivery`] named.
    pub fn delivered(&mut self, end: u64) {
        let inbound = &mut self.inbound;
        inbound.delivered = inbound.delivered.max(end.min(inbound.received));
        let behind = inbound.delivered - inbound.credited;
        if behind > 0
            && (behind >= inbound.window / 8
                || inbound.ended == Some(inbound.delivered)
                || inbound.peer_blocked)
        {
            inbound.credit_due = true;
            inbound.peer_blocked = false;
        }
    }

    /// This end's own bounds stopped it before the peer's window did. While it holds
    /// unacknowledged bytes, the peer is told once (BLOCKED), so a receiver that would credit
    /// only at an eighth of its window credits what it delivered instead. `true` when that
    /// became due.
    pub fn blocked(&mut self) -> bool {
        let out = &mut self.out;
        if self.reset != Reset::None || out.blocked != Blocked::No || out.acked >= out.end {
            return false;
        }
        out.blocked = Blocked::Due;
        true
    }

    fn credit(&mut self, body: &[u8]) -> Result<(), FlowViolation> {
        let body: [u8; CREDIT_BODY_BYTES] = exact(body)?;
        let (delivered, window) = body.split_at(8);
        let delivered = u64::from_be_bytes(exact(delivered)?);
        let window = u32::from_be_bytes(exact(window)?);
        let out = &mut self.out;
        if delivered > out.written {
            return Err(FlowViolation);
        }
        if delivered > out.acked {
            // A delivered offset is an item boundary: walk the retained items from the last
            // acknowledged one to it.
            let mut offset = out.acked;
            let mut index = out.acked_index;
            while offset < delivered {
                let Some(item) = out.items.get(index) else {
                    return Err(FlowViolation);
                };
                offset += item.len() as u64;
                index += 1;
            }
            if offset != delivered {
                return Err(FlowViolation);
            }
            out.acked = delivered;
            // An acknowledgment ends the stall: a later one is told again.
            out.blocked = Blocked::No;
            out.acked_index = index;
            // Drop what the current segment has already written past.
            while out.cursor > 0 && out.base < out.acked {
                let Some(item) = out.items.pop_front() else {
                    break;
                };
                out.base += item.len() as u64;
                out.cursor -= 1;
                out.acked_index = out.acked_index.saturating_sub(1);
            }
        }
        let window = u64::from(window.max(WINDOW_FLOOR));
        out.limit = out.limit.max(delivered.saturating_add(window));
        Ok(())
    }
}

impl Outbound {
    /// A reset flow resends nothing: what it kept goes. A successor carrying its RESET still
    /// starts at the acknowledged offset, which the peer has received.
    fn release(&mut self) {
        self.items.clear();
        self.acked_index = 0;
        self.base = self.acked;
        self.end = self.acked;
        self.cursor = 0;
        self.cursor_offset = self.acked;
    }

    fn queue(&mut self, item: Vec<u8>) {
        self.end += item.len() as u64;
        self.items.push_back(item);
    }

    /// The current segment's next item, if the peer allows all of it.
    fn next_item_fits(&self) -> Option<&[u8]> {
        let item = self.items.get(self.cursor)?;
        (self.cursor_offset + item.len() as u64 <= self.limit).then_some(item.as_slice())
    }

    /// The last item, when it is DATA with room left that no segment has ever written: its
    /// length is still free to change.
    fn unsent_data(&mut self) -> Option<&mut Vec<u8>> {
        let written = self.written;
        let end = self.end;
        let last = self.items.back_mut()?;
        let starts = end - last.len() as u64;
        (starts >= written
            && last.first() == Some(&DATA)
            && last.len() < ITEM_HEADER_BYTES + DATA_MAX_BYTES)
            .then_some(last)
    }
}

/// The plaintext of a segment that only resets `code`: a daemon's answer to a client segment
/// for a flow it does not hold, sent on a segment of its own (record 0 at offset 0).
pub fn reset_record(code: ResetCode, out: &mut Vec<u8>) {
    out.clear();
    encode_reset(out, code);
}

/// What the first record of a segment for a flow this end does not hold is: the target of a
/// genesis whose first counted item is a valid OPEN (a CREDIT may precede it), or nothing.
pub fn genesis_target(mut record: &[u8]) -> Option<Target> {
    while let Ok((kind, body, rest)) = split_item(record) {
        match kind {
            CREDIT => record = rest,
            OPEN => return decode_target(body).ok(),
            _ => return None,
        }
    }
    None
}

/// Whether a record's first item is a RESET: such a record is never answered (§13.6).
pub fn starts_with_reset(record: &[u8]) -> bool {
    record.first() == Some(&RESET)
}

fn put_item(out: &mut Vec<u8>, kind: u8, body: &[u8]) {
    let length = u16::try_from(body.len()).unwrap_or(u16::MAX);
    out.push(kind);
    out.extend_from_slice(&length.to_be_bytes());
    out.extend_from_slice(body.get(..usize::from(length)).unwrap_or(body));
}

fn split_item(record: &[u8]) -> Result<(u8, &[u8], &[u8]), FlowViolation> {
    let (&kind, rest) = record.split_first().ok_or(FlowViolation)?;
    let (length, rest) = rest.split_first_chunk::<2>().ok_or(FlowViolation)?;
    let (body, rest) = rest
        .split_at_checked(usize::from(u16::from_be_bytes(*length)))
        .ok_or(FlowViolation)?;
    Ok((kind, body, rest))
}

/// `bytes` as exactly `N` bytes.
fn exact<const N: usize>(bytes: &[u8]) -> Result<[u8; N], FlowViolation> {
    match bytes.split_first_chunk::<N>() {
        Some((head, [])) => Ok(*head),
        _ => Err(FlowViolation),
    }
}

fn encode_reset(out: &mut Vec<u8>, code: ResetCode) {
    put_item(out, RESET, &code.wire().to_be_bytes());
}

fn decode_reset(body: &[u8]) -> Result<ResetCode, FlowViolation> {
    let body: [u8; RESET_BODY_BYTES] = exact(body)?;
    ResetCode::from_wire(u32::from_be_bytes(body)).ok_or(FlowViolation)
}

fn encode_open(out: &mut Vec<u8>, target: &Target) {
    let mut body = Vec::with_capacity(20);
    match target {
        Target::Connect { address, port } => {
            body.push(CONNECT);
            match address {
                IpAddr::V4(address) => {
                    body.push(4);
                    body.extend_from_slice(&address.octets());
                }
                IpAddr::V6(address) => {
                    body.push(6);
                    body.extend_from_slice(&address.octets());
                }
            }
            body.extend_from_slice(&port.to_be_bytes());
        }
        Target::Exec(exec) => {
            body.push(EXEC);
            match &exec.terminal {
                None => body.push(0),
                Some(terminal) => {
                    body.push(1);
                    body.extend_from_slice(&terminal.cols.to_be_bytes());
                    body.extend_from_slice(&terminal.rows.to_be_bytes());
                    // At most TERM_MAX_BYTES, which a u8 holds.
                    body.push(u8::try_from(terminal.term.len()).unwrap_or(u8::MAX));
                    body.extend_from_slice(terminal.term.as_bytes());
                }
            }
            body.extend_from_slice(&exec.command);
        }
        Target::Ssh => body.push(SSH),
    }
    put_item(out, OPEN, &body);
}

fn decode_target(body: &[u8]) -> Result<Target, FlowViolation> {
    let (&kind, rest) = body.split_first().ok_or(FlowViolation)?;
    match kind {
        CONNECT => decode_connect(rest),
        EXEC => decode_exec(rest),
        SSH if rest.is_empty() => Ok(Target::Ssh),
        _ => Err(FlowViolation),
    }
}

fn decode_connect(rest: &[u8]) -> Result<Target, FlowViolation> {
    let (&family, rest) = rest.split_first().ok_or(FlowViolation)?;
    let (address, rest) = match family {
        4 => {
            let (octets, rest) = rest.split_first_chunk::<4>().ok_or(FlowViolation)?;
            (IpAddr::V4(Ipv4Addr::from(*octets)), rest)
        }
        6 => {
            let (octets, rest) = rest.split_first_chunk::<16>().ok_or(FlowViolation)?;
            (IpAddr::V6(Ipv6Addr::from(*octets)), rest)
        }
        _ => return Err(FlowViolation),
    };
    let port: [u8; 2] = exact(rest)?;
    if !address.is_loopback() {
        return Err(FlowViolation);
    }
    Ok(Target::Connect {
        address,
        port: u16::from_be_bytes(port),
    })
}

fn decode_exec(rest: &[u8]) -> Result<Target, FlowViolation> {
    let (&has_terminal, rest) = rest.split_first().ok_or(FlowViolation)?;
    let (terminal, command) = match has_terminal {
        0 => (None, rest),
        1 => {
            let (cols, rest) = rest.split_first_chunk::<2>().ok_or(FlowViolation)?;
            let (rows, rest) = rest.split_first_chunk::<2>().ok_or(FlowViolation)?;
            let (&length, rest) = rest.split_first().ok_or(FlowViolation)?;
            let (term, rest) = rest
                .split_at_checked(usize::from(length))
                .ok_or(FlowViolation)?;
            let term = std::str::from_utf8(term).map_err(|_invalid| FlowViolation)?;
            let terminal = Terminal::new(
                u16::from_be_bytes(*cols),
                u16::from_be_bytes(*rows),
                term.to_owned(),
            )
            .ok_or(FlowViolation)?;
            (Some(terminal), rest)
        }
        _ => return Err(FlowViolation),
    };
    Exec::new(command.to_vec(), terminal)
        .map(Target::Exec)
        .ok_or(FlowViolation)
}

#[cfg(test)]
mod tests;
