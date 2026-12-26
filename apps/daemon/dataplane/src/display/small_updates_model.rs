//! Both ends of the small-update path under a hostile network: the record counter, the header
//! references, the screen check and what each end remembers must agree through loss,
//! reordering, duplication, parity rebuilds, forged bytes, new generations, resyncs and
//! rebinds.
//!
//! The daemon side is the production sealing state (`LinkSender`, `ScreenChecks`), the viewer
//! side `LinkReceiver` and `Checker`, over a real pair of Noise sessions. The grid is a character
//! per row, so that a wrong decode cannot hide.
#![expect(
    clippy::cast_possible_truncation,
    clippy::too_many_lines,
    reason = "the model's own counts are small, and it is one timeline read top to bottom"
)]

use crate::connection::PerPeerDisplayCache;
use crate::e2e::{NoiseHandshake, NoiseTransport, SHORT_DATAGRAM, generate_static_keypair};
use merkur_codec::check::{Checker, Rows, ScreenCheck};
use merkur_codec::link::up::{Ack, Up, UpReceiver, UpSender};
use merkur_codec::link::{Beside, LinkReceiver, LinkSender};
use merkur_codec::{FrameHeader, FrameKind, MSG_TYPE_DISPLAY_PATCH, StreamHeader, wire};
use std::collections::{HashMap, HashSet, VecDeque};

const LANE: usize = 3;
const ROWS: usize = 12;

/// Row hashes on their way to the daemon: the step they arrive at, their generation, the rows.
type Answers = VecDeque<(usize, u32, Vec<(u16, u64)>)>;
/// Display acknowledgements on theirs: the step, the generation, the sequences applied with whether
/// the datagram itself came, and the newest.
type Acks = VecDeque<(usize, u32, Vec<(u32, bool)>, u32)>;

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() >> 8) as usize % n
    }
    fn chance(&mut self, per_mille: usize) -> bool {
        self.below(1000) < per_mille
    }
}

pub(super) fn session() -> (NoiseTransport, NoiseTransport) {
    let (browser, daemon) = (
        generate_static_keypair().unwrap().0,
        generate_static_keypair().unwrap().0,
    );
    let mut init = NoiseHandshake::new_initiator(&browser, &[7; 32], b"model").unwrap();
    let mut resp = NoiseHandshake::new_responder(&daemon, &[7; 32], b"model").unwrap();
    let first = init.write_message(b"").unwrap();
    resp.read_message(&first).unwrap();
    let second = resp.write_message(b"").unwrap();
    init.read_message(&second).unwrap();
    let third = init.write_message(b"").unwrap();
    resp.read_message(&third).unwrap();
    (
        init.into_transport().unwrap(),
        resp.into_transport().unwrap(),
    )
}

const fn hash(cell: u32) -> u64 {
    (cell as u64 + 1).wrapping_mul(0x9e37_79b9_7f4a_7c15)
}

/// A character below 2^14 as the row layout's varint.
fn write_cell(out: &mut Vec<u8>, cell: u32) {
    if cell >= 0x80 {
        out.push(cell as u8 | 0x80);
        out.push((cell >> 7) as u8);
    } else {
        out.push(cell as u8);
    }
}

fn read_cell(frame: &[u8], at: &mut usize) -> u32 {
    let low = u32::from(frame[*at]);
    *at += 1;
    if low < 0x80 {
        return low;
    }
    *at += 1;
    low & 0x7f | u32::from(frame[*at - 1]) << 7
}

/// A datagram in the network, with what it has to turn out to be.
#[derive(Clone)]
struct Packet {
    session: u32,
    counter: u64,
    wire: Vec<u8>,
    frame: Vec<u8>,
}

/// What the reliable lane carries, in order.
enum Record {
    Snapshot { generation: u32, cells: [u32; ROWS] },
    Check(Vec<u8>),
}

#[derive(Default, Debug)]
struct Seen {
    short: usize,
    full: usize,
    opened: usize,
    replays: usize,
    too_old: usize,
    forged: usize,
    stale_session: usize,
    rebuilt: usize,
    failed_checks: usize,
    unjudged: usize,
    damaged: usize,
    generations: usize,
    rebinds: usize,
    resyncs: usize,
    misapplied: usize,
    upstream: usize,
}

