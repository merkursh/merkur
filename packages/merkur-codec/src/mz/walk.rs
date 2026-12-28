//! The one walk both ends take over a frame's rows. The sender is told each value, the receiver
//! reads it, and both leave the model in the same state.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::indexing_slicing,
    clippy::map_err_ignore,
    clippy::too_many_lines,
    reason = "what is told fits the bits it is told in, tables are indexed by predictor, and a row is one walk so that both ends stay in step"
)]

use super::arena::{Arena, Undo};
use super::predict::{Io, Predictor, SET, WEIGHTS, contexts, hash};
use super::screen::{Item, Place, RING, Ring, Sight, WRITTEN};
use super::shade::{self, Shades};

/// What a frame's header says that its rows are coded with.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Shown {
    pub cols: u16,
    pub rows: u16,
    pub cursor_col: u16,
    pub cursor_row: u16,
    pub scroll_serial: u32,
    /// The frame may answer a typed key: what changed on the cursor's row is told in a length that
    /// does not depend on it.
    pub typed: bool,
}

impl Shown {
    /// What a frame with this header shows its rows in; `typed` when it may be the echo of a key.
    pub fn of(header: &crate::FrameHeader, typed: bool) -> Self {
        Self {
            cols: header.cols,
            rows: header.rows,
            cursor_col: header.cursor_col,
            cursor_row: header.cursor_row,
            scroll_serial: header.scroll_serial,
            typed,
        }
    }

    /// What a prediction may see of the cells told flat before.
    const fn sight(&self) -> Sight {
        if self.typed {
            Sight::Hidden
        } else {
            Sight::Whole
        }
    }

    /// Up to which column the cells of `row` may be what was typed: those the cursor has passed,
    /// and the whole row above it, which may have wrapped.
    fn passes(&self, row: u16) -> Option<u16> {
        if row == self.cursor_row {
            // A key in the last column leaves the cursor on it.
            Some(if self.cursor_col >= self.cols - 1 {
                self.cols
            } else {
                self.cursor_col
            })
        } else {
            (row + 1 == self.cursor_row).then_some(self.cols)
        }
    }
}

/// One typed row in 16 has something else before the cursor than it had.
const CHANGES: u32 = 1 << (super::predict::PROB_BITS - 4);

/// In one typed row in 64 the cursor has been back in what it had passed.
const BACK_IN: u32 = 1 << (super::predict::PROB_BITS - 6);

/// One more item of an entry read; `joins` when some of the entry came before.
fn read_on(rows: &mut Rows, item_at: &mut usize, joins: bool, item: Item) {
    if joins
        && let Some(last) = rows.items.last_mut()
        && last.same_cells(&item)
    {
        last.run += item.run;
    } else {
        rows.items.push(item);
        *item_at += 1;
    }
}

/// `items`, from column `col` on, cut where one of the stretches `flats` begins or ends, and whether
/// each is in one.
#[inline(always)]
fn pieces<'a>(
    items: &'a [Item],
    mut col: u16,
    flats: &'a [(u16, u16)],
) -> impl Iterator<Item = (Item, bool)> + 'a {
    let mut flats = flats.iter().copied();
    let mut flat = flats.next().unwrap_or((u16::MAX, u16::MAX));
    let mut items = items.iter().copied();
    let mut left = Item::default();
    std::iter::from_fn(move || {
        if left.run == 0 {
            left = items.next()?;
        }
        if flat.1 <= col {
            flat = flats.next().unwrap_or((u16::MAX, u16::MAX));
        }
        let within = col >= flat.0;
        let run = left.run.min(if within { flat.1 } else { flat.0 } - col);
        left.run -= run;
        col += run;
        Some((Item { run, ..left }, within))
    })
}

/// A row entry as items.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Entry {
    pub row: u16,
    pub left: u16,
    pub cells: u16,
    pub wrapped: bool,
    /// Its items, and the bytes of its link table then its graphics section, by where they end.
    pub items_end: u32,
    pub links_end: u32,
    pub graphics_end: u32,
}

/// A frame's rows as items.
#[derive(Clone, Debug, Default)]
pub struct Rows {
    pub entries: Vec<Entry>,
    pub items: Vec<Item>,
    pub extra: Vec<u8>,
}

impl Rows {
    pub fn clear(&mut self) {
        self.entries.clear();
        self.items.clear();
        self.extra.clear();
    }

    pub(super) fn bytes(&self) -> usize {
        self.entries.capacity() * size_of::<Entry>()
            + self.items.capacity() * size_of::<Item>()
            + self.extra.capacity()
    }
}

/// The stream says something no sender writes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Malformed;

const RING_AT: usize = WEIGHTS + SETS * SET;
/// Where a pair of items, then a single one, was last seen.
const PAIRS: usize = RING_AT + RING;
const SINGLES: usize = PAIRS + 4 * SEEN;
const SEEN: usize = 1 << 12;
/// What style followed a style, and what colour a colour.
const STYLES: usize = SINGLES + 4 * SEEN;
const STYLES_HELD: usize = 256;
const COLOURS: usize = STYLES + 4 * STYLES_HELD;
const COLOURS_HELD: usize = 256;
/// The colours last told, by ground, newest first.
const RECENT: usize = COLOURS + 2 * COLOURS_HELD;
const RECENTS: usize = 16;
/// Each screen row's place in the ring, and what its last entries covered.
const GRID: usize = RECENT + 2 * RECENTS;
const SPANS: usize = GRID + ROWS;
const ROWS: usize = crate::MAX_TERMINAL_ROWS;
/// Up to which column each row was told while the cursor was in it, or in the row below: what the
/// cursor had passed. It follows from where things are, never from what they are.
const PASSED: usize = SPANS + ROWS;
/// How each predictor did lately, and what that has been worth.
const HISTORY: usize = PASSED + ROWS;
pub(super) const WORTH: usize = HISTORY + PREDICTORS;
pub(super) const WORTHS: usize = PREDICTORS * 16;
const HEAD: usize = WORTH + WORTHS;
const FOLD: usize = HEAD + 1;
const SCROLL: usize = HEAD + 2;
/// How long the last streak of cells was, each in a colour of its own, and what such cells have
/// taught.
const STREAK: usize = HEAD + 3;
/// Items not guessed whole, less [`GUESSED`] for each that was, up to [`STRANGE`].
const MISSES: usize = HEAD + 4;
const SHADES: usize = (HEAD + 5).next_multiple_of(super::arena::LINE);
const _: () = assert!(SHADES + shade::WORDS <= super::arena::WORDS);

/// A resource bound: items of a frame that are spelled decision by decision. Those after it are
/// told cell by cell in a fixed number of steps, so that no screen costs more than so much.
const SPELLED: u32 = 2048;
/// So many items that nothing guessed are not text, whose words come again: of that one in
/// [`GUESSED`] is guessed at least.
const STRANGE: u32 = 256;
const GUESSED: u32 = 3;
/// A resource bound: items of a datagram that teach what is kept past it. All its rows are kept.
const LESSONS: u32 = 512;
/// A resource bound: cells of a streak that teach what is kept past the frame.
const LESSON: u16 = 32;
/// The shortest streak worth saying.
const STREAK_LEAST: u16 = 6;
/// The longest streak that is looked up later, as a meter's colours come again.
const STREAK_KEPT: u16 = 64;
/// The longest run of equal cells a streak goes through.
const STREAK_RUN: u16 = 4;

const RING_OF: Ring = Ring {
    base: RING_AT,
    head: HEAD,
};

/// Whole-item predictors: the match that goes on, the same row before, the row above, and what
/// last followed the two items before, or the one.
const PREDICTORS: usize = 5;
const MATCH: usize = 0;
const OLD: usize = 1;
const ABOVE: usize = 2;

