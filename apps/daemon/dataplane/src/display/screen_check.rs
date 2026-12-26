//! When a peer is owed a check of its screen, and which rows it has confirmed.
//!
//! The check covers every row whose content, as last sent to this peer, has had time to land,
//! and every row the browser has from the snapshot or the grid it resumed.
//! It rides in the display datagram that makes it due, or takes a record of its own when none
//! is going out. A row confirmed and not sent since needs no check: the browser goes on
//! comparing it with what it confirmed.

use merkur_codec::check::{Rows, ScreenCheck};

use super::policy::DisplayPolicy;
use crate::connection::PerPeerDisplayCache;

/// The check in flight in a display datagram.
#[derive(Clone, Copy, Debug)]
struct InFlight {
    seq: u32,
    /// The rows it covered that have not been sent since.
    rows: Rows,
    /// When a datagram this old would have been acknowledged.
    overdue_at_ms: f64,
}

#[derive(Debug, Default)]
pub(crate) struct ScreenChecks {
    confirmed: Rows,
    in_flight: Option<InFlight>,
    /// A check was lost, so the next is due at once.
    lost: bool,
}

impl ScreenChecks {
    /// A row went out again: what was confirmed of it is about content the browser may replace.
    pub(crate) fn note_row_sent(&mut self, row: usize) {
        self.confirmed.remove(row);
        if let Some(check) = &mut self.in_flight {
            check.rows.remove(row);
        }
    }

    /// The datagram with this check was handed to a carrier.
    pub(crate) fn note_carried(&mut self, seq: u32, check: &ScreenCheck, overdue_at_ms: f64) {
        self.in_flight = Some(InFlight {
            seq,
            rows: check.rows,
            overdue_at_ms,
        });
        self.lost = false;
    }

    /// The record with this check was handed to the reliable lane, which delivers it.
    pub(crate) fn note_recorded(&mut self, check: &ScreenCheck) {
        self.confirmed = self.confirmed.union(&check.rows);
        self.in_flight = None;
        self.lost = false;
    }

    /// Datagram `seq` has its outcome. Only its own bytes carry a check: a frame rebuilt from
    /// parity arrives without one.
    ///
    /// The browser judges the check when the datagram's frame has applied, unless a later frame
    /// wrote a row it covers. Those rows were taken out as they were sent, so what is left is
    /// confirmed: a browser that found a difference has said so by a record of its own.
    pub(crate) fn note_outcome(&mut self, seq: u32, received: bool) {
        let Some(check) = self.in_flight.filter(|check| check.seq == seq) else {
            return;
        };
        self.in_flight = None;
        if received {
            self.confirmed = self.confirmed.union(&check.rows);
        } else {
            self.lost = true;
        }
    }
}

impl ScreenChecks {
    /// The browser answered a check, so it holds none of its rows confirmed: they differ, or
    /// frames that changed places kept it from judging. The next check covers them again.
    pub(crate) fn note_answered(&mut self) {
        *self = Self::default();
    }
}

impl PerPeerDisplayCache {
    /// The check to send now, if one is due. `carried` holds the rows of the datagram it would
    /// ride in, which stand for one more flush.
    ///
    /// `None` leaves a check due when no row has settled yet, and starts the interval over when
    /// every settled row is confirmed or in a check still under way.
    pub(crate) fn screen_check_due(
        &mut self,
        carried: Option<&Rows>,
        now_ms: f64,
    ) -> Option<ScreenCheck> {
        if self
            .screen_checks
            .in_flight
            .is_some_and(|check| now_ms >= check.overdue_at_ms)
        {
            self.screen_checks.in_flight = None;
            self.screen_checks.lost = true;
        }
        let flushes = self.heartbeat_frames_since_last + u32::from(carried.is_some());
        if !self.screen_checks.lost
            && flushes < DisplayPolicy::HEARTBEAT_FRAME_INTERVAL
            && self.heartbeat_last_sent_ms != 0.0
            && now_ms - self.heartbeat_last_sent_ms < DisplayPolicy::HEARTBEAT_TIME_INTERVAL_MS
        {
            return None;
        }
        let mut settled = Rows::default();
        for (row, (&hash, &first_sent_ms)) in self
            .sent_row_hashes
            .iter()
            .zip(&self.sent_row_first_sent_at_ms)
            .enumerate()
        {
            if hash != 0
                && (first_sent_ms.is_finite() || self.baseline_applied)
                && now_ms - first_sent_ms >= DisplayPolicy::CHECK_ROW_SETTLE_MS
                && !carried.is_some_and(|rows| rows.contains(row))
            {
                settled.insert(row);
            }
        }
        if settled.is_empty() {
            return None;
        }
        let under_way = self
            .screen_checks
            .in_flight
            .map_or(Rows::default(), |check| check.rows);
        if settled
            .without(&self.screen_checks.confirmed)
            .without(&under_way)
            .is_empty()
        {
            self.note_screen_checked(now_ms);
            self.screen_checks.lost = false;
            return None;
        }
        Some(ScreenCheck::of(
            settled,
            self.sent_row_hashes.iter().copied(),
        ))
    }

    pub(crate) fn note_screen_checked(&mut self, now_ms: f64) {
        self.heartbeat_frames_since_last = 0;
        self.heartbeat_last_sent_ms = now_ms;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use merkur_codec::CellRepr;

    /// The rows a browser has from its snapshot are never sent, so nothing else would ever look
    /// at them.
    #[test]
    fn rows_only_the_snapshot_brought_are_checked_once_the_browser_has_answered_it() {
        let mut cache = PerPeerDisplayCache::new();
        cache.resize(1, 3);
        cache.prime_from_snapshot(&[CellRepr::BLANK; 3], &[7, 8, 9], &[]);
        cache.heartbeat_frames_since_last = DisplayPolicy::HEARTBEAT_FRAME_INTERVAL;
        assert!(
            cache.screen_check_due(None, 5_000.0).is_none(),
            "the snapshot may still be under way"
        );

        cache.baseline_applied = true;
        let check = cache
            .screen_check_due(None, 5_000.0)
            .expect("a check of the snapshot's rows");
        assert!((0..3).all(|row| check.rows.contains(row)), "{check:?}");
        assert_eq!(check, ScreenCheck::of(check.rows, [7, 8, 9]));

        // One of them is sent again: it waits to land, and the others are checked without it.
        cache.sent_row_first_sent_at_ms[1] = 5_000.0;
        cache.screen_checks.note_row_sent(1);
        let check = cache
            .screen_check_due(None, 5_001.0)
            .expect("the others are still due");
        assert_eq!(
            [0, 1, 2].map(|row| check.rows.contains(row)),
            [true, false, true]
        );
    }
}
