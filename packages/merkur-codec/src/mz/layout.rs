//! Row-layout bytes to items, and back to the same bytes.
#![expect(clippy::indexing_slicing, reason = "a table of 256 at a byte")]

use super::screen::{Item, WRITTEN};
use super::walk::{Entry, Rows};
use crate::cell::{HAS_BG, HAS_FG, RLE};
use crate::encode::{COLOR_LITERAL_ESCAPE, COLOR_MODE_INDEXED, COLOR_MODE_LITERAL};
use crate::theme::{INDEXED_COLOR_TABLE, indexed_color_for};
use crate::{
    LINK_SPAN_BYTES, LINK_TABLE_COUNT_BYTES, ROW_CELL_COUNT_MASK, ROW_FLAG_GRAPHICS,
    ROW_FLAG_LINKS, ROW_FLAG_WRAPPED, ROW_LEFT_MASK, ROW_PREFIX_BYTES,
};

const ATTRIBUTE_BITS: u8 = 0b1_1111;
const GRAPHICS_LENGTH_BYTES: usize = 4;

fn u16_at(bytes: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_be_bytes(*bytes.get(at..)?.first_chunk()?))
}

#[inline]
fn packed([red, green, blue]: [u8; 3]) -> u32 {
    u32::from_be_bytes([0, red, green, blue])
}

/// Parse `count` entries that make up all of `bytes`. `None` when they do not.
pub(super) fn parse(bytes: &[u8], count: u16, rows: &mut Rows) -> Option<()> {
    rows.clear();
    let mut at = 0;
    for _ in 0..count {
        let start = at;
        let (left, cells) = (u16_at(bytes, at + 2)?, u16_at(bytes, at + 4)?);
        let mut entry = Entry {
            row: u16_at(bytes, at)?,
            left: left & ROW_LEFT_MASK,
            cells: cells & ROW_CELL_COUNT_MASK,
            wrapped: cells & ROW_FLAG_WRAPPED != 0,
            ..Entry::default()
        };
        let length = usize::from(u16_at(bytes, at + 6)?);
        at += ROW_PREFIX_BYTES;
        if left & ROW_FLAG_LINKS != 0 {
            let table = LINK_TABLE_COUNT_BYTES + usize::from(u16_at(bytes, at)?) * LINK_SPAN_BYTES;
            rows.extra.extend_from_slice(bytes.get(at..at + table)?);
            at += table;
        }
        entry.links_end = u32::try_from(rows.extra.len()).ok()?;
        let literal = *bytes.get(at)? == COLOR_MODE_LITERAL;
        at += 1;
        let mut covered = 0;
        while covered < entry.cells {
            let tag = *bytes.get(at)?;
            at += 1;
            let mut item = Item {
                cp: crate::decode_varint_u32(bytes, &mut at).ok()?,
                fg: u32::from(tag >> 2 & ATTRIBUTE_BITS) << 25,
                bg: 0,
                run: 1,
            };
            if item.cp >= 1 << 21 {
                return None;
            }
            for (bit, ground) in [(HAS_FG, &mut item.fg), (HAS_BG, &mut item.bg)] {
                if tag & bit != 0 {
                    let first = *bytes.get(at)?;
                    at += usize::from(!literal);
                    *ground |= WRITTEN
                        | if literal || first == COLOR_LITERAL_ESCAPE {
                            at += 3;
                            packed(*bytes.get(at - 3..)?.first_chunk()?)
                        } else {
                            packed(INDEXED_COLOR_TABLE[usize::from(first)])
                        };
                }
            }
            if tag & RLE != 0 {
                item.run = u16::try_from(crate::decode_varint_u32(bytes, &mut at).ok()?).ok()?;
            }
            let begun = covered != 0;
            covered = covered.checked_add(item.run)?;
            // One form for the same cells: neighbours that are alike are one item, as they are read.
            match rows.items.last_mut() {
                Some(last) if begun && last.same_cells(&item) => last.run += item.run,
                _ => rows.items.push(item),
            }
        }
        if covered != entry.cells || entry.cells == 0 {
            return None;
        }
        if left & ROW_FLAG_GRAPHICS != 0 {
            let len = u32::from_be_bytes(*bytes.get(at..)?.first_chunk()?) as usize;
            at += GRAPHICS_LENGTH_BYTES;
            if len == 0 || len > crate::graphics::MAX_GRAPHICS_SECTION_BYTES {
                return None;
            }
            rows.extra.extend_from_slice(bytes.get(at..at + len)?);
            at += len;
        }
        let _ = (start, length);
        entry.graphics_end = u32::try_from(rows.extra.len()).ok()?;
        entry.items_end = u32::try_from(rows.items.len()).ok()?;
        rows.entries.push(entry);
    }
    (at == bytes.len()).then_some(())
}