// Weight sets, one or a few for each question.
const ROW: usize = 0;
const LEFT_ZERO: usize = 1;
const LEFT_SAME: usize = 2;
const LEFT_CURSOR: usize = 3;
const LEFT_BEFORE: usize = 4;
const LEFT: usize = 5; // 9
const TO_END: usize = 14;
const END_SAME: usize = 15;
const END_CURSOR: usize = 16;
const CELLS: usize = 17; // 2
const WRAPPED: usize = 19;
const HAS_LINKS: usize = 20;
const HAS_GRAPHICS: usize = 21;
const BYTE: usize = 22; // 8
const HIT: usize = 30; // 15
const STYLE: usize = 45; // 8
const ATTRIBUTES: usize = 53; // 7
const COLOUR: usize = 60; // 32
const CHANNEL: usize = 92; // 24
const SAME_BLOCK: usize = 116;
const BLOCK: usize = 117; // 14
const LOW: usize = 131; // 7, then 7 past ASCII
const REPEATS: usize = 145;
const RUN_ALL: usize = 146;
const RUN_AS: usize = 147; // 3
const RUN: usize = 150; // 2
/// Then a second set for some, by how sure the best predictor is.
const SURE_HIT: usize = 152; // 32 each
const SURE_STYLE: usize = 184;
const SURE_BLOCK: usize = 216;
const SURE_LOW: usize = 248;
const SURE_RUN: usize = 280;
const BACK: usize = 312;
const BACK_TO: usize = 313; // 8
const STREAKS: usize = 321;
const ALIKE: usize = 322;
const STREAK_ALL: usize = 323;
const STREAK_CELLS: usize = 324; // 2
const AS_GUESSED: usize = 326;
const SURE_GUESSED: usize = 327; // 32
const AS_LAST: usize = 359;
const FIXED: usize = 360;
const FIXED_AT: usize = 361; // 8
pub(super) const SETS: usize = 369;

const COL_BITS: u32 = 9;
const NO_SPAN: u32 = 0;

pub(super) const fn class_of(cp: u32) -> u32 {
    match cp {
        0 | 32 => 0,
        48..=57 => 1,
        65..=90 => 2,
        97..=122 => 3,
        33..=126 => 4,
        0x2500..=0x257f => 5,
        0x2580..=0x259f => 6,
        0x2800..=0x28ff => 7,
        _ => 8,
    }
}

const fn size_of_run(n: u32) -> u32 {
    if n < 4 { n } else { 34 - n.leading_zeros() }
}

/// The levels of the 6 by 6 by 6 colours of a terminal's 256.
const LEVELS: [u32; 6] = [0, 95, 135, 175, 215, 255];
const CUBE: u32 = 216;

/// Which of a terminal's 256 a colour is, past the 16 it chooses for itself.
fn fixed(colour: u32) -> Option<u8> {
    let [red, green, blue] = [colour >> 16, colour >> 8 & 255, colour & 255];
    let level = |channel| LEVELS.iter().position(|&level| level == channel);
    let at = if let (Some(red), Some(green), Some(blue)) = (level(red), level(green), level(blue)) {
        (red * 36 + green * 6 + blue) as u32
    } else if red == green && green == blue && (8..=238).contains(&red) && red % 10 == 8 {
        CUBE + red / 10
    } else {
        return None;
    };
    Some(at as u8)
}

fn fixed_colour(at: u32) -> u32 {
    if at < CUBE {
        let level = |at: u32| LEVELS[at as usize % 6];
        level(at / 36) << 16 | level(at / 6) << 8 | level(at)
    } else {
        ((at - CUBE) * 10 + 8).min(255) * 0x01_0101
    }
}

/// What a kept row holds in the columns asked for, one after another.
#[derive(Default)]
struct Held {
    item: Option<Item>,
    until: u16,
}

impl Held {
    #[inline(always)]
    fn at(&mut self, arena: &Arena, place: &mut Place, col: u16) -> Option<Item> {
        if col >= self.until {
            self.item = RING_OF.from(arena, place, col);
            self.until = self.item.map_or(u16::MAX, |item| col + item.run);
        }
        self.item
    }
}

/// What was told before an item in its row.
struct Before {
    item: Option<Item>,
    /// The four codepoints before, newest first.
    cps: [u32; 4],
    /// Hash of the item before the last.
    pair: u32,
    /// 0 after an item predicted whole, 1 after another of the same style, else 2.
    phase: u32,
}

pub(super) struct Model {
    pub(super) p: Predictor,
    /// Items of the frame told so far, and those spelled.
    followed: u32,
    spelled: u32,
    /// Whether the last item brought a colour that was told in full.
    coloured: bool,
    /// The columns of the entry its streaks take.
    streaks: Vec<(u16, u16)>,
    /// Those that hold cells told flat where the row stood before the screen scrolled.
    carried: Vec<(u16, u16)>,
    /// Each screen row's place in the ring before the frame, of the rows the screen has.
    stood: Vec<u32>,
    /// Which of those hold cells told flat, in a frame that may be an echo.
    marked: Vec<u16>,
}

#[derive(Clone, Copy)]
struct Told<'a> {
    /// The best of `predicted`, which the item is not.
    guess: Option<Item>,
    predicted: &'a [Option<Item>; PREDICTORS],
    sure: usize,
    sureness: u32,
    history: [u32; PREDICTORS],
    remaining: u16,
}

impl Model {
    pub(super) fn new(trained: &'static super::predict::Trained) -> Self {
        let mut model = Self {
            p: Predictor::new(trained),
            followed: 0,
            spelled: 0,
            coloured: false,
            streaks: Vec::new(),
            carried: Vec::new(),
            stood: Vec::new(),
            marked: Vec::new(),
        };
        model.reset();
        model
    }

    /// Back to what training left.
    pub(super) fn reset(&mut self) {
        let trained = self.p.trained;
        self.p.arena.begin(|words| {
            words.fill(0);
            super::predict::clear(words);
            words[HEAD] = 1;
            shade::begin(&mut words[SHADES..]);
            for (at, pair) in trained
                .weights
                .as_chunks::<2>()
                .0
                .iter()
                .enumerate()
                .take(SETS * SET)
            {
                let [low, high] =
                    pair.map(|weight| (i16::from(weight) * (super::predict::ONE / 32)) as u16);
                words[WEIGHTS + at] = u32::from(low) | u32::from(high) << 16;
            }
            for (at, &worth) in trained
                .weights
                .iter()
                .skip(SETS * SET * 2)
                .enumerate()
                .take(WORTHS)
            {
                // Stored a 1/256, offset to fit.
                words[WORTH + at] = ((i32::from(worth) + 128) as u32) << 8 | 2 << 16;
            }
        });
    }

    /// Every weight at `weight`, for training.
    pub(super) fn fill(&mut self, weight: i16) {
        for at in 0..SETS * SET {
            self.p
                .arena
                .set(WEIGHTS + at, u32::from(weight as u16) * 0x1_0001);
        }
        for at in 0..WORTHS {
            self.p.arena.set(WORTH + at, 19661);
        }
        self.p.arena.commit(&mut Undo::default());
    }

    /// The weights and worths, for training.
    pub(super) fn weights(&self) -> Vec<i16> {
        (0..SETS * SET)
            .map(|at| self.p.arena.get(WEIGHTS + at))
            .flat_map(|word| [word as i16, (word >> 16) as i16])
            .collect()
    }

    pub(super) fn worths(&self) -> Vec<u32> {
        (0..WORTHS).map(|at| self.p.arena.get(WORTH + at)).collect()
    }

    /// Take over the weights and worths of `from`, for training.
    pub(super) fn carry(&mut self, from: &Self) {
        for at in (WEIGHTS..WEIGHTS + SETS * SET).chain(WORTH..WORTH + WORTHS) {
            let word = from.p.arena.get(at);
            self.p.arena.set(
                at,
                if at < WORTH {
                    word
                } else {
                    word & 0xffff | (word >> 16).min(20) << 16
                },
            );
        }
        self.p.arena.commit(&mut Undo::default());
    }

    fn span_of(&self, row: u16) -> (u32, u32, u32) {
        let word = self.p.arena.get(SPANS + usize::from(row & 255));
        (word & 1023, word >> 10 & 1023, word >> 20 & 255)
    }

