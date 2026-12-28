//! Learn the trained contexts and weights from recorded sessions.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines,
    reason = "one offline training run over its own counts, whose tables fit the model"
)]

use super::arena::Undo;
use super::coder::Follow;
use super::predict::{Learned, ONE, Trained, alone_place, line_place, pack};
use super::screen::Item;
use super::walk::{Model, Rows, Shown, WORTHS};

/// One sent frame.
#[derive(Clone)]
pub struct Frame {
    pub shown: Shown,
    pub rows: Rows,
}

/// Parse a frame's row-layout bytes.
pub fn frame(shown: Shown, bytes: &[u8], count: u16) -> Option<Frame> {
    let mut rows = Rows::default();
    super::layout::parse(bytes, count, &mut rows)?;
    let mut back = Vec::new();
    super::layout::print(&rows, &mut back);
    assert_eq!(back, bytes, "a layout has one form");
    let _: Option<Item> = None;
    Some(Frame { shown, rows })
}

/// The most row-layout bytes one recording teaches.
const RECORDING_BYTES: usize = 600_000;

fn follow(model: &mut Model, frames: &[Frame], cost: &mut f64) {
    let mut spent = 0;
    for frame in frames {
        if spent > RECORDING_BYTES {
            break;
        }
        let mut rows = frame.rows.clone();
        let count = rows.entries.len() as u16;
        model
            .frame(&mut Follow, &frame.shown, count, &mut rows, |_, _| ())
            .expect("a parsed frame");
        model.settle(&rows);
        model.p.arena.commit(&mut Undo::default());
        spent += rows.items.len() * 5;
    }
    *cost += std::mem::take(&mut model.p.cost);
}

