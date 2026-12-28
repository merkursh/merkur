//! Replays recorded sessions with their input through the simulator and reports what each
//! sent, byte for byte, and when each PTY write reached the viewer's grid.
//!
//! `experiments/small-updates/harness/replay.sh` runs it. A run is one line of JSON.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::too_many_lines,
    reason = "a replay's own sizes and times are small, and it is one timeline read top to bottom"
)]

use super::*;
use crate::display::credit_loop::LoopBrowser;
use crate::display::viewer::SimViewers;
use crate::network::protocol::CHANNEL_CTRL;
use merkur_wire::protocol::{
    DISPLAY_ACK_PAYLOAD_BYTES, INPUT_ACK_FRAME_BYTES, PROTO_HEADER_BYTES, encode_input_run,
};
use std::fmt::Write as _;

thread_local! {
    /// Plaintext bytes of the display datagrams sealed on this thread: header, content.
    static SEALED: std::cell::Cell<(f64, f64)> = const { std::cell::Cell::new((0.0, 0.0)) };
}

/// The sender sealed a display datagram.
pub(crate) fn note_sealed(header: f64, content: f64) {
    SEALED.with(|sealed| {
        let (h, c) = sealed.get();
        sealed.set((h + header, c + content));
    });
}

/// What the daemon sent, by what let it: a paid state inside a run's free window, a state no
/// grant paid for, a paid state after the window, exempt work, a clipped remainder, repair.
const ADMITTED: usize = 6;
thread_local! {
    /// Bursts, and the plaintext bytes of their datagrams.
    static BURSTS: std::cell::Cell<[(usize, f64); ADMITTED]> =
        const { std::cell::Cell::new([(0, 0.0); ADMITTED]) };
    static SEALED_BEFORE: std::cell::Cell<f64> = const { std::cell::Cell::new(0.0) };
}

/// A carrier took a burst of `admission`; `paced` says its run's free window had closed.
pub(crate) fn note_admitted(admission: crate::display::credit::DisplayAdmission, paced: bool) {
    use crate::display::credit::DisplayAdmission as Admission;
    let class = match admission {
        Admission::State if !paced => 0,
        Admission::Free => 1,
        Admission::State => 2,
        Admission::Exempt => 3,
        Admission::Continuation { .. } => 4,
        Admission::Repair => 5,
    };
    let (header, content) = SEALED.get();
    let sealed = header + content;
    let mut bursts = BURSTS.get();
    bursts[class].0 += 1;
    bursts[class].1 += sealed - SEALED_BEFORE.replace(sealed);
    BURSTS.set(bursts);
}

/// Bytes sealing adds, and those in front of a datagram's and a reliable record's ciphertext.
const SEAL: usize = crate::e2e::FRAME_OVERHEAD;
const CHANNEL_BYTE: usize = 1;
const RECORD_LENGTH: usize = 4;
/// `[type][len:u24]` and the body of a ping, a pong.
const PING: usize = PROTO_HEADER_BYTES + 8;
/// What the browser's ping costs, and the daemon's answers to it, a datagram and a reliable
/// twin.
const fn heartbeat_bytes() -> (usize, usize) {
    use crate::network::protocol::{HEARTBEAT_TIMED_PONG_BYTES, HEARTBEAT_TOKEN_BYTES};
    let record = RECORD_LENGTH + SEAL + PROTO_HEADER_BYTES;
    let timed = CHANNEL_BYTE + SEAL + PROTO_HEADER_BYTES + HEARTBEAT_TIMED_PONG_BYTES;
    (
        record + HEARTBEAT_TOKEN_BYTES,
        timed + record + HEARTBEAT_TOKEN_BYTES,
    )
}
/// The browser's answer to a ping of the daemon's.
const PONG: usize = PROTO_HEADER_BYTES + 16;
/// The browser's reliable display ACK cadence (`RELIABLE_ACK_MIN_INTERVAL_MS`).
const RELIABLE_ACK_MS: f64 = 400.0;

pub(super) struct Session {
    pub(super) name: String,
    pub(super) cols: u16,
    pub(super) rows: u16,
    /// PTY output and typed keys, in milliseconds.
    pub(super) output: Vec<(f64, Vec<u8>)>,
    pub(super) keys: Vec<(f64, Vec<u8>)>,
    /// Another device types the keys, and this one watches.
    pub(super) watched: bool,
}

fn records(path: &std::path::Path, magic: &[u8]) -> (u16, u16, Vec<(f64, Vec<u8>)>) {
    let data = std::fs::read(path).unwrap_or_else(|error| panic!("{path:?}: {error}"));
    assert_eq!(&data[..6], magic, "{path:?}");
    let mut out = Vec::new();
    let mut at = 10;
    while at < data.len() {
        let t_us = u64::from_le_bytes(data[at..at + 8].try_into().unwrap());
        let n = u32::from_le_bytes(data[at + 8..at + 12].try_into().unwrap()) as usize;
        out.push((t_us as f64 / 1000.0, data[at + 12..at + 12 + n].to_vec()));
        at += 12 + n;
    }
    (
        u16::from_le_bytes([data[6], data[7]]),
        u16::from_le_bytes([data[8], data[9]]),
        out,
    )
}

/// The recordings in `SMALL_DIR` whose names hold one of `SMALL_ONLY`'s comma-separated parts.
pub(super) fn sessions() -> Vec<Session> {
    let dir = std::env::var("SMALL_DIR").expect("SMALL_DIR names the recordings");
    let only = std::env::var("SMALL_ONLY").unwrap_or_default();
    let mut paths: Vec<_> = std::fs::read_dir(dir)
        .expect("recordings directory")
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "mzpty"))
        .filter(|path| {
            only.split(',')
                .any(|part| path.to_string_lossy().contains(part))
        })
        .collect();
    paths.sort();
    paths
        .into_iter()
        .map(|path| {
            let (cols, rows, output) = records(&path, b"MZPTY1");
            let (_, _, keys) = records(&path.with_extension("keys"), b"MZKEY1");
            let output = batched(output);
            let name = path.file_stem().unwrap().to_string_lossy().into_owned();
            Session {
                name,
                cols,
                rows,
                output,
                keys,
                watched: false,
            }
        })
        .collect()
}

/// `output` as an owner loop reads it whose turns take `SMALL_TURN_MS`: what was written during a
/// turn arrives with the next.
fn batched(output: Vec<(f64, Vec<u8>)>) -> Vec<(f64, Vec<u8>)> {
    let Ok(turn_ms) = std::env::var("SMALL_TURN_MS").map(|turn| turn.parse::<f64>().unwrap())
    else {
        return output;
    };
    let mut reads: Vec<(f64, Vec<u8>)> = Vec::new();
    let mut free_ms = f64::NEG_INFINITY;
    for (at_ms, bytes) in output {
        match reads.last_mut() {
            Some((read_ms, read)) if at_ms <= *read_ms => read.extend(bytes),
            _ => {
                let read_ms = at_ms.max(free_ms);
                free_ms = read_ms + turn_ms;
                reads.push((read_ms, bytes));
            }
        }
    }
    reads
}

/// Which PTY writes the viewer shows, judged by content: a write is shown once every row, and
/// the cursor, holds what the daemon held at that write or any later one.
struct Shown {
    /// Per row (the cursor is the last), every content it has had: `(since write, hash)`.
    history: Vec<Vec<(usize, u64)>>,
    /// The newest write whose content of that row the viewer shows.
    covered: Vec<usize>,
    seen: Vec<u64>,
    written_at: Vec<f64>,
    next: usize,
    latencies: Vec<f64>,
}

impl Shown {
    fn new(initial: &[u64]) -> Self {
        Self {
            history: initial.iter().map(|&hash| vec![(0, hash)]).collect(),
            covered: vec![0; initial.len()],
            seen: initial.to_vec(),
            written_at: vec![0.0],
            next: 1,
            latencies: Vec::new(),
        }
    }

    fn wrote(&mut self, now_ms: f64, state: &[u64]) {
        let write = self.written_at.len();
        self.written_at.push(now_ms);
        for ((history, seen), (covered, &hash)) in self
            .history
            .iter_mut()
            .zip(&self.seen)
            .zip(self.covered.iter_mut().zip(state))
        {
            if history.last().expect("a row has content").1 != hash {
                history.push((write, hash));
                if *seen == hash {
                    *covered = history.len() - 1;
                }
            }
        }
    }

