//! One binary decision at a time: what each context has seen, mixed into one probability.
//!
//! Integers and basic float operations only, so the daemon and the browser compute the same bit.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_sign_loss,
    clippy::expect_used,
    clippy::indexing_slicing,
    reason = "probabilities, counts and weights keep their packed widths, and every table is as long as the bits that index it"
)]

use super::arena::{Arena, LINE};
use std::sync::LazyLock;

/// Probability precision of the coder.
pub(super) const PROB_BITS: u32 = 15;
/// Weights of one selector, one for each input of a decision.
pub(super) const INPUTS: usize = 4;
/// Words they take, two to a word.
pub(super) const SET: usize = INPUTS / 2;
/// One weight unit. A weight stays below four.
pub(super) const ONE: i16 = 1 << 13;
/// The most a context counts, past which it forgets at a fixed rate.
const LIMIT: u32 = 20;
/// The same for a slot of a line, which holds less.
const LINE_LIMIT: u32 = 7;
/// What a trained context that was seen often counts, until it is seen here.
const SETTLED: u32 = 31;

/// How a decision's value is told: given and written, or read.
pub(super) trait Io {
    /// Whether values are read, not given.
    const READS: bool;
    /// Whether nothing is told: the walk is taken for what it teaches.
    const FOLLOWS: bool = false;
    /// A decision that is true with probability `p / 2^15`.
    fn bit(&mut self, p: u32, value: bool) -> bool;
    /// The lowest column the cursor stood in since the model's copy of a row went out: of the
    /// cursor's row, or of the one above. Who knows it is who writes.
    fn since(&self, _cursors: bool) -> u16 {
        u16::MAX
    }
    /// `bits` even bits.
    fn even(&mut self, bits: u32, value: u32) -> u32 {
        let mut out = 0;
        for at in (0..bits).rev() {
            out = out << 1 | u32::from(self.bit(1 << (PROB_BITS - 1), value >> at & 1 == 1));
        }
        out
    }
    /// Up to 14 even bits in one step.
    fn flat(&mut self, bits: u32, value: u32) -> u32;
    /// One of sixteen, by where each starts.
    fn symbol(&mut self, table: &super::shade::Table, value: usize) -> usize;
}

/// `e^x` from basic operations, which every target rounds alike.
fn exp(x: f64) -> f64 {
    let (mut term, mut sum) = (1.0, 1.0);
    for n in 1..24 {
        term *= x / 16.0 / f64::from(n);
        sum += term;
    }
    let sum = sum * sum;
    let sum = sum * sum;
    let sum = sum * sum;
    sum * sum
}

/// Half the span of the logistic domain, in its 1/256 units.
const SPAN: i32 = 2560;

struct Curves {
    /// Probability of 2^16 by logit.
    squash: Vec<u16>,
    /// Logit by the high 12 bits of a 16-bit probability.
    stretch: Vec<i16>,
    /// 65536 / (n + 1.6) by count.
    rate: [i32; 32],
    /// A trained slot's low 7 bits as a slot of the session's, then no slot at all.
    trained: [u32; 256],
}

static CURVES: LazyLock<Curves> = LazyLock::new(|| {
    let squash: Vec<u16> = (-SPAN..SPAN)
        .map(|at| (65536.0 / (1.0 + exp(-f64::from(at) / 256.0))) as u16)
        .collect();
    let mut stretch = Vec::with_capacity(4096);
    let mut at = 0usize;
    for p in 0..4096u32 {
        while squash
            .get(at)
            .is_some_and(|&reached| u32::from(reached) < p * 16 + 8)
        {
            at += 1;
        }
        stretch.push((at as i32 - SPAN) as i16);
    }
    // What has no slot says nothing.
    stretch[2048] = 0;
    let rate = std::array::from_fn(|n| (65536.0 / (n as f64 + 1.6)) as i32);
    let trained = std::array::from_fn(|code| {
        if code >= 128 {
            return NOTHING;
        }
        let logit = ((code & 31) as i32 * 2 - 31) * LOGIT_STEP / 2;
        u32::from(squash[(logit + SPAN) as usize]) | TRAINED_COUNT[code >> 5] << 16
    });
    Curves {
        squash,
        stretch,
        rate,
        trained,
    }
});