/// Learn from `sessions` in the order given: `passes` over all, then the `slots` best contexts,
/// then `settling` passes that fit the weights to those.
pub fn train(
    sessions: &[Vec<Frame>],
    passes: u32,
    settling: u32,
    alone: usize,
    line_bytes: usize,
) -> Trained {
    let blank: &'static Trained = Box::leak(Box::new(Trained {
        alone: &[],
        buckets: &[],
        lines: &[],
        weights: &[],
    }));
    let mut model = Model::new(blank);
    model.fill(ONE / 10 * 3);
    let mut learned = Learned::default();
    for pass in 0..passes {
        learned.slots.clear();
        learned.gain = pass + 1 == passes;
        let mut cost = 0.0;
        for session in sessions {
            let mut next = Model::new(blank);
            next.carry(&model);
            next.p.step = (480 / (1 + 2 * pass)).cast_signed();
            next.p.learned = Some(learned);
            follow(&mut next, session, &mut cost);
            learned = next.p.learned.take().expect("just put there");
            model = next;
        }
        eprintln!(
            "pass {pass}: {:.0} bytes, {} contexts",
            cost / 8.0,
            learned.slots.len()
        );
    }
    let mut table = vec![0u16; alone];
    let mut held: Vec<_> = learned
        .slots
        .iter()
        .filter(|(_, held)| held.2 > 0.0)
        .map(|(&key, &held)| (key, held))
        .collect();
    held.sort_by(|a, b| b.1.2.total_cmp(&a.1.2).then(a.0.cmp(&b.0)));
    let mut kept = 0;
    for &((line, _), (p, n, _)) in held.iter().filter(|held| held.0.1 == 0) {
        let (group, check) = alone_place(line, alone);
        if let Some(at) = (group..group + 4).find(|&at| table[at] == 0) {
            table[at] = (check << 7) as u16 | u16::from(pack(p, n));
            kept += 1;
        }
    }
    let mut by_line: std::collections::BTreeMap<u32, Vec<(u8, u8, f32)>> =
        std::collections::BTreeMap::new();
    for &((line, node), (p, n, gain)) in held.iter().filter(|held| held.0.1 != 0) {
        by_line
            .entry(line)
            .or_default()
            .push((node, pack(p, n), gain));
    }
    // Each slot has to be worth its byte, each line its four more.
    let chosen = |least: f32| -> Vec<(u32, Vec<(u8, u8)>)> {
        by_line
            .iter()
            .filter_map(|(&line, nodes)| {
                let mut nodes: Vec<_> = nodes
                    .iter()
                    .filter(|node| node.2 > least)
                    .copied()
                    .collect();
                nodes.sort_by_key(|node| node.0);
                let gain: f32 = nodes.iter().map(|node| node.2 - least).sum();
                (gain > 4.0 * least)
                    .then(|| (line, nodes.iter().map(|node| (node.0, node.1)).collect()))
            })
            .collect()
    };
    let (mut low, mut high) = (0.0f32, 1000.0f32);
    for _ in 0..30 {
        let middle = (low + high) / 2.0;
        let bytes: usize = chosen(middle).iter().map(|line| 4 + line.1.len()).sum();
        if bytes > line_bytes {
            low = middle
        } else {
            high = middle
        }
    }
    let chosen = chosen(high);
    let count = chosen.len().div_ceil(2);
    let mut buckets = vec![Vec::new(); count];
    for (line, nodes) in &chosen {
        let (bucket, check) = line_place(*line, count);
        buckets[bucket].extend_from_slice(&check.to_le_bytes());
        buckets[bucket].extend_from_slice(
            &nodes
                .iter()
                .fold(0u16, |all, node| all | 1 << node.0)
                .to_le_bytes(),
        );
        buckets[bucket].extend(nodes.iter().map(|node| node.1));
    }
    let mut starts = vec![0u16];
    let mut lines = Vec::new();
    for bucket in buckets {
        lines.extend(bucket);
        starts.push(u16::try_from(lines.len()).expect("within 64 KiB"));
    }
    eprintln!(
        "alone {kept}, lines {} of {} bytes, buckets {count}, least gain {high:.2} bits",
        chosen.len(),
        lines.len()
    );
    let (alone, buckets, lines): (&'static [u16], &'static [u16], &'static [u8]) =
        (table.leak(), starts.leak(), lines.leak());
    let trained: &'static Trained = Box::leak(Box::new(Trained {
        alone,
        buckets,
        lines,
        weights: &[],
    }));
    for pass in 0..settling {
        for session in sessions {
            let mut next = Model::new(trained);
            next.carry(&model);
            next.p.step = (120 / (1 + 2 * pass)).cast_signed().max(16);
            let mut cost = 0.0;
            follow(&mut next, session, &mut cost);
            model = next;
        }
    }
    let mut weights: Vec<i8> = model
        .weights()
        .iter()
        .map(|&weight| ((i32::from(weight) + i32::from(ONE) / 64) >> 8).clamp(-128, 127) as i8)
        .collect();

    let worths = model.worths();
    debug_assert_eq!(worths.len(), WORTHS);
    weights.extend(
        worths
            .iter()
            .map(|worth| ((worth & 0xffff) >> 8) as i32 - 128)
            .map(|worth| worth as i8),
    );
    Trained {
        alone,
        buckets,
        lines,
        weights: weights.leak(),
    }
}

/// What a session costs, each frame coded against what was sent `delay` before it: for each
/// frame its bytes, and how long coding, reading and following took in nanoseconds.
pub fn replay(
    trained: &'static Trained,
    frames: &[(f64, Frame)],
    delay: f64,
    step: i32,
) -> Vec<(usize, u64, u64, u64)> {
    use std::time::Instant;
    let mut model = Model::new(trained);
    model.p.step = 0;
    let mut kept = 0;
    let (mut ranges, mut scratch, mut out) = (Vec::new(), Vec::new(), Vec::new());
    let mut results: Vec<(usize, u64, u64, u64)> = Vec::new();
    let mut read = Rows::default();
    for (at, frame) in frames {
        while let Some((sent, old)) = frames.get(kept)
            && sent + delay <= *at
        {
            let started = Instant::now();
            model.p.step = step;
            let mut rows = old.rows.clone();
            model
                .frame(
                    &mut Follow,
                    &old.shown,
                    rows.entries.len() as u16,
                    &mut rows,
                    |_, _| (),
                )
                .expect("sent");
            model.settle(&rows);
            model.p.arena.commit(&mut Undo::default());
            model.p.step = 0;
            results[kept].3 = started.elapsed().as_nanos() as u64;
            kept += 1;
        }
        let mut rows = frame.rows.clone();
        let count = rows.entries.len() as u16;
        ranges.clear();
        out.clear();
        let started = Instant::now();
        model
            .frame(
                &mut super::coder::Write {
                    ranges: &mut ranges,
                    since: (u16::MAX, u16::MAX),
                },
                &frame.shown,
                count,
                &mut rows,
                |_, _| (),
            )
            .expect("parsed");
        super::coder::code(
            &ranges,
            &[ranges.len() as u32],
            &mut [super::frame::MzRowCost::default()],
            &mut scratch,
            &mut out,
        );
        model.p.arena.roll_back();
        let coded = started.elapsed().as_nanos() as u64;
        DECISIONS.fetch_add(ranges.len() as u64, std::sync::atomic::Ordering::Relaxed);
        CODING.fetch_add(coded, std::sync::atomic::Ordering::Relaxed);
        read.clear();
        let started = Instant::now();
        let mut io = super::coder::Read::new(&out).expect("a state");
        model
            .frame(&mut io, &frame.shown, count, &mut read, |_, _| ())
            .expect("coded");
        assert!(io.finished());
        model.p.arena.roll_back();
        let took = started.elapsed().as_nanos() as u64;
        assert_eq!(read.items, frame.rows.items);
        assert_eq!(read.entries, frame.rows.entries);
        // The state's leading zero bytes are not sent.
        let bytes = out.len() - out.iter().take(3).take_while(|&&byte| byte == 0).count();
        results.push((bytes, coded, took, 0));
    }
    results
}

