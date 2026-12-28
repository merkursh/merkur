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
    items: u16,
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
    (row & 255) as u32 | (items & 1023) << 8 | fold << 18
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
    pub(super) fn place(self, arena: &Arena, row: u32, shift: i32) -> Place {
        if !self.holds(arena, row) {
            return Place::default();
        }
        let items = (arena.get(self.at(row)) >> 8 & 1023) as u16;
        Place {
            row,
            items,
            at: 0,
            starts: 0,
            shift,
        }
    }

    /// The row at `row` from its item `at`, which starts in column `starts`: column `col` of the
    /// coded row.
    #[inline]
    pub(super) fn place_at(self, arena: &Arena, row: u32, at: u16, starts: i32, col: i32) -> Place {
        let mut place = self.place(arena, row, starts - col);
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
        None
    }

    /// The row written after the one at `row` in the same fold, when it is the one below.
    pub(super) fn below(self, arena: &Arena, row: u32) -> Result<u32, u16> {
        let word = arena.get(self.at(row));
        let next = row.wrapping_add(1 + ITEM * (word >> 8 & 1023));
        let number = (word & 255) as u16;
        if next != arena.get(self.head) {
            let after = arena.get(self.at(next));
            if after >> 18 == word >> 18 && after & 255 == u32::from(number) + 1 {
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
}

impl Writer {
    /// Which of the row's items `next` will be, or joins.
    pub(super) fn items_if(&self, next: Option<&Item>) -> u32 {
        self.items
            - u32::from(self.items > 0 && next.is_some_and(|next| self.last.same_cells(next)))
    }

    pub(super) fn push(&mut self, arena: &mut Arena, item: Item) {
        if self.items > 0 && self.last.same_cells(&item) {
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
            header(row, self.items, fold & 0x3fff),
        );
        arena.set(self.ring.head, self.row.wrapping_add(1 + ITEM * self.items));
        self.row
    }
}
