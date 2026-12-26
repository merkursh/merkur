//! Moving the prior toward row traffic. Nothing on a display path runs this:
//! `mz_train_model` in the dataplane's simulator replays recorded sessions
//! through the production daemon and hands every sent frame's symbol trace here.
//!
//! Training starts from the compiled-in model, not from nothing: the recordings
//! in reach cover fewer programs than the model has seen, and a table they never
//! touch keeps what it knows.
#![expect(
    clippy::indexing_slicing,
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss,
    clippy::expect_used,
    reason = "an offline training run over its own counts, whose tables fit the model \
              format by construction; a defect stops the run, never a session"
)]

use super::model::{FIELDS, KEYS, Prior, StaticModel, TableSet, field_of, static_model};
use super::nibble::{Cdf, PROB_SCALE};
use std::collections::BTreeMap;

/// Every rate accepted by the unchanged model reader.
const RATES: std::ops::RangeInclusive<u8> = 1..=8;
/// A table's frame boundary, outside its sixteen-symbol alphabet.
const RESET: u8 = 16;
/// High table first, then the sixteen low tables.
const TABLES: usize = 17;
/// How many symbols a compiled-in table counts as against the recordings'.
const MODEL_WEIGHT: f64 = 64.0;
/// The same for its field's tables, where a context gets its first set.
const FIELD_WEIGHT: f64 = 16.0;
/// Symbols one recording trains with, a frame counting one more; a longer one gives evenly
/// spaced frames. Without it the few recordings that print the most decide the model.
const RECORDING_SYMBOLS: usize = 30_000;
/// What a low table costs the model, in bits.
const LOW_TABLE_BITS: f64 = 32.0 * 8.0;

struct Samples {
    symbols: [Vec<u8>; TABLES],
    last_frame: [usize; TABLES],
}

impl Default for Samples {
    fn default() -> Self {
        Self {
            symbols: core::array::from_fn(|_| Vec::new()),
            last_frame: [usize::MAX; TABLES],
        }
    }
}

/// Symbol traces gathered from frames.
#[derive(Default)]
pub struct MzTrainer {
    frames: Vec<Vec<u32>>,
    /// Where the frames of the recording being replayed start.
    recording: usize,
}

/// `counts` with `smooth` symbols of `base`, on the coder's exact frequency scale.
fn normalize(counts: &[f64; 16], base: &Cdf, smooth: f64) -> Cdf {
    let base = base.freqs();
    let weights: [f64; 16] =
        core::array::from_fn(|s| counts[s] + f64::from(base[s]) / f64::from(PROB_SCALE) * smooth);
    let sum: f64 = weights.iter().sum();
    let spare = f64::from(PROB_SCALE - 16);
    let mut freqs = [0u16; 16];
    let mut have = 0u32;
    for (freq, weight) in freqs.iter_mut().zip(weights) {
        *freq = 1 + (weight / sum * spare).floor() as u16;
        have += u32::from(*freq);
    }
    let top = (0..16)
        .max_by(|&a, &b| weights[a].total_cmp(&weights[b]).then(b.cmp(&a)))
        .unwrap_or(0);
    freqs[top] += (PROB_SCALE - have) as u16;
    Cdf::from_freqs(&freqs)
}

fn table_cost(symbols: &[u8], initial: Cdf, rate: u8) -> f64 {
    let mut table = initial;
    let mut bits = 0.0;
    for &s in symbols {
        if s == RESET {
            table = initial;
        } else {
            bits += f64::from(super::nibble::PROB_BITS)
                - f64::from(table.start_freq(usize::from(s)).1).log2();
            table.update(usize::from(s), u32::from(rate));
        }
    }
    bits
}

/// Bits a symbol drawn from `old` costs from `new`.
fn cross_cost(old: &Cdf, new: &Cdf) -> f64 {
    let scale = f64::from(PROB_SCALE);
    old.freqs()
        .iter()
        .zip(new.freqs())
        .map(|(&old, new)| -f64::from(old) / scale * (f64::from(new) / scale).log2())
        .sum()
}

