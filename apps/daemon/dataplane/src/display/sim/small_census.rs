//! The small-update experiment's replay: recorded PTY output and the keys that
//! caused it, through the production send path and the real browser terminal,
//! at one round trip, loss rate and seed per run. One JSON line per run.
//!
//! `MERKUR_SMALL_DIR` holds `NAME.mzpty` and `NAME.keys`; `MERKUR_SMALL_OUT`
//! receives the lines; `MERKUR_SMALL_GRID` is `rtt:loss:seed,...`;
//! `MERKUR_SMALL_ONLY` keeps recordings by substring; `MERKUR_SMALL_CORRUPT`
//! overwrites a cell of the viewer's grid every that many milliseconds.

use super::*;
use crate::display::send::{SEAL_SPLITS, SealSplit};
use crate::display::viewer::SimViewers;
use crate::network::protocol::{CHANNEL_CTRL, CHANNEL_PTY, encode_input_ack};
use std::io::Write as _;

struct Recording {
    name: String,
    cols: u16,
    rows: u16,
    chunks: Vec<(u64, Vec<u8>)>,
    keys: Vec<(u64, Vec<u8>)>,
}

fn timed(data: &[u8], mut at: usize) -> Vec<(u64, Vec<u8>)> {
    let mut out = Vec::new();
    while at < data.len() {
        let t = u64::from_le_bytes(data[at..at + 8].try_into().expect("time"));
        let n = u32::from_le_bytes(data[at + 8..at + 12].try_into().expect("len")) as usize;
        out.push((t, data[at + 12..at + 12 + n].to_vec()));
        at += 12 + n;
    }
    out
}

fn recordings() -> Vec<Recording> {
    let dir = std::env::var("MERKUR_SMALL_DIR").expect("MERKUR_SMALL_DIR");
    let only = std::env::var("MERKUR_SMALL_ONLY").unwrap_or_default();
    let mut paths: Vec<_> = std::fs::read_dir(&dir)
        .expect("recordings")
        .map(|entry| entry.expect("entry").path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "mzpty"))
        .filter(|path| only.split(',').any(|only| path.to_string_lossy().contains(only)))
        .collect();
    paths.sort();
    paths
        .into_iter()
        .map(|path| {
            let data = std::fs::read(&path).expect("recording");
            assert_eq!(&data[..6], b"MZPTY1");
            let keys = std::fs::read(path.with_extension("keys")).expect("keys");
            assert_eq!(&keys[..6], b"MZKEY1");
            Recording {
                name: path.file_stem().expect("stem").to_string_lossy().into_owned(),
                cols: u16::from_le_bytes([data[6], data[7]]),
                rows: u16::from_le_bytes([data[8], data[9]]),
                chunks: timed(&data, 10),
                keys: timed(&keys, 6),
            }
        })
        .collect()
}

#[derive(Clone, Copy)]
struct Case {
    rtt_ms: f64,
    loss: u32,
    seed: u64,
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    #[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss, reason = "an index")]
    let at = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    sorted[at]
}

fn digest(bytes: &[u8]) -> u64 {
    use std::hash::Hasher as _;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    hasher.write(bytes);
    hasher.finish()
}

/// The whole visible state a reader compares: every row's hash and the cursor.
fn daemon_state(sim: &mut DisplaySim, hashes: &mut Vec<u64>) -> u64 {
    sim.terminal_row_hashes(hashes);
    let (row, col) = sim.cursor_position().unwrap_or((usize::MAX, usize::MAX));
    let mut bytes: Vec<u8> = hashes.iter().flat_map(|hash| hash.to_le_bytes()).collect();
    bytes.extend_from_slice(&(row as u64).to_le_bytes());
    bytes.extend_from_slice(&(col as u64).to_le_bytes());
    digest(&bytes)
}

fn viewer_state(viewer: &mut crate::display::viewer::SimViewer, rows: u16, cursor_known: bool) -> u64 {
    let hashes = viewer.row_hashes(rows);
    let info = viewer.terminal_mut().received_cursor_info_ptr();
    // SAFETY: the terminal owns the four words until its next call.
    let (col, row) = unsafe { (*info, *info.add(1)) };
    let mut bytes: Vec<u8> = hashes.iter().flat_map(|hash| hash.to_le_bytes()).collect();
    let (row, col) = if cursor_known { (u64::from(row), u64::from(col)) } else { (u64::MAX, u64::MAX) };
    bytes.extend_from_slice(&row.to_le_bytes());
    bytes.extend_from_slice(&col.to_le_bytes());
    digest(&bytes)
}

