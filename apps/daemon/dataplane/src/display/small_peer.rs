//! EXPERIMENT (experiments/small-updates): one peer's sending half of the
//! compact display form and of the one-digest screen check.

use merkur_codec::small::{ARM_BODY, ARM_CHECK, ARM_HEADER, ARM_LONG, ARM_RECORD, Check, KIND_MZ, SmallSender, arms};

use crate::connection::{PeerDisplayState, SentRows};
use crate::display::policy::DisplayPolicy;

/// Raw rows kept beside an MZ frame so the compact form may code them itself.
const RAW_ROWS_MAX: usize = 600;

/// A check on its way to the browser.
#[derive(Clone, Copy, Debug)]
struct Outstanding {
    generation: u32,
    seq: u32,
    sent_at_ms: f64,
    /// Every row was covered, and no rows have left since.
    whole: bool,
}

#[derive(Default)]
pub(crate) struct SmallPeer {
    pub(crate) sender: SmallSender,
    /// The counter the display lane's next datagram takes.
    next_counter: u64,
    plain: Vec<u8>,
    outstanding: Option<Outstanding>,
    /// The browser compared the screen as it stands and reported nothing.
    settled: bool,
    /// A check was lost: the next one is due now.
    overdue: bool,
    /// When a check last left.
    sent_at_ms: f64,
    #[cfg(test)]
    pub(crate) checks_sent: usize,
}

/// Experiment only: a control message type no other message uses.
pub(crate) const MSG_TYPE_SCREEN_CHECK: u8 = 0x7e;

/// What a seal decided about the frame's MZ facts.
pub(crate) struct Sealed {
    pub(crate) wire: bytes::Bytes,
    /// The datagram still carries the MZ payload it was prepared with.
    pub(crate) mz: bool,
    #[cfg(test)]
    pub(crate) plaintext: usize,
    #[cfg(test)]
    pub(crate) prefix: usize,
    #[cfg(test)]
    pub(crate) form: u8,
    #[cfg(test)]
    pub(crate) mz_body: usize,
}

/// The raw rows of a staged frame about to be replaced by its MZ form, when
/// the compact form may want them.
pub(crate) fn keep_raw_rows(staged: &[u8], replaced: bool) -> Vec<u8> {
    let rows = staged.get(merkur_codec::wire::STAGED_BODY_OFFSET..).unwrap_or(&[]);
    if replaced && arms() & ARM_BODY != 0 && rows.len() <= RAW_ROWS_MAX { rows.to_vec() } else { Vec::new() }
}

/// Rows whose last sent content has had time to settle: the digest record's own
/// readiness rule, read against what was sent. A row the datagram itself
/// changes is left out; one it re-sends unchanged is not.
fn settled_rows(peer: &PeerDisplayState, carried: &SentRows, now_ms: f64) -> ([u64; 4], bool) {
    let cache = &peer.display_cache;
    let mut rows = [0u64; 4];
    let mut all = true;
    for row in 0..usize::from(cache.rows).min(256) {
        let first = cache.sent_row_first_sent_at_ms.get(row).copied().unwrap_or(f64::NEG_INFINITY);
        let hash = cache.sent_row_hashes.get(row).copied().unwrap_or(0);
        let never_sent = first == f64::NEG_INFINITY && hash != 0;
        let ready = hash != 0
            && (never_sent || (first.is_finite() && now_ms - first >= DisplayPolicy::DIGEST_ROW_SETTLE_MS))
            && !carried.iter().any(|sent| usize::from(sent.row) == row && sent.hash != hash);
        if ready {
            rows[row / 64] |= 1 << (row % 64);
        } else {
            all = false;
        }
    }
    (rows, all)
}

impl SmallPeer {
    /// Whether a check should ride the next compact datagram: a lost one is
    /// owed, or the digest's own clock runs out with this datagram.
    fn check_due(peer: &PeerDisplayState, now_ms: f64) -> bool {
        let (small, cache) = (&peer.small, &peer.display_cache);
        if arms() & ARM_CHECK == 0 || peer.needs_snapshot || !cache.initialized || small.settled {
            return false;
        }
        if let Some(out) = small.outstanding
            && now_ms - out.sent_at_ms >= super::send::peer_row_resend_interval_ms(peer, now_ms)
        {
            return true;
        }
        small.overdue || Self::clock_due(peer, 1, now_ms) && small.sent_at_ms != now_ms && Self::any_settled(peer, now_ms)
    }