    fn viewed(&mut self, now_ms: f64, state: &[u64]) {
        for ((history, seen), (covered, &hash)) in self
            .history
            .iter()
            .zip(&mut self.seen)
            .zip(self.covered.iter_mut().zip(state))
        {
            if *seen != hash {
                *seen = hash;
                // Content the daemon never had between two writes keeps the older credit.
                if let Some(at) = history.iter().rposition(|&(_, had)| had == hash) {
                    *covered = at;
                }
            }
        }
        while self.next < self.written_at.len() {
            let write = self.next;
            let shown = self
                .history
                .iter()
                .zip(&self.covered)
                .all(|(history, &covered)| {
                    history
                        .get(covered + 1)
                        .is_none_or(|&(since, _)| since > write)
                });
            if !shown {
                break;
            }
            self.latencies.push(now_ms - self.written_at[write]);
            self.next += 1;
        }
    }
}

/// What one session cost, in bytes unless named otherwise.
#[derive(Default, Debug, Clone)]
pub(super) struct Cost {
    pub(super) display_datagrams: usize,
    pub(super) counter: usize,
    pub(super) tag: usize,
    pub(super) header: f64,
    pub(super) content: f64,
    /// Repairs, replicas and probes, whole.
    pub(super) fec: usize,
    pub(super) fec_datagrams: usize,
    /// Snapshots and other display records on the reliable lane.
    pub(super) reliable_display: usize,
    pub(super) check: usize,
    pub(super) checks: usize,
    pub(super) input_ack: usize,
    pub(super) input_ack_messages: usize,
    /// Inputs the browser sent again because no answer had come.
    pub(super) input_resends: usize,
    pub(super) heartbeat: usize,
    pub(super) heartbeat_messages: usize,
    /// Pongs to the pings the browser sends when the answer to a key is overdue.
    pub(super) key_pong: usize,
    pub(super) key_pongs: usize,
    pub(super) up_display_ack: usize,
    pub(super) up_resync: usize,
    pub(super) up_input: usize,
    pub(super) up_heartbeat: usize,
    pub(super) up_messages: usize,
}

impl Cost {
    pub(super) fn down(&self) -> usize {
        self.counter
            + self.tag
            + (self.header + self.content).round() as usize
            + self.fec
            + self.reliable_display
            + self.check
            + self.input_ack
            + self.heartbeat
            + self.key_pong
    }

    /// Everything downstream that could be a packet of its own.
    pub(super) fn messages(&self) -> usize {
        self.display_datagrams
            + self.fec_datagrams
            + self.checks
            + self.input_ack_messages
            + self.heartbeat_messages
            + 2 * self.key_pongs
    }
}

/// The input the browser is waiting to have confirmed, and what the daemon owes for it.
#[derive(Default)]
struct InputAcks {
    /// The ack the daemon queued, and when.
    owed: Option<(f64, crate::connection::PendingInputAck)>,
    /// Acks on their way: `(arrives at, sequence)`.
    travelling: Vec<(f64, u32)>,
    /// The browser's newest sequence, when it last sent it and how often in a row unanswered.
    sent: (u32, f64, i32),
    confirmed: u32,
}

impl InputAcks {
    /// The daemon answers with a datagram and its reliable twin.
    fn pair(&mut self, arrives_ms: f64, seq: u32, cost: &mut Cost) {
        cost.input_ack += CHANNEL_BYTE + SEAL + INPUT_ACK_FRAME_BYTES;
        cost.input_ack += RECORD_LENGTH + SEAL + INPUT_ACK_FRAME_BYTES;
        cost.input_ack_messages += 2;
        self.travelling.push((arrives_ms, seq));
    }

    /// The wait for the echo that queued an ack is over: send it unless a display frame stated it.
    fn turn_over(&mut self, now_ms: f64, advertised: u32, one_way_ms: f64, cost: &mut Cost) {
        let Some((at_ms, owed)) = self.owed else {
            return;
        };
        let due_ms = at_ms + crate::display::policy::DisplayPolicy::OWNER_TIMER_RESOLUTION_MS;
        // The owner's timer keeps whole milliseconds, so its turn may come up to one late.
        if now_ms > due_ms.ceil() + 1.0 || now_ms > due_ms && owed.stated_by_display(advertised) {
            self.owed = None;
            if !owed.stated_by_display(advertised) {
                self.pair(due_ms + one_way_ms, owed.ack_seq, cost);
            }
        }
    }

    /// What the browser knew before this instant, and the resend an unanswered input gets
    /// (`input_retry.rs`), which the daemon answers with a pair. The first goes with a ping
    /// (`Heartbeat::answer_overdue`).
    fn retry(
        &mut self,
        now_ms: f64,
        stated: u32,
        one_way_ms: f64,
        unacked: &[(f64, Vec<u8>)],
        viewer: &mut crate::display::viewer::SimViewer,
        cost: &mut Cost,
    ) {
        let arrived = self
            .travelling
            .iter()
            .filter(|ack| ack.0 < now_ms)
            .map(|ack| ack.1)
            .max();
        self.travelling.retain(|ack| ack.0 >= now_ms);
        self.confirmed = self.confirmed.max(stated).max(arrived.unwrap_or(0));
        let (seq, at_ms, attempt) = self.sent;
        let wait_ms = ((3.0 * one_way_ms).max(40.0) * 1.5f64.powi(attempt)).min(1000.0);
        if self.confirmed < seq && at_ms + wait_ms < now_ms {
            let again_ms = at_ms + wait_ms;
            self.sent = (seq, again_ms, attempt + 1);
            cost.input_resends += 1;
            let newest = &unacked[unacked.len().saturating_sub(1)..];
            cost.up_input += viewer.seal_run(&input_run(seq, true, newest)).len();
            cost.up_messages += 1;
            if attempt == 0 {
                cost.key_pong += heartbeat_bytes().1;
                cost.key_pongs += 1;
                cost.up_heartbeat += heartbeat_bytes().0;
                cost.up_messages += 1;
            }
            self.pair(again_ms + 2.0 * one_way_ms, seq, cost);
        }
    }
}

/// The run message for `keys`, the newest of them `top_seq`.
fn input_run(top_seq: u32, retransmit: bool, keys: &[(f64, Vec<u8>)]) -> Vec<u8> {
    let entries: Vec<_> = keys
        .iter()
        .map(|(_, key)| (key.as_slice(), false))
        .collect();
    encode_input_run(top_seq + 1 - keys.len() as u32, retransmit, &entries)
}

/// The record the client sends for what a recording typed: a key press, or text.
fn input_record(typed: &[u8]) -> Vec<u8> {
    use merkur_wire::input_record::build;
    let text = String::from_utf8_lossy(typed);
    let mut chars = text.chars();
    match (chars.next(), chars.next()) {
        (Some(key), None) => build::press(key),
        _ => build::text(&text),
    }
}

pub(super) struct Outcome {
    /// Every header symbol sent, for `small_updates_train_link`.
    pub(super) seen: Vec<(u16, u8)>,
    pub(super) cost: Cost,
    pub(super) latencies: Vec<f64>,
    damages: Vec<Damage>,
    pub(super) frames_applied: usize,
    pub(super) dropped: usize,
    pub(super) refused: usize,
    pub(super) diverged_rows: usize,
    pub(super) resyncs: usize,
    pub(super) writes: usize,
    pub(super) unshown: usize,
    /// The frames the viewer applied, whole, when `CAPTURE_FRAMES` is set.
    captured: Vec<Vec<u8>>,
    /// Bursts and plaintext bytes by what let them leave ([`note_admitted`]).
    bursts: [(usize, f64); ADMITTED],
    /// When each display datagram left, lost ones too, and how long it was.
    sent: Vec<(f64, usize)>,
}

/// The daemon's visible state: a hash per row, then the cursor.
fn daemon_state(sim: &mut DisplaySim, out: &mut Vec<u64>) {
    sim.terminal.current_row_hashes_into(out);
    let signal = sim.terminal.current_display_header_signal();
    out.push(cursor_word(
        (signal >> 48) as u16,
        (signal >> 32) as u16,
        (signal >> 16) as u8,
    ));
}

