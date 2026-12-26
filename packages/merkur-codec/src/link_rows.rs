//! Small row bodies as symbols: a typed character, a ruler or clock digit, a spinner's glyph.
//!
//! A general compressor sees such a body as a dozen unrelated bytes. Next to the frame's own
//! cursor and the last cells an acknowledged datagram wrote, it is where the run stands, which
//! is nearly always known, and the characters.
//!
//! A character takes the same whichever it is: what a trained table would save on a common one
//! is what the length of a typed one would give away.

use super::{
    CELL_COUNT, CELL_LEFT, CELL_ROW, CODED_BODY_BYTES, CP_CLASS, Io, RUN, RUN_LENGTH, STYLE,
    STYLE_COLOR, WHERE, WRAP_MODE, low8, low16,
};
use crate::cell::{HAS_BG, HAS_FG, RLE};
use crate::encode::{COLOR_LITERAL_ESCAPE, COLOR_MODE_LITERAL};
use crate::varint::{decode_varint_u32, encode_varint_u32};
use crate::{
    MAX_TERMINAL_COLUMNS, ROW_CELL_COUNT_MASK, ROW_FLAG_GRAPHICS, ROW_FLAG_LINKS, ROW_FLAG_WRAPPED,
    ROW_LEFT_MASK, ROW_PREFIX_BYTES,
};

/// The most row entries a coded body has.
const MAX_ENTRIES: u16 = 6;

/// The run ends where the cursor stands: a character just typed.
const AT_CURSOR_END: u8 = 0;
/// The run starts there: a character just erased.
const AT_CURSOR: u8 = 1;
/// The run starts where the last one away from the cursor did.
const AT_AWAY: u8 = 2;
const ELSEWHERE: u8 = 3;

const STYLE_SAME: u8 = 0;
const STYLE_PLAIN: u8 = 1;
const STYLE_GIVEN: u8 = 2;

const CP_ASCII: u8 = 0;
/// Among the 128 characters the last one beyond ASCII was among.
const CP_BLOCK: u8 = 1;
const CP_ANY: u8 = 2;

/// One run of equal cells.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Item {
    /// Attributes and which colours follow, without the run bit.
    tag: u8,
    /// Each present colour as the row writes it: a palette index, or 24 bits over the escape.
    colors: [u32; 2],
    codepoint: u32,
    run: u16,
}

/// Where the last run was written, and its last cell.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Spot {
    row: u16,
    left: u16,
    count: u16,
    pen: Item,
    /// Where the last character beyond ASCII was, in blocks of 128. The words of a script keep
    /// it across the spaces between them.
    block: u32,
}

/// The last run at the cursor, and the last one away from it.
pub(super) type Spots = [Spot; 2];

impl Spot {
    pub(super) const START: Self = Self {
        row: 0,
        left: 0,
        count: 1,
        pen: Item {
            tag: 0,
            colors: [0; 2],
            codepoint: b' ' as u32,
            run: 1,
        },
        block: 0,
    };
}

/// Reads the row layout the sender was given; the receiver has none.
struct Source<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Source<'_> {
    fn byte(&mut self) -> Option<u8> {
        let byte = self.bytes.get(self.at).copied();
        self.at += 1;
        byte
    }

    fn word(&mut self) -> Option<u16> {
        Some(u16::from_be_bytes([self.byte()?, self.byte()?]))
    }

    fn color(&mut self, mode: u8) -> Option<u32> {
        let rgb = |source: &mut Self| {
            Some(u32::from_be_bytes([
                0,
                source.byte()?,
                source.byte()?,
                source.byte()?,
            ]))
        };
        if mode == COLOR_MODE_LITERAL {
            return rgb(self);
        }
        match self.byte()? {
            COLOR_LITERAL_ESCAPE => Some(u32::from(COLOR_LITERAL_ESCAPE) << 24 | rgb(self)?),
            index => Some(u32::from(index) << 24),
        }
    }

    fn item(&mut self, mode: u8) -> Option<Item> {
        let tag = self.byte()?;
        let codepoint = decode_varint_u32(self.bytes, &mut self.at).ok()?;
        let mut colors = [0; 2];
        for (color, flag) in colors.iter_mut().zip([HAS_FG, HAS_BG]) {
            if tag & flag != 0 {
                *color = self.color(mode)?;
            }
        }
        let run = if tag & RLE == 0 {
            1
        } else {
            decode_varint_u32(self.bytes, &mut self.at)
                .ok()?
                .try_into()
                .ok()?
        };
        Some(Item {
            tag: tag & !RLE,
            colors,
            codepoint,
            run,
        })
    }
}