    /// Whether any row sent as a delta has settled: the digest waits for one.
    fn any_settled(peer: &PeerDisplayState, now_ms: f64) -> bool {
        let cache = &peer.display_cache;
        cache
            .sent_row_hashes
            .iter()
            .zip(&cache.sent_row_first_sent_at_ms)
            .any(|(hash, first)| *hash != 0 && first.is_finite() && now_ms - first >= DisplayPolicy::DIGEST_ROW_SETTLE_MS)
    }

    /// The row digest's clock (`send_heartbeat_if_due`), counting `more`
    /// flushes it has not yet.
    fn clock_due(peer: &PeerDisplayState, more: u32, now_ms: f64) -> bool {
        let cache = &peer.display_cache;
        cache.heartbeat_frames_since_last.saturating_add(more) >= DisplayPolicy::HEARTBEAT_FRAME_INTERVAL
            || cache.heartbeat_last_sent_ms == 0.0
            || now_ms - cache.heartbeat_last_sent_ms >= DisplayPolicy::HEARTBEAT_TIME_INTERVAL_MS
    }

    /// The end of a flush, or the owner's tick: exactly where the row digest
    /// would leave, by its own clock and readiness. When it would, a check has
    /// to have left in this same turn; true when one still must.
    pub(crate) fn turn_ended(peer: &mut PeerDisplayState, current_row_hashes: &[u64], now_ms: f64) -> bool {
        if !peer.authenticated || !peer.views_terminal() || !peer.display_cache.initialized || peer.needs_snapshot {
            return false;
        }
        if !Self::clock_due(peer, 0, now_ms) {
            // A check whose datagram should have been confirmed by now is owed
            // again without waiting for the clock.
            let resend = super::send::peer_row_resend_interval_ms(peer, now_ms);
            return peer.small.overdue || peer.small.outstanding.is_some_and(|out| now_ms - out.sent_at_ms >= resend);
        }
        let cache = &peer.display_cache;
        let any_ready = current_row_hashes.iter().zip(&cache.sent_row_hashes).zip(&cache.sent_row_first_sent_at_ms).any(|((current, sent), first)| {
            current == sent && first.is_finite() && now_ms - first >= DisplayPolicy::DIGEST_ROW_SETTLE_MS
        });
        if !any_ready {
            return false;
        }
        peer.display_cache.heartbeat_frames_since_last = 0;
        peer.display_cache.heartbeat_last_sent_ms = now_ms;
        // A settled screen the browser re-compares by itself.
        !peer.small.settled && peer.small.sent_at_ms != now_ms
    }

    /// Seal one display datagram: compact against an acknowledged state when
    /// one is in reach, else in the full form. `raw` is its rows before MZ;
    /// `carried` the rows it carries.
    pub(crate) fn seal(peer: &mut PeerDisplayState, frame: &mut [u8], raw: &[u8], carried: &SentRows, now_ms: f64) -> Option<Sealed> {
        let header_arm = arms() & ARM_HEADER != 0;
        let counter = peer.small.next_counter;
        let mut check = None;
        if arms() & ARM_RECORD == 0 && Self::check_due(peer, now_ms) && peer.small.sender.can_encode(counter) {
            let (rows, all) = settled_rows(peer, carried, now_ms);
            if rows != [0; 4] {
                let digest = Check::digest_of(&rows, peer.display_cache.sent_row_hashes.iter().copied());
                check = Some((Check { rows, digest }, all));
            }
        }
        let mut plain = std::mem::take(&mut peer.small.plain);
        let mut encoded = None;
        if header_arm {
            let raw = (!raw.is_empty()).then_some(raw);
            encoded = peer.small.sender.encode(counter, frame, raw, check.as_ref().map(|(check, _)| check), &mut plain);
        }
        let proven = (header_arm && arms() & ARM_LONG == 0).then_some(peer.small.sender.opened);
        let mut sealed = match encoded {
            Some(_) => peer.seal_display_record(&plain, proven),
            None => peer.seal_display_record(super::encoder::wire_frame(frame), proven),
        };
        if let Some((_, actual)) = sealed
            && actual != counter
        {
            // Another Noise session took over: its counters start over and the
            // browser holds no state of it. What was coded against the old
            // session never leaves; the frame goes again in the full form.
            peer.small.sender.begin_session(0);
            peer.small.outstanding = None;
            if encoded.take().is_some() {
                sealed = peer.seal_display_record(super::encoder::wire_frame(frame), Some(None));
            }
        }
        #[cfg(test)]
        let plaintext = if encoded.is_some() { plain.len() } else { super::encoder::wire_len(frame) };
        peer.small.plain = plain;
        let (wire, counter) = sealed?;
        peer.small.next_counter = counter + 1;
        if encoded.is_none() && header_arm {
            peer.small.sender.sent_plain(counter, frame);
        }
        if !carried.is_empty() {
            peer.small.settled = false;
            if let Some(out) = &mut peer.small.outstanding {
                out.whole = false;
            }
        }
        if let (Some(_), Some((_, all))) = (&encoded, check) {
            let seq = merkur_codec::parse_stream_header(frame).map_or(0, |stream| stream.seq);
            let whole = all && carried.is_empty();
            peer.small.outstanding = Some(Outstanding { generation: peer.generation, seq, sent_at_ms: now_ms, whole });
            peer.small.overdue = false;
            peer.small.sent_at_ms = now_ms;
            #[cfg(test)]
            {
                peer.small.checks_sent += 1;
            }
        }
        Some(Sealed {
            mz: encoded.is_none_or(|encoded| encoded.kind == KIND_MZ),
            #[cfg(test)]
            plaintext,
            #[cfg(test)]
            prefix: wire.len() - plaintext - 16,
            #[cfg(test)]
            form: encoded.map_or(0, |encoded| encoded.kind + 1),
            #[cfg(test)]
            mz_body: encoded.map_or(0, |encoded| encoded.body),
            wire,
        })
    }