/// A full set's table: its high one, then its sixteen low ones.
fn table_of(set: &TableSet, t: usize) -> Cdf {
    if t == 0 {
        set.hi
    } else {
        set.lo[t - 1].expect("a full set")
    }
}

/// `old`, a full set, moved toward `samples`, its tables counting as `weight` symbols each.
///
/// A table starts a frame and is then updated by every symbol, so a symbol's evidence goes to
/// the starting table by the share of its probability that table still supplies. The integer
/// update prices every candidate; only a measured improvement is retained.
fn adapt(samples: &[&Samples], old: &TableSet, weight: f64) -> TableSet {
    let mut best = (f64::INFINITY, *old);
    for rate in RATES {
        let decay = 1.0 - 1.0 / f64::from(1u32 << rate);
        let mut set = TableSet { rate, ..*old };
        // Another rate has to save a bit for every symbol the old one counts as.
        let mut total = if rate == old.rate { 0.0 } else { weight };
        for t in 0..TABLES {
            let base = table_of(old, t);
            let base_freqs = base.freqs();
            let price = |initial: Cdf| -> f64 {
                samples
                    .iter()
                    .map(|sample| table_cost(&sample.symbols[t], initial, rate))
                    .sum::<f64>()
                    + weight * cross_cost(&base, &initial)
            };
            let mut top = (price(base), base);
            let mut initial = base;
            let seen = samples.iter().any(|sample| !sample.symbols[t].is_empty());
            for _ in 0..if seen { 10 } else { 0 } {
                let freqs = initial.freqs();
                let mut expected: [f64; 16] = core::array::from_fn(|s| {
                    weight * f64::from(base_freqs[s]) / f64::from(PROB_SCALE)
                });
                for sample in samples {
                    let (mut table, mut share) = (initial, 1.0);
                    for &s in &sample.symbols[t] {
                        if s == RESET {
                            (table, share) = (initial, 1.0);
                        } else {
                            let s = usize::from(s);
                            expected[s] +=
                                share * f64::from(freqs[s]) / f64::from(table.start_freq(s).1);
                            table.update(s, u32::from(rate));
                            share *= decay;
                        }
                    }
                }
                initial = normalize(&expected, &base, 0.5);
                let bits = price(initial);
                if bits >= top.0 {
                    break;
                }
                top = (bits, initial);
            }
            total += top.0;
            if t == 0 {
                set.hi = top.1;
            } else {
                set.lo[t - 1] = Some(top.1);
            }
        }
        if total < best.0 {
            best = (total, set);
        }
    }
    best.1
}

fn set_bytes(set: &TableSet) -> usize {
    4 + 1 + 32 + 2 + 32 * set.lo.iter().flatten().count()
}

impl MzTrainer {
    /// Add one frame's symbol trace.
    pub fn add_trace(&mut self, trace: &[u32]) {
        if !trace.is_empty() {
            self.frames.push(trace.to_vec());
        }
    }

    /// The recording whose frames these were is over: keep its share of them.
    pub fn end_recording(&mut self) {
        let frames = self.frames.split_off(self.recording);
        let symbols: usize = frames.iter().map(|frame| frame.len() + 1).sum();
        let share = (RECORDING_SYMBOLS as f64 / symbols as f64).min(1.0);
        let mut due = 0.0;
        self.frames.extend(frames.into_iter().filter(|_| {
            due += share;
            let taken = due >= 1.0;
            if taken {
                due -= 1.0;
            }
            taken
        }));
        self.recording = self.frames.len();
    }