fn write_item(out: &mut Vec<u8>, mode: u8, item: &Item) {
    out.push(item.tag | if item.run > 1 { RLE } else { 0 });
    encode_varint_u32(out, item.codepoint);
    for (color, flag) in item.colors.into_iter().zip([HAS_FG, HAS_BG]) {
        if item.tag & flag == 0 {
            continue;
        }
        let [index, rgb @ ..] = color.to_be_bytes();
        if mode != COLOR_MODE_LITERAL {
            out.push(index);
        }
        if mode == COLOR_MODE_LITERAL || index == COLOR_LITERAL_ESCAPE {
            out.extend_from_slice(&rgb);
        }
    }
    if item.run > 1 {
        encode_varint_u32(out, item.run.into());
    }
}

/// Walk the `row_count` entries of a body: `body` when sending, none when receiving. The
/// entries' bytes are appended to `out` on both ends, so a sender can tell whether they are its
/// own. `None` when they have no such form.
pub(super) fn walk<I: Io>(
    io: &mut I,
    spots: &mut Spots,
    (cursor_row, cursor_col): (u16, u16),
    row_count: u16,
    body: Option<&[u8]>,
    out: &mut Vec<u8>,
) -> Option<()> {
    if !(1..=MAX_ENTRIES).contains(&row_count) {
        return None;
    }
    let from = out.len();
    let mut source = Source {
        bytes: body.unwrap_or(&[]),
        at: 0,
    };
    let sending = body.is_some();
    for _ in 0..row_count {
        let (mut row, mut left, mut count, mut wrapped, mut mode) = (0, 0, 1, false, 0);
        if sending {
            (row, left) = (source.word()?, source.word()?);
            let field = source.word()?;
            (count, wrapped) = (field & ROW_CELL_COUNT_MASK, field & ROW_FLAG_WRAPPED != 0);
            source.word()?;
            mode = source.byte()?;
            if left & (ROW_FLAG_LINKS | ROW_FLAG_GRAPHICS) != 0 || mode > COLOR_MODE_LITERAL {
                return None;
            }
        }
        let [_, away] = *spots;
        let place = io.symbol(
            WHERE,
            match (row, left) {
                _ if row == cursor_row && left.checked_add(count) == Some(cursor_col) => {
                    AT_CURSOR_END
                }
                _ if (row, left) == (cursor_row, cursor_col) => AT_CURSOR,
                _ if (row, left) == (away.row, away.left) => AT_AWAY,
                _ => ELSEWHERE,
            },
        );
        if place > ELSEWHERE {
            return None;
        }
        if place == ELSEWHERE {
            row = low16(io.near(CELL_ROW, away.row.into(), row.into()));
            left = low16(io.near(CELL_LEFT, away.left.into(), left.into()));
        }
        let usual = if place == AT_AWAY { away.count } else { 1 };
        count = low16(io.near(CELL_COUNT + usize::from(place), usual.into(), count.into()));
        (row, left) = match place {
            AT_CURSOR_END => (cursor_row, cursor_col.checked_sub(count)?),
            AT_CURSOR => (cursor_row, cursor_col),
            AT_AWAY => (away.row, away.left),
            _ => (row, left),
        };
        if count == 0 || usize::from(count) > MAX_TERMINAL_COLUMNS || left > ROW_LEFT_MASK {
            return None;
        }
        let facts = io.symbol(WRAP_MODE, u8::from(wrapped) | mode << 1);
        (wrapped, mode) = (facts & 1 != 0, facts >> 1);
        if mode > COLOR_MODE_LITERAL {
            return None;
        }
        let start = out.len();
        out.extend_from_slice(&row.to_be_bytes());
        out.extend_from_slice(&left.to_be_bytes());
        out.extend_from_slice(&(count | if wrapped { ROW_FLAG_WRAPPED } else { 0 }).to_be_bytes());
        out.extend_from_slice(&[0, 0, mode]);
        let slot = usize::from(place >= AT_AWAY);
        let spot = spots.get_mut(slot)?;
        (spot.row, spot.left, spot.count) = (row, left, count);
        let mut covered = 0;
        while covered < count {
            let given = if sending {
                Some(source.item(mode)?)
            } else {
                None
            };
            let context = if covered == 0 { slot } else { 2 };
            let item = item(
                io,
                &spot.pen,
                &mut spot.block,
                context,
                mode,
                count - covered,
                given,
            )?;
            write_item(out, mode, &item);
            covered += item.run;
            spot.pen = item;
            if out.len() - from > CODED_BODY_BYTES {
                return None;
            }
        }
        let length = u16::try_from(out.len() - start - ROW_PREFIX_BYTES).ok()?;
        out.get_mut(start + 6..start + 8)?
            .copy_from_slice(&length.to_be_bytes());
    }
    Some(())
}