#[expect(clippy::too_many_lines, reason = "one replay, start to finish")]
async fn replay(recording: &Recording, case: Case) -> String {
    let (cols, rows) = (recording.cols, recording.rows);
    SEAL_SPLITS.with_borrow_mut(Vec::clear);
    let mut sim = crate::display::send::with_pinned_sender_service(20.0, || DisplaySim::new(cols, rows));
    let mut viewers = SimViewers::attach(&mut sim, cols, rows);
    let peer = sim_peer_id(0);
    let one_way = case.rtt_ms / 2.0;
    sim.set_downlink_delay_ms(one_way);
    viewers.viewer(&peer).set_ack_delay_ms(one_way);
    sim.set_loss(case.loss, case.seed);
    let last_us = recording.chunks.last().map_or(0, |(t, _)| *t).max(recording.keys.last().map_or(0, |(t, _)| *t));
    for (t, bytes) in &recording.chunks {
        sim.schedule_pty_write(*t as f64 / 1000.0, bytes.clone());
    }
    // A key is pressed one uplink before the moment the recorder gave it to
    // the PTY, so it reaches this daemon then.
    for (index, (t, bytes)) in recording.keys.iter().enumerate() {
        let arrives = *t as f64 / 1000.0;
        let uplink = one_way.min(arrives);
        sim.schedule_input_echo(arrives - uplink, uplink, &peer, u32::try_from(index).expect("keys") + 1, bytes.clone(), Vec::new());
    }
    const HEARTBEAT_MS: u64 = crate::session::policy::SessionPolicy::HEARTBEAT_TICK_MS;
    for beat in 1..=last_us / 1000 / HEARTBEAT_MS {
        sim.schedule_pty_write((beat * HEARTBEAT_MS) as f64, Vec::new());
    }
    let mut next_beat_ms = HEARTBEAT_MS as f64;
    let corrupt_every: f64 = std::env::var("MERKUR_SMALL_CORRUPT").map_or(0.0, |v| v.parse().expect("ms"));
    let mut next_corrupt = corrupt_every;
    let mut corrupted: Option<(f64, u16)> = None;
    let mut heals = Vec::new();
    let mut corrupt_count = 0usize;
    let (mut unhealed, mut false_resyncs) = (0usize, 0usize);

    let mut hashes = Vec::new();
    // Every PTY write not yet shown: when it landed and the state it made.
    let mut waiting: std::collections::VecDeque<(f64, u64)> = std::collections::VecDeque::new();
    let mut latencies: Vec<f64> = Vec::new();
    let mut last_state = Some(daemon_state(&mut sim, &mut hashes));
    let mut shown = (usize::MAX, usize::MAX);
    let mut deferred: Option<Vec<u8>> = None;
    let mut resyncs: Vec<(f64, u32, Vec<u16>)> = Vec::new();
    let (mut acks, mut input_acks, mut input_ack_bytes, mut resync_up) = (0usize, 0usize, 0usize, 0usize);
    let mut steps = 0usize;
    loop {
        let woke = sim.step().await;
        if woke == Some(SimWake::Input) {
            // What production does when the PTY takes the write: the echo
            // horizon may now reach it, and its ACK leaves twice.
            let state = sim.peers.get_mut(peer.as_str()).expect("peer");
            let seq = state.latest_input_seq;
            state.keystroke_next_queued_seq = seq.wrapping_add(1);
            let frame = encode_input_ack(seq);
            input_acks += 1;
            input_ack_bytes += state.seal_control_wire(CHANNEL_PTY, &frame).map_or(0, |wire| wire.len());
            input_ack_bytes += state.seal_stream(CHANNEL_PTY, &frame).map_or(0, |wire| wire.len() + 4);
        }
        if woke == Some(SimWake::Pty) {
            let state = daemon_state(&mut sim, &mut hashes);
            // A write that changes nothing visible has nothing to be late for.
            if last_state != Some(state) {
                last_state = Some(state);
                waiting.push_back((sim.now_ms(), state));
            }
        }
        if sim.now_ms() >= next_beat_ms && next_beat_ms * 1000.0 <= last_us as f64 {
            next_beat_ms += HEARTBEAT_MS as f64;
            let now_ms = sim.now_ms();
            let state = sim.peers.get_mut(peer.as_str()).expect("peer");
            state.paths.webtransport.record_authenticated_activity(now_ms);
            sim.tick_heartbeat().await;
        }
        viewers.pump(&sim);
        let now_ms = sim.now_ms();
        let viewer = viewers.viewer(&peer);
        let applied = (viewer.applied_frames, viewer.applied_chunks);
        if applied != shown {
            shown = applied;
            let state = viewer_state(viewer, rows, sim.cursor_position().is_some());
            if std::env::var("MERKUR_SMALL_TRACE").is_ok()
                && waiting.front().is_some_and(|(at, _)| now_ms - at > one_way + 5.0)
                && waiting.iter().all(|(_, target)| *target != state)
            {
                let theirs = viewer.row_hashes(rows);
                let info = viewer.terminal_mut().received_cursor_info_ptr();
                // SAFETY: as in `viewer_state`.
                let at = unsafe { (*info.add(1), *info, *info.add(3)) };
                sim.terminal_row_hashes(&mut hashes);
                let differ: Vec<usize> = (0..usize::from(rows)).filter(|&r| theirs[r] != hashes[r]).collect();
                println!("late {:.1} now {now_ms:.1} viewer cursor {at:?} daemon {:?} rows differ {differ:?} waiting {}", now_ms - waiting[0].0, sim.cursor_position(), waiting.len());
            }
            if let Some(at) = waiting.iter().rposition(|(_, target)| *target == state) {
                for (written, _) in waiting.drain(..=at) {
                    latencies.push(now_ms - written);
                }
            }
        }
        // The browser's digest rule: compared only at exactly its position,
        // waiting while ahead, dropped once passed.
        let arrived = std::mem::take(&mut viewer.digests);
        let position = (viewer.ack_generation, viewer.ack.largest());
        for body in deferred.take().into_iter().chain(arrived) {
            let generation = u32::from_be_bytes(body[0..4].try_into().expect("generation"));
            let up_to = u32::from_be_bytes(body[4..8].try_into().expect("seq"));
            if generation != viewer.ack_generation.max(1) && viewer.ack_generation != 0 {
                continue;
            }
            if up_to != position.1 {
                if merkur_client::viewer::display_serial_is_newer(up_to, position.1) {
                    deferred = Some(body);
                }
                continue;
            }
            let bad: Vec<u16> = body[10..]
                .chunks_exact(10)
                .filter_map(|entry| {
                    let row = u16::from_be_bytes([entry[0], entry[1]]);
                    let hash = u64::from_be_bytes(entry[2..10].try_into().expect("hash"));
                    (viewer.terminal_mut().row_hash(row) != hash).then_some(row)
                })
                .collect();
            if !bad.is_empty() {
                false_resyncs += usize::from(corrupted.is_none_or(|(_, row)| !bad.contains(&row)));
                resync_up += 4 + 6 + 2 * bad.len() + 21 + 4;
                resyncs.push((now_ms + one_way, generation, bad));
                sim.schedule_pty_write(one_way, Vec::new());
            }
        }
        while resyncs.first().is_some_and(|(at, ..)| *at <= now_ms) {
            let (_, generation, bad) = resyncs.remove(0);
            sim.deliver_resync(&peer, generation, &bad);
        }
        if corrupt_every > 0.0 {
            let viewer = viewers.viewer(&peer);
            if let Some((since, row)) = corrupted
                && viewer.terminal_mut().row_hash(row) == { sim.terminal_row_hashes(&mut hashes); hashes[usize::from(row)] }
            {
                heals.push(now_ms - since);
                corrupted = None;
            }
            if corrupted.is_none() && now_ms >= next_corrupt && now_ms * 1000.0 < last_us as f64 {
                corrupt_count += 1;
                next_corrupt = now_ms + corrupt_every;
                let row = u16::try_from((corrupt_count * 7) % usize::from(rows)).expect("row");
                viewer.terminal_mut().corrupt_cell_for_experiment(row, 3, '\u{2603}');
                corrupted = Some((now_ms, row));
            }
        }
        acks += usize::from(viewers.viewer(&peer).ack_pending);
        viewers.acknowledge(&mut sim);
        if woke.is_none() {
            if sim.has_pending_acks() || sim.has_pending_deliveries() || !resyncs.is_empty() {
                continue;
            }
            break;
        }
        steps += 1;
        assert!(steps < 20_000_000, "{} did not park", recording.name);
    }
    unhealed += usize::from(corrupted.is_some());
    sim.terminal_row_hashes(&mut hashes);
    let diverged = viewers.diverged_rows(&peer, &hashes).len();
    let splits: Vec<SealSplit> = SEAL_SPLITS.with_borrow_mut(std::mem::take);
    let (mut data, mut data_n, mut fec, mut fec_n, mut replica, mut replica_n) = (0, 0, 0, 0, 0, 0);
    let mut instants = std::collections::BTreeMap::<u64, usize>::new();
    let every = sim.wire().iter().map(|f| (f.metadata.role, f.len, f.at_ms)).chain(sim.dropped_wire().iter().map(|f| (f.metadata.role, f.len, -1.0)));
    for (role, len, at) in every {
        match role {
            SimDatagramRole::Data | SimDatagramRole::Probe => { data += len; data_n += 1; }
            SimDatagramRole::Repair => { fec += len; fec_n += 1; }
            SimDatagramRole::Replica => { replica += len; replica_n += 1; }
        }
        *instants.entry((at * 1000.0).to_bits()).or_default() += len;
    }
    let (mut ctrl, mut ctrl_n, mut commit, mut commit_n) = (0usize, 0usize, 0usize, 0usize);
    for frame in sim.reliable() {
        if frame.channel_id == CHANNEL_CTRL { ctrl += frame.len + 4; ctrl_n += 1; } else { commit += frame.len + 4; commit_n += 1; }
    }
    let sum = |f: fn(&SealSplit) -> usize| splits.iter().map(f).sum::<usize>();
    let (prefix, header, content) = (sum(|s| s.prefix), sum(|s| s.header), sum(|s| s.content));
    let forms: Vec<usize> = (0..6u8).map(|form| splits.iter().filter(|s| s.form == form).count()).collect();
    latencies.sort_by(f64::total_cmp);
    heals.sort_by(f64::total_cmp);
    let viewer = viewers.viewer(&peer);
    let line = format!(
        "{{\"name\":\"{}\",\"arms\":{},\"rtt\":{},\"loss\":{},\"seed\":{},\"writes\":{},\"keys\":{},\"data\":{data},\"data_n\":{data_n},\"prefix\":{prefix},\"header\":{header},\"tag\":{},\"content\":{content},\"probes\":{},\"rowless\":{},\"forms\":{forms:?},\"fec\":{fec},\"fec_n\":{fec_n},\"replica\":{replica},\"replica_n\":{replica_n},\"ctrl\":{ctrl},\"ctrl_n\":{ctrl_n},\"commit\":{commit},\"commit_n\":{commit_n},\"input_ack\":{input_ack_bytes},\"input_ack_n\":{},\"instants\":{},\"acks\":{acks},\"ack_up\":{},\"resync_up\":{resync_up},\"p50\":{:.2},\"p95\":{:.2},\"p99\":{:.2},\"max\":{:.2},\"shown\":{},\"unshown\":{},\"diverged\":{diverged},\"rejected\":{},\"unresolved\":{},\"dropped\":{},\"corrupted\":{corrupt_count},\"healed\":{},\"heal_p50\":{:.0},\"heal_max\":{:.0},\"unhealed\":{unhealed},\"false_resyncs\":{false_resyncs}}}",
        recording.name, merkur_codec::small::arms(), case.rtt_ms, case.loss, case.seed, recording.chunks.len(), recording.keys.len(),
        16 * splits.len(),
        splits.iter().filter(|s| s.probe).count(), splits.iter().filter(|s| s.rows == 0).count(),
        input_acks * 2, instants.len(), acks * (1 + 5 + 48 + 16),
        percentile(&latencies, 0.5), percentile(&latencies, 0.95), percentile(&latencies, 0.99), latencies.last().copied().unwrap_or(0.0),
        latencies.len(), waiting.len(), viewer.rejected, viewer.references_unresolved, sim.dropped_count(),
        heals.len(), percentile(&heals, 0.5), heals.last().copied().unwrap_or(0.0),
    );
    sim.terminal.shutdown_graphics().await;
    line
}

