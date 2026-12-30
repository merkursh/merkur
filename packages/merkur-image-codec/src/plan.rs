//! What an object says about its whole tile before any pixel, and what every tile starts from.

use crate::entropy::Model;
use crate::walk::contexts;

/// How the pixels that nothing around them names are spelled out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Style {
    /// Predicted, and so is every other pixel: colours hardly recur in this tile.
    Smooth = 0,
    /// Predicted.
    Mixed = 1,
    /// Green, then the colour that last had that green: the tile has few colours.
    Few = 2,
}

/// The neighbours a prediction weighs: W, N, NW, NE, WW and NN.
pub const TAPS: usize = 6;
/// What the rows above look like; see [`crate::predict::class`].
pub const CLASSES: usize = 4;
/// Green, the two differences from it, and alpha.
pub const KINDS: usize = 3;

/// 64ths by kind, class and tap. The six of a class add up to 64.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Weights(pub [[[i16; TAPS]; CLASSES]; KINDS]);

impl Weights {
    /// The five that are stored; N makes up the rest.
    pub fn stored([w, _, nw, ne, ww, nn]: [i16; TAPS]) -> [i8; TAPS - 1] {
        #[expect(
            clippy::cast_possible_truncation,
            reason = "weights are fitted as bytes"
        )]
        [w, nw, ne, ww, nn].map(|weight| weight as i8)
    }

    pub fn from_stored(stored: [i8; TAPS - 1]) -> [i16; TAPS] {
        let [w, nw, ne, ww, nn] = stored.map(i16::from);
        [w, 64 - w - nw - ne - ww - nn, nw, ne, ww, nn]
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Plan {
    pub style: Style,
    pub weights: Weights,
    /// How much of green's error to add to the first and second difference, and of the
    /// first's to the second, in 64ths.
    pub cross: [i8; 3],
}

/// Set in the first byte when the cross weights follow.
const CROSS: u8 = 4;

impl Plan {
    /// The longest a stored plan can be.
    pub const BYTES: usize = 3 + KINDS * CLASSES * (TAPS - 1) + 3;

    /// Writes the plan at the front of `out` and returns its length. Only weights that
    /// differ from the ones every tile starts from are written.
    pub fn store(&self, start: &Weights, out: &mut [u8]) -> usize {
        let crossed = self.cross != [0; 3];
        out[0] = self.style as u8 | if crossed { CROSS } else { 0 };
        if self.style == Style::Few {
            return 1;
        }
        let mut at = 3;
        let mut own = 0u16;
        let mut put = |value: i8| {
            out[at] = value.to_le_bytes()[0];
            at += 1;
        };
        for group in 0..KINDS * CLASSES {
            let (kind, class) = (group / CLASSES, group % CLASSES);
            let weights = self.weights.0[kind][class];
            if weights != start.0[kind][class] {
                own |= 1 << group;
                Weights::stored(weights).into_iter().for_each(&mut put);
            }
        }
        if crossed {
            self.cross.into_iter().for_each(&mut put);
        }
        out[1..3].copy_from_slice(&own.to_le_bytes());
        at
    }

    /// Reads a stored plan and returns it with the rest of the body.
    pub fn load<'a>(start: &Weights, body: &'a [u8]) -> Option<(Self, &'a [u8])> {
        let (&first, mut rest) = body.split_first()?;
        let mut plan = Self {
            style: match first & !CROSS {
                0 => Style::Smooth,
                1 => Style::Mixed,
                2 if first == 2 => Style::Few,
                _ => return None,
            },
            weights: *start,
            cross: [0; 3],
        };
        if plan.style == Style::Few {
            return Some((plan, rest));
        }
        let (&own, after) = rest.split_first_chunk::<2>()?;
        let own = u16::from_le_bytes(own);
        if own >> (KINDS * CLASSES) != 0 {
            return None;
        }
        rest = after;
        for group in (0..KINDS * CLASSES).filter(|group| own >> group & 1 == 1) {
            let (stored, after) = rest.split_first_chunk::<{ TAPS - 1 }>()?;
            rest = after;
            plan.weights.0[group / CLASSES][group % CLASSES] =
                Weights::from_stored(stored.map(u8::cast_signed));
        }
        if first & CROSS != 0 {
            let (stored, after) = rest.split_first_chunk::<3>()?;
            rest = after;
            plan.cross = stored.map(u8::cast_signed);
        }
        Some((plan, rest))
    }
}

/// The probabilities and weights every tile starts from.
pub struct Start {
    pub model: Model,
    pub weights: Weights,
}

const STORED_WEIGHTS: usize = KINDS * CLASSES * (TAPS - 1);

impl Start {
    pub fn load(stored: &[u8]) -> Self {
        let (weights, model) = stored.split_at(STORED_WEIGHTS);
        let mut stored = weights.as_chunks::<{ TAPS - 1 }>().0.iter();
        let mut next = || stored.next().map(|stored| stored.map(u8::cast_signed));
        Self {
            weights: Weights(std::array::from_fn(|_| {
                std::array::from_fn(|_| Weights::from_stored(next().unwrap_or_default()))
            })),
            model: Model::load(model, contexts::ALL),
        }
    }

    pub fn store(&self) -> Vec<u8> {
        let weights = self.weights.0.as_flattened().iter();
        let mut out: Vec<u8> = weights
            .flat_map(|weights| Weights::stored(*weights).map(i8::cast_unsigned))
            .collect();
        out.extend(self.model.store());
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plan_comes_back_as_it_was_stored() {
        let start = Start::load(crate::START).weights;
        let mut own = start;
        own.0[1][2] = Weights::from_stored([63, -63, 63, 63, 63]);
        for style in [Style::Smooth, Style::Mixed, Style::Few] {
            for (weights, cross) in [(start, [0; 3]), (own, [0; 3]), (own, [-127, 0, 127])] {
                let plan = Plan {
                    style,
                    weights,
                    cross,
                };
                if style == Style::Few && plan.cross != [0; 3] {
                    continue;
                }
                let mut out = [7; Plan::BYTES + 1];
                let length = plan.store(&start, &mut out);
                let (loaded, rest) = Plan::load(&start, &out[..=length]).unwrap();
                assert_eq!(rest, [7]);
                assert_eq!(loaded.style, style);
                if style != Style::Few {
                    assert_eq!(loaded, plan);
                }
                assert!(Plan::load(&start, &out[..length - 1]).is_none());
            }
        }
        for first in [3, 6, 7, 8, 255] {
            assert!(Plan::load(&start, &[first; Plan::BYTES]).is_none());
        }
        assert!(Plan::load(&start, &[0, 0, 16]).is_none());
    }
}