/// The browser's half of the traffic, on its own lane, under the counter it was sealed with.
#[derive(Clone)]
struct UpPacket {
    counter: u64,
    wire: Vec<u8>,
    sent: Result<Ack, Vec<u8>>,
}

const UP_LANE: usize = 4;

struct Daemon {
    transport: NoiseTransport,
    link: LinkSender,
    uplink: UpReceiver,
    cache: PerPeerDisplayCache,
    cells: [u32; ROWS],
    generation: u32,
    seq: u32,
    input: u32,
    /// Datagrams with no outcome yet, by sequence, and the rows each carried.
    pending: HashMap<u32, Vec<usize>>,
}

impl Daemon {
    fn forget_sent(&mut self, row: usize) {
        self.cache.sent_row_hashes[row] = 0;
        self.cache.sent_row_first_sent_at_ms[row] = f64::NEG_INFINITY;
    }

    fn note_sent(&mut self, row: usize, now_ms: f64) {
        self.cache.screen_checks.note_row_sent(row);
        let now = hash(self.cells[row]);
        if self.cache.sent_row_hashes[row] != now {
            self.cache.sent_row_hashes[row] = now;
            self.cache.sent_row_first_sent_at_ms[row] = now_ms;
        }
    }

    fn lost(&mut self, seq: u32) {
        for row in self.pending.remove(&seq).unwrap_or_default() {
            self.forget_sent(row);
        }
    }

    /// Every datagram the window admits reads back as what was sent.
    fn open_up(&mut self, packet: &UpPacket, fresh: bool, seed: u64) {
        let mut out = vec![0; packet.wire.len()];
        if packet.wire[0] & SHORT_DATAGRAM == 0 {
            let opened = self.transport.open_datagram(UP_LANE, &packet.wire[1..]);
            assert_eq!(opened.is_ok(), fresh, "seed {seed}");
            if let (Ok(_), Ok(ack)) = (opened, &packet.sent) {
                self.uplink.note_full(packet.counter, ack);
            }
            return;
        }
        let opened =
            self.transport
                .open_short_into(UP_LANE, packet.wire[0], &packet.wire[1..], &mut out);
        assert_eq!(opened.is_ok(), fresh, "seed {seed}");
        let Ok((counter, len)) = opened else { return };
        assert_eq!(counter, packet.counter, "seed {seed}");
        let mut run = Vec::new();
        match (
            self.uplink.expand(counter, &out[..len], &mut run).unwrap(),
            &packet.sent,
        ) {
            (Up::Ack(got), Ok(ack)) => assert_eq!(got, *ack, "seed {seed}"),
            (Up::Run, Err(body)) => assert_eq!(run, *body, "seed {seed}"),
            other => panic!("seed {seed}: {other:?}"),
        }
    }

