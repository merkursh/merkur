//! What a model remembers of the screen: rows as items, in a ring both ends write alike, and the
//! places in it that predict the next item.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "items pack a run below 2048 and a style in words, and columns are below 1024"
)]

use super::arena::Arena;

/// A run of equal cells: codepoint and count in one word, then its style.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Item {
    pub cp: u32,
    /// The foreground: 24 bits of colour, whether it is written, then the five attribute bits.
    pub fg: u32,
    /// The background: 24 bits of colour, and whether it is written.
    pub bg: u32,
    pub run: u16,
}

pub(super) const WRITTEN: u32 = 1 << 24;

/// Set in a kept item's background: a cell told flat, as one that may have been typed.
const FLAT: u32 = 1 << 31;
/// Set in the header of a kept row that holds such cells.
const HOLDS_FLAT: u32 = 1 << 18;
const FOLD_AT: u32 = 19;

/// What a place shows of the cells told flat. Nothing about a frame that may be an echo may follow
/// from them but whether they are as they were.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u16)]
pub(super) enum Sight {
    /// Nothing: the row ends where they begin, and goes on after them.
    Hidden = 1 << 10,
    /// All of them, equal neighbours as one item.
    Whole = 2 << 10,
    /// Each as it is kept, with its mark.
    Kept = 3 << 10,
}

/// The items a row can have, below its sight.
const ITEMS: u16 = 1023;

impl Item {
    /// A default space.
    pub(super) const fn blank(run: u16) -> Self {
        Self {
            cp: 32,
            fg: 0,
            bg: 0,
            run,
        }
    }

    #[inline(always)]
    pub(super) const fn style(&self) -> (u32, u32) {
        (self.fg, self.bg)
    }

    #[inline(always)]
    pub(super) fn same_cells(&self, other: &Self) -> bool {
        self.cp == other.cp && self.style() == other.style()
    }
}

/// Words of the ring. A 200 by 60 screen of nothing but single cells takes 36,060.
pub(super) const RING: usize = 1 << 16;
const ITEM: u32 = 3;

/// A place in a kept row, moved to the right as the row that follows it is told.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Place {
    /// The row's header, zero when there is none.
    pub(super) row: u32,
    /// How many items, none where the row holds cells told flat: then `flat` says how many, and
    /// above them the sight. So the way most rows take asks nothing of it.
    items: u16,
    flat: u16,
    at: u16,
    /// The column item `at` starts in.
    starts: i32,
    /// What to add to a column of the coded row to have the kept row's.
    shift: i32,
}

/// The ring, at `base` of the arena, its head in the word `head`.
#[derive(Clone, Copy)]
pub(super) struct Ring {
    pub(super) base: usize,
    pub(super) head: usize,
}

const fn header(row: u16, items: u32, fold: u32) -> u32 {
    (row & 255) as u32 | (items & 1023) << 8 | fold << FOLD_AT
}

impl Ring {
    #[inline(always)]
    fn at(self, pos: u32) -> usize {
        self.base + (pos as usize & (RING - 1))
    }

    /// Whether the row at `pos` is still whole.
    #[inline(always)]
    pub(super) fn holds(self, arena: &Arena, pos: u32) -> bool {
        pos != 0 && arena.get(self.head).wrapping_sub(pos).wrapping_sub(1) < RING as u32
    }

    #[inline(always)]
    fn item(self, arena: &Arena, row: u32, at: u16) -> Item {
        let pos = row.wrapping_add(1 + ITEM * u32::from(at));
        let word = arena.get(self.at(pos));
        Item {
            cp: word & 0x1f_ffff,
            run: (word >> 21) as u16,
            fg: arena.get(self.at(pos.wrapping_add(1))),
            bg: arena.get(self.at(pos.wrapping_add(2))),
        }
    }