#[inline(always)]
pub(super) const fn hash(a: u32, b: u32) -> u32 {
    (a.rotate_left(7) ^ b).wrapping_mul(0x9e37_79b1)
}

/// What one value depends on: a hash for each thing.
pub(super) type Contexts<const N: usize> = [u32; N];

/// `contexts!(salt; [a, b], [c])`: a context for each bracket.
macro_rules! contexts {
    ($salt:expr; $([$($part:expr),+]),+ $(,)?) => {{
        let mut at = ($salt as u32) << 8;
        [$({
            at += 1;
            let mut mixed = at;
            $( mixed = $crate::mz::predict::hash(mixed, $part as u32); )+
            mixed
        }),+]
    }};
}
pub(super) use contexts;

/// What training leaves both ends with.
pub struct Trained {
    /// Slots of decisions that stand alone: probability, count and check in 16 bits.
    pub alone: &'static [u16],
    /// Where each bucket of `lines` starts, and where the last ends.
    pub buckets: &'static [u16],
    /// Lines of slots: a check, which nodes follow, then a byte for each.
    pub lines: &'static [u8],
    /// Every selector's weights, a signed 1/32 each, then what each predictor's record is worth.
    pub weights: &'static [i8],
}

/// A trained slot: 9 bits of check, 2 of count, 5 of logit.
const CHECK: u32 = 9;
/// A slot nothing was seen in.
const NOTHING: u32 = 32768;
const TRAINED_COUNT: [u32; 4] = [2, 6, 18, SETTLED];
/// Slots of one hash's group.
const WAYS: usize = 4;

/// The step of a trained slot's 5-bit logit.
const LOGIT_STEP: i32 = 112;

/// Probability and count of a trained slot, in 7 bits.
pub(super) fn pack(p: u32, n: u32) -> u8 {
    let logit = i32::from(CURVES.stretch[(p >> 4) as usize & 4095]);
    let code = (logit + 16 * LOGIT_STEP)
        .div_euclid(LOGIT_STEP)
        .clamp(0, 31) as u8;
    let count = match n {
        0..=3 => 0,
        4..=11 => 1,
        12..=25 => 2,
        _ => 3,
    };
    count << 5 | code
}

/// Two slots of a line that saw nothing.
const NOTHING_YET: u32 = 0x8000_8000;

/// A slot as a line keeps it: 13 bits of probability, 3 of count.
#[inline(always)]
const fn narrow(slot: u32) -> u16 {
    let (p, n) = (slot & 0xffff, slot >> 16);
    let p = if p >= 0xfffc { 0x1fff } else { (p + 4) >> 3 };
    (p << 3 | if n > LINE_LIMIT { LINE_LIMIT } else { n }) as u16
}

/// A line's slot as others are.
#[inline(always)]
const fn wide(slot: u16) -> u32 {
    slot as u32 & 0xfff8 | (slot as u32 & 7) << 16
}

#[inline(always)]
const fn line_check(line: u32) -> u16 {
    (line ^ line >> 7) as u16
}

/// Where a trained slot goes: its group, and its check.
#[inline(always)]
pub(super) fn alone_place(line: u32, slots: usize) -> (usize, u32) {
    let groups = slots / WAYS;
    let check = (line ^ line >> 11) & ((1 << CHECK) - 1);
    (
        ((u64::from(line) * groups as u64) >> 32) as usize * WAYS,
        if check == 0 { 1 } else { check },
    )
}

/// Where a trained line goes: its bucket, and its check.
#[inline(always)]
pub(super) fn line_place(line: u32, buckets: usize) -> (usize, u16) {
    (
        ((u64::from(line) * buckets as u64) >> 32) as usize,
        (line ^ line >> 16) as u16,
    )
}