#[test]
#[ignore = "replays MERKUR_SMALL_DIR"]
fn small_census() {
    let recordings = recordings();
    let grid = std::env::var("MERKUR_SMALL_GRID").unwrap_or_else(|_| "74:0:1".into());
    let cases: Vec<(usize, Case)> = (0..recordings.len())
        .flat_map(|at| {
            grid.split(',').map(move |case| {
                let mut fields = case.split(':');
                let mut next = || fields.next().expect("rtt:loss:seed").parse::<f64>().expect("number");
                #[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss, reason = "small whole numbers")]
                (at, Case { rtt_ms: next(), loss: next() as u32, seed: 0x9e37_79b9u64.wrapping_mul(next() as u64 + 1) })
            })
        })
        .collect();
    let out = std::sync::Mutex::new(std::fs::File::options().create(true).append(true).open(std::env::var("MERKUR_SMALL_OUT").expect("MERKUR_SMALL_OUT")).expect("output"));
    let next = std::sync::atomic::AtomicUsize::new(0);
    let threads: usize = std::env::var("MERKUR_SMALL_THREADS").map_or(4, |v| v.parse().expect("threads"));
    std::thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(|| {
                let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime");
                while let Some((at, case)) = cases.get(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)) {
                    let line = runtime.block_on(replay(&recordings[*at], *case));
                    writeln!(out.lock().expect("output"), "{line}").expect("write");
                }
            });
        }
    });
}