    /// The start of the row at `row`, whose column `shift` is the coded row's column zero.
    #[inline]
    pub(super) fn place(self, arena: &Arena, row: u32, shift: i32, sight: Sight) -> Place {
        if !self.holds(arena, row) {
            return Place::default();
        }
        let word = arena.get(self.at(row));
        let items = (word >> 8 & 1023) as u16;
        let (items, flat) = if word & HOLDS_FLAT != 0 {
            (0, items | sight as u16)
        } else {
            (items, 0)
        };
        Place {
            row,
            items,
            flat,
            at: 0,
            starts: 0,
            shift,
        }
    }

    /// The row at `row` from its item `at`, which starts in column `starts`: column `col` of the
    /// coded row.
    #[inline]
    pub(super) fn place_at(
        self,
        arena: &Arena,
        row: u32,
        at: u16,
        starts: i32,
        col: i32,
        sight: Sight,
    ) -> Place {
        let mut place = self.place(arena, row, starts - col, sight);
        (place.at, place.starts) = (at, starts);
        place
    }

    /// What `place` holds from column `col` of the coded row to the end of its item. Columns of
    /// one place are asked for from left to right.
    #[inline]
    pub(super) fn from(self, arena: &Arena, place: &mut Place, col: u16) -> Option<Item> {
        if place.row == 0 {
            return None;
        }
        let col = i32::from(col) + place.shift;
        while place.at < place.items {
            let item = self.item(arena, place.row, place.at);
            let end = place.starts + i32::from(item.run);
            if col < end {
                return (col >= place.starts).then_some(Item {
                    run: (end - col) as u16,
                    ..item
                });
            }
            place.starts = end;
            place.at += 1;
        }
        if place.flat == 0 {
            return None;
        }
        // By value: an address given away would keep every place in memory.
        let (item, at, starts) =
            self.flat_from(arena, place.row, place.flat, (place.at, place.starts), col);
        (place.at, place.starts) = (at, starts);
        item
    }

    /// [`Self::from`], of a row that holds cells told flat: what the sight in `flat` shows, and the
    /// item it is in.
    #[cold]
    #[inline(never)]
    fn flat_from(
        self,
        arena: &Arena,
        row: u32,
        flat: u16,
        (mut at, mut starts): (u16, i32),
        col: i32,
    ) -> (Option<Item>, u16, i32) {
        const KEPT: u16 = Sight::Kept as u16;
        const HIDDEN: u16 = Sight::Hidden as u16;
        let items = flat & ITEMS;
        while at < items {
            let mut item = self.item(arena, row, at);
            let end = starts + i32::from(item.run);
            if col >= end {
                (at, starts) = (at + 1, end);
                continue;
            }
            item.run = (end - col) as u16;
            let shown = match flat & !ITEMS {
                KEPT => true,
                HIDDEN => item.bg & FLAT == 0,
                _ => {
                    item.bg &= !FLAT;
                    for next in at + 1..items {
                        let mut next = self.item(arena, row, next);
                        next.bg &= !FLAT;
                        if !next.same_cells(&item) {
                            break;
                        }
                        item.run += next.run;
                    }
                    true
                }
            };
            return ((shown && col >= starts).then_some(item), at, starts);
        }
        (None, at, starts)
    }

    /// Whether the row at `row` holds cells told flat.
    pub(super) fn holds_flat(self, arena: &Arena, row: u32) -> bool {
        row != 0 && arena.get(self.at(row)) & HOLDS_FLAT != 0
    }

    /// Which screen row the row at `row` was.
    pub(super) fn number(self, arena: &Arena, row: u32) -> usize {
        (arena.get(self.at(row)) & 255) as usize
    }