    /// Walk `rows`, given or read, `count` of them, for a frame shown as `shown`.
    pub(super) fn frame<I: Io>(
        &mut self,
        io: &mut I,
        shown: &Shown,
        count: u16,
        rows: &mut Rows,
        mut each: impl FnMut(&mut I, u16),
    ) -> Result<(), Malformed> {
        (self.followed, self.spelled) = (0, 0);
        let fold = self.p.arena.get(FOLD).wrapping_add(1);
        self.p.arena.set(FOLD, fold);
        let scrolled = shown
            .scroll_serial
            .wrapping_sub(self.p.arena.get(SCROLL))
            .cast_signed();
        self.p.arena.set(SCROLL, shown.scroll_serial);
        let last_row = shown.rows.min(ROWS as u16);
        let sight = shown.sight();
        self.stood.clear();
        self.stood
            .extend((GRID..GRID + usize::from(last_row)).map(|at| self.p.arena.get(at)));
        self.marked.clear();
        if shown.typed {
            self.marked.extend(
                (0..)
                    .zip(&self.stood)
                    .filter(|&(_, &stood)| RING_OF.holds_flat(&self.p.arena, stood))
                    .map(|(row, _)| row),
            );
        }
        // The row below the one the last entry's cells told flat came from.
        let mut moved_to = None;
        let mut matched = Place::default();
        let mut previous: Option<Entry> = None;
        // How the last entry lay: nothing, inside, from the edge, to the edge, across.
        let mut lay = 0u32;
        let mut item_at = 0usize;
        let mut extra_at = 0usize;
        for index in 0..usize::from(count) {
            let given = if I::READS {
                Entry::default()
            } else {
                *rows.entries.get(index).ok_or(Malformed)?
            };
            let mut entry = Entry::default();
            // Which row: each one passed over is a decision.
            let from = previous.map_or(0, |entry| entry.row + 1);
            let mut row = from;
            // Rows run down the screen but where a frame puts one out of order.
            let back = previous.is_some()
                && self
                    .p
                    .bit(io, (BACK, BACK), &contexts![BACK; [0]], given.row < from);
            if back {
                row = self.p.tree(
                    io,
                    (BACK_TO, BACK_TO),
                    &contexts![BACK_TO; [0]],
                    8,
                    given.row.into(),
                ) as u16;
                if row >= from {
                    return Err(Malformed);
                }
            }
            loop {
                if back {
                    break;
                }
                if row >= last_row {
                    return Err(Malformed);
                }
                let changed = self.span_of(row).2;
                let near = u32::from(row == from);
                let to_cursor = (i32::from(row) - i32::from(shown.cursor_row) + 2).clamp(-1, 5);
                let below = if row + 1 < last_row {
                    self.span_of(row + 1).2 & 1
                } else {
                    9
                };
                let contexts = contexts![ROW;
                    [changed & 7, near, lay], [scrolled != 0, near, lay],
                    [to_cursor, changed & 1], [near, changed & 1, below]];
                if self.p.bit(io, (ROW, ROW), &contexts, row == given.row) {
                    break;
                }
                row += 1;
            }
            entry.row = row;
            let adjacent = previous.is_some_and(|previous| previous.row + 1 == row);
            self.span(
                io,
                shown,
                previous.as_ref(),
                lay,
                scrolled,
                &given,
                &mut entry,
            )?;
            let end = entry.left + entry.cells;
            entry.wrapped = self.p.bit(
                io,
                (WRAPPED, WRAPPED),
                &contexts![WRAPPED; [0], [end == shown.cols]],
                given.wrapped,
            );
            // Links and graphics: their own bytes, each in the context of its place.
            let links = given.links_end as usize - extra_at.min(given.links_end as usize);
            let graphics = given.graphics_end as usize
                - (given.links_end as usize).min(given.graphics_end as usize);
            self.section(io, HAS_LINKS, links, rows, &mut extra_at)?;
            entry.links_end = extra_at as u32;
            self.section(io, HAS_GRAPHICS, graphics, rows, &mut extra_at)?;
            entry.graphics_end = extra_at as u32;
            previous = Some(entry);
            lay = 1 + u32::from(end == shown.cols) + 2 * u32::from(entry.left == 0);

            // The match goes on into the row below its own: as the screen stood before the frame,
            // when it is of that screen, else as it was told then.
            let followed = matched.row;
            let mut stood = None;
            matched = Place::default();
            if followed != 0 && adjacent {
                let number = RING_OF.number(&self.p.arena, followed);
                let below = |number: usize| self.stood.get(number + 1).copied();
                let next = if self.stood.get(number) == Some(&followed) {
                    stood = below(number);
                    stood
                } else if RING_OF.holds(&self.p.arena, followed) {
                    RING_OF
                        .below(&self.p.arena, followed)
                        .map_or_else(|number| below(usize::from(number)), Some)
                } else {
                    None
                };
                matched = RING_OF.place(&self.p.arena, next.unwrap_or(0), 0, sight);
            }
            // Where the row stood before: as the screen scrolled, else below one that moved, else here.
            let scrolled_from = u16::try_from(scrolled)
                .ok()
                .filter(|&scrolled| scrolled > 0 && scrolled < last_row - row)
                .and_then(|scrolled| self.stood.get(usize::from(row + scrolled)).copied());
            if matched.row == 0
                && let Some(stood) = scrolled_from
            {
                matched = RING_OF.place(&self.p.arena, stood, 0, sight);
            }
            let below_moved = moved_to
                .take()
                .filter(|_| adjacent)
                .and_then(|row: usize| self.stood.get(row).copied());
            let mut stood = scrolled_from
                .or(below_moved)
                .or(stood)
                .or_else(|| self.stood.get(usize::from(row)).copied())
                .unwrap_or(0);
            self.carried.clear();
            if shown.typed && shown.passes(row).is_none() {
                let items = rows.items.get(item_at..).unwrap_or(&[]);
                self.carry_flat(io, stood, false, &entry, items);
                // Nothing may say where a row came from: then the nearest that holds such cells is
                // asked about.
                if self.carried.is_empty()
                    && let Some(nearest) = self
                        .marked
                        .iter()
                        .filter_map(|&at| Some((at, *self.stood.get(usize::from(at))?)))
                        .filter(|&(_, place)| place != stood)
                        .min_by_key(|&(at, _)| at.abs_diff(row))
                {
                    self.carry_flat(io, nearest.1, true, &entry, items);
                    if !self.carried.is_empty() {
                        stood = nearest.1;
                    }
                }
                if !self.carried.is_empty() {
                    moved_to = Some(RING_OF.number(&self.p.arena, stood) + 1);
                }
            }
            let first = item_at;
            entry.items_end = given.items_end;
            self.items(io, shown, &entry, &mut matched, stood, rows, &mut item_at)?;
            entry.items_end = item_at as u32;
            self.keep(
                shown,
                &entry,
                rows.items.get(first..item_at).unwrap_or(&[]),
                fold,
            );
            let passed = PASSED + usize::from(row);
            let was = self.p.arena.get(passed) as u16;
            self.p.arena.set(
                passed,
                // In the last column the cursor may not have passed the cell it is on.
                match shown.passes(row).map(|limit| {
                    if row == shown.cursor_row {
                        shown.cursor_col
                    } else {
                        limit
                    }
                }) {
                    // Past a gap nothing is known.
                    Some(limit) if entry.left <= was => was.max(end).min(limit).into(),
                    Some(limit) => was.min(limit).into(),
                    None => 0,
                },
            );
            if I::READS {
                rows.entries.push(entry);
            }
            each(io, row);
        }
        Ok(())
    }

    /// Say of each stretch of cells told flat in the row `stood`, now in `entry`, whether it is as it
    /// was, for a price that does not follow from what it is: little when it is, or where the row is
    /// only a guess, `guessed`, when it is not.
    fn carry_flat<I: Io>(
        &mut self,
        io: &mut I,
        stood: u32,
        guessed: bool,
        entry: &Entry,
        items: &[Item],
    ) {
        let mut col = entry.left;
        let end = entry.left + entry.cells;
        while let Some((from, to)) = RING_OF.next_flat(&self.p.arena, stood, col, end) {
            let same = I::READS || {
                let mut was = RING_OF.place(&self.p.arena, stood, 0, Sight::Whole);
                let mut at = entry.left;
                let mut same = true;
                for item in items {
                    let upto = to.min(at + item.run);
                    let mut col = at.max(from);
                    while same && col < upto {
                        match RING_OF.from(&self.p.arena, &mut was, col) {
                            Some(kept) if kept.same_cells(item) => col += kept.run,
                            _ => same = false,
                        }
                    }
                    at += item.run;
                    if !same || at >= to {
                        break;
                    }
                }
                same
            };
            if io.bit(CHANGES, same == guessed) == guessed {
                self.carried.push((from, to));
            }
            col = to;
        }
    }