/// The check of a session's slot, never zero, which is an empty slot's.
#[inline(always)]
const fn own_check(line: u32) -> u32 {
    let check = line >> 6 & 0x7ff;
    if check == 0 { 1 } else { check }
}

/// What training records of every context, in place of the two tables.
#[derive(Default)]
pub(super) struct Learned {
    pub(super) slots: std::collections::HashMap<
        (u32, u8),
        (u32, u32, f32),
        std::hash::BuildHasherDefault<PairHasher>,
    >,
    pub(super) gain: bool,
}

#[derive(Default)]
pub(super) struct PairHasher(u64);
impl std::hash::Hasher for PairHasher {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, _: &[u8]) {}
    fn write_u32(&mut self, value: u32) {
        self.0 = (self.0 ^ u64::from(value)).wrapping_mul(0x9e37_79b9_7f4a_7c15);
        self.0 ^= self.0 >> 29;
    }
    fn write_u8(&mut self, value: u8) {
        self.write_u32(value.into());
    }
}

pub(super) struct Predictor {
    pub(super) arena: Arena,
    pub(super) trained: &'static Trained,
    curves: &'static Curves,
    /// The step weights learn at, 2^-23 of a unit of error times input; zero leaves them.
    pub(super) step: i32,
    pub(super) learned: Option<Learned>,
    pub(super) cost: f64,
}

/// The arena's first words are lines of slots, a check and one for each of a nibble's 15
/// decisions; then come slots of decisions that stand alone; then weights.
const LINES: usize = 1 << LINE_BITS;
const LINE_BITS: u32 = 13;
const ALONE: usize = LINES * LINE;
const ALONES: usize = 1 << 15;
pub(super) const WEIGHTS: usize = ALONE + ALONES;

/// Which weights a decision uses: a set, and a second one half and half with it.
pub(super) type Sets = (usize, usize);

/// Lines that say nothing, under a check a context can have: nothing is what they say of it.
pub(super) fn clear(words: &mut [u32]) {
    for word in words.iter_mut().take(LINES * LINE) {
        *word = NOTHING_YET;
    }
}

impl Predictor {
    pub(super) fn new(trained: &'static Trained) -> Self {
        Self {
            arena: Arena::new(),
            trained,
            curves: &CURVES,
            step: 0,
            learned: None,
            cost: 0.0,
        }
    }

    /// What training saw of a decision that stands alone, as a slot.
    #[inline(always)]
    fn trained(&self, line: u32) -> u32 {
        let (group, check) = alone_place(line, self.trained.alone.len());
        // The lane whose check it is, if any: its low 7 bits, else past them.
        let mut code = 128u32;
        if let Some(lanes) = self
            .trained
            .alone
            .get(group..)
            .and_then(|rest| rest.first_chunk::<WAYS>())
        {
            for &lane in lanes {
                let lane = u32::from(lane);
                code = std::hint::select_unpredictable(lane >> 7 == check, lane & 127, code);
            }
        }
        self.curves.trained[(code & 255) as usize]
    }

    /// The slots training left `line`, whose tag is `tag`.
    #[inline]
    fn trained_line(&self, line: u32) -> [u32; LINE] {
        let mut slots = [NOTHING_YET; LINE];
        slots[0] = u32::from(line_check(line)) | NOTHING_YET & !0xffff;
        let buckets = self.trained.buckets;
        let (bucket, check) = line_place(line, buckets.len().saturating_sub(1));
        let (Some(&from), Some(&to)) = (buckets.get(bucket), buckets.get(bucket + 1)) else {
            return slots;
        };
        let mut rest = self
            .trained
            .lines
            .get(from.into()..to.into())
            .unwrap_or(&[]);
        while let Some((&[check_low, check_high, nodes_low, nodes_high], values)) =
            rest.split_first_chunk()
        {
            let mut nodes = u16::from_le_bytes([nodes_low, nodes_high]);
            if u16::from_le_bytes([check_low, check_high]) == check {
                for &value in values {
                    if nodes == 0 {
                        break;
                    }
                    let node = nodes.trailing_zeros() as usize & 15;
                    let shift = node % 2 * 16;
                    slots[node / 2] = slots[node / 2] & !(0xffff << shift)
                        | u32::from(narrow(self.curves.trained[usize::from(value)])) << shift;
                    nodes &= nodes - 1;
                }
                break;
            }
            rest = values.get(nodes.count_ones() as usize..).unwrap_or(&[]);
        }
        slots
    }

