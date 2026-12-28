//! The owner loop's half of MZ: what it learns of what the browser holds goes to
//! the peer's [`PeerMz`] as facts its encoder applies before the next frame.
//!
//! [`PeerMz`]: super::mz_peer::PeerMz

use crate::display::mz_peer::{MzFact, SharedPeerMz};
use merkur_codec::mz::{MzTold, Shown};
use std::sync::Arc;

#[derive(Default)]
pub struct ReferenceIndex {
    /// What the current generation's snapshot told of its state, until the
    /// browser acknowledges anything of the generation: it applies a
    /// generation's deltas only over its snapshot.
    snapshot: Option<Option<MzTold>>,
    /// The browser's count of states it could not reach, as last read.
    refusals: u32,
    mz: SharedPeerMz,
}

impl ReferenceIndex {
    pub(crate) fn note_held_cells(&self, cells: merkur_codec::link::HeldCells) {
        self.mz.push(MzFact::Cells(cells));
    }

    /// The peer's MZ state, which its encoder locks.
    pub(crate) fn shared(&self) -> SharedPeerMz {
        Arc::clone(&self.mz)
    }

    /// Display generation `generation` began, and its sequences start over.
    pub fn begin_generation(&mut self, generation: u32) {
        self.snapshot = None;
        self.mz.push(MzFact::Generation(generation));
    }

    /// The browser discarded everything it learnt, and its count of refusals
    /// started over: its resume claimed no grid.
    pub fn clear(&mut self) {
        self.snapshot = None;
        self.refusals = 0;
        self.mz.push(MzFact::Reset);
    }

    /// The browser's ACK reported `refusals`, its running count of states it
    /// could not reach. A count newer than the last proves this side
    /// named something the browser does not hold; an older one is a
    /// reordered ACK. Whether it was newer.
    pub fn note_refusals(&mut self, refusals: u32) -> bool {
        let newer = matches!(refusals.wrapping_sub(self.refusals), 1..0x8000_0000);
        if newer {
            self.refusals = refusals;
            self.mz.push(MzFact::Reset);
        }
        newer
    }

    /// `frame`, which has no rows, goes out as datagram `seq`.
    pub(crate) fn note_sent_empty(&self, seq: u32, frame: &[u8]) {
        let shown = merkur_codec::parse_frame_header(frame)
            .map(|header| Shown::of(&header, false))
            .unwrap_or_default();
        self.mz.lock().sent_empty(seq, shown);
    }

    /// The current generation's snapshot went out as datagram 0; `told` is
    /// what its MZ chunks said of their state.
    pub fn note_snapshot_sent(&mut self, told: Option<MzTold>) {
        self.snapshot = Some(told);
    }

    /// The browser acknowledged datagram `seq`; `told` is what its frame said
    /// of its state, when it was MZ. The first of a generation also proves its
    /// snapshot applied.
    pub fn note_applied(&mut self, seq: u32, told: Option<MzTold>) {
        if let Some(told) = self.snapshot.take() {
            self.mz.push(MzFact::Applied { seq: 0, told });
        }
        self.mz.push(MzFact::Applied { seq, told });
    }
}