/// Everything the daemon admitted since the last call: the exact bytes each datagram and
/// record took, whether or not the network then lost it.
#[derive(Default)]
struct Meter {
    delivered: usize,
    dropped: usize,
    reliable: usize,
}

impl Meter {
    fn read(&mut self, sim: &DisplaySim, cost: &mut Cost) {
        let delivered = sim.wire[self.delivered..]
            .iter()
            .map(|f| (&f.bytes, f.metadata.role));
        let dropped = sim.dropped_wire[self.dropped..]
            .iter()
            .map(|f| (&f.bytes, f.metadata.role));
        for (bytes, role) in delivered.chain(dropped) {
            if role != SimDatagramRole::Data {
                cost.fec += bytes.len();
                cost.fec_datagrams += 1;
                continue;
            }
            cost.display_datagrams += 1;
            cost.counter += if bytes[0] & crate::e2e::SHORT_DATAGRAM != 0 {
                1
            } else {
                CHANNEL_BYTE + crate::e2e::COUNTER_BYTES
            };
            cost.tag += 16;
        }
        self.delivered = sim.wire.len();
        self.dropped = sim.dropped_wire.len();
        for record in &sim.reliable[self.reliable..] {
            if record.channel_id == CHANNEL_CTRL {
                cost.check += record.len + RECORD_LENGTH;
                cost.checks += 1;
            } else {
                cost.reliable_display += record.len + RECORD_LENGTH;
                cost.display_datagrams += 1;
            }
        }
        self.reliable = sim.reliable.len();
    }
}

/// One damaged viewer row: when, until the viewer said so, until it was right again.
#[derive(Clone, Copy, Debug)]
struct Damage {
    at_ms: f64,
    row: u16,
    found_ms: Option<f64>,
    right_ms: Option<f64>,
}

pub(super) struct Link {
    /// Damage a row of the viewer this often.
    pub(super) damage_every_ms: Option<f64>,
    pub(super) one_way_ms: f64,
    /// The browser's refresh rate; without one it takes every state the daemon can make.
    pub(super) refresh_hz: Option<f64>,
    pub(super) loss_pct: u32,
    pub(super) seed: u64,
}