    #[inline(always)]
    fn weights(&self, set: usize) -> [i16; INPUTS] {
        let at = WEIGHTS + set * SET;
        let words: [u32; SET] = std::array::from_fn(|by| self.arena.get(at + by));
        std::array::from_fn(|lane| (words[lane / 2] >> (lane % 2 * 16)) as u16 as i16)
    }

    /// Mix what the contexts have seen: each one's logit, and the probability all come to.
    #[inline(always)]
    fn mix<const N: usize>(&self, (set, other): Sets, seen: &[u32; N]) -> ([i16; N], u32) {
        let inputs: [i16; N] =
            std::array::from_fn(|i| self.curves.stretch[(seen[i] >> 4 & 4095) as usize]);
        let (one, two) = (self.weights(set), self.weights(other));
        let sum = (0..N)
            .map(|i| i32::from(inputs[i]) * (i32::from(one[i]) + i32::from(two[i])))
            .sum();
        (inputs, self.chance(sum))
    }

    /// The probability a sum of weighted inputs comes to.
    #[inline(always)]
    fn chance(&self, sum: i32) -> u32 {
        let logit = (sum >> 14).clamp(-SPAN, SPAN - 1);
        (u32::from(self.curves.squash[(logit + SPAN) as usize]) >> 1).clamp(4, (1 << PROB_BITS) - 4)
    }

    /// `seen` after `value`, without a check.
    #[inline(always)]
    fn after(&self, seen: u32, value: bool) -> u32 {
        let target = if value { 65535 } else { 0 };
        let (p, n) = ((seen & 0xffff).cast_signed(), seen >> 16 & 31);
        let p = p + (((target - p) * self.curves.rate[n as usize]) >> 16);
        p.cast_unsigned() | (n + 1).min(LIMIT) << 16
    }

    /// Move the weights that spoke.
    #[inline]
    fn teach<const N: usize>(
        &mut self,
        (set, other): Sets,
        inputs: &[i16; N],
        p: u32,
        value: bool,
    ) {
        let error = (((i32::from(value) << PROB_BITS) - p.cast_signed()) * self.step) >> 8;
        // Training's steps, of up to 480, fit as well.
        let mut by = [0; INPUTS];
        for i in 0..N {
            by[i] = ((error * i32::from(inputs[i]) + (1 << 14)) >> 15) as i16;
        }
        for set in [set, other].into_iter().take(1 + usize::from(set != other)) {
            let weights = self.weights(set);
            let weights: [i16; INPUTS] = std::array::from_fn(|i| weights[i].saturating_add(by[i]));
            for (by, pair) in weights.as_chunks::<2>().0.iter().enumerate() {
                self.arena.set(
                    WEIGHTS + set * SET + by,
                    u32::from(pair[0] as u16) | u32::from(pair[1] as u16) << 16,
                );
            }
        }
    }