    /// Seal the frame for what changed, as `seal_checked_display_wire` does.
    fn send(&mut self, session: u32, rng: &mut Rng, calm: bool, now_ms: f64) -> Packet {
        let mut rows: Vec<usize> = (0..ROWS)
            .filter(|&row| self.cache.sent_row_hashes[row] != hash(self.cells[row]))
            .collect();
        if !calm && rng.chance(50) {
            // A row that has not changed goes again.
            rows.push(rng.below(ROWS));
            rows.sort_unstable();
            rows.dedup();
        }
        let mut carried = Rows::default();
        rows.iter().for_each(|&row| carried.insert(row));
        self.cache.heartbeat_frames_since_last += 1;
        let check = self.cache.screen_check_due(Some(&carried), now_ms);

        self.seq += 1;
        self.input += rng.below(2) as u32;
        let cursor = rows.first().copied().unwrap_or(0) as u16;
        let header = FrameHeader {
            kind: FrameKind::Delta,
            memory_only: false,
            cols: 80,
            rows: ROWS as u16,
            cursor_col: rng.below(3) as u16,
            cursor_row: cursor,
            cursor_shape: 0,
            cursor_visible: 1,
            mode_flags: rng.below(2) as u16,
            row_count: rows.len() as u16,
            frame_id: self.seq,
            presentation_id: self.seq,
            presentation_member_index: 0,
            presentation_member_count: 1,
            row_predecessor_presentation_id: self.seq.saturating_sub(rng.below(4) as u32),
            presentation_coherent: false,
            presentation_end: true,
            chunk_index: 0,
            chunk_count: 1,
            demand_serial: self.input / 3,
            demand_limited: false,
            demand_prompt: false,
            demand_awaits_grant: false,
            closure_digest: if rng.chance(30) { rng.next() | 1 } else { 0 },
            scroll_serial: self.input / 7,
            echo_horizon: self.input,
        };
        let stream = StreamHeader {
            msg_type: MSG_TYPE_DISPLAY_PATCH,
            flags: 0,
            body_len: 0,
            seq: self.seq,
            generation: self.generation,
            input_seq: self.input,
        };
        let mut head = [0u8; wire::MAX_WIRE_HEADER_BYTES];
        let len = wire::encode_wire_header(&stream, &header, &mut head).unwrap();
        let mut frame = head[..len].to_vec();
        for &row in &rows {
            let mut entry = Vec::new();
            write_cell(&mut entry, self.cells[row]);
            frame.extend_from_slice(&(row as u16).to_be_bytes());
            frame.extend_from_slice(&[0, 0, 0, 1]);
            frame.extend_from_slice(&(entry.len() as u16 + 2).to_be_bytes());
            frame.extend_from_slice(&[0, 0]);
            frame.extend_from_slice(&entry);
        }

        let counter = self.transport.next_datagram_counter(LANE).unwrap();
        if counter == 0 {
            self.link = LinkSender::default();
            self.cache.screen_checks = Default::default();
        }
        let acknowledged = self.link.acknowledged();
        let beside = Beside {
            check,
            uplink: self.uplink.state(),
            input: rng
                .chance(700)
                .then_some((self.input, rng.below(20) as u32)),
        };
        let mut compact = Vec::new();
        let short = NoiseTransport::short_datagram_holds(counter, acknowledged)
            && self.link.compact(counter, &frame, &beside, &mut compact);
        let mut wire;
        if short {
            wire = vec![0; compact.len() + crate::e2e::SHORT_OVERHEAD];
            self.transport
                .seal_short_into(LANE, acknowledged, &compact, &mut wire)
                .unwrap();
        } else {
            wire = vec![LANE as u8];
            wire.extend(self.transport.seal_datagram(LANE, &frame).unwrap());
            self.link.note_full(counter, &frame);
        }
        for &row in &rows {
            self.note_sent(row, now_ms);
        }
        if let Some(check) = check.filter(|_| short) {
            self.cache.note_screen_checked(now_ms);
            self.cache
                .screen_checks
                .note_carried(self.seq, &check, now_ms + 400.0);
        }
        self.pending.insert(self.seq, rows);
        Packet {
            session,
            counter,
            wire,
            frame,
        }
    }
}

struct Viewer {
    transport: NoiseTransport,
    link: LinkReceiver,
    uplink: UpSender,
    typed: u32,
    checker: Checker,
    cells: [u32; ROWS],
    versions: [u32; ROWS],
    generation: u32,
    largest: u32,
    /// Sequences applied of this generation: whether each arrived itself.
    applied: HashMap<u32, bool>,
    /// Frames of a generation whose snapshot has not come.
    ahead: Vec<(Vec<u8>, bool)>,
}

impl Viewer {
    fn hashes(&self) -> Vec<u64> {
        self.cells.iter().map(|&cell| hash(cell)).collect()
    }