    /// Whether `items`, given for column `col` on, hold up to `end` what the kept row does.
    fn is_kept(&self, old: &mut Place, items: &[Item], mut col: u16, end: u16) -> bool {
        for item in items {
            let upto = end.min(col + item.run);
            while col < upto {
                match RING_OF.from(&self.p.arena, old, col) {
                    Some(kept) if kept.same_cells(item) => col = upto.min(col + kept.run),
                    _ => return false,
                }
            }
            if col == end {
                return true;
            }
        }
        false
    }

    /// After a frame that is kept: which rows it changed, and rows about to leave the ring.
    pub(super) fn settle(&mut self, rows: &Rows) {
        let arena = &mut self.p.arena;
        for row in 0..ROWS {
            let word = arena.get(SPANS + row);
            if word != 0 {
                arena.set(SPANS + row, word & 0xf_ffff | (word >> 20 << 1 & 255) << 20);
            }
        }
        for entry in &rows.entries {
            let at = SPANS + usize::from(entry.row & 255);
            let changed = arena.get(at) >> 20 | 1;
            // An end is never zero, so a row told once is never `NO_SPAN`.
            arena.set(
                at,
                u32::from(entry.left) | u32::from(entry.left + entry.cells) << 10 | changed << 20,
            );
        }
        let live = |arena: &Arena, row: usize| {
            let pos = arena.get(GRID + row);
            RING_OF.holds(arena, pos).then_some(pos)
        };
        let words: u32 = (0..ROWS)
            .filter_map(|row| live(arena, row))
            .map(|pos| RING_OF.words(arena, pos))
            .sum();
        if words as usize > RING / 2 {
            return;
        }
        let fold = arena.get(FOLD);
        for row in 0..ROWS {
            if let Some(pos) = live(arena, row)
                && arena.get(HEAD).wrapping_sub(pos) as usize > RING / 2
            {
                let pos = RING_OF.renew(arena, pos, fold);
                arena.set(GRID + row, pos);
            }
        }
    }

