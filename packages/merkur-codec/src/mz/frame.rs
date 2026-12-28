//! A frame's rows as an MZ payload.

use super::coder::{Write, code};
use super::sync::{MzHead, MzSender, MzTold};
use super::walk::{Rows, Shown};

/// What one row cost: its bytes in the row layout, and its share of the stream in 1/256 bits.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct MzRowCost {
    pub row: u16,
    pub raw_bytes: usize,
    pub bits: u64,
}

/// Codes rows for a peer, with the buffers that takes.
#[derive(Default)]
pub struct MzEncoder {
    rows: Rows,
    ranges: Vec<u32>,
    /// Where each row's ranges end.
    ends: Vec<u32>,
    scratch: Vec<u8>,
    rest: Vec<u8>,
    costs: Vec<MzRowCost>,
}

impl MzEncoder {
    /// Append to `out` the payload of `count` rows, `rows` in the row layout, shown as `shown`, coded
    /// against what `peer` has learnt; `next` when they open the generation after its current one.
    /// `None` leaves `out` alone: the bytes are not that many rows.
    pub fn encode(
        &mut self,
        peer: &mut MzSender,
        next: bool,
        shown: Shown,
        count: u16,
        rows: &[u8],
        out: &mut Vec<u8>,
    ) -> Option<MzTold> {
        self.costs.clear();
        super::layout::parse(rows, count, &mut self.rows)?;
        let since = peer.since(&shown);
        let (model, flags, told) = peer.state(next, shown.typed, &mut self.rest);
        if self.rest.len() > MzHead::REST {
            return None;
        }
        self.ranges.clear();
        self.ends.clear();
        let Self { ranges, ends, .. } = self;
        let walked = model.frame(
            &mut Write { ranges, since },
            &shown,
            count,
            &mut self.rows,
            |io, _| ends.push(u32::try_from(io.ranges.len()).unwrap_or(u32::MAX)),
        );
        model.p.arena.roll_back();
        walked.ok()?;
        let own = told.own();
        let head = out.len();
        MzHead {
            flags,
            own,
            rest: &self.rest,
        }
        .write(out);
        self.costs.extend(
            super::layout::sizes(rows, count).map(|(row, raw_bytes)| MzRowCost {
                row,
                raw_bytes,
                bits: 0,
            }),
        );
        let stream = out.len() + size_of::<u32>();
        code(
            &self.ranges,
            &self.ends,
            &mut self.costs,
            &mut self.scratch,
            out,
        );
        // As long as with any other key. The state's own size is the datagram coder's to level.
        if shown.typed {
            let longest = stream + super::coder::longest(&self.ranges);
            let zeros = longest.saturating_sub(out.len());
            if let Some(flags) = out.get_mut(head) {
                let zeros = MzHead::level(flags, zeros);
                out.extend(std::iter::repeat_n(0, zeros));
            }
        }
        Some(told)
    }

    /// The bits the last payload takes: its rows', and what it says of its state.
    pub fn bits(&self) -> f64 {
        // Its flags and its newest datagram mostly are the ones before it.
        const STATE_BITS: usize = 2;
        self.costs.iter().map(|cost| cost.bits).sum::<u64>() as f64 / 256.0
            + (STATE_BITS + self.rest.len() * 8) as f64
    }

    /// What each row of the last frame cost.
    pub fn row_costs(&self) -> &[MzRowCost] {
        &self.costs
    }
}

/// The payload of `frame`, a whole display frame in the raw layout, against what training left: a
/// frame that stands alone, as a fixture's does.
pub fn encode_alone(frame: &[u8]) -> Option<Vec<u8>> {
    let (header, rows) = crate::parse_frame_header_and_rows_start(frame).ok()?;
    let mut out = Vec::new();
    let shown = Shown::of(&header, false);
    MzEncoder::default().encode(
        &mut MzSender::default(),
        false,
        shown,
        header.row_count,
        frame.get(rows..)?,
        &mut out,
    )?;
    Some(out)
}