pub(super) async fn replay(session: &Session, link: &Link) -> Outcome {
    let mut sim = crate::display::send::with_pinned_sender_service(20.0, || {
        DisplaySim::new(session.cols, session.rows)
    });
    let mut viewers = SimViewers::attach(&mut sim, session.cols, session.rows);
    let peer = sim_peer_id(0);
    sim.set_downlink_delay_ms(link.one_way_ms);
    viewers.viewer(&peer).set_ack_delay_ms(link.one_way_ms);
    sim.set_loss(link.loss_pct, link.seed);
    SEALED.set((0.0, 0.0));
    SEALED_BEFORE.set(0.0);
    BURSTS.set([(0, 0.0); ADMITTED]);

    const TICK_MS: f64 = crate::session::policy::SessionPolicy::HEARTBEAT_TICK_MS as f64;
    // The daemon looks at its own ping's interval on its tick, so it pings on the first tick
    // past it. The browser's is `merkur_client::session::HEARTBEAT_INTERVAL_MS`.
    const DAEMON_PING_MS: f64 = 3.0 * TICK_MS;
    const {
        assert!(
            crate::session::policy::SessionPolicy::PATH_HEARTBEAT_INTERVAL_MS == 5_000.0
                && TICK_MS == 2_000.0
        )
    };
    const BROWSER_PING_MS: f64 = 2_000.0;
    let last_ms = session
        .output
        .last()
        .map_or(0.0, |write| write.0)
        .max(session.keys.last().map_or(0.0, |key| key.0));
    for (at_ms, bytes) in &session.output {
        sim.schedule_pty_write(*at_ms, bytes.clone());
    }
    // An empty write wakes the loop: the heartbeat tick, and each key's own instant.
    let mut wakes = Vec::new();
    let mut beat_ms = TICK_MS;
    while beat_ms <= last_ms + 2.0 * TICK_MS {
        wakes.push(beat_ms);
        beat_ms += TICK_MS;
    }
    for (index, (at_ms, bytes)) in session.keys.iter().enumerate() {
        let typist = if session.watched { "" } else { &peer };
        sim.schedule_daemon_input(*at_ms, typist, index as u32 + 1, bytes.clone());
    }
    let period_ms = link.refresh_hz.map(|hz| 1_000.0 / hz);
    let mut browser = period_ms.map(|period_ms| {
        sim.use_explicit_demand();
        if std::env::var_os("SMALL_MEASURED").is_some() {
            sim.set_measured_path(period_ms, 2.0 * link.one_way_ms);
        }
        LoopBrowser::new(&peer, period_ms, link.one_way_ms, true)
    });
    let mut next_frame_ms = period_ms.unwrap_or(f64::INFINITY);
    if let Some(period_ms) = period_ms {
        // Time has to stop at every frame the browser shows.
        let frames = ((last_ms + 2.0 * TICK_MS) / period_ms) as usize;
        wakes.extend((1..=frames).map(|frame| frame as f64 * period_ms));
        wakes.sort_by(f64::total_cmp);
    }
    let mut damages: Vec<Damage> = Vec::new();
    let mut next_damage_ms = f64::INFINITY;
    // Until its ping is answered the browser sends no other, by the daemon's clock.
    let mut pinged_until_ms = 0.0;
    let mut damage_rng = link.seed | 1;
    if let Some(every_ms) = link.damage_every_ms {
        next_damage_ms = every_ms;
        // Time has to pass for the viewer's own timer while nothing else happens.
        wakes.extend((0..((last_ms + 5000.0) / 50.0) as usize).map(|n| n as f64 * 50.0));
        wakes.sort_by(f64::total_cmp);
    }
    for at_ms in wakes {
        sim.schedule_pty_write(at_ms, Vec::new());
    }

    if std::env::var_os("SMALL_TRAIN").is_some() {
        sim.peers
            .get_mut(peer.as_str())
            .expect("the replay's peer")
            .compact
            .display
            .seen = Some(Vec::new());
        viewers.viewer(&peer).uplink.seen = Some(Vec::new());
    }
    let mut cost = Cost::default();
    let mut meter = Meter::default();
    let mut state = Vec::new();
    daemon_state(&mut sim, &mut state);
    let mut shown = Shown::new(&state);
    let (mut next_beat_ms, mut next_ping_ms, mut next_browser_ping_ms) =
        (TICK_MS, DAEMON_PING_MS, BROWSER_PING_MS);
    let (mut last_reliable_ack_ms, mut acks_seen, mut ack_bytes_seen) = (f64::NEG_INFINITY, 0, 0);
    let mut unacked: Vec<(f64, Vec<u8>)> = Vec::new();
    let mut input_acks = InputAcks::default();
    let mut resyncs = 0;
    let (mut next_recheck_ms, mut rechecked_frames) = (0.0, 0);
    let mut answers: Vec<(f64, String, u32, Vec<merkur_codec::check::RowHash>)> = Vec::new();
    let mut steps = 0usize;
    loop {
        let writes_before = sim.pending_pty_writes.len();
        let empty = sim
            .pending_pty_writes
            .first()
            .is_none_or(|write| write.bytes.is_empty());
        let woke = sim.step().await;
        let now_ms = sim.now_ms();
        input_acks.turn_over(
            now_ms,
            sim.peers[peer.as_str()].last_advertised_input_seq,
            link.one_way_ms,
            &mut cost,
        );
        let stated = viewers.viewer(&peer).authoritative_input_seq;
        input_acks.retry(
            now_ms,
            stated,
            link.one_way_ms,
            &unacked,
            viewers.viewer(&peer),
            &mut cost,
        );
        match woke {
            Some(SimWake::Pty) if !empty && sim.pending_pty_writes.len() < writes_before => {
                state.clear();
                daemon_state(&mut sim, &mut state);
                shown.wrote(now_ms, &state);
            }
            Some(SimWake::Input) => {
                let state = sim.peers.get_mut(peer.as_str()).expect("the replay's peer");
                state.queue_input_ack(
                    state.latest_input_seq,
                    crate::connection::PeerTransport::WebTransport,
                );
                input_acks.owed = state.pending_input_ack.take().map(|owed| (now_ms, owed));
                input_acks.sent = (state.latest_input_seq, now_ms - link.one_way_ms, 0);
                // The browser sent every record it held unacknowledged by datagram, and this
                // one by the reliable lane.
                let sent_ms = now_ms - link.one_way_ms;
                unacked.retain(|(at_ms, _)| at_ms + 2.0 * link.one_way_ms > sent_ms);
                let seq = sim.peers[peer.as_str()].latest_input_seq;
                unacked.push((sent_ms, input_record(&session.keys[seq as usize - 1].1)));
                let run = input_run(seq, false, &unacked);
                let wire = viewers.viewer(&peer).seal_run(&run);
                cost.up_input += wire.len();
                assert_eq!(
                    sim.open_upstream(&peer, &wire),
                    (crate::network::protocol::CHANNEL_PTY, run)
                );
                cost.up_input += RECORD_LENGTH
                    + SEAL
                    + input_run(seq, false, &unacked[unacked.len() - 1..]).len();
                cost.up_messages += 2;
            }
            _ => {}
        }
        if now_ms >= next_beat_ms {
            next_beat_ms += TICK_MS;
            let state = sim.peers.get_mut(peer.as_str()).expect("the replay's peer");
            state
                .paths
                .webtransport
                .record_authenticated_activity(now_ms);
            sim.tick_screen_check();
        }
        // The session is over with the last wake; a repair still under way after it owes none.
        let open = now_ms <= last_ms + 2.0 * TICK_MS;
        if open && now_ms >= next_ping_ms {
            next_ping_ms += DAEMON_PING_MS;
            // The daemon's ping datagram gets a reliable pong.
            cost.heartbeat += CHANNEL_BYTE + SEAL + PING;
            cost.heartbeat_messages += 1;
            cost.up_heartbeat += RECORD_LENGTH + SEAL + PONG;
            cost.up_messages += 1;
        }
        if open && now_ms >= next_browser_ping_ms {
            next_browser_ping_ms += BROWSER_PING_MS;
            // The browser's reliable ping gets a pong datagram and its reliable twin.
            if now_ms >= pinged_until_ms {
                pinged_until_ms = now_ms + 2.0 * link.one_way_ms;
                cost.heartbeat += heartbeat_bytes().1;
                cost.heartbeat_messages += 2;
                cost.up_heartbeat += heartbeat_bytes().0;
                cost.up_messages += 1;
            }
        }
        meter.read(&sim, &mut cost);
        viewers.pump(&sim);
        let answer_at_ms = now_ms + link.one_way_ms;
        let before = answers.len();
        {
            use merkur_codec::check::{RECHECK_FRAMES, RECHECK_MS};
            let applied = viewers.viewer(&peer).applied_frames;
            let recheck = now_ms >= next_recheck_ms || applied >= rechecked_frames + RECHECK_FRAMES;
            if recheck {
                (next_recheck_ms, rechecked_frames) = (now_ms + RECHECK_MS as f64, applied);
            }
            for (peer_id, generation, rows) in viewers.judge_checks(recheck) {
                cost.up_resync += RECORD_LENGTH + SEAL + PROTO_HEADER_BYTES + 4 + 10 * rows.len();
                answers.push((answer_at_ms, peer_id, generation, rows));
            }
        }
        cost.up_messages += answers.len() - before;
        for (_, _, _, answer) in &answers[before..] {
            let named = |row: u16| answer.iter().any(|&(named, _)| named == row);
            for damage in damages
                .iter_mut()
                .filter(|damage| damage.right_ms.is_none() && named(damage.row))
            {
                damage.found_ms.get_or_insert(now_ms);
            }
        }
        if answers.len() > before {
            sim.schedule_pty_write(link.one_way_ms, Vec::new());
        }
        while answers.first().is_some_and(|answer| answer.0 <= now_ms) {
            let (_, peer_id, generation, rows) = answers.remove(0);
            let asked = |sim: &DisplaySim| {
                sim.peers[peer_id.as_str()]
                    .display_cache
                    .waste
                    .resync_rows_requested
            };
            let had = asked(&sim);
            sim.deliver_row_hashes(&peer_id, generation, &rows);
            resyncs += (asked(&sim) - had) as usize;
        }
        if let Some(every_ms) = link.damage_every_ms {
            let mut daemon = Vec::new();
            sim.terminal_row_hashes(&mut daemon);
            let wrong = viewers.diverged_rows(&peer, &daemon);
            for damage in damages
                .iter_mut()
                .filter(|damage| damage.right_ms.is_none())
            {
                if !wrong.contains(&damage.row) {
                    damage.right_ms = Some(now_ms);
                }
            }
            if now_ms >= next_damage_ms && now_ms < last_ms {
                next_damage_ms = now_ms + every_ms;
                damage_rng = damage_rng
                    .wrapping_mul(0x5851_f42d_4c95_7f2d)
                    .wrapping_add(0x1405_7b7e_f767_814f);
                let row = (damage_rng >> 33) as u16 % session.rows;
                if !wrong.contains(&row) {
                    viewers.viewer(&peer).damage_row(row);
                    damages.push(Damage {
                        at_ms: now_ms,
                        row,
                        found_ms: None,
                        right_ms: None,
                    });
                }
            }
        }
        viewers.acknowledge(&mut sim);
        if let (Some(browser), Some(period_ms)) = (&mut browser, period_ms)
            && now_ms >= next_frame_ms
        {
            browser.frame(&mut sim, &mut viewers, now_ms);
            next_frame_ms += period_ms;
        }
        let acks = sim.acks_enqueued;
        if acks != acks_seen {
            cost.up_display_ack += sim.ack_wire_bytes - ack_bytes_seen;
            cost.up_messages += acks - acks_seen;
            (acks_seen, ack_bytes_seen) = (acks, sim.ack_wire_bytes);
            if now_ms - last_reliable_ack_ms >= RELIABLE_ACK_MS {
                last_reliable_ack_ms = now_ms;
                cost.up_display_ack +=
                    RECORD_LENGTH + SEAL + PROTO_HEADER_BYTES + DISPLAY_ACK_PAYLOAD_BYTES;
                cost.up_messages += 1;
            }
        }
        if matches!(woke, Some(SimWake::Delivery | SimWake::Pty)) {
            viewers
                .viewer(&peer)
                .visible_state(session.rows, &mut state);
            shown.viewed(now_ms, &state);
        }
        if woke.is_none() {
            input_acks.turn_over(
                f64::INFINITY,
                sim.peers[peer.as_str()].last_advertised_input_seq,
                link.one_way_ms,
                &mut cost,
            );
            if sim.has_pending_acks() || sim.has_pending_deliveries() {
                continue;
            }
            break;
        }
        steps += 1;
        assert!(steps < 20_000_000, "{} did not park", session.name);
    }
    let mut daemon = Vec::new();
    sim.terminal_row_hashes(&mut daemon);
    let diverged_rows = viewers.diverged_rows(&peer, &daemon).len();
    let viewer = viewers.viewer(&peer);
    (cost.header, cost.content) = SEALED.take();
    let mut seen = sim
        .peers
        .get_mut(peer.as_str())
        .and_then(|peer| peer.compact.display.seen.take())
        .unwrap_or_default();
    seen.extend(viewer.uplink.seen.take().unwrap_or_default());
    let mut sent: Vec<_> = sim
        .wire
        .iter()
        .map(|frame| (frame.index, frame.at_ms, frame.len))
        .chain(
            sim.dropped_wire
                .iter()
                .map(|frame| (frame.index, frame.at_ms, frame.bytes.len())),
        )
        .collect();
    sent.sort_by_key(|&(index, ..)| index);
    let outcome = Outcome {
        seen,
        sent: sent
            .into_iter()
            .map(|(_, at_ms, len)| (at_ms, len))
            .collect(),
        cost,
        bursts: BURSTS.get(),
        frames_applied: viewer.applied_frames,
        dropped: sim.dropped_count(),
        refused: viewer.references_unresolved + viewer.rejected,
        diverged_rows,
        resyncs,
        writes: shown.written_at.len() - 1,
        unshown: shown.written_at.len() - shown.next,
        latencies: shown.latencies,
        damages,
        captured: std::mem::take(&mut viewer.captured),
    };
    sim.terminal.shutdown_graphics().await;
    outcome
}