    /// An acknowledgement resolved display datagram `seq`.
    pub(crate) fn resolved(&mut self, generation: u32, seq: u32, received: bool, applied: bool) {
        let small = self;
        if received {
            small.sender.acknowledged(generation, seq);
        }
        if let Some(out) = small.outstanding.filter(|out| (out.generation, out.seq) == (generation, seq)) {
            small.outstanding = None;
            // Applied with nothing sent after it, it was compared with the
            // screen as it stands; the browser keeps comparing that by itself.
            small.settled = applied && out.whole;
            small.overdue = !applied;
        }
    }

    /// The check as a control record of its own, for a peer whose datagrams
    /// cannot carry one:
    /// `[type][len:u24][generation:4][seq:4][count:1][uncovered row:1]*[digest:8]`,
    /// or count 255 and the 32-byte coverage.
    pub(crate) fn take_check_record(peer: &mut PeerDisplayState, now_ms: f64) -> Option<Vec<u8>> {
        let (rows, all) = settled_rows(peer, &SentRows::default(), now_ms);
        if rows == [0; 4] {
            return None;
        }
        let digest = Check::digest_of(&rows, peer.display_cache.sent_row_hashes.iter().copied());
        peer.small.sent_at_ms = now_ms;
        let missing: Vec<u8> = (0..peer.display_cache.rows.min(256))
            .filter(|&row| rows[usize::from(row) / 64] >> (row % 64) & 1 == 0)
            .map(|row| row as u8)
            .collect();
        let mut body = Vec::with_capacity(64);
        body.extend_from_slice(&peer.generation.to_be_bytes());
        body.extend_from_slice(&peer.last_display_seq_sent.to_be_bytes());
        if missing.len() < 32 {
            body.push(missing.len() as u8);
            body.extend_from_slice(&missing);
        } else {
            body.push(255);
            rows.iter().for_each(|word| body.extend_from_slice(&word.to_be_bytes()));
        }
        body.extend_from_slice(&digest.to_be_bytes());
        let mut record = vec![MSG_TYPE_SCREEN_CHECK, 0, 0, body.len() as u8];
        record.extend_from_slice(&body);
        peer.small.settled = all;
        peer.small.overdue = false;
        #[cfg(test)]
        {
            peer.small.checks_sent += 1;
        }
        Some(record)
    }

    /// Whether a datagram of its own can carry the check now.
    pub(crate) fn check_can_ride(peer: &PeerDisplayState) -> bool {
        arms() & (ARM_HEADER | ARM_RECORD) == ARM_HEADER && peer.small.sender.can_encode(peer.small.next_counter)
    }

    /// Have the next compact datagram carry a check.
    pub(crate) fn owe(&mut self) {
        self.overdue = true;
    }

    /// Rows of a check the browser found unequal: `rows` are its own hashes of
    /// the covered ones. Every row it does not hold as last sent is named for
    /// re-sending whole. That includes a row changed since the check, whose
    /// own hash can no longer be told from a divergence: its change travels as
    /// a span, which would leave a wrong cell outside it.
    pub(crate) fn diverged(peer: &PeerDisplayState, rows: &[(u16, u64)]) -> Vec<u16> {
        let cache = &peer.display_cache;
        rows.iter()
            .filter(|(row, hash)| cache.sent_row_hashes.get(usize::from(*row)).is_some_and(|sent| sent != hash))
            .map(|(row, _)| *row)
            .collect()
    }
}