    fn apply(&mut self, frame: &[u8], itself: bool) {
        let read = wire::parse_wire(frame).unwrap();
        let (generation, seq) = (read.stream.generation, read.stream.seq);
        if generation > self.generation {
            self.ahead.push((frame.to_vec(), itself));
            return;
        }
        if generation < self.generation {
            return;
        }
        let known = self.applied.entry(seq).or_insert(itself);
        *known |= itself;
        self.largest = self.largest.max(seq);
        let mut at = read.body_offset;
        for _ in 0..read.header.row_count {
            let row = usize::from(u16::from_be_bytes([frame[at], frame[at + 1]]));
            let mut from = at + 10;
            let cell = read_cell(frame, &mut from);
            at = from;
            if self.versions[row] < seq {
                (self.cells[row], self.versions[row]) = (cell, seq);
            }
        }
        assert_eq!(at, frame.len());
    }

    /// The rows of an applied frame come out wrong, and the viewer does not know.
    fn spoil(&mut self, frame: &[u8]) -> usize {
        let read = wire::parse_wire(frame).unwrap();
        if read.stream.generation != self.generation || read.header.row_count == 0 {
            return 0;
        }
        let row = usize::from(u16::from_be_bytes([
            frame[read.body_offset],
            frame[read.body_offset + 1],
        ]));
        self.cells[row] |= 0x100;
        1
    }

    /// Send an acknowledgement or input as the client does.
    fn send_up(&mut self, state: &[(u32, bool)], rng: &mut Rng) -> UpPacket {
        let counter = self.transport.next_datagram_counter(UP_LANE).unwrap();
        let acknowledged = self.uplink.acknowledged();
        let short = NoiseTransport::short_datagram_holds(counter, acknowledged);
        let mut plain = Vec::new();
        let sent = if short && rng.chance(300) {
            self.typed += rng.below(2) as u32;
            let mut body = self.typed.to_be_bytes().to_vec();
            body.extend([1, 0, 0, 0, 2, 0, rng.below(256) as u8]);
            assert!(self.uplink.run(counter, &body, 0, &mut plain));
            Err(body)
        } else {
            let mask = |all: bool| {
                state
                    .iter()
                    .filter(|(_, itself)| all || !itself)
                    .fold(0u128, |mask, &(seq, _)| mask | 1 << (self.largest - seq))
            };
            let ack = Ack {
                generation: self.generation,
                largest_seq: self.largest,
                received: mask(true),
                recovered: mask(false),
                grant: self.largest / 5,
                mz_refusals: 0,
            };
            if short {
                self.uplink.ack(counter, &ack, &mut plain)
            } else {
                self.uplink.note_full(counter, &ack)
            }
            Ok(ack)
        };
        let wire = if short {
            let mut wire = vec![0; plain.len() + crate::e2e::SHORT_OVERHEAD];
            self.transport
                .seal_short_into(UP_LANE, acknowledged, &plain, &mut wire)
                .unwrap();
            wire
        } else {
            let mut wire = vec![UP_LANE as u8];
            wire.extend(self.transport.seal_datagram(UP_LANE, &[]).unwrap());
            wire
        };
        UpPacket {
            counter,
            wire,
            sent,
        }
    }

    fn root(&mut self, generation: u32, cells: [u32; ROWS]) {
        (self.generation, self.cells) = (generation, cells);
        self.versions = [0; ROWS];
        self.largest = 0;
        self.applied.clear();
        self.checker.rooted();
        for (frame, itself) in std::mem::take(&mut self.ahead) {
            self.apply(&frame, itself);
        }
    }

    /// The answers a check gives rise to: the rows it names, as the viewer has them.
    fn judge(&mut self, recheck: bool) -> Vec<Vec<(u16, u64)>> {
        let (hashes, versions) = (self.hashes(), self.versions);
        let version = |row: u16| versions[usize::from(row)];
        let settled = (!self.applied.is_empty() || self.largest == 0)
            .then(|| {
                self.checker
                    .settle(self.generation, self.largest, &hashes, version)
            })
            .flatten();
        let guarded = recheck
            .then(|| self.checker.recheck(&hashes, version))
            .flatten();
        settled.into_iter().chain(guarded).collect()
    }
}

/// How rough the network is, in thousandths.
#[derive(Clone, Copy)]
struct Weather {
    loss: usize,
    /// How many packets back delivery may reach.
    reorder: usize,
    duplicate: usize,
    forge: usize,
    /// Chance that a packet is put aside and delivered a thousand datagrams later.
    stash: usize,
    /// Chance per step of a new generation, a rebind, a resync, a damaged row.
    upheaval: usize,
    /// Chance that a row of a frame comes out wrong at the viewer.
    misapply: usize,
    /// The viewer compares its rows with what it last judged right. Without that only the
    /// daemon's checks find damage.
    guard: bool,
}