pub(super) fn percentile(sorted: &[f64], q: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    sorted[((sorted.len() as f64 * q).ceil() as usize).clamp(1, sorted.len()) - 1]
}

fn numbers(name: &str, default: &str) -> Vec<u64> {
    std::env::var(name)
        .unwrap_or_else(|_| default.into())
        .split(',')
        .map(|value| value.trim().parse().unwrap())
        .collect()
}

/// Fit the header's tables to the training recordings and write `link_model.rs` to
/// `SMALL_OUT`, or with `SMALL_FLOOR` price the recordings' header symbols under the tables
/// compiled in and under the best tables those same symbols could have had.
#[tokio::test(flavor = "current_thread")]
#[ignore = "replays the recordings SMALL_DIR names"]
async fn small_updates_train_link() {
    use merkur_codec::link;
    // The replay above keeps the symbols only when asked.
    assert!(std::env::var_os("SMALL_TRAIN").is_some(), "set SMALL_TRAIN");
    let mut counts = vec![[0u32; 16]; link::TABLES];
    for session in sessions() {
        for &loss in &numbers("SMALL_LOSS", "0") {
            for &rtt in &numbers("SMALL_RTT", "74") {
                let link = Link {
                    one_way_ms: rtt as f64 / 2.0,
                    loss_pct: loss as u32,
                    seed: 7,
                    damage_every_ms: None,
                    refresh_hz: None,
                };
                let outcome = replay(&session, &link).await;
                for &(table, symbol) in &outcome.seen {
                    counts[usize::from(table)][usize::from(symbol)] += 1;
                }
                if std::env::var_os("SMALL_FLOOR").is_some() {
                    print!("{}", link::price(&session.name, &outcome.seen));
                }
            }
        }
    }
    if let Ok(path) = std::env::var("SMALL_OUT") {
        std::fs::write(path, link::model_source(&counts)).expect("write the model");
    }
}

/// Train the MZ model: rewrite `packages/merkur-codec/src/mz/model_data.rs` from every frame
/// the daemon sends while replaying the recordings to a 60 Hz browser at 74 ms.
#[tokio::test(flavor = "current_thread")]
#[ignore = "writes the MZ model from the recordings SMALL_DIR names"]
async fn mz_train_model() {
    use crate::display::mz_peer::MZ_TRAINER;
    *MZ_TRAINER.lock().expect("trainer") = Some(Vec::new());
    let link = Link {
        one_way_ms: 37.0,
        loss_pct: 0,
        seed: 1,
        damage_every_ms: None,
        refresh_hz: Some(60.0),
    };
    for session in sessions() {
        if let Some(trainer) = MZ_TRAINER.lock().expect("trainer").as_mut() {
            trainer.push(Vec::new());
        }
        replay(&session, &link).await;
    }
    let recordings = MZ_TRAINER.lock().expect("trainer").take().expect("trainer");
    let trained = merkur_codec::mz::train::train(&recordings, 3, 2, 8192, 32_768);
    let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../packages/merkur-codec/src/mz/model_data.rs");
    std::fs::write(&path, merkur_codec::mz::train::model_source(&trained))
        .expect("write the model");
    println!("wrote the model to {path:?}");
}