    /// Decide `value` in `contexts`, a decision of its own.
    #[inline]
    pub(super) fn bit<I: Io, const N: usize>(
        &mut self,
        io: &mut I,
        sets: Sets,
        contexts: &Contexts<N>,
        value: bool,
    ) -> bool {
        if self.learned.is_some() {
            return self.learn(io, sets, contexts, 0, value);
        }
        let mut at = [0usize; N];
        let mut seen = [0u32; N];
        for i in 0..N {
            let line = contexts[i];
            let first = ALONE + (line >> 17) as usize;
            let second = first ^ 1;
            let (one, two) = (self.arena.get(first), self.arena.get(second));
            let check = own_check(line);
            let (is_one, is_two) = (one >> 21 == check, two >> 21 == check);
            let fewer = if one >> 16 & 31 <= two >> 16 & 31 {
                first
            } else {
                second
            };
            at[i] = if is_one {
                first
            } else if is_two {
                second
            } else {
                fewer
            };
            seen[i] = if is_one {
                one
            } else if is_two {
                two
            } else {
                self.trained(line)
            };
        }
        let (inputs, p) = self.mix(sets, &seen);
        let value = io.bit(p, value);
        self.arena.reserve();
        for i in 0..N {
            self.arena.put(
                at[i],
                self.after(seen[i], value) | own_check(contexts[i]) << 21,
            );
        }
        if self.step != 0 {
            self.teach(sets, &inputs, p, value);
        }
        value
    }

    /// Where `line` keeps its slots, one that saw little making way for it.
    #[inline(always)]
    fn line(&mut self, line: u32) -> usize {
        let first = (line >> (32 - LINE_BITS)) as usize * LINE;
        let second = first ^ LINE;
        let check = u32::from(line_check(line));
        let (one, two) = (self.arena.get(first), self.arena.get(second));
        let at = if one & 0xffff == check {
            first
        } else if two & 0xffff == check {
            second
        } else {
            // The count of a line's first decision is how often it was of use, up to a point.
            let at = if one >> 16 & 7 <= two >> 16 & 7 {
                first
            } else {
                second
            };
            self.arena.take(at);
            *self.arena.line_mut(at) = self.trained_line(line);
            return at;
        };
        self.arena.take(at);
        at
    }

    /// Decide the low `bits` of `value`, high first, a line for each four. The weights are those
    /// of `sets`, the first moved on by one each decision.
    #[inline]
    pub(super) fn tree<I: Io, const N: usize>(
        &mut self,
        io: &mut I,
        sets: Sets,
        contexts: &Contexts<N>,
        bits: u32,
        value: u32,
    ) -> u32 {
        let mut out = 1u32;
        let mut left = bits;
        while left > 0 {
            // The first line holds what is over a multiple of four bits.
            let take = (left - 1) % 4 + 1;
            left -= take;
            let lines = if out == 1 {
                *contexts
            } else {
                contexts.map(|of| hash(of, out))
            };
            let done = (bits - left - take) as usize;
            let paired = sets.0 == sets.1;
            let set = (sets.0 + done, if paired { sets.0 + done } else { sets.1 });
            let nibble = self.nodes(io, set, &lines, take, value >> left, paired);
            out = out << take | nibble;
        }
        out ^ 1 << bits
    }

    /// Up to four decisions of one line.
    #[inline(always)]
    fn nodes<I: Io, const N: usize>(
        &mut self,
        io: &mut I,
        sets: Sets,
        lines: &Contexts<N>,
        bits: u32,
        value: u32,
        paired: bool,
    ) -> u32 {
        let mut node = 1u32;
        if self.learned.is_some() {
            for by in 0..bits {
                let sets = (
                    sets.0 + by as usize,
                    if paired { sets.0 + by as usize } else { sets.1 },
                );
                node = node << 1
                    | u32::from(self.learn(
                        io,
                        sets,
                        lines,
                        node,
                        value >> (bits - 1 - by) & 1 == 1,
                    ));
            }
            return node ^ 1 << bits;
        }
        let mut at = [0usize; N];
        for i in 0..N {
            at[i] = self.line(lines[i]);
        }
        for by in 0..bits {
            let sets = (
                sets.0 + by as usize,
                if paired { sets.0 + by as usize } else { sets.1 },
            );
            let bit = self.node(io, sets, &at, node, value >> (bits - 1 - by) & 1 == 1);
            node = node << 1 | u32::from(bit);
        }
        node ^ 1 << bits
    }