/// Walk one run of cells written after `pen`, with `room` cells left.
fn item<I: Io>(
    io: &mut I,
    pen: &Item,
    block: &mut u32,
    context: usize,
    mode: u8,
    room: u16,
    given: Option<Item>,
) -> Option<Item> {
    let g = given.unwrap_or(*pen);
    let style = io.symbol(
        STYLE + context,
        match g.tag {
            _ if (g.tag, g.colors) == (pen.tag, pen.colors) => STYLE_SAME,
            0 => STYLE_PLAIN,
            _ => STYLE_GIVEN,
        },
    );
    let (tag, colors) = match style {
        STYLE_SAME => (pen.tag, pen.colors),
        STYLE_PLAIN => (0, [0; 2]),
        STYLE_GIVEN => {
            let tag = low8(io.raw(7, g.tag.into()));
            let mut colors = [0; 2];
            for (index, flag) in [HAS_FG, HAS_BG]
                .into_iter()
                .enumerate()
                .filter(|(_, flag)| tag & flag != 0)
            {
                let (now, was) = (*g.colors.get(index)?, *pen.colors.get(index)?);
                let held = pen.tag & flag != 0;
                if held && io.symbol(STYLE_COLOR, u8::from(now != was)) == 0 {
                    *colors.get_mut(index)? = was;
                    continue;
                }
                let first = if mode == COLOR_MODE_LITERAL {
                    0
                } else {
                    io.raw(8, now >> 24)
                };
                let literal =
                    mode == COLOR_MODE_LITERAL || first == u32::from(COLOR_LITERAL_ESCAPE);
                *colors.get_mut(index)? = first << 24
                    | if literal {
                        io.word(24, now & 0xff_ffff)
                    } else {
                        0
                    };
            }
            (tag, colors)
        }
        _ => return None,
    };
    let class = io.symbol(
        CP_CLASS + context,
        match g.codepoint {
            0..=0x7f => CP_ASCII,
            near if near >> 7 == *block => CP_BLOCK,
            _ => CP_ANY,
        },
    );
    let codepoint = match class {
        CP_ASCII => io.raw(7, g.codepoint & 0x7f),
        CP_BLOCK => *block << 7 | io.raw(7, g.codepoint & 0x7f),
        CP_ANY => io.word(21, g.codepoint),
        _ => return None,
    };
    if codepoint > 0x10_ffff {
        return None;
    }
    if codepoint > 0x7f {
        *block = codepoint >> 7;
    }
    let mut run = 1;
    if room > 1 && io.symbol(RUN, u8::from(g.run > 1)) != 0 {
        run = u16::try_from(io.number(RUN_LENGTH, u32::from(g.run.wrapping_sub(2))))
            .ok()?
            .checked_add(2)?;
    }
    (run <= room).then_some(Item {
        tag,
        colors,
        codepoint,
        run,
    })
}