/// Damage a row of the viewer every 1.7 s and report how long each took to be named and to be
/// right again: a line of JSON per recording and loss rate.
#[tokio::test(flavor = "current_thread")]
#[ignore = "replays the recordings SMALL_DIR names"]
async fn small_updates_damage() {
    let arm = std::env::var("SMALL_LABEL").unwrap_or_else(|_| "final".into());
    for session in sessions() {
        for loss in numbers("SMALL_LOSS", "0,3,10") {
            let (mut found, mut right) = (Vec::new(), Vec::new());
            let (mut damaged, mut never, mut left) = (0, 0, 0);
            for seed in numbers("SMALL_SEEDS", "1,2,3") {
                let link = Link {
                    one_way_ms: 37.0,
                    loss_pct: loss as u32,
                    seed: seed.wrapping_mul(0x9e37_79b9_7f4a_7c15),
                    damage_every_ms: Some(1700.0),
                    refresh_hz: None,
                };
                let outcome = replay(&session, &link).await;
                damaged += outcome.damages.len();
                left += outcome.diverged_rows;
                for damage in &outcome.damages {
                    match (damage.found_ms, damage.right_ms) {
                        (Some(at_ms), Some(right_ms)) => {
                            found.push(at_ms - damage.at_ms);
                            right.push(right_ms - damage.at_ms);
                        }
                        // The program wrote the row before a check could name it.
                        (None, Some(_)) => {}
                        (_, None) => never += 1,
                    }
                }
            }
            found.sort_by(f64::total_cmp);
            right.sort_by(f64::total_cmp);
            println!(
                r#"{{"test":"damage","arm":"{arm}","name":"{}","loss":{loss},"damaged":{damaged},"named":{},"never_right":{never},"diverged_at_end":{left},"found_p50":{:.0},"found_max":{:.0},"right_p50":{:.0},"right_max":{:.0}}}"#,
                session.name,
                found.len(),
                percentile(&found, 0.5),
                percentile(&found, 1.0),
                percentile(&right, 0.5),
                percentile(&right, 1.0),
            );
        }
    }
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "replays the recordings SMALL_DIR names"]
async fn small_updates_replay() {
    let arm = std::env::var("SMALL_LABEL").unwrap_or_else(|_| "final".into());
    let delays = numbers("SMALL_RTT", "74");
    let losses = numbers("SMALL_LOSS", "0");
    let seeds = numbers("SMALL_SEEDS", "1");
    let mut report = String::new();
    for session in sessions() {
        for &rtt in &delays {
            for &loss in &losses {
                for &seed in if loss == 0 { &seeds[..1] } else { &seeds[..] } {
                    let link = Link {
                        one_way_ms: rtt as f64 / 2.0,
                        refresh_hz: std::env::var("SMALL_HZ").ok().map(|hz| hz.parse().unwrap()),
                        loss_pct: loss as u32,
                        seed: seed.wrapping_mul(0x9e37_79b9_7f4a_7c15),
                        damage_every_ms: None,
                    };
                    let mut outcome = replay(&session, &link).await;
                    outcome.latencies.sort_by(f64::total_cmp);
                    let (cost, late) = (&outcome.cost, &outcome.latencies);
                    write!(
                        report,
                        r#"{{"arm":"{arm}","name":"{}","rtt":{rtt},"loss":{loss},"seed":{seed},"down":{},"#,
                        session.name,
                        cost.down()
                    )
                    .unwrap();
                    write!(
                        report,
                        r#""counter":{},"tag":{},"header":{:.1},"content":{:.1},"fec":{},"reliable_display":{},"digest":{},"input_ack":{},"heartbeat":{},"key_pong":{},"#,
                        cost.counter, cost.tag, cost.header, cost.content, cost.fec,
                        cost.reliable_display, cost.check, cost.input_ack, cost.heartbeat,
                        cost.key_pong
                    )
                    .unwrap();
                    write!(
                        report,
                        r#""datagrams":{},"fec_datagrams":{},"digests":{},"messages":{},"#,
                        cost.display_datagrams,
                        cost.fec_datagrams,
                        cost.checks,
                        cost.messages()
                    )
                    .unwrap();
                    write!(
                        report,
                        r#""up":{},"up_ack":{},"up_resync":{},"up_input":{},"up_messages":{},"input_resends":{},"#,
                        cost.up_display_ack + cost.up_resync + cost.up_input + cost.up_heartbeat,
                        cost.up_display_ack, cost.up_resync, cost.up_input, cost.up_messages,
                        cost.input_resends
                    )
                    .unwrap();
                    for (name, (count, bytes)) in [
                        "paid_free",
                        "free",
                        "paid_paced",
                        "exempt",
                        "rest",
                        "repair",
                    ]
                    .iter()
                    .zip(outcome.bursts)
                    {
                        write!(report, r#""{name}":{count},"{name}_bytes":{bytes:.0},"#).unwrap();
                    }
                    writeln!(
                        report,
                        r#""keys":{},"writes":{},"frames":{},"dropped":{},"refused":{},"resyncs":{},"diverged":{},"unshown":{},"p50":{:.2},"p95":{:.2},"p99":{:.2},"max":{:.2},"mean":{:.3}}}"#,
                        session.keys.len(), outcome.writes, outcome.frames_applied, outcome.dropped,
                        outcome.refused, outcome.resyncs, outcome.diverged_rows, outcome.unshown,
                        percentile(late, 0.5), percentile(late, 0.95), percentile(late, 0.99),
                        percentile(late, 1.0),
                        late.iter().sum::<f64>() / late.len().max(1) as f64,
                    )
                    .unwrap();
                }
            }
        }
    }
    match std::env::var("SMALL_OUT") {
        Ok(path) => std::fs::write(path, report).expect("write the report"),
        Err(_) => println!("{report}"),
    }
}

/// What the header coding and the short counter cost over sealing the frame whole, per small
/// frame, on the frames of a recording. Acknowledgements come four datagrams late.
#[tokio::test(flavor = "current_thread")]
#[ignore = "replays the recordings SMALL_DIR names"]
async fn small_updates_cpu() {
    use crate::e2e::{FRAME_OVERHEAD, SHORT_OVERHEAD};
    use crate::edge_tunnel::test_allocations;
    use merkur_codec::link::{LinkReceiver, LinkSender};
    use std::hint::black_box;
    use std::time::Instant;
    assert!(
        std::env::var_os("CAPTURE_FRAMES").is_some(),
        "set CAPTURE_FRAMES"
    );
    const LANE: usize = 3;
    let link = Link {
        one_way_ms: 37.0,
        loss_pct: 0,
        seed: 1,
        damage_every_ms: None,
        refresh_hz: None,
    };
    for session in sessions() {
        let mut frames = replay(&session, &link).await.captured;
        frames.retain(|frame| frame.len() < 256);
        frames.truncate(1000);
        let mut best = [f64::INFINITY; 4];
        let mut allocations = [0usize; 4];
        for round in 0..200 {
            let mut time = [0.0f64; 4];
            let warm = round == 199;
            for short in [false, true] {
                let (mut browser, mut daemon) = super::small_updates_model::session();
                let (mut sender, mut receiver) = (LinkSender::default(), LinkReceiver::default());
                let mut compact = Vec::with_capacity(4096);
                let mut out = Vec::with_capacity(4096);
                let mut plain = vec![0u8; 4096];
                let mut wires = vec![(0usize, [0u8; 512]); frames.len()];
                let at = usize::from(short) * 2;
                if warm {
                    test_allocations::begin_thread();
                }
                let began = Instant::now();
                for (index, (frame, (len, wire))) in frames.iter().zip(&mut wires).enumerate() {
                    if short {
                        let counter = daemon.next_datagram_counter(LANE).unwrap();
                        assert!(sender.compact(counter, frame, &Default::default(), &mut compact));
                        *len = compact.len() + SHORT_OVERHEAD;
                        daemon
                            .seal_short_into(
                                LANE,
                                sender.acknowledged(),
                                &compact,
                                &mut wire[..*len],
                            )
                            .unwrap();
                        if let Some(old) = index.checked_sub(4) {
                            let read = merkur_codec::wire::parse_wire_prefix(&frames[old]).unwrap();
                            sender.note_acknowledged(read.generation, read.seq);
                        }
                    } else {
                        *len = 1 + frame.len() + FRAME_OVERHEAD;
                        daemon
                            .seal_into(LANE, true, frame, &mut wire[1..*len])
                            .unwrap();
                    }
                }
                time[at] = began.elapsed().as_nanos() as f64 / frames.len() as f64;
                if warm {
                    allocations[at] = test_allocations::end_thread().allocations;
                    test_allocations::begin_thread();
                }
                let began = Instant::now();
                for (len, wire) in &wires {
                    if short {
                        let (counter, n) = browser
                            .open_short_into(LANE, wire[0], &wire[1..*len], &mut plain)
                            .unwrap();
                        receiver.expand(counter, &plain[..n], &mut out).unwrap();
                        black_box(&out);
                    } else {
                        browser
                            .open_into(LANE, true, &wire[1..*len], &mut plain)
                            .unwrap();
                        black_box(&plain);
                    }
                }
                time[at + 1] = began.elapsed().as_nanos() as f64 / frames.len() as f64;
                if warm {
                    allocations[at + 1] = test_allocations::end_thread().allocations;
                }
            }
            for (best, time) in best.iter_mut().zip(time) {
                *best = best.min(time);
            }
        }
        println!(
            "CPU {} frames={} seal={:.0}ns open={:.0}ns short_seal={:.0}ns short_open={:.0}ns allocations={allocations:?}",
            session.name,
            frames.len(),
            best[0],
            best[1],
            best[2],
            best[3]
        );
    }
}

/// Type `text` after a prompt, over a terminal line that is blank there, waiting the first and the
/// second of `gaps_ms` in turn. Each key's echo comes `echo_ms` after it, or before the daemon has
/// counted the key where that is negative.
fn typed_line(text: &[u8], cols: u16, gaps_ms: [f64; 2], echo_ms: f64) -> Session {
    let mut output = vec![(100.0, b"user@host:~$ git status and ".to_vec())];
    let mut keys = Vec::new();
    let mut at_ms = 1000.0;
    for (index, &key) in text.iter().enumerate() {
        at_ms += gaps_ms[index % 2];
        keys.push((at_ms, vec![key]));
        output.push((at_ms + echo_ms, vec![key]));
    }
    Session {
        name: String::new(),
        cols,
        rows: 40,
        keys,
        output,
        watched: false,
    }
}

/// As [`typed_line`], in an editor that writes the column on its last row after each key.
fn typed_line_under_a_ruler(text: &[u8], cols: u16, gaps_ms: [f64; 2], echo_ms: f64) -> Session {
    let mut session = typed_line(text, cols, gaps_ms, echo_ms);
    for (index, (_, echo)) in session.output.iter_mut().skip(1).enumerate() {
        echo.extend_from_slice(format!("\x1b7\x1b[40;20H1,{:<6}\x1b8", index + 1).as_bytes());
    }
    session
}

/// Updates of a program, 20 ms apart, between the prompt and the first key.
fn build_output(updates: usize) -> impl Iterator<Item = (f64, Vec<u8>)> {
    (0..updates).map(|step| {
        let row = 10 + step % 20;
        let text = format!("\x1b7\x1b[{row};1Hunit {step} built\x1b[35;1Hstep {step}\x1b8");
        (150.0 + 20.0 * step as f64, text.into_bytes())
    })
}

/// How far a whole compressed row's length may move with its text.
const ROW_SLACK: usize = 1;

/// The datagrams of a typed line leave at the same instants, and as many, whether a key was a
/// letter or a space, at any speed, on any link and at the edge of the screen. They are as long,
/// too, where a key is a span of its row. A row goes whole while the key before is unacknowledged,
/// and where the key is the first of its line. A whole row's length depends on its text, in which a
/// space can join the blanks beside it, by up to `ROW_SLACK` bytes.
#[tokio::test(flavor = "current_thread")]
async fn a_typed_space_sends_what_a_letter_sends() {
    let letters = b"thequickbrownfxjmpsvlazydg";
    let with = |places: &[usize], key: u8| {
        let mut text = letters.to_vec();
        places.iter().for_each(|&place| text[place] = key);
        text
    };
    // The prompt is 28 cells, so key 11 lands in the last of 40 columns and key 12 wraps.
    let lines: [(u16, &[usize]); 6] = [
        (120, &[4]),
        (120, &[4, 5]),
        (120, &[3, 9, 16, 17]),
        (40, &[11]),
        (40, &[12]),
        (40, &[10, 11, 12, 13]),
    ];
    let mut most = 0;
    let mut differ = Vec::new();
    for (one_way_ms, loss_pct) in [(5.0, 0), (37.0, 0), (37.0, 5), (120.0, 0)] {
        // An echo slower than the keys, and one that overtakes the count of its key.
        for (echo_ms, gaps_ms) in [
            (1.0, [35.0; 2]),
            (1.0, [90.0; 2]),
            (1.0, [160.0; 2]),
            (1.0, [400.0; 2]),
            (1.0, [400.0, 35.0]),
            (1.0, [35.0, 400.0]),
            (60.0, [35.0; 2]),
            (60.0, [400.0, 35.0]),
            (170.0, [160.0; 2]),
            (-2.0, [35.0; 2]),
            (-2.0, [400.0; 2]),
        ] {
            for (cols, places) in lines {
                let link = Link {
                    one_way_ms,
                    loss_pct,
                    seed: 11,
                    damage_every_ms: None,
                    refresh_hz: None,
                };
                let line = |key| typed_line(&with(places, key), cols, gaps_ms, echo_ms);
                let space = replay(&line(b' '), &link).await;
                assert_eq!(space.diverged_rows, 0);
                let mut letters = Vec::new();
                for key in *b"eq7" {
                    letters.push(replay(&line(key), &link).await.sent);
                }
                let line = format!(
                    "{one_way_ms} ms one way, {loss_pct}% loss, a key every {gaps_ms:?} ms, echoed after {echo_ms}, {cols} columns, spaces at {places:?}"
                );
                if letters.iter().any(|sent| sent.len() != space.sent.len()) {
                    differ.push(format!(
                        "{line}: {} datagrams, not {}",
                        space.sent.len(),
                        letters[0].len()
                    ));
                    continue;
                }
                // An echo whose first copy was lost is acknowledged a period later.
                let acked_ms = 2.0 * one_way_ms + if loss_pct > 0 { 1000.0 / 60.0 } else { 0.0 };
                let spans = gaps_ms.iter().all(|&gap| gap > acked_ms) && !places.contains(&12);
                for (index, &(at_ms, len)) in space.sent.iter().enumerate() {
                    let slack = if spans { 0 } else { ROW_SLACK };
                    let near = letters
                        .iter()
                        .all(|sent| sent[index].1.abs_diff(len) <= slack);
                    most = most.max(
                        letters
                            .iter()
                            .map(|sent| sent[index].1.abs_diff(len))
                            .max()
                            .unwrap(),
                    );
                    if !near || letters.iter().any(|sent| sent[index].0 != at_ms) {
                        differ.push(format!(
                            "{line}: datagram {index} at {at_ms} is {len} bytes, not {:?}",
                            letters[0][index]
                        ));
                        break;
                    }
                }
            }
        }
    }
    println!("most {most}");
    assert!(
        differ.is_empty(),
        "{} lines differ\n{}",
        differ.len(),
        differ.join("\n")
    );
}

/// A key that only moves the cursor leaves the datagrams a letter leaves: as many, at the same
/// instants and as long, the spare too.
#[tokio::test(flavor = "current_thread")]
async fn a_cursor_key_sends_what_a_letter_sends() {
    for one_way_ms in [5.0, 37.0, 120.0] {
        let link = Link {
            one_way_ms,
            loss_pct: 0,
            seed: 11,
            damage_every_ms: None,
            refresh_hz: None,
        };
        let line = |echo: &[u8]| {
            let mut line = typed_line(b"thequick", 120, [400.0; 2], 1.0);
            // The last key, so that nothing later is told against another row.
            line.output.last_mut().expect("an echo").1 = echo.to_vec();
            line
        };
        let letter = replay(&line(b"k"), &link).await;
        let cursor = replay(&line(b"\x1b[C"), &link).await;
        assert_eq!(cursor.diverged_rows, 0);
        assert_eq!(cursor.sent, letter.sent, "{one_way_ms} ms one way");
    }
}

/// The same holds on long lines whose keys outrun their acknowledgements, also where a program's
/// output has just made a declaration due: when it starts, what carries it and when it ends do not
/// follow the text. Nor on a device that watches another one type, nor in an editor.
#[tokio::test(flavor = "current_thread")]
async fn a_long_typed_line_sends_what_letters_send() {
    let mut state = 0x9e37_79b9_7f4a_7c15u64;
    let mut below = |bound: usize| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state >> 20) as usize % bound
    };
    let mut most = 0;
    let mut differ = Vec::new();
    for keys in [60, 100] {
        for index in 0..30 {
            let mut text: Vec<u8> = (0..keys).map(|_| b'a' + below(26) as u8).collect();
            let place = below(keys);
            let typed = [
                b' ',
                b"etaoins"[below(7)],
                b"rhldcum"[below(7)],
                b"qxz7jkv"[below(7)],
            ];
            let rhythms = [(37.0, 35.0), (120.0, 160.0)];
            let arms = [(false, false), (true, false), (false, true), (true, true)];
            for ((one_way_ms, gap_ms), (watched, ruler)) in rhythms
                .into_iter()
                .flat_map(|rhythm| arms.map(|arm| (rhythm, arm)))
            {
                let link = Link {
                    one_way_ms,
                    loss_pct: 0,
                    seed: 11,
                    damage_every_ms: None,
                    refresh_hz: None,
                };
                let mut lines = Vec::new();
                for key in typed {
                    text[place] = key;
                    let type_line = if ruler {
                        typed_line_under_a_ruler
                    } else {
                        typed_line
                    };
                    let mut session = type_line(&text, 40, [gap_ms; 2], 1.0);
                    session.watched = watched;
                    if index % 2 == 1 {
                        session.output.splice(1..1, build_output(40));
                    }
                    let line = replay(&session, &link).await;
                    assert_eq!(line.diverged_rows, 0);
                    lines.push(line.sent);
                }
                let space = &lines[0];
                let same_instants = lines.iter().all(|line| {
                    line.len() == space.len() && line.iter().zip(space).all(|(a, b)| a.0 == b.0)
                });
                let apart = lines
                    .iter()
                    .flat_map(|line| line.iter().zip(space).map(|(a, b)| a.1.abs_diff(b.1)))
                    .max()
                    .unwrap();
                most = most.max(apart);
                if !same_instants || apart > ROW_SLACK {
                    differ.push(format!(
                        "{keys} keys, {one_way_ms} ms one way, a key every {gap_ms} ms, a space at {place}, watched {watched}, ruler {ruler}: same instants {same_instants}, {apart} bytes apart"
                    ));
                }
            }
        }
    }
    println!("most {most}");
    assert!(
        differ.is_empty(),
        "most {most}, {} lines differ\n{}",
        differ.len(),
        differ.join("\n")
    );
}

