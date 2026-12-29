//! Packed RGB, and the integer luma and colour-difference space blocks are coded in.
#![expect(
    clippy::cast_possible_wrap,
    clippy::cast_sign_loss,
    reason = "a channel is masked to eight bits first"
)]

/// One channel of a colour packed as `r | g << 8 | b << 16`.
#[inline(always)]
pub fn channel(colour: u32, index: usize) -> i32 {
    (colour >> (8 * index) & 255) as i32
}

#[inline(always)]
pub fn pack([r, g, b]: [i32; 3]) -> u32 {
    (r & 255) as u32 | ((g & 255) as u32) << 8 | ((b & 255) as u32) << 16
}

/// Luma, blue difference, red difference, each in 0..=255.
#[inline(always)]
pub fn from_rgb(colour: u32) -> [i32; 3] {
    let [r, g, b] = [0, 1, 2].map(|index| channel(colour, index));
    [
        (77 * r + 150 * g + 29 * b + 128) >> 8,
        ((-43 * r - 85 * g + 128 * b + 128) >> 8) + 128,
        ((128 * r - 107 * g - 21 * b + 128) >> 8) + 128,
    ]
}

/// The colour pixel coding sees beside a transformed block. The shown colour is
/// interpolated instead (`decode::show`); this one only has to be the same at both ends.
#[inline(always)]
pub fn to_rgb(samples: [i16; 3]) -> u32 {
    let [luma, blue, red] = samples.map(i32::from);
    let (blue, red) = (blue - 128, red - 128);
    pack(
        [
            luma + ((359 * red + 128) >> 8),
            luma - ((88 * blue + 183 * red + 128) >> 8),
            luma + ((454 * blue + 128) >> 8),
        ]
        .map(|value| value.clamp(0, 255)),
    )
}