fn run(seed: u64, steps: usize, weather: Weather) -> Seen {
    let mut rng = Rng(seed | 1);
    let mut seen = Seen::default();
    let (browser_end, daemon_end) = session();
    let mut session_id = 0u32;
    let mut cache = PerPeerDisplayCache::new();
    cache.sent_row_hashes = vec![0; ROWS];
    cache.sent_row_first_sent_at_ms = vec![f64::NEG_INFINITY; ROWS];
    let cells = [32u32; ROWS];
    let mut daemon = Daemon {
        transport: daemon_end,
        link: LinkSender::default(),
        uplink: UpReceiver::default(),
        cache,
        cells,
        generation: 1,
        seq: 0,
        input: 0,
        pending: HashMap::new(),
    };
    let mut viewer = Viewer {
        transport: browser_end,
        link: LinkReceiver::default(),
        uplink: UpSender::default(),
        typed: 0,
        checker: Checker::default(),
        cells,
        versions: [0; ROWS],
        generation: 1,
        largest: 0,
        applied: HashMap::new(),
        ahead: Vec::new(),
    };
    (0..ROWS).for_each(|row| daemon.note_sent(row, 0.0));
    let mut network: Vec<Packet> = Vec::new();
    let mut stash: VecDeque<(usize, Packet)> = VecDeque::new();
    let mut records: VecDeque<Record> = VecDeque::new();
    // The viewer's reliable answers, and its acknowledgements, by when they arrive.
    let mut answers: Answers = VecDeque::new();
    let mut acks: Acks = VecDeque::new();
    let mut opened: HashSet<(u32, u64)> = HashSet::new();
    let mut upstream: Vec<UpPacket> = Vec::new();
    let mut up_opened: HashSet<u64> = HashSet::new();
    let mut highest: Option<u64> = None;
    let mut last_recheck = 0;
    let mut damaged: Option<usize> = None;
    let calm_from = steps;
    for step in 0..steps + 400 {
        let calm = step >= calm_from;
        let now_ms = step as f64 * 25.0;
        let w = if calm {
            Weather {
                loss: 0,
                reorder: 1,
                duplicate: 0,
                forge: 0,
                stash: 0,
                upheaval: 0,
                misapply: 0,
                ..weather
            }
        } else {
            weather
        };
        // The program writes.
        if !calm {
            for _ in 0..rng.below(3) {
                let row = if rng.chance(800) { 3 } else { rng.below(ROWS) };
                // Sometimes what it held before: content alone never says which write it is.
                daemon.cells[row] =
                    97 + if rng.chance(50) { 0x4_00 } else { 0 } + rng.below(5) as u32;
            }
        }
        if rng.chance(w.upheaval) {
            seen.generations += 1;
            daemon.generation += 1;
            daemon.seq = 0;
            daemon.pending.clear();
            daemon.cache.screen_checks = Default::default();
            daemon.cache.heartbeat_last_sent_ms = 0.0;
            for row in 0..ROWS {
                daemon.forget_sent(row);
                daemon.note_sent(row, now_ms);
            }
            records.push_back(Record::Snapshot {
                generation: daemon.generation,
                cells: daemon.cells,
            });
        }
        if rng.chance(w.upheaval) {
            // A rebind: new keys, the same generation. What was sealed under the old ones is
            // gone, on both lanes.
            seen.rebinds += 1;
            session_id += 1;
            (viewer.transport, daemon.transport) = session();
            viewer.link = LinkReceiver::default();
            (viewer.uplink, daemon.uplink) = Default::default();
            upstream.clear();
            up_opened.clear();
            viewer.checker.reset();
            highest = None;
            let had: Vec<u32> = daemon.pending.keys().copied().collect();
            had.into_iter().for_each(|seq| daemon.lost(seq));
            acks.clear();
            answers.clear();
            if records
                .iter()
                .any(|record| matches!(record, Record::Snapshot { .. }))
            {
                records.clear();
                records.push_back(Record::Snapshot {
                    generation: daemon.generation,
                    cells: daemon.cells,
                });
                for row in 0..ROWS {
                    daemon.forget_sent(row);
                    daemon.note_sent(row, now_ms);
                }
            } else {
                records.clear();
                // The resume claim: the rows that differ go again.
                for row in 0..ROWS {
                    if hash(viewer.cells[row]) != daemon.cache.sent_row_hashes[row] {
                        daemon.forget_sent(row);
                    }
                }
            }
        }
        if rng.chance(w.upheaval) {
            seen.resyncs += 1;
            let row = rng.below(ROWS);
            daemon.forget_sent(row);
            daemon.cache.screen_checks.note_row_sent(row);
        }
        // Once more when every row is confirmed and nothing will write one again: only the
        // guard the viewer keeps by itself can find that.
        if w.guard && (damaged.is_none() && rng.chance(w.upheaval * 2) || step == steps + 200) {
            seen.damaged += 1;
            let row = rng.below(ROWS);
            viewer.cells[row] ^= 0x100;
            damaged = Some(row);
        }
        damaged = damaged.filter(|&row| viewer.cells[row] >= 0x100 && viewer.cells[row] < 0x400);

        // One turn of the daemon.
        let dirty =
            (0..ROWS).any(|row| daemon.cache.sent_row_hashes[row] != hash(daemon.cells[row]));
        if dirty || rng.chance(100) {
            let packet = daemon.send(session_id, &mut rng, calm, now_ms);
            if packet.wire[0] & SHORT_DATAGRAM != 0 {
                seen.short += 1
            } else {
                seen.full += 1
            }
            if rng.chance(w.loss) {
                if rng.chance(500) {
                    // Parity rebuilds the frame, not the datagram.
                    seen.rebuilt += 1;
                    viewer.apply(&packet.frame, false);
                }
            } else if rng.chance(w.stash) {
                stash.push_back((step + 700 + rng.below(1200), packet));
            } else {
                if rng.chance(w.duplicate) {
                    network.push(packet.clone());
                }
                network.push(packet);
            }
        } else if let Some(check) = daemon.cache.screen_check_due(None, now_ms) {
            let mut body = Vec::new();
            check.write_record(daemon.generation, daemon.seq, ROWS, &mut body);
            daemon.cache.note_screen_checked(now_ms);
            daemon.cache.screen_checks.note_recorded(&check);
            records.push_back(Record::Check(body));
        }

        // The network delivers.
        while stash.front().is_some_and(|(at, _)| *at <= step) {
            network.push(stash.pop_front().unwrap().1);
        }
        while network.len() > w.reorder || (calm && !network.is_empty()) {
            let packet = network.swap_remove(rng.below(network.len()));
            if rng.chance(w.forge) {
                let mut bad = packet.wire.clone();
                // A whole datagram's first byte is the channel, which picks the lane to open it on.
                let whole = usize::from(bad[0] & SHORT_DATAGRAM == 0);
                let at = whole + rng.below(bad.len() - whole);
                bad[at] ^= 1 << rng.below(8);
                let mut out = vec![0; bad.len()];
                let refused = if bad[0] & SHORT_DATAGRAM != 0 {
                    viewer
                        .transport
                        .open_short_into(LANE, bad[0], &bad[1..], &mut out)
                        .is_err()
                } else {
                    viewer.transport.open_datagram(LANE, &bad[1..]).is_err()
                };
                assert!(refused, "seed {seed}: a changed datagram opened");
                seen.forged += 1;
            }
            let short = packet.wire[0] & SHORT_DATAGRAM != 0;
            let mut out = vec![0; packet.wire.len()];
            let result = if short {
                viewer
                    .transport
                    .open_short_into(LANE, packet.wire[0], &packet.wire[1..], &mut out)
                    .map(|(counter, len)| {
                        out.truncate(len);
                        counter
                    })
            } else {
                let counter = NoiseTransport::whole_counter(&packet.wire[1..]);
                viewer
                    .transport
                    .open_datagram(LANE, &packet.wire[1..])
                    .map(|plain| {
                        out = plain;
                        counter
                    })
            };
            if packet.session != session_id {
                assert!(
                    result.is_err(),
                    "seed {seed}: another session's datagram opened"
                );
                seen.stale_session += 1;
                continue;
            }
            // Exactly the datagrams the replay window admits open, under the counter they had.
            let fresh = !opened.contains(&(session_id, packet.counter));
            let held = highest.is_none_or(|top| packet.counter + 1024 > top);
            match result {
                Ok(counter) => {
                    assert!(
                        fresh && held,
                        "seed {seed}: counter {counter} opened twice or too late"
                    );
                    assert_eq!(
                        counter, packet.counter,
                        "seed {seed}: the counter came back wrong"
                    );
                }
                Err(_) => {
                    assert!(
                        !fresh || !held,
                        "seed {seed}: counter {} refused",
                        packet.counter
                    );
                    if fresh {
                        seen.too_old += 1
                    } else {
                        seen.replays += 1
                    }
                    continue;
                }
            }
            seen.opened += 1;
            opened.insert((session_id, packet.counter));
            highest = Some(highest.map_or(packet.counter, |top| top.max(packet.counter)));
            let frame = if short {
                let mut frame = Vec::new();
                let aside = viewer
                    .link
                    .expand(packet.counter, &out, &mut frame)
                    .unwrap_or_else(|error| {
                        panic!("seed {seed}: counter {}: {error:?}", packet.counter)
                    });
                viewer.uplink.note_opened(aside.uplink);
                if let Some(check) = aside.check {
                    let read = wire::parse_wire(&frame).unwrap();
                    viewer
                        .checker
                        .offer(read.stream.generation, read.stream.seq, check);
                }
                frame
            } else {
                viewer.link.note_full(packet.counter, &out);
                out
            };
            assert_eq!(
                frame, packet.frame,
                "seed {seed}: counter {} read wrong",
                packet.counter
            );
            viewer.apply(&frame, true);
            if rng.chance(w.misapply) {
                seen.misapplied += viewer.spoil(&frame);
            }
            queue_answers(&mut viewer, step, false, &mut answers, &mut seen);
        }
        if rng.chance(700) || calm {
            while let Some(record) = records.pop_front() {
                match record {
                    Record::Snapshot { generation, cells } => viewer.root(generation, cells),
                    Record::Check(body) => {
                        let (generation, seq, check) = ScreenCheck::read_record(&body).unwrap();
                        viewer.checker.offer(generation, seq, check);
                    }
                }
                queue_answers(&mut viewer, step, false, &mut answers, &mut seen);
            }
        }
        if w.guard && step - last_recheck >= 20 {
            last_recheck = step;
            queue_answers(&mut viewer, step, true, &mut answers, &mut seen);
        }

        // The viewer acknowledges; some of that is lost too, and what arrives may be old.
        if !viewer.applied.is_empty() && !rng.chance(w.loss) {
            let mut state: Vec<(u32, bool)> = viewer
                .applied
                .iter()
                .map(|(&seq, &itself)| (seq, itself))
                .filter(|&(seq, _)| seq + 128 > viewer.largest)
                .collect();
            state.sort_unstable();
            let packet = viewer.send_up(&state, &mut rng);
            for _ in 0..1 + usize::from(rng.chance(w.duplicate)) {
                if !rng.chance(w.loss) {
                    upstream.push(packet.clone());
                }
            }
            while upstream.len() > w.reorder.min(60) || (calm && !upstream.is_empty()) {
                let packet = upstream.swap_remove(rng.below(upstream.len()));
                daemon.open_up(&packet, up_opened.insert(packet.counter), seed);
                seen.upstream += 1;
            }
            acks.push_back((
                step + 2 + rng.below(if calm { 1 } else { 4 }),
                viewer.generation,
                state,
                viewer.largest,
            ));
        }
        while acks.front().is_some_and(|ack| ack.0 <= step) {
            let (_, generation, state, largest) = acks.pop_front().unwrap();
            if generation != daemon.generation {
                continue;
            }
            for (seq, itself) in state {
                if daemon.pending.remove(&seq).is_none() {
                    continue;
                }
                if itself {
                    daemon.link.note_acknowledged(generation, seq);
                }
                daemon.cache.screen_checks.note_outcome(seq, itself);
            }
            let gone: Vec<u32> = daemon
                .pending
                .keys()
                .copied()
                .filter(|&seq| seq + 3 <= largest)
                .collect();
            for seq in gone {
                daemon.cache.screen_checks.note_outcome(seq, false);
                daemon.lost(seq);
            }
        }
        if calm {
            // A tail nothing follows is resent on a deadline.
            let old: Vec<u32> = daemon
                .pending
                .keys()
                .copied()
                .filter(|&seq| seq + 3 <= daemon.seq)
                .collect();
            old.into_iter().for_each(|seq| daemon.lost(seq));
        }
        while answers.front().is_some_and(|answer| answer.0 <= step) {
            let (_, generation, rows) = answers.pop_front().unwrap();
            if generation != daemon.generation {
                continue;
            }
            daemon.cache.screen_checks.note_answered();
            for (row, theirs) in rows {
                let row = usize::from(row);
                let sent = daemon.cache.sent_row_hashes[row];
                if sent != 0
                    && sent != theirs
                    && now_ms - daemon.cache.sent_row_first_sent_at_ms[row] >= 600.0
                {
                    daemon.forget_sent(row);
                }
            }
        }
    }
    assert_eq!(viewer.generation, daemon.generation, "seed {seed}");
    assert_eq!(
        viewer.cells, daemon.cells,
        "seed {seed}: the grids end apart: {seen:?}"
    );
    seen
}