/// A key is as long whether or not it is the character it replaces, or the one it is put before:
/// typed again after an erasure, acknowledged or not, or typed where the cursor was moved back to.
#[tokio::test(flavor = "current_thread")]
async fn a_key_does_not_tell_whether_it_is_the_one_that_was_there() {
    // What was typed before the correction, one key at a time; its last character is `t`.
    const TYPED: &[u8] = b"commit the lot";
    let wrapping = "and more of it to reach the edge ";
    // How the shell shows the way back, and then a key: over what was erased, or before what is
    // there, whose characters it writes again.
    let erase = |times: usize| b"\x08 \x08".repeat(times);
    let mut differ = Vec::new();
    for (cols, before) in [(120, "$ git "), (48, wrapping)] {
        for one_way_ms in [5.0, 37.0, 120.0] {
            for gap_ms in [35.0, 90.0, 400.0] {
                for (way, moves, insert, expected) in [
                    ("erased 1", vec![erase(1)], false, b't'),
                    ("erased 3 at once", vec![erase(3)], false, b'l'),
                    ("erased 3", vec![erase(1); 3], false, b'l'),
                    ("moved 1", vec![b"\x08".to_vec()], true, b't'),
                    ("moved 3", vec![b"\x08".to_vec(); 3], true, b'l'),
                    (
                        "moved 3 at once",
                        vec![b"\x08\x08\x08".to_vec()],
                        true,
                        b'l',
                    ),
                ] {
                    let mut arms = Vec::new();
                    for key in [expected, b'x', b'e', b'7'] {
                        let mut at_ms = 1000.0;
                        let mut output = vec![(100.0, before.as_bytes().to_vec())];
                        let mut keys = Vec::new();
                        let mut press = |bytes: Vec<u8>| {
                            at_ms += gap_ms;
                            keys.push((at_ms, vec![b'k']));
                            output.push((at_ms + 1.0, bytes));
                        };
                        TYPED.iter().for_each(|&key| press(vec![key]));
                        moves.iter().for_each(|step| press(step.clone()));
                        let tail = &TYPED
                            [TYPED.len() - moves.iter().map(Vec::len).sum::<usize>().min(3)..];
                        // The key, then the same one more in every arm.
                        for (typed, key) in [key, b'q'].into_iter().enumerate() {
                            let mut echo = vec![key];
                            if insert {
                                echo.extend_from_slice(tail);
                                let at = before.len() + TYPED.len() - tail.len() + typed + 1;
                                let (row, col) = (at / usize::from(cols), at % usize::from(cols));
                                echo.extend(format!("\x1b[{};{}H", row + 1, col + 1).bytes());
                            }
                            press(echo);
                        }
                        let session = Session {
                            name: String::new(),
                            cols,
                            rows: 40,
                            keys,
                            output,
                            watched: false,
                        };
                        let link = Link {
                            one_way_ms,
                            loss_pct: 0,
                            seed: 11,
                            damage_every_ms: None,
                            refresh_hz: None,
                        };
                        let run = replay(&session, &link).await;
                        assert_eq!(run.diverged_rows, 0);
                        arms.push(run.sent);
                    }
                    let same = &arms[0];
                    if arms.iter().any(|arm| arm != same) {
                        let apart = |arm: &Vec<(f64, usize)>| {
                            same.iter()
                                .zip(arm)
                                .find(|(a, b)| a != b)
                                .map(|(a, b)| (*a, *b))
                        };
                        differ.push(format!(
                            "{way}, {cols} columns, {one_way_ms} ms one way, a key every {gap_ms} ms: {:?}",
                            arms.iter().filter_map(apart).collect::<Vec<_>>()
                        ));
                    }
                }
            }
        }
    }
    assert!(
        differ.is_empty(),
        "{} differ\n{}",
        differ.len(),
        differ.join("\n")
    );
}