    /// One decision of resolved lines.
    #[inline(always)]
    fn node<I: Io, const N: usize>(
        &mut self,
        io: &mut I,
        sets: Sets,
        at: &[usize; N],
        node: u32,
        value: bool,
    ) -> bool {
        let (slot, shift) = ((node >> 1 & 7) as usize, (node & 1) * 16);
        let seen: [u32; N] =
            std::array::from_fn(|i| wide((self.arena.get(at[i] + slot) >> shift) as u16));
        let (inputs, p) = self.mix(sets, &seen);
        let value = io.bit(p, value);
        for i in 0..N {
            let after = self.after(seen[i], value);
            let word = &mut self.arena.line_mut(at[i])[slot];
            *word = *word & !(0xffff << shift) | u32::from(narrow(after)) << shift;
        }
        if self.step != 0 {
            self.teach(sets, &inputs, p, value);
        }
        value
    }

    /// Any number below 2^15, small ones cheaply: how many bits it takes, then those bits.
    pub(super) fn number<I: Io, const N: usize>(
        &mut self,
        io: &mut I,
        set: usize,
        contexts: &Contexts<N>,
        value: u32,
    ) -> u32 {
        let value = value + 1;
        let given = 31 - value.leading_zeros();
        let mut at = [0usize; N];
        let learning = self.learned.is_some();
        if !learning {
            for i in 0..N {
                at[i] = self.line(contexts[i]);
            }
        }
        let mut width = 0;
        while width < 15 {
            let last = if learning {
                self.learn(io, (set, set), contexts, width + 1, width == given)
            } else {
                self.node(io, (set, set), &at, width + 1, width == given)
            };
            if last {
                break;
            }
            width += 1;
        }
        if width == 0 {
            return 0;
        }
        // The first three of them in context, the rest even.
        let coded = width.min(3);
        let lines = contexts.map(|of| hash(of, 0x100 | width));
        let high = self.nodes(
            io,
            (set + 1, set + 1),
            &lines,
            coded,
            value >> (width - coded) & 7,
            true,
        );
        let low = io.even(width - coded, value & ((1 << (width - coded)) - 1));
        (1 << width | high << (width - coded) | low) - 1
    }

    /// One decision over every context ever seen, recording what each was worth.
    #[cold]
    #[inline(never)]
    fn learn<I: Io, const N: usize>(
        &mut self,
        io: &mut I,
        sets: Sets,
        contexts: &Contexts<N>,
        node: u32,
        value: bool,
    ) -> bool {
        let mut learned = self.learned.take().expect("called with it");
        let seen: [u32; N] = std::array::from_fn(|i| {
            learned
                .slots
                .get(&(contexts[i], node as u8))
                .map_or(NOTHING, |held| held.0 | held.1 << 16)
        });
        let (inputs, p) = self.mix(sets, &seen);
        let value = io.bit(p, value);
        let told = |p: u32| f64::from(if value { p } else { 32768 - p }) / 32768.0;
        let chance = told(p);
        self.cost -= chance.log2();
        for i in 0..N {
            let mut without = seen;
            without[i] = NOTHING;
            let gain = if learned.gain {
                (chance / told(self.mix(sets, &without).1)).log2() as f32
            } else {
                0.0
            };
            let held = learned
                .slots
                .entry((contexts[i], node as u8))
                .or_insert((NOTHING, 0, 0.0));
            let rate = 1.0 / (f64::from(held.1.min(LIMIT)) + 1.6);
            let to = if value { 65535.0 } else { 0.0 };
            let p = (f64::from(held.0) + (to - f64::from(held.0)) * rate) as u32;
            *held = (p.clamp(24, 65511), (held.1 + 1).min(SETTLED), held.2 + gain);
        }
        self.learned = Some(learned);
        self.teach(sets, &inputs, p, value);
        value
    }
}