    /// Every context's symbols, table by table.
    fn samples(&self) -> BTreeMap<u32, Samples> {
        let mut per_key: BTreeMap<u32, Samples> = BTreeMap::new();
        for (frame_index, frame) in self.frames.iter().enumerate() {
            for &entry in frame {
                let key = entry >> 9;
                if key as usize >= KEYS {
                    continue;
                }
                let t = if entry >> 8 & 1 == 0 {
                    0
                } else {
                    1 + (entry >> 4 & 15) as usize
                };
                let sample = per_key.entry(key).or_default();
                if sample.last_frame[t] != frame_index {
                    sample.last_frame[t] = frame_index;
                    sample.symbols[t].push(RESET);
                }
                sample.symbols[t].push((entry & 15) as u8);
            }
        }
        per_key
    }

    /// The model data for `model_data.rs`: the compiled-in model moved toward the recordings.
    /// Every context it has a set for keeps one; another gets one if it saves the recordings
    /// more than it adds to the model.
    pub fn model_data(&self) -> Vec<u8> {
        let old = static_model();
        let mut per_key = self.samples();
        for key in (0..KEYS as u32).filter(|&key| old.context(key).is_some()) {
            per_key.entry(key).or_default();
        }
        let fields: Vec<TableSet> = (0..FIELDS)
            .map(|field| {
                let samples: Vec<_> = per_key
                    .iter()
                    .filter(|(key, _)| field_of(**key) == field && old.context(**key).is_none())
                    .map(|(_, sample)| sample)
                    .collect();
                adapt(&samples, old.field(field), MODEL_WEIGHT)
            })
            .collect();
        let mut contexts = Vec::new();
        for (&key, sample) in &per_key {
            let field = &fields[field_of(key)];
            // What low table `h` of `set` saves over the field's at the set's rate, and its cost.
            let low = |set: &TableSet, h: usize| {
                let own = table_cost(&sample.symbols[h + 1], table_of(set, h + 1), set.rate);
                let shared = table_cost(&sample.symbols[h + 1], table_of(field, h + 1), set.rate);
                (shared - own, own, shared)
            };
            if let Some(held) = old.context(key) {
                let full = TableSet {
                    lo: core::array::from_fn(|h| Some(*old.lo(key, h))),
                    ..*held
                };
                let mut set = adapt(&[sample], &full, MODEL_WEIGHT);
                let kept: [bool; 16] = core::array::from_fn(|h| {
                    held.lo[h].is_some() || low(&set, h).0 > LOW_TABLE_BITS
                });
                for (lo, _) in set.lo.iter_mut().zip(kept).filter(|&(_, kept)| !kept) {
                    *lo = None;
                }
                contexts.push((key, set));
                continue;
            }
            let full = adapt(&[sample], field, FIELD_WEIGHT);
            let mut set = full;
            let mut bits = table_cost(&sample.symbols[0], full.hi, full.rate);
            for (h, lo) in set.lo.iter_mut().enumerate() {
                let (saved, own, shared) = low(&full, h);
                if saved > LOW_TABLE_BITS {
                    bits += own;
                } else {
                    *lo = None;
                    bits += shared;
                }
            }
            let shared: f64 = (0..TABLES)
                .map(|t| table_cost(&sample.symbols[t], table_of(field, t), field.rate))
                .sum();
            if shared - bits > (set_bytes(&set) * 8) as f64 {
                contexts.push((key, set));
            }
        }
        StaticModel::write(&fields, &contexts)
    }

    /// `model_data.rs` for `data`.
    pub fn model_source(data: &[u8]) -> String {
        let mut source = String::from(
            "// Generated by `mz_train_model` in apps/daemon/dataplane/src/display/small_updates.rs; do not edit.\n\
             //\n\
             // The MZ prior: a u32 context count, the field table sets, then each context's u32 key and\n\
             // table set in key order. A table set is its u8 rate, its high table's 16 little-endian u16\n\
             // frequencies, a u16 mask of the low tables it has, and each such low table's 16.\n\n\
             pub(super) static MODEL: &[u8] = b\"\\\n",
        );
        for chunk in data.chunks(32) {
            for byte in chunk {
                source.push_str(&format!("\\x{byte:02x}"));
            }
            source.push_str("\\\n");
        }
        source.push_str("\";\n");
        source
    }
}