/// Nor does an erasure tell what it erased, or what was typed next to it tell it later.
#[tokio::test(flavor = "current_thread")]
async fn an_erasure_does_not_tell_what_it_erased() {
    for (cols, one_way_ms, gap_ms) in [
        (120, 5.0, 90.0),
        (120, 37.0, 35.0),
        (120, 37.0, 160.0),
        (120, 120.0, 90.0),
        (45, 37.0, 160.0),
    ] {
        // The rest of the line, which each key pushes on; then what is typed after the erasure.
        for (tail, after) in [
            ("", "so"),
            ("", ""),
            ("tail of it", "so"),
            ("tail of it", ""),
        ] {
            let mut first: Option<Vec<(f64, usize)>> = None;
            for erased in "tsoailxe7".chars() {
                let mut at_ms = 1000.0;
                let prompt = "user@host:~$ git status and ";
                let mut session = typed_line(b"", cols, [gap_ms; 2], 1.0);
                session.output = vec![(100.0, format!("{prompt}{tail}\x1b[29G").into_bytes())];
                let mut line = String::new();
                for key in "wor".chars().chain([erased, '\x08']).chain(after.chars()) {
                    at_ms += gap_ms;
                    let from = line.len();
                    if key == '\x08' {
                        line.pop();
                    } else {
                        line.push(key);
                    }
                    let to = line.len();
                    let at = from.min(to);
                    let echo = format!(
                        "\x1b[{}G{}{tail}\x1b[K\x1b[{}G",
                        29 + at,
                        line.get(at..).unwrap_or(""),
                        29 + to
                    );
                    session.keys.push((at_ms, vec![b'k']));
                    session.output.push((at_ms + 1.0, echo.into_bytes()));
                }
                let link = Link {
                    one_way_ms,
                    loss_pct: 0,
                    seed: 1,
                    damage_every_ms: None,
                    refresh_hz: None,
                };
                let run = replay(&session, &link).await;
                assert_eq!(run.diverged_rows, 0);
                assert_eq!(
                    *first.get_or_insert_with(|| run.sent.clone()),
                    run.sent,
                    "{erased:?} before {tail:?}, then {after:?}, {cols} columns, {one_way_ms} ms, {gap_ms} ms"
                );
            }
        }
    }
}

/// Nor does a key tell itself to a program that draws its own cursor and leaves the terminal's
/// elsewhere, while the key before is acknowledged.
#[tokio::test(flavor = "current_thread")]
async fn a_key_beside_a_drawn_cursor_does_not_tell_itself() {
    for one_way_ms in [5.0, 37.0] {
        for words in ["fix the parser so that ", "why does the test "] {
            let mut first: Option<Vec<(f64, usize)>> = None;
            for typed in '!'..='~' {
                let drawn = b"\x1b[?25l\x1b[2J\x1b[10;1H\xe2\x94\x82 > \x1b[7m \x1b[0m\x1b[30;1H";
                let mut session = typed_line(b"", 120, [150.0; 2], 1.0);
                session.output = vec![(100.0, drawn.to_vec())];
                for (index, key) in words.chars().chain([typed, 'a', 'b']).enumerate() {
                    let at_ms = 1000.0 + 150.0 * index as f64;
                    session.keys.push((at_ms, vec![b'k']));
                    let col = 5 + index;
                    let echo = format!("\x1b[10;{col}H{key}\x1b[7m \x1b[0m\x1b[30;1H");
                    session.output.push((at_ms + 1.0, echo.into_bytes()));
                }
                let link = Link {
                    one_way_ms,
                    loss_pct: 0,
                    seed: 1,
                    damage_every_ms: None,
                    refresh_hz: None,
                };
                let run = replay(&session, &link).await;
                assert_eq!(run.diverged_rows, 0);
                assert_eq!(
                    *first.get_or_insert_with(|| run.sent.clone()),
                    run.sent,
                    "{typed:?} after {words:?}, {one_way_ms} ms one way"
                );
            }
        }
    }
}

/// What the length of a typed echo's datagram says about the character: one line per printable
/// character, echoed after the same words were typed.
#[tokio::test(flavor = "current_thread")]
#[ignore = "prints a table"]
async fn small_updates_lengths() {
    let arm = std::env::var("SMALL_LABEL").unwrap_or_else(|_| "final".into());
    for (style, words) in [
        ("plain", "user@host:~$ git status and "),
        (
            "styled",
            "\x1b[1;32muser@host\x1b[0m:\x1b[34m~\x1b[0m$ cat ",
        ),
    ] {
        for typed in (' '..='~').chain("жщéß€日".chars()) {
            let link = Link {
                one_way_ms: 10.0,
                loss_pct: 0,
                seed: 1,
                damage_every_ms: None,
                refresh_hz: None,
            };
            let mut output: Vec<(f64, Vec<u8>)> =
                vec![(100.0, words.as_bytes()[..words.len() - 8].to_vec())];
            let mut at_ms = 1000.0;
            for key in words[words.len() - 8..].bytes() {
                output.push((at_ms, vec![key]));
                at_ms += 150.0;
            }
            output.push((at_ms, typed.to_string().into_bytes()));
            let session = Session {
                name: String::new(),
                cols: 120,
                rows: 40,
                keys: Vec::new(),
                output,
                watched: false,
            };
            let mut sim =
                crate::display::send::with_pinned_sender_service(20.0, || DisplaySim::new(120, 40));
            let mut viewers = SimViewers::attach(&mut sim, 120, 40);
            sim.set_downlink_delay_ms(link.one_way_ms);
            viewers
                .viewer(&sim_peer_id(0))
                .set_ack_delay_ms(link.one_way_ms);
            for (at_ms, bytes) in &session.output {
                sim.schedule_pty_write(*at_ms, bytes.clone());
            }
            while sim.step().await.is_some()
                || sim.has_pending_acks()
                || sim.has_pending_deliveries()
            {
                viewers.pump(&sim);
                viewers.acknowledge(&mut sim);
            }
            println!(
                "LENGTH {arm} {style} U+{:04X} {} {}",
                u32::from(typed),
                sim.wire().len(),
                sim.wire().last().unwrap().len
            );
        }
    }
}