pub static DECISIONS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
pub static CODING: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Code one frame over and over: nanoseconds a decision, decisions, bytes, contexts a decision.
pub fn bench(trained: &'static Trained, frame: &Frame) -> (f64, usize, usize, f64, f64) {
    let mut model = Model::new(trained);
    let (mut ranges, mut scratch, mut out) = (Vec::new(), Vec::new(), Vec::new());
    let count = frame.rows.entries.len() as u16;
    let mut rows = frame.rows.clone();
    let started = std::time::Instant::now();
    for _ in 0..200 {
        ranges.clear();
        out.clear();
        model
            .frame(
                &mut super::coder::Write {
                    ranges: &mut ranges,
                    since: (u16::MAX, u16::MAX),
                },
                &frame.shown,
                count,
                &mut rows,
                |_, _| (),
            )
            .expect("parsed");
        super::coder::code(
            &ranges,
            &[ranges.len() as u32],
            &mut [super::frame::MzRowCost::default()],
            &mut scratch,
            &mut out,
        );
        model.p.arena.roll_back();
    }
    let coded = started.elapsed().as_nanos() as f64 / 200.0;
    let started = std::time::Instant::now();
    let mut read = Rows::default();
    for _ in 0..200 {
        read.clear();
        let mut io = super::coder::Read::new(&out).expect("a state");
        model
            .frame(&mut io, &frame.shown, count, &mut read, |_, _| ())
            .expect("coded");
        model.p.arena.roll_back();
    }
    let took = started.elapsed().as_nanos() as f64 / 200.0;
    (
        coded / 1e3,
        ranges.len(),
        out.len(),
        coded / ranges.len() as f64,
        took / 1e3,
    )
}

pub fn print_rows(frame: &Frame, out: &mut Vec<u8>) {
    super::layout::print(&frame.rows, out);
}

/// `model_data.rs` for what was learnt.
pub fn model_source(trained: &Trained) -> String {
    use std::fmt::Write as _;
    fn rows<T: std::fmt::Display>(out: &mut String, name: &str, values: &[T]) {
        writeln!(out, "    {name}: &[").expect("a string takes writes");
        for values in values.chunks(24) {
            let values: Vec<String> = values.iter().map(ToString::to_string).collect();
            writeln!(out, "        {},", values.join(", ")).expect("a string takes writes");
        }
        out.push_str("    ],\n");
    }
    let mut out = String::from(
        "// Generated by `mz_train_model` from `experiments/small-updates/training`; do not edit.\n\n\
         pub(super) static TRAINED: super::predict::Trained = super::predict::Trained {\n",
    );
    rows(&mut out, "alone", trained.alone);
    rows(&mut out, "buckets", trained.buckets);
    rows(&mut out, "lines", trained.lines);
    rows(&mut out, "weights", trained.weights);
    out.push_str("};\n");
    out
}