/// Write `rows` as row-layout bytes onto `out`, as the encoder of cells writes them.
pub(super) fn print(rows: &Rows, out: &mut Vec<u8>) {
    let (mut item_at, mut extra_at) = (0, 0);
    for entry in &rows.entries {
        let start = out.len();
        let links = rows
            .extra
            .get(extra_at..entry.links_end as usize)
            .unwrap_or(&[]);
        let graphics = rows
            .extra
            .get(entry.links_end as usize..entry.graphics_end as usize)
            .unwrap_or(&[]);
        extra_at = entry.graphics_end as usize;
        let left = entry.left
            | if links.is_empty() { 0 } else { ROW_FLAG_LINKS }
            | if graphics.is_empty() {
                0
            } else {
                ROW_FLAG_GRAPHICS
            };
        out.extend_from_slice(&entry.row.to_be_bytes());
        out.extend_from_slice(&left.to_be_bytes());
        out.extend_from_slice(
            &(entry.cells | if entry.wrapped { ROW_FLAG_WRAPPED } else { 0 }).to_be_bytes(),
        );
        out.extend_from_slice(&[0; 2]);
        out.extend_from_slice(links);
        let items = rows
            .items
            .get(item_at..entry.items_end as usize)
            .unwrap_or(&[]);
        item_at = entry.items_end as usize;
        let index = |ground: u32| {
            let [_, red, green, blue] = ground.to_be_bytes();
            indexed_color_for([red, green, blue]).filter(|&index| index != COLOR_LITERAL_ESCAPE)
        };
        let mode = out.len();
        out.push(COLOR_MODE_INDEXED);
        let (mut colours, mut literals) = (0, 0);
        for item in items {
            push_item(item, out, |ground, out| {
                colours += 1;
                match index(ground) {
                    Some(index) => out.push(index),
                    None => {
                        literals += 1;
                        out.push(COLOR_LITERAL_ESCAPE);
                        out.extend_from_slice(&ground.to_be_bytes()[1..]);
                    }
                }
            });
        }
        if colours * 3 < colours - literals + literals * 4 {
            out.truncate(mode);
            out.push(COLOR_MODE_LITERAL);
            for item in items {
                push_item(item, out, |ground, out| {
                    out.extend_from_slice(&ground.to_be_bytes()[1..])
                });
            }
        }
        // The prefix's length counts what lies between it and the graphics section.
        let length = u16::try_from(out.len() - start - ROW_PREFIX_BYTES).unwrap_or(u16::MAX);
        if let Some(field) = out.get_mut(start + 6..start + 8) {
            field.copy_from_slice(&length.to_be_bytes());
        }
        if !graphics.is_empty() {
            out.extend_from_slice(&u32::try_from(graphics.len()).unwrap_or(0).to_be_bytes());
            out.extend_from_slice(graphics);
        }
    }
}

#[inline]
fn push_item(item: &Item, out: &mut Vec<u8>, mut colour: impl FnMut(u32, &mut Vec<u8>)) {
    let mut tag = ((item.fg >> 25) as u8 & ATTRIBUTE_BITS) << 2;
    for (bit, ground) in [(HAS_FG, item.fg), (HAS_BG, item.bg)] {
        if ground & WRITTEN != 0 {
            tag |= bit;
        }
    }
    if item.run > 1 {
        tag |= RLE;
    }
    out.push(tag);
    crate::encode_varint_u32(out, item.cp);
    for ground in [item.fg, item.bg] {
        if ground & WRITTEN != 0 {
            colour(ground, out);
        }
    }
    if item.run > 1 {
        crate::encode_varint_u32(out, item.run.into());
    }
}

/// Each of `count` entries' row, and how many bytes it takes.
pub(super) fn sizes(bytes: &[u8], count: u16) -> impl Iterator<Item = (u16, usize)> + '_ {
    let mut at = 0;
    (0..count).map_while(move |_| {
        let start = at;
        let (row, flags) = (u16_at(bytes, at)?, u16_at(bytes, at + 2)?);
        at += ROW_PREFIX_BYTES + usize::from(u16_at(bytes, at + 6)?);
        if flags & ROW_FLAG_GRAPHICS != 0 {
            at += GRAPHICS_LENGTH_BYTES
                + u32::from_be_bytes(*bytes.get(at..)?.first_chunk()?) as usize;
        }
        Some((row, at - start))
    })
}

/// The row of the last of `count` entries.
pub(super) fn last_row(bytes: &[u8], count: u16) -> Option<u16> {
    sizes(bytes, count).last().map(|(row, _)| row)
}
