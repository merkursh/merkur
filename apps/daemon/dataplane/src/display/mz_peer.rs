//! One peer's MZ state on the encoding side: the model both ends learn from the
//! datagrams the browser acknowledged.
//!
//! The owner loop decides what the browser holds — acknowledgements, display
//! generations, reported refusals — and queues those facts
//! here; whoever encodes the peer's next frame (the prepare thread, or the
//! owner loop inline when no request is in flight) drains them first. Each peer
//! has at most one encode at a time, so the state lock is never contended; the
//! fact queue's lock is held only to push or swap a vector.

use merkur_codec::mz::{MzSender, MzTold, Shown};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// A fact the owner loop learned about what the browser holds.
pub(crate) enum MzFact {
    /// The browser applied datagram `seq` of the current generation (0: its
    /// snapshot); `told` is what its frame said of its state, when it was MZ.
    Applied { seq: u32, told: Option<MzTold> },
    /// This display generation began.
    Generation(u32),
    /// The browser reported a frame whose state it could not reach, or
    /// discarded everything it held: what it learnt begins afresh.
    Reset,
    /// What the next datagram's small rows are coded against.
    Cells(merkur_codec::link::HeldCells),
    /// A carrier took a flush wider than one character reaches, of output that
    /// followed this many inputs.
    Answered(u32),
}

/// Whether one typed character could have changed `rows`, all a flush changed: the cursor's row,
/// and the row above when the character wrapped.
pub(crate) fn one_character_reaches(cursor_row: u16, mut rows: impl Iterator<Item = u16>) -> bool {
    rows.all(|row| row == cursor_row || row.checked_add(1) == Some(cursor_row))
}

/// A peer's shared MZ state.
#[derive(Default)]
pub(crate) struct PeerMz {
    facts: Mutex<Vec<MzFact>>,
    /// Last captured grid hashes and frame header, owned by the capture loop.
    capture: Mutex<(Vec<u64>, u128)>,
    /// Whether a changed, permitted successor is waiting behind preparation.
    successor: AtomicBool,
    state: Mutex<MzPeerState>,
}

impl PeerMz {
    /// Exact captured grid/header identity. Only the owner writes this buffer;
    /// the worker reads the successor fact without taking its lock.
    pub(crate) fn capture(&self, hashes: &[u64], header: u128) {
        let mut capture = self.capture.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        capture.0.clear();
        capture.0.extend_from_slice(hashes);
        capture.1 = header;
        self.successor.store(false, Ordering::Release);
    }

    /// Publish whether demand permits the changed grid/header to follow this frame.
    pub(crate) fn pending(&self, hashes: &[u64], header: u128, permitted: bool) {
        let capture = self.capture.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        self.successor
            .store(permitted && (capture.0 != hashes || capture.1 != header), Ordering::Release);
    }

    /// Read the successor fact without taking the capture lock.
    pub(crate) fn successor_waiting(&self) -> bool {
        self.successor.load(Ordering::Acquire)
    }

    pub(crate) fn push(&self, fact: MzFact) {
        if let Ok(mut facts) = self.facts.lock() {
            // A refusal or discard repeated before the encoder drains changes
            // nothing the first did not, so an idle peer's reports queue once.
            let repeated = matches!((facts.last(), &fact), (Some(MzFact::Reset), MzFact::Reset));
            if let (Some(MzFact::Cells(held)), MzFact::Cells(now)) = (facts.last_mut(), &fact) {
                *held = *now;
            } else if !repeated {
                facts.push(fact);
            }
        }
    }

    /// The encoder's state, with every queued fact applied.
    pub(crate) fn lock(&self) -> std::sync::MutexGuard<'_, MzPeerState> {
        let mut state = self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut facts = std::mem::take(&mut state.fact_spare);
        if let Ok(mut queued) = self.facts.lock() {
            std::mem::swap(&mut *queued, &mut facts);
        }
        for fact in facts.drain(..) {
            state.apply(fact);
        }
        state.sender.settle();
        state.fact_spare = facts;
        state
    }
}

/// The encoder's view of one peer.
#[derive(Default)]
pub(crate) struct MzPeerState {
    fact_spare: Vec<MzFact>,
    pub(crate) cells: merkur_codec::link::HeldCells,
    /// Encoding-regime and content-conditioned entropy observations for this peer.
    pub(crate) row_cost_model: super::planner::RowCostModel,
    /// What the browser's rows taught both ends.
    pub(crate) sender: MzSender,
    /// The inputs that the last flush wider than one character reaches
    /// followed ([`MzFact::Answered`]).
    answered_inputs: u32,
    /// Advances whenever the browser refused or discarded what frames were
    /// coded against, so a frame prepared before it can be told apart.
    trust: u32,
    /// A measurement arm only: `mz_census` runs the same replay with MZ off to
    /// price it against raw frames.
    #[cfg(test)]
    pub(crate) raw_for_census: bool,
}