fn queue_answers(
    viewer: &mut Viewer,
    step: usize,
    recheck: bool,
    answers: &mut Answers,
    seen: &mut Seen,
) {
    for rows in viewer.judge(recheck) {
        if rows.is_empty() {
            seen.unjudged += 1
        } else {
            seen.failed_checks += 1
        }
        answers.push_back((step + 2, viewer.generation, rows));
    }
}

#[test]
fn both_ends_agree_through_every_kind_of_trouble() {
    let seeds = std::env::var("SMALL_MODEL_SEEDS")
        .ok()
        .and_then(|n| n.parse().ok())
        .unwrap_or(6u64);
    let weathers = [
        (
            "quiet",
            Weather {
                loss: 0,
                reorder: 0,
                duplicate: 0,
                forge: 0,
                stash: 0,
                upheaval: 2,
                misapply: 0,
                guard: true,
            },
        ),
        (
            "lossy",
            Weather {
                loss: 100,
                reorder: 3,
                duplicate: 20,
                forge: 20,
                stash: 0,
                upheaval: 5,
                misapply: 0,
                guard: true,
            },
        ),
        (
            "two paths",
            Weather {
                loss: 30,
                reorder: 40,
                duplicate: 200,
                forge: 50,
                stash: 10,
                upheaval: 2,
                misapply: 0,
                guard: true,
            },
        ),
        (
            "storm",
            Weather {
                loss: 400,
                reorder: 200,
                duplicate: 300,
                forge: 100,
                stash: 50,
                upheaval: 1,
                misapply: 0,
                guard: true,
            },
        ),
        // A failed check the viewer kept quiet about would leave its rows wrong for good.
        (
            "checks alone",
            Weather {
                loss: 60,
                reorder: 3,
                duplicate: 20,
                forge: 0,
                stash: 0,
                upheaval: 3,
                misapply: 20,
                guard: false,
            },
        ),
    ];
    for (name, weather) in weathers {
        for seed in 1..=seeds {
            let seen = run(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15), 6000, weather);
            println!("{name} {seed}: {seen:?}");
            assert!(
                seen.short > 0 && seen.opened > 0 && seen.upstream > 0,
                "{name} {seed}: {seen:?}"
            );
            assert!(
                weather.guard || seen.misapplied > 0 && seen.failed_checks > 0,
                "{name} {seed}: {seen:?}"
            );
        }
    }
}