    /// Which columns an entry covers.
    #[expect(
        clippy::too_many_arguments,
        reason = "the entry, and what came before it"
    )]
    fn span<I: Io>(
        &mut self,
        io: &mut I,
        shown: &Shown,
        previous: Option<&Entry>,
        lay: u32,
        scrolled: i32,
        given: &Entry,
        entry: &mut Entry,
    ) -> Result<(), Malformed> {
        let row = entry.row;
        let word = self.p.arena.get(SPANS + usize::from(row & 255));
        let (last_left, last_end, changed) = self.span_of(row);
        let known = word != NO_SPAN;
        let kind = if known { u32::from(last_left == 0) } else { 2 };
        let before = previous.map_or(0, |entry| u32::from(entry.left));
        let zero = contexts![LEFT_ZERO; [before == 0, previous.is_none()], [lay, kind], [scrolled != 0, kind], [kind, changed & 3]];
        if !self
            .p
            .bit(io, (LEFT_ZERO, LEFT_ZERO), &zero, given.left == 0)
        {
            let mut told = false;
            if known && last_left != 0 {
                let same = contexts![LEFT_SAME; [0], [changed & 7], [row]];
                if self.p.bit(
                    io,
                    (LEFT_SAME, LEFT_SAME),
                    &same,
                    u32::from(given.left) == last_left,
                ) {
                    entry.left = last_left as u16;
                    told = true;
                }
            }
            if !told && row == shown.cursor_row && shown.cursor_col > 0 {
                let at = shown.cursor_col - 1;
                if self.p.bit(
                    io,
                    (LEFT_CURSOR, LEFT_CURSOR),
                    &contexts![LEFT_CURSOR; [0], [lay]],
                    given.left == at,
                ) {
                    entry.left = at;
                    told = true;
                }
            }
            if !told {
                let as_before = contexts![LEFT_BEFORE; [0], [before == 0]];
                if self.p.bit(
                    io,
                    (LEFT_BEFORE, LEFT_BEFORE),
                    &as_before,
                    u32::from(given.left) == before,
                ) {
                    entry.left = before as u16;
                } else {
                    let left = contexts![LEFT; [0], [row], [before], [last_left]];
                    entry.left = self
                        .p
                        .tree(io, (LEFT, LEFT), &left, COL_BITS, given.left.into())
                        as u16;
                }
            }
        }
        if entry.left >= shown.cols {
            return Err(Malformed);
        }
        let given_end = given.left + given.cells;
        let left = u32::from(entry.left);
        let cols = u32::from(shown.cols);
        let to_end = contexts![TO_END; [lay, left == 0], [left], [last_end == cols, known, changed & 3], [row, last_end == cols]];
        let mut end = shown.cols;
        if !self
            .p
            .bit(io, (TO_END, TO_END), &to_end, given_end == shown.cols)
        {
            let mut told = false;
            if known && last_end != cols && last_end > left {
                let same = contexts![END_SAME; [0], [changed & 7], [row], [left == last_left]];
                if self.p.bit(
                    io,
                    (END_SAME, END_SAME),
                    &same,
                    u32::from(given_end) == last_end,
                ) {
                    end = last_end as u16;
                    told = true;
                }
            }
            if !told
                && row == shown.cursor_row
                && shown.cursor_col > entry.left
                && self.p.bit(
                    io,
                    (END_CURSOR, END_CURSOR),
                    &contexts![END_CURSOR; [0], [lay]],
                    given_end == shown.cursor_col,
                )
            {
                end = shown.cursor_col;
                told = true;
            }
            if !told {
                let cells = contexts![CELLS; [left == 0], [left], [row], [previous.map_or(0, |entry| entry.cells)]];
                let cells = self.p.number(
                    io,
                    CELLS,
                    &cells,
                    u32::from(given.cells).wrapping_sub(1) & 0xffff,
                ) + 1;
                end = u16::try_from(left + cells).map_err(|_| Malformed)?;
            }
        }
        if end > shown.cols || end <= entry.left {
            return Err(Malformed);
        }
        entry.cells = end - entry.left;
        Ok(())
    }

    /// `len` further bytes of `rows.extra`, and whether there are any.
    fn section<I: Io>(
        &mut self,
        io: &mut I,
        set: usize,
        len: usize,
        rows: &mut Rows,
        at: &mut usize,
    ) -> Result<(), Malformed> {
        if !self.p.bit(io, (set, set), &contexts![set; [0]], len != 0) {
            return Ok(());
        }
        let len =
            (io.even(16, (len >> 16) as u32) << 16 | io.even(16, len as u32 & 0xffff)) as usize;
        if len == 0 || len > crate::graphics::MAX_GRAPHICS_SECTION_BYTES {
            return Err(Malformed);
        }
        let from = *at;
        for index in 0..len {
            let byte = if I::READS {
                0
            } else {
                *rows.extra.get(from + index).ok_or(Malformed)?
            };
            let back = |by: usize| {
                index
                    .checked_sub(by)
                    .and_then(|at| rows.extra.get(from + at))
                    .map_or(0, |&byte| u32::from(byte))
            };
            let contexts =
                contexts![set; [1, index.min(24)], [2, index % 8, back(8)], [3, back(1), back(2)]];
            let byte = self.p.tree(io, (BYTE, BYTE), &contexts, 8, byte.into());
            if I::READS {
                rows.extra.push(byte as u8);
            }
        }
        *at = from + len;
        Ok(())
    }

    /// An entry's items.
    #[expect(
        clippy::too_many_arguments,
        reason = "the entry, where its row stood, and where its items go"
    )]
    fn items<I: Io>(
        &mut self,
        io: &mut I,
        shown: &Shown,
        entry: &Entry,
        matched: &mut Place,
        stood: u32,
        rows: &mut Rows,
        item_at: &mut usize,
    ) -> Result<(), Malformed> {
        let sight = shown.sight();
        let own = self.p.arena.get(GRID + usize::from(entry.row));
        let mut old = RING_OF.place(&self.p.arena, own, 0, sight);
        let above = entry
            .row
            .checked_sub(1)
            .map_or(0, |row| self.p.arena.get(GRID + usize::from(row)));
        let mut above = RING_OF.place(&self.p.arena, above, 0, sight);
        // What a key erased, or moved back over, was is not to be told from by what is there now.
        let erased = if shown.typed && entry.row == shown.cursor_row {
            self.p.arena.get(PASSED + usize::from(entry.row)) as u16
        } else {
            0
        };
        let (mut pair, mut single) = (Place::default(), Place::default());
        self.streaks.clear();
        self.coloured = false;
        let end = entry.left + entry.cells;
        let mut col = entry.left;
        let mut before = Before {
            item: None,
            cps: [1, 0, 0, 0],
            pair: 0,
            phase: 1,
        };
        // Some of the row was told flat, up to anywhere in an item.
        let flat = shown.typed && shown.passes(entry.row).is_some();
        // Cells of the given item already told.
        let mut cells_told = 0;
        if shown.typed
            && let Some(limit) = shown.passes(entry.row)
        {
            let mut until = end.min(limit.max(col));
            if entry.row != shown.cursor_row {
                // Of the row above, the blanks at its end are nothing typed, unless the text went on
                // through them to this one.
                let given = (entry.items_end as usize)
                    .checked_sub(1)
                    .and_then(|last| rows.items.get(last));
                let blanks = given
                    .filter(|item| !I::READS && !entry.wrapped && item.same_cells(&Item::blank(1)))
                    .map_or(0, |item| item.run);
                let blanks = io.even(COL_BITS + 1, blanks.into()) as u16;
                until = until
                    .checked_sub(blanks)
                    .filter(|&until| until >= col)
                    .ok_or(Malformed)?;
            }
            let mut last: Option<Item> = None;
            // What the cursor had passed before mostly is as it was, and then told in one bit.
            let mut held = until.min(self.p.arena.get(PASSED + usize::from(entry.row)) as u16);
            // But not from where the cursor has been back to: a key there may be the one it
            // replaces, which nothing may tell.
            if held > col {
                let since = io.since(entry.row == shown.cursor_row);
                if io.bit(BACK_IN, since < held) {
                    let since = io.even(COL_BITS, since.into()) as u16;
                    if since >= held {
                        return Err(Malformed);
                    }
                    held = since;
                }
            }
            if held > col {
                // That a cell is as it was may be told of one told flat too.
                let mut was = RING_OF.place(&self.p.arena, own, 0, Sight::Whole);
                let same = I::READS
                    || self.is_kept(
                        &mut was.clone(),
                        rows.items.get(*item_at..).unwrap_or(&[]),
                        col,
                        held,
                    );
                if !io.bit(CHANGES, !same) {
                    while col < held {
                        let kept = RING_OF
                            .from(&self.p.arena, &mut was, col)
                            .ok_or(Malformed)?;
                        let kept = Item {
                            run: kept.run.min(held - col),
                            ..kept
                        };
                        if I::READS {
                            read_on(rows, item_at, col > entry.left, kept);
                        }
                        col += kept.run;
                        last = Some(kept);
                    }
                    if !I::READS {
                        // To the given item the last of these cells is in.
                        let mut left = held - entry.left;
                        while let Some(item) = rows.items.get(*item_at)
                            && item.run <= left
                        {
                            left -= item.run;
                            *item_at += 1;
                        }
                        cells_told = left;
                    }
                }
            }
            // The rest up to the cursor costs the same for every cell, whatever is in it.
            while col < until {
                let given = if I::READS {
                    Item::default()
                } else {
                    *rows.items.get(*item_at).ok_or(Malformed)?
                };
                let cell = self.even_cell(io, &given, last.as_ref());
                if I::READS {
                    read_on(rows, item_at, col > entry.left, cell);
                } else {
                    cells_told += 1;
                    if cells_told == given.run {
                        cells_told = 0;
                        *item_at += 1;
                    }
                }
                col += 1;
                last = Some(cell);
            }
        }
        // An item that began before the cursor goes on: the rest of it is told as one of its own.
        let mut joins = I::READS && col > entry.left;
        let mut stood = RING_OF.place(&self.p.arena, stood, 0, Sight::Whole);
        let mut carried = 0;
        while col < end {
            // What went on as it was is not told, and nothing before it looks into it.
            let next = self.carried.get(carried).copied();
            if let Some((from, to)) = next
                && from == col
            {
                carried += 1;
                if I::READS {
                    while col < to {
                        let kept = RING_OF
                            .from(&self.p.arena, &mut stood, col)
                            .ok_or(Malformed)?;
                        let kept = Item {
                            run: kept.run.min(to - col),
                            ..kept
                        };
                        read_on(rows, item_at, col > entry.left, kept);
                        col += kept.run;
                    }
                    joins = true;
                } else {
                    cells_told += to - col;
                    while let Some(item) = rows.items.get(*item_at)
                        && item.run <= cells_told
                    {
                        cells_told -= item.run;
                        *item_at += 1;
                    }
                    col = to;
                }
                self.coloured = false;
                before = Before {
                    item: None,
                    cps: [1, 0, 0, 0],
                    pair: 0,
                    phase: 1,
                };
                (pair, single) = (Place::default(), Place::default());
                continue;
            }
            let end = next.map_or(end, |(from, _)| from);
            if I::FOLLOWS && self.followed >= LESSONS {
                *item_at = entry.items_end as usize;
                break;
            }
            self.followed += 1;
            let bound = self.spelled >= SPELLED;
            let strange = self.p.arena.get(MISSES) >= STRANGE;
            if (bound || (self.coloured || strange) && !flat)
                && let Some(last) = before.item.or(bound.then_some(Item::blank(1)))
                && let Some((cells, alike)) = self.streak_of(
                    io,
                    rows.items.get(*item_at..).unwrap_or(&[]),
                    &last,
                    [old, pair, single, *matched, above],
                    (col, end),
                    [bound, strange],
                )
            {
                if cells == 0 || cells > end - col {
                    return Err(Malformed);
                }
                let mut shades = Shades::new(&self.p.arena, SHADES, last);
                let (mut over, mut under) = (Held::default(), Held::default());
                let mut left = std::mem::take(&mut cells_told);
                let mut item = last;
                let taught = if I::FOLLOWS { cells.min(LESSON) } else { cells };
                for at in col..col + taught {
                    let given = if I::READS {
                        Item::default()
                    } else {
                        *rows.items.get(*item_at).ok_or(Malformed)?
                    };
                    let arena = &mut self.p.arena;
                    let over = over.at(arena, &mut above, at);
                    let under = under.at(arena, &mut old, at).filter(|_| at >= erased);
                    item = shades.cell(arena, io, alike, &given, over, under);
                    if I::READS {
                        read_on(rows, item_at, at > col || joins, item);
                    } else {
                        left += 1;
                        if left == given.run {
                            left = 0;
                            *item_at += 1;
                        }
                    }
                }
                // The rest is there to be seen, and teaches no more than those did.
                let mut rest = cells - taught;
                while rest > 0 {
                    item = *rows.items.get(*item_at).ok_or(Malformed)?;
                    let run = (item.run - left).min(rest);
                    rest -= run;
                    left += run;
                    if left == item.run {
                        left = 0;
                        *item_at += 1;
                    }
                }
                item.run = 1;
                joins = I::READS;
                shades.end(&mut self.p.arena);
                self.streaks.push((col, col + cells));
                col += cells;
                self.coloured = false;
                before = Before {
                    item: Some(item),
                    cps: [item.cp, 1, 0, 0],
                    pair: 0,
                    phase: 1,
                };
                (pair, single) = (Place::default(), Place::default());
                continue;
            }
            self.coloured = false;
            let remaining = end - col;
            let arena = &self.p.arena;
            let mut predicted = [None; PREDICTORS];
            for (into, place) in predicted.iter_mut().zip([
                &mut *matched,
                &mut old,
                &mut above,
                &mut pair,
                &mut single,
            ]) {
                *into = RING_OF
                    .from(arena, place, col)
                    .map(|item| Item {
                        run: item.run.min(remaining),
                        ..item
                    })
                    .filter(|item| !before.item.is_some_and(|before| before.same_cells(item)));
            }
            if col < erased {
                predicted[OLD] = None;
            }
            let history = std::array::from_fn(|at| arena.get(HISTORY + at));
            let worth_at = |at: usize| WORTH + at * 16 + (history[at] & 15) as usize;
            let mut best = PREDICTORS;
            let mut best_worth = 0;
            for (at, item) in predicted.iter().enumerate() {
                let worth = arena.get(worth_at(at)) & 0xffff;
                if item.is_some() && (best == PREDICTORS || worth > best_worth) {
                    (best, best_worth) = (at, worth);
                }
            }
            let sureness = if best < PREDICTORS {
                1 + (best_worth >> 13)
            } else {
                0
            };
            let sure = sureness.min(7) as usize * 4 + (history[MATCH] & 3) as usize;
            let mut given = if I::READS {
                Item::default()
            } else {
                *rows.items.get(*item_at).ok_or(Malformed)?
            };
            given.run -= cells_told.min(given.run);
            // Only so much of it is told here.
            let rest = given.run.saturating_sub(remaining);
            given.run -= rest;
            let mut item = None;
            if let Some(Some(guess)) = predicted.get(best) {
                let mut agree = 0u32;
                for other in &predicted {
                    agree =
                        agree * 3 + other.map_or(0, |other| if other == *guess { 1 } else { 2 });
                }
                let style = hash(guess.fg, guess.bg);
                let contexts = contexts![HIT;
                    [best, history[best] & 15, agree],
                    [best, class_of(guess.cp), size_of_run(guess.run.into()), before.phase],
                    [guess.cp, style, size_of_run(guess.run.into())]];
                let set = HIT + best * 3 + before.phase as usize;
                if self
                    .p
                    .bit(io, (set, SURE_HIT + sure), &contexts, given == *guess)
                {
                    item = Some(*guess);
                }
            }
            let whole = item.is_some();
            if whole {
                let misses = self.p.arena.get(MISSES);
                self.p.arena.set(MISSES, misses.saturating_sub(GUESSED));
            }
            let told = Told {
                guess: predicted.get(best).copied().flatten(),
                predicted: &predicted,
                sure,
                sureness,
                history,
                remaining,
            };
            let item = match item {
                Some(item) => item,
                None => {
                    self.spelled += 1;
                    let misses = self.p.arena.get(MISSES);
                    self.p.arena.set(MISSES, (misses + 1).min(STRANGE));
                    self.item(io, &given, &told, &before)
                }
            };
            if item.run == 0 || item.run > remaining {
                return Err(Malformed);
            }
            for (at, guess) in predicted.iter().enumerate() {
                if let Some(guess) = guess {
                    let right = *guess == item;
                    let word = self.p.arena.get(worth_at(at));
                    let (p, n) = (word & 0xffff, word >> 16);
                    let p = if right {
                        p + (65535 - p) * 10 / (n * 10 + 16)
                    } else {
                        p - p * 10 / (n * 10 + 16)
                    };
                    self.p.arena.set(worth_at(at), p | (n + 1).min(60) << 16);
                    self.p
                        .arena
                        .set(HISTORY + at, (history[at] << 1 | u32::from(right)) & 0xff);
                }
            }
            let style = hash(item.fg, item.bg);
            let was = before.item;
            before.phase = if whole {
                0
            } else {
                1 + u32::from(was.is_none_or(|was| was.style() != item.style()))
            };
            if let Some(was) = was
                && was.style() != item.style()
            {
                let key = hash(was.fg, was.bg);
                let at = STYLES + (key >> 24) as usize * 4;
                self.p.arena.set(at, key | 1);
                self.p.arena.set(at + 1, item.fg);
                self.p.arena.set(at + 2, item.bg);
            }
            col += item.run;
            let own = hash(hash(hash(7, item.cp), style), item.run.into());
            before.cps = [item.cp, before.cps[0], before.cps[1], before.cps[2]];
            let two = hash(own, before.pair);
            before.pair = own;
            if col < end {
                pair = self.seen(PAIRS, two, col, sight);
                single = self.seen(SINGLES, own, col, sight);
            }
            if predicted[MATCH] != Some(item) && pair.row != 0 {
                *matched = pair;
            }
            before.item = Some(item);
            if !I::READS && rest > 0 {
                cells_told += item.run;
                continue;
            }
            cells_told = 0;
            if std::mem::take(&mut joins)
                && let Some(last) = rows.items.last_mut()
                && last.same_cells(&item)
            {
                last.run += item.run;
                continue;
            }
            *item_at += 1;
            if I::READS {
                rows.items.push(item);
            }
        }
        Ok(())
    }

    /// Whether a streak of cells that each bring a colour of their own begins at `items`: how many
    /// cells it takes, and whether all have the character and the shape of `last`.
    fn streak_of<I: Io>(
        &mut self,
        io: &mut I,
        items: &[Item],
        last: &Item,
        places: [Place; PREDICTORS],
        (col, end): (u16, u16),
        [bound, strange]: [bool; 2],
    ) -> Option<(u16, bool)> {
        const SHAPE: u32 = 0xff << 24;
        if bound {
            // All that is left, whatever it is.
            return Some((end - col, false));
        }
        let like = |item: &Item, last: &Item| {
            (item.fg ^ last.fg) & SHAPE == 0 && (item.bg ^ last.bg) & SHAPE == 0
        };
        let (mut cells, mut alike) = (0, true);
        if !I::READS && strange {
            let mut places = places;
            let mut guessed = 0;
            for (told, item) in (1..).zip(items) {
                if col + cells >= end || item.run > STREAK_RUN {
                    break;
                }
                guessed +=
                    u16::from(places.iter_mut().any(|place| {
                        RING_OF.from(&self.p.arena, place, col + cells) == Some(*item)
                    }));
                if u32::from(guessed) * GUESSED > told {
                    cells = 0;
                    break;
                }
                alike &= item.cp == last.cp && like(item, last) && item.style() != last.style();
                cells += item.run;
            }
            // An item told in part may be longer than what is left of it.
            cells = cells.min(end - col);
        } else if !I::READS {
            let mut last = *last;
            let mut kept = 0;
            // Nor is one begun where something already seen goes on.
            let next = items.first().copied();
            let [mut old, others @ ..] = places;
            let known = others
                .into_iter()
                .any(|mut place| RING_OF.from(&self.p.arena, &mut place, col) == next);
            let items = if known { &[] } else { items };
            for item in items {
                if col + cells >= end
                    || !like(item, &last)
                    || item.style() == last.style()
                    || item.run > STREAK_RUN
                {
                    break;
                }
                // Where the row stays as it was there is less to say.
                kept = if RING_OF.from(&self.p.arena, &mut old, col + cells) == Some(*item) {
                    kept + item.run
                } else {
                    0
                };
                let same = item.cp == last.cp;
                if cells == 0 {
                    alike = same;
                }
                if alike && !same {
                    break;
                }
                cells += item.run;
                last = *item;
                if kept > 2 {
                    cells -= kept;
                    break;
                }
            }
            // The last may go on past what is told here.
            cells = cells.min(end - col);
            if cells < STREAK_LEAST {
                cells = 0;
            }
        }
        let was = self.p.arena.get(STREAK);
        let remaining = u32::from(end - col);
        let ink = u32::from(last.fg & WRITTEN != 0) * 2 + u32::from(last.bg & WRITTEN != 0);
        let class = class_of(last.cp);
        let contexts = contexts![STREAKS; [was, size_of_run(remaining), strange], [ink, class, strange], [was]];
        let streak = self.p.bit(io, (STREAKS, STREAKS), &contexts, cells != 0);
        if !streak {
            self.p.arena.set(STREAK, 0);
            return None;
        }
        let contexts = contexts![ALIKE; [was != 0, class], [ink, class]];
        let alike = self.p.bit(io, (ALIKE, ALIKE), &contexts, alike);
        let contexts = contexts![STREAK_ALL; [was, alike], [size_of_run(remaining), alike]];
        let cells = if self.p.bit(
            io,
            (STREAK_ALL, STREAK_ALL),
            &contexts,
            u32::from(cells) == remaining,
        ) {
            end - col
        } else {
            let contexts = contexts![STREAK_CELLS; [was], [alike, ink]];
            let cells = u32::from(cells).wrapping_sub(1) & 0xffff;
            self.p.number(io, STREAK_CELLS, &contexts, cells) as u16 + 1
        };
        self.p.arena.set(STREAK, size_of_run(cells.into()).max(1));
        Some((cells, alike))
    }

    fn seen(&self, table: usize, key: u32, col: u16, sight: Sight) -> Place {
        let at = table + (key >> 20) as usize * 4;
        if self.p.arena.get(at + 1) != key | 1 {
            return Place::default();
        }
        let place = self.p.arena.get(at + 2);
        RING_OF.place_at(
            &self.p.arena,
            self.p.arena.get(at),
            (place >> 16) as u16,
            (place & 0xffff).cast_signed(),
            i32::from(col),
            sight,
        )
    }

    /// Put a told entry into its screen row, and where its items stand into the tables.
    fn keep(&mut self, shown: &Shown, entry: &Entry, items: &[Item], fold: u32) {
        let arena = &mut self.p.arena;
        let grid = GRID + usize::from(entry.row);
        let mut old = RING_OF.place(arena, arena.get(grid), 0, Sight::Kept);
        let mut writer = RING_OF.begin(arena);
        let mut col = 0;
        while col < entry.left {
            let rest = entry.left - col;
            let item = RING_OF
                .from(arena, &mut old, col)
                .unwrap_or(Item::blank(rest));
            let item = Item {
                run: item.run.min(rest),
                ..item
            };
            writer.push(arena, item);
            col += item.run;
        }
        let end = entry.left + entry.cells;
        let typed = if shown.typed {
            shown.passes(entry.row).unwrap_or(0)
        } else {
            0
        };
        // What may have been typed is kept apart, whatever it is. Either the row is one the cursor
        // passed or it is one that moved.
        let own = [(entry.left, typed)];
        let flats = if typed > entry.left {
            &own
        } else {
            self.carried.as_slice()
        };
        let mut at = writer.items();
        let mut joins =
            writer.joins(items.first()) && flats.first().is_none_or(|flat| flat.0 > col);
        if flats.is_empty() {
            for &item in items {
                writer.push(arena, item);
            }
        } else {
            for (piece, flat) in pieces(items, col, flats) {
                if flat {
                    writer.push_flat(arena, piece);
                } else {
                    writer.push(arena, piece);
                }
            }
        }
        col = end;
        while col < shown.cols {
            let Some(item) = RING_OF.from(arena, &mut old, col) else {
                break;
            };
            let item = Item {
                run: item.run.min(shown.cols - col),
                ..item
            };
            writer.push(arena, item);
            col += item.run;
        }
        let row = writer.end(arena, entry.row, fold);
        arena.set(grid, row);
        // Where each stands: of what may have been typed nothing is looked up, and what goes on past
        // it began there, after nothing.
        let (mut pair, mut streak) = (0, 0);
        col = entry.left;
        for (item, flat) in pieces(items, col, flats) {
            let from = col;
            col += item.run;
            if flat {
                at += u32::from(item.run);
                pair = 0;
                continue;
            }
            at += u32::from(!std::mem::take(&mut joins));
            if col >= end {
                break;
            }
            // Colours of a picture seldom come again, and are too many to look up.
            while self
                .streaks
                .get(streak)
                .is_some_and(|streak| streak.1 <= from)
            {
                streak += 1;
            }
            if self.streaks.get(streak).is_some_and(|streak| {
                streak.0 < from && col < streak.1 && streak.1 - streak.0 > STREAK_KEPT
            }) {
                pair = 0;
                continue;
            }
            let own = hash(
                hash(hash(7, item.cp), hash(item.fg, item.bg)),
                item.run.into(),
            );
            let two = hash(own, pair);
            pair = own;
            for (table, key) in [(PAIRS, two), (SINGLES, own)] {
                let slot = table + (key >> 20) as usize * 4;
                arena.set(slot, row);
                arena.set(slot + 1, key | 1);
                arena.set(slot + 2, at << 16 | u32::from(col));
            }
        }
    }

    /// An item nothing predicted whole: its style, its codepoint, how often.
    fn item<I: Io>(&mut self, io: &mut I, given: &Item, told: &Told<'_>, before: &Before) -> Item {
        let mut item = Item::default();
        (item.fg, item.bg) = self.style(io, given, told, before);
        let style = hash(item.fg, item.bg);
        let (o1, o2, o3) = (before.cps[0], before.cps[1], before.cps[2]);
        // The character guessed, in another style than guessed.
        if let Some(guess) = told.guess.filter(|guess| guess.style() != item.style()) {
            let contexts = contexts![AS_GUESSED; [guess.cp, o1, o2], [class_of(guess.cp), before.phase, style], [told.sure, guess.cp]];
            let sets = (AS_GUESSED, SURE_GUESSED + told.sure);
            if self.p.bit(io, sets, &contexts, given.cp == guess.cp) {
                item.cp = guess.cp;
                item.run = 1;
                if told.remaining > 1 {
                    item.run = self.run(io, given.run, item.cp, style, told, before);
                }
                return item;
            }
        }
        let block_of = |at: usize| told.predicted[at].map_or(9999, |item| item.cp >> 7);
        let low_of = |at: usize| {
            hash(
                told.predicted[at].map_or(0, |item| item.cp),
                told.history[at] & 3,
            )
        };
        let was = o1 >> 7;
        let same = contexts![SAME_BLOCK; [was, style], [block_of(MATCH), block_of(OLD), was]];
        let block = if self.p.bit(
            io,
            (SAME_BLOCK, SURE_BLOCK + told.sure),
            &same,
            given.cp >> 7 == was,
        ) {
            was
        } else {
            let block = contexts![BLOCK; [was], [style], [block_of(ABOVE)]];
            self.p.tree(io, (BLOCK, BLOCK), &block, 14, given.cp >> 7)
        };
        let low = contexts![LOW; [block, o1], [o1, o2, o3, block], [low_of(MATCH), block], [low_of(OLD), block]];
        let set = LOW + if block == 0 { 0 } else { 7 };
        item.cp = block << 7
            | self
                .p
                .tree(io, (set, SURE_LOW + told.sure), &low, 7, given.cp & 127);
        item.run = 1;
        if told.remaining > 1 {
            item.run = self.run(io, given.run, item.cp, style, told, before);
        }
        item
    }

    fn run<I: Io>(
        &mut self,
        io: &mut I,
        given: u16,
        cp: u32,
        style: u32,
        told: &Told<'_>,
        before: &Before,
    ) -> u16 {
        let class = class_of(cp);
        let o1 = before.cps[0];
        let remaining = u32::from(told.remaining);
        let runs: [u32; 3] = std::array::from_fn(|at| {
            told.predicted[at]
                .filter(|item| item.cp == cp)
                .map_or(0, |item| item.run.into())
        });
        let least = |at: usize| runs[at].min(2);
        let repeats =
            contexts![REPEATS; [cp, style], [cp, o1], [least(0), least(1), least(2), class]];
        let sure = SURE_RUN + told.sure;
        if !self.p.bit(io, (REPEATS, sure), &repeats, given > 1) {
            return 1;
        }
        let all = contexts![RUN_ALL; [size_of_run(remaining), class], [cp, o1]];
        if self
            .p
            .bit(io, (RUN_ALL, sure), &all, given == told.remaining)
        {
            return told.remaining;
        }
        for at in 0..3 {
            if runs[at] > 1 && runs[at] != remaining && !runs[..at].contains(&runs[at]) {
                let same = contexts![RUN_AS; [at, class], [at, size_of_run(runs[at])]];
                if self.p.bit(
                    io,
                    (RUN_AS + at, RUN_AS + at),
                    &same,
                    u32::from(given) == runs[at],
                ) {
                    return runs[at] as u16;
                }
            }
        }
        let run = contexts![RUN; [class], [cp, o1], [style, class], [cp, size_of_run(runs[1]), size_of_run(runs[2])]];
        (self
            .p
            .number(io, RUN, &run, u32::from(given).wrapping_sub(2) & 0xffff)
            + 2) as u16
    }

    fn style<I: Io>(
        &mut self,
        io: &mut I,
        given: &Item,
        told: &Told<'_>,
        before: &Before,
    ) -> (u32, u32) {
        let last = before.item.map_or((0, 0), |item| item.style());
        let last_hash = if before.item.is_some() {
            hash(last.0, last.1)
        } else {
            1
        };
        // Styles already told, each with where it was found.
        let mut candidates = [((0u32, 0u32), 0u32); PREDICTORS + 2];
        let mut count = 0;
        let mut add = |style: (u32, u32), source: u32| {
            for candidate in &mut candidates[..count] {
                if candidate.0 == style {
                    candidate.1 |= 1 << source;
                    return;
                }
            }
            candidates[count] = (style, 1 << source);
            count += 1;
        };
        if before.item.is_some() {
            add(last, 0);
        }
        for (item, source) in told.predicted.iter().zip(1..) {
            if let Some(item) = item {
                add(item.style(), source);
            }
        }
        if before.item.is_some() {
            let at = STYLES + (last_hash >> 24) as usize * 4;
            if self.p.arena.get(at) == last_hash | 1 {
                add((self.p.arena.get(at + 1), self.p.arena.get(at + 2)), 6);
            }
        }
        let o1 = before.cps[0];
        for (at, &(style, source)) in candidates[..count].iter().enumerate() {
            let of = hash(style.0, style.1);
            let contexts = contexts![STYLE;
                [of, at, source], [class_of(o1), source, at], [of, o1, before.cps[1]]];
            if self.p.bit(
                io,
                (STYLE + at, SURE_STYLE + told.sure),
                &contexts,
                given.style() == style,
            ) {
                return style;
            }
        }
        let shape = |(fg, bg): (u32, u32)| fg >> 24 << 1 | bg >> 24;
        let same = contexts![AS_LAST; [shape(last), class_of(o1)], [last_hash]];
        let shape = if self.p.bit(
            io,
            (AS_LAST, AS_LAST),
            &same,
            shape(given.style()) == shape(last),
        ) {
            shape(last)
        } else {
            let contexts = contexts![ATTRIBUTES; [shape(last)], [last_hash]];
            self.p.tree(
                io,
                (ATTRIBUTES, ATTRIBUTES),
                &contexts,
                7,
                shape(given.style()),
            )
        };
        let mut style = (shape >> 1 << 24, (shape & 1) << 24);
        if style.0 & WRITTEN != 0 {
            style.0 |= self.colour(io, 0, given.fg & 0xff_ffff, last.0, None, told, |item| {
                item.fg
            });
        }
        if style.1 & WRITTEN != 0 {
            let other = (style.0 & WRITTEN != 0).then_some(style.0 & 0xff_ffff);
            style.1 |= self.colour(io, 1, given.bg & 0xff_ffff, last.1, other, told, |item| {
                item.bg
            });
        }
        style
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "a colour and everything it may equal"
    )]
    fn colour<I: Io>(
        &mut self,
        io: &mut I,
        ground: usize,
        given: u32,
        last: u32,
        other: Option<u32>,
        told: &Told<'_>,
        of: impl Fn(&Item) -> u32,
    ) -> u32 {
        const NONE: u32 = u32::MAX;
        let written = |word: u32| {
            if word & WRITTEN != 0 {
                word & 0xff_ffff
            } else {
                NONE
            }
        };
        let last = written(last);
        let near: [u32; PREDICTORS] =
            std::array::from_fn(|at| told.predicted[at].map_or(NONE, |item| written(of(&item))));
        let recent = RECENT + ground * RECENTS;
        let follows = hash(hash(ground as u32, last), 5);
        let next = COLOURS + (follows >> 24) as usize * 2;
        let followed = if self.p.arena.get(next) == follows | 1 {
            self.p.arena.get(next + 1)
        } else {
            NONE
        };
        let mut candidates = [(0u32, 0u32); PREDICTORS + 3 + RECENTS];
        let mut count = 0;
        let mut add = |colour: u32, source: u32| {
            if colour == NONE {
                return;
            }
            for candidate in &mut candidates[..count] {
                if candidate.0 == colour {
                    candidate.1 |= 1 << source;
                    return;
                }
            }
            candidates[count] = (colour, 1 << source);
            count += 1;
        };
        add(last, 0);
        for (at, &colour) in near.iter().enumerate() {
            add(colour, 1 + at as u32);
        }
        add(followed, 6);
        add(other.unwrap_or(NONE), 7);
        for at in 0..RECENTS {
            let word = self.p.arena.get(recent + at);
            add(written(word), 8);
        }
        let mut colour = NONE;
        for (at, &(candidate, source)) in candidates[..count].iter().enumerate() {
            let contexts = contexts![COLOUR; [ground, source, at.min(12)], [ground, at, count], [ground, source, told.sureness, told.history[OLD] & 7]];
            if self.p.bit(
                io,
                (
                    COLOUR + ground * 16 + at.min(15),
                    COLOUR + ground * 16 + at.min(15),
                ),
                &contexts,
                given == candidate,
            ) {
                colour = candidate;
                break;
            }
        }
        // One of the 240 every terminal has.
        if colour == NONE {
            let of = [last, near[ABOVE]].map(|colour| fixed(colour).map_or(255, u32::from));
            let contexts = contexts![FIXED; [ground, of[0]], [ground, of[1] == 255, count]];
            let at = fixed(given);
            if self.p.bit(io, (FIXED, FIXED), &contexts, at.is_some()) {
                let contexts = contexts![FIXED_AT; [ground], [of[0], ground]];
                let at = at.map_or(0, u32::from);
                let sets = (FIXED_AT, FIXED_AT);
                colour = fixed_colour(self.p.tree(io, sets, &contexts, 8, at));
            }
        }
        if colour == NONE {
            let newest = self.p.arena.get(recent);
            let last = if last != NONE {
                last
            } else if newest != 0 {
                newest & 0xff_ffff
            } else {
                0x80_8080
            };
            self.coloured = true;
            colour = 0;
            let mut missed = 0;
            for channel in 0..3usize {
                let shift = 16 - 8 * channel;
                let of = |colour: u32| (colour >> shift & 255).cast_signed();
                let expected = if near[ABOVE] != NONE {
                    (of(last) + of(near[ABOVE])) / 2
                } else {
                    of(last)
                };
                let away = |colour: u32| {
                    if colour == NONE {
                        99
                    } else {
                        let by = of(colour) - expected;
                        by.signum() * size_of_run(by.unsigned_abs()).cast_signed() + 20
                    }
                };
                let contexts = contexts![CHANNEL; [channel, ground], [channel, away(near[ABOVE]), away(near[OLD])], [channel, expected >> 3], [channel, missed, away(near[ABOVE])]];
                let by = (of(given) - expected) as i8;
                let folded = ((i32::from(by) << 1) ^ (i32::from(by) >> 7)) as u32 & 255;
                let folded = self.p.tree(
                    io,
                    (CHANNEL + channel * 8, CHANNEL + channel * 8),
                    &contexts,
                    8,
                    folded,
                );
                let by = (folded >> 1).cast_signed() ^ -((folded & 1).cast_signed());
                colour |= ((expected + by) as u32 & 255) << shift;
                missed = size_of_run(folded) + 1;
            }
        }
        self.p.arena.set(next, follows | 1);
        self.p.arena.set(next + 1, colour);
        // To the front, those before it one back.
        let word = colour | WRITTEN;
        let mut held = word;
        for at in 0..RECENTS {
            let here = self.p.arena.get(recent + at);
            self.p.arena.set(recent + at, held);
            if here == word || here == 0 {
                break;
            }
            held = here;
        }
        colour
    }

    /// A cell of a typed row. What it holds is told in as many bits as any other of its kind, and
    /// no context sees it.
    fn even_cell<I: Io>(&mut self, io: &mut I, given: &Item, last: Option<&Item>) -> Item {
        // One cell in 64 is not ASCII: what is typed mostly is, and what is not already costs more.
        const OTHER: u32 = 1 << (super::predict::PROB_BITS - 6);
        // Most cells look like the one before.
        const TURNS: u32 = 1 << (super::predict::PROB_BITS - 4);
        let mut item = Item {
            run: 1,
            ..Item::default()
        };
        item.cp = if io.bit(OTHER, given.cp >= 128) {
            io.even(11, given.cp >> 10) << 10 | io.even(10, given.cp & 1023)
        } else {
            io.even(7, given.cp)
        };
        let same = last.map_or((0, 0), Item::style);
        (item.fg, item.bg) = same;
        if io.bit(TURNS, given.style() != same) {
            let nothing = Told {
                guess: None,
                predicted: &[None; PREDICTORS],
                sure: 0,
                sureness: 0,
                history: [0; PREDICTORS],
                remaining: 1,
            };
            let before = Before {
                item: last.copied(),
                cps: [1, 0, 0, 0],
                pair: 0,
                phase: 1,
            };
            (item.fg, item.bg) = self.style(io, given, &nothing, &before);
        }
        item
    }
}

const _: () = {
    // Every codepoint fits its block.
    assert!(char::MAX as u32 >> 7 < 1 << 14);
};

impl Model {
    pub(super) fn bytes(&self) -> usize {
        self.p.arena.bytes()
    }
}