impl MzPeerState {
    /// Whether the next encode has learnt anything of this session.
    pub(crate) fn row_regime(&self) -> usize {
        self.sender.learnt().into()
    }

    /// Apply this peer's observed row costs to the planning profiles.
    pub(crate) fn row_profiles(&self, profiles: &mut [super::planner::PeerPlanningSnapshot; 3]) {
        self.row_cost_model.apply(self.row_regime(), profiles);
    }

    fn apply(&mut self, fact: MzFact) {
        match fact {
            MzFact::Cells(cells) => self.cells = cells,
            MzFact::Answered(inputs) => self.answered_inputs = inputs,
            MzFact::Applied { seq, told } => self.sender.acknowledge(seq, told),
            MzFact::Generation(generation) => self.sender.begin_generation(generation),
            MzFact::Reset => {
                self.sender.reset();
                self.trust = self.trust.wrapping_add(1);
            }
        }
    }

    /// What frames are coded against, as a count of the browser's refusals
    /// and discards.
    pub(crate) fn trust(&self) -> u32 {
        self.trust
    }

    /// Whether a flush of output that followed `inputs` inputs may answer a
    /// typed character: every one until a carrier takes one wider than one
    /// character reaches, that one included. The inputs are the terminal's,
    /// not the peer's: a device watching another type shows the same screen.
    /// What a program redraws by itself, as a monitor does, follows no input.
    pub(crate) fn may_echo(&self, inputs: u32) -> bool {
        inputs != self.answered_inputs
    }

    /// Hold the rows of `frame`, which is in the raw layout, until the datagram they go in has a
    /// sequence; `sent_raw` when that is how they go, `apart` when they may be the echo of a key.
    pub(crate) fn hold(&mut self, frame: &[u8], sent_raw: bool, apart: bool) -> usize {
        let (shown, count, rows) = rows_of(frame, sent_raw, apart);
        self.sender.hold(shown, count, rows, sent_raw)
    }

    /// Datagram `seq` goes out without rows, its cursor as `shown` has it: it teaches nothing, and
    /// nothing was left out.
    pub(crate) fn sent_empty(&mut self, seq: u32, shown: Shown) {
        self.sender.drop_held();
        let held = self.sender.hold(shown, 0, &[], true);
        self.sender.sent(seq, held);
    }

    /// The snapshot goes out with the rows of `frame`, a chunk of it in the raw layout.
    pub(crate) fn sent_snapshot(&mut self, frame: &[u8], sent_raw: bool) {
        let (shown, count, rows) = rows_of(frame, sent_raw, false);
        self.sender.sent_snapshot(shown, count, rows, sent_raw);
    }
}

fn rows_of(frame: &[u8], sent_raw: bool, apart: bool) -> (Shown, u16, &[u8]) {
    let Ok((header, rows)) = merkur_codec::parse_frame_header_and_rows_start(frame) else {
        return Default::default();
    };
    let rows = frame.get(rows..).unwrap_or(&[]);
    #[cfg(test)]
    train_on(&header, rows, sent_raw || apart);
    #[cfg(not(test))]
    let _ = sent_raw;
    (Shown::of(&header, apart), header.row_count, rows)
}

/// The frames of each recording, while `mz_train_model` collects them.
#[cfg(test)]
pub(crate) static MZ_TRAINER: Mutex<Option<Vec<Vec<merkur_codec::mz::train::Frame>>>> =
    Mutex::new(None);

#[cfg(test)]
fn train_on(header: &merkur_codec::FrameHeader, rows: &[u8], typed: bool) {
    let mut trainer = MZ_TRAINER.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(recording) = trainer.as_mut().and_then(|recordings| recordings.last_mut()) {
        let shown = Shown::of(header, typed);
        recording.extend(merkur_codec::mz::train::frame(shown, rows, header.row_count));
    }
}

/// One peer's handle, shared by the owner loop and the prepare thread.
pub(crate) type SharedPeerMz = Arc<PeerMz>;

#[cfg(test)]
mod successor_tests {
    /// Changed state counts as a successor only while demand permits sending it.
    #[test]
    fn a_successor_requires_both_changed_state_and_send_permission() {
        let peer = super::PeerMz::default();
        peer.capture(&[1, 2], 3);
        peer.pending(&[1, 2], 3, true);
        assert!(!peer.successor_waiting(), "a banked grant is not demand");
        peer.pending(&[1, 4], 3, false);
        assert!(!peer.successor_waiting(), "changed rows still need permission");
        peer.pending(&[1, 4], 3, true);
        assert!(peer.successor_waiting());
        peer.pending(&[1, 2], 3, true);
        assert!(!peer.successor_waiting(), "a reverted mutation needs no successor");
        peer.pending(&[1, 2], 5, true);
        assert!(peer.successor_waiting(), "a changed header is display state");
        peer.capture(&[1, 2], 5);
        assert!(!peer.successor_waiting());
    }
}

#[cfg(test)]
mod tests;