    /// The next stretch of cells told flat from column `col` up to `end`, of the row at `row`.
    pub(super) fn next_flat(
        self,
        arena: &Arena,
        row: u32,
        mut col: u16,
        end: u16,
    ) -> Option<(u16, u16)> {
        let mut place = self.place(arena, row, 0, Sight::Kept);
        if place.flat == 0 {
            return None;
        }
        let mut from = None;
        while col < end {
            let Some(item) = self.from(arena, &mut place, col) else {
                break;
            };
            if item.bg & FLAT != 0 {
                from.get_or_insert(col);
            } else if from.is_some() {
                break;
            }
            col = end.min(col + item.run);
        }
        from.map(|from| (from, col))
    }

    /// The row written after the one at `row` in the same fold, when it is the one below.
    pub(super) fn below(self, arena: &Arena, row: u32) -> Result<u32, u16> {
        let word = arena.get(self.at(row));
        let next = row.wrapping_add(1 + ITEM * (word >> 8 & 1023));
        let number = (word & 255) as u16;
        if next != arena.get(self.head) {
            let after = arena.get(self.at(next));
            if after >> FOLD_AT == word >> FOLD_AT && after & 255 == u32::from(number) + 1 {
                return Ok(next);
            }
        }
        Err(number)
    }

    /// Begin a row at the head.
    pub(super) fn begin(self, arena: &mut Arena) -> Writer {
        // A header is never at zero, which names no row.
        let head = arena.get(self.head).max(1);
        Writer {
            ring: self,
            row: head,
            items: 0,
            last: Item::default(),
            flat: false,
        }
    }

    /// Copy the row at `row` to the head.
    pub(super) fn renew(self, arena: &mut Arena, row: u32, fold: u32) -> u32 {
        let word = arena.get(self.at(row));
        let mut writer = self.begin(arena);
        for at in 0..(word >> 8 & 1023) as u16 {
            let item = self.item(arena, row, at);
            writer.push(arena, item);
        }
        writer.end(arena, (word & 255) as u16, fold)
    }

    /// Words the row at `row` takes.
    pub(super) fn words(self, arena: &Arena, row: u32) -> u32 {
        1 + ITEM * (arena.get(self.at(row)) >> 8 & 1023)
    }
}

pub(super) struct Writer {
    ring: Ring,
    row: u32,
    items: u32,
    last: Item,
    flat: bool,
}

impl Writer {
    /// How many items the row has.
    pub(super) const fn items(&self) -> u32 {
        self.items
    }

    /// Whether `next` goes on with the last item.
    pub(super) fn joins(&self, next: Option<&Item>) -> bool {
        self.items > 0 && next.is_some_and(|next| self.last.same_cells(next))
    }

    /// Cells told flat: each an item, so that what they are does not show in how many there are.
    pub(super) fn push_flat(&mut self, arena: &mut Arena, item: Item) {
        for _ in 0..item.run {
            self.push(
                arena,
                Item {
                    bg: item.bg | FLAT,
                    run: 1,
                    ..item
                },
            );
        }
    }

    pub(super) fn push(&mut self, arena: &mut Arena, item: Item) {
        self.flat |= item.bg & FLAT != 0;
        if self.items > 0 && item.bg & FLAT == 0 && self.last.same_cells(&item) {
            // Equal neighbours are one item, so a composed row has one form.
            self.last.run += item.run;
        } else {
            self.items += 1;
            self.last = item;
        }
        let pos = self.row.wrapping_add(1 + ITEM * (self.items - 1));
        arena.set(
            self.ring.at(pos),
            self.last.cp & 0x1f_ffff | u32::from(self.last.run) << 21,
        );
        arena.set(self.ring.at(pos.wrapping_add(1)), self.last.fg);
        arena.set(self.ring.at(pos.wrapping_add(2)), self.last.bg);
    }

    pub(super) fn end(self, arena: &mut Arena, row: u16, fold: u32) -> u32 {
        arena.set(
            self.ring.at(self.row),
            header(row, self.items, fold & 0x1fff) | if self.flat { HOLDS_FLAT } else { 0 },
        );
        arena.set(self.ring.head, self.row.wrapping_add(1 + ITEM * self.items));
        self.row
    }
}
