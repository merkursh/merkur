//! Transform bases, coefficient orders and quantizer steps, all evaluated by the
//! compiler. Both ends must hold the same integers, and a platform's own `sin` or `pow`
//! may round differently, so nothing here runs at start-up.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "constants the compiler evaluates, each within its type"
)]

/// Coefficient magnitudes are divided by steps in sixteenths.
pub const STEP_ONE: i32 = 16;
/// Quantizer strengths a superblock chooses between, a quarter octave apart.
pub const STRENGTHS: usize = 9;
/// The strength of the middle choice, where a superblock starts from.
pub const MIDDLE_STRENGTH: u8 = 4;
/// Alpha uses one fine strength: an edge or a glow is seen at its full contrast.
pub const ALPHA_STRENGTH: usize = 1;

const PI: f64 = std::f64::consts::PI;

const fn root(value: f64) -> f64 {
    let mut guess = if value > 1.0 { value } else { 1.0 };
    let mut turn = 0;
    while turn < 64 {
        guess = 0.5 * (guess + value / guess);
        turn += 1;
    }
    guess
}

/// `cos(PI * numerator / denominator)` from its Taylor series on the first octant pair.
const fn cosine(numerator: usize, denominator: usize) -> f64 {
    let mut at = numerator % (2 * denominator);
    if at > denominator {
        at = 2 * denominator - at;
    }
    let (at, sign) = if 2 * at > denominator {
        (denominator - at, -1.0)
    } else {
        (at, 1.0)
    };
    let x = PI * at as f64 / denominator as f64;
    let (mut term, mut sum, mut k) = (1.0, 1.0, 1);
    while k < 16 {
        term = -term * x * x / ((2 * k - 1) * (2 * k)) as f64;
        sum += term;
        k += 1;
    }
    sign * sum
}

/// Row `k` is the orthonormal DCT-II basis function `k`.
const fn cosine_basis<const N: usize>() -> [[f64; N]; N] {
    let mut out = [[0.0; N]; N];
    let mut k = 0;
    while k < N {
        let scale = root(if k == 0 { 1.0 } else { 2.0 } / N as f64);
        let mut x = 0;
        while x < N {
            out[k][x] = scale * cosine((2 * x + 1) * k, 2 * N);
            x += 1;
        }
        k += 1;
    }
    out
}

/// Row `k` is the orthonormal DST-VII basis function `k`: it starts near zero at the
/// predicted edge and grows away from it, as the error of a directional prediction does.
const fn sine_basis<const N: usize>() -> [[f64; N]; N] {
    let mut out = [[0.0; N]; N];
    let scale = 2.0 / root((2 * N + 1) as f64);
    let mut k = 0;
    while k < N {
        let mut x = 0;
        while x < N {
            // sin(a) = cos(a - PI / 2), over the common denominator 2 (2N + 1).
            let angle = 2 * (2 * k + 1) * (x + 1) + 3 * (2 * N + 1);
            out[k][x] = scale * cosine(angle, 2 * (2 * N + 1));
            x += 1;
        }
        k += 1;
    }
    out
}

const fn single<const N: usize>(basis: [[f64; N]; N]) -> [[f32; N]; N] {
    let mut out = [[0.0; N]; N];
    let mut i = 0;
    while i < N * N {
        out[i / N][i % N] = basis[i / N][i % N] as f32;
        i += 1;
    }
    out
}

const fn integer<const N: usize>(basis: [[f64; N]; N]) -> [[i16; N]; N] {
    let mut out = [[0; N]; N];
    let mut i = 0;
    while i < N * N {
        let value = basis[i / N][i % N] * 1024.0;
        out[i / N][i % N] = (value + if value < 0.0 { -0.5 } else { 0.5 }) as i16;
        i += 1;
    }
    out
}

static FORWARD_8: [[[f32; 8]; 8]; 2] = [single(cosine_basis()), single(sine_basis())];
static FORWARD_16: [[[f32; 16]; 16]; 2] = [single(cosine_basis()), single(sine_basis())];
static FORWARD_32: [[f32; 32]; 32] = single(cosine_basis());
static INVERSE_8: [[[i16; 8]; 8]; 2] = [integer(cosine_basis()), integer(sine_basis())];
static INVERSE_16: [[[i16; 16]; 16]; 2] = [integer(cosine_basis()), integer(sine_basis())];
static INVERSE_32: [[i16; 32]; 32] = integer(cosine_basis());

/// One transform size's coefficient order: diagonals from the lowest frequency, walked in
/// alternating directions.
pub struct Order<const AREA: usize> {
    /// Coefficient index at each place in the order.
    pub scan: [u16; AREA],
    /// The same coefficient in a grid with a two-wide zero margin to the right and below.
    pub padded: [u16; AREA],
    /// Frequency class of each coefficient index, for its context.
    pub class: [u8; AREA],
    /// Steps by strength and coefficient index, in sixteenths.
    pub steps: [[u16; AREA]; STRENGTHS],
}

const fn order<const AREA: usize>(side: usize, shift: usize) -> Order<AREA> {
    const CLASS: [u8; 9] = [0, 1, 2, 3, 3, 4, 4, 4, 5];
    // 2^(k / 4) for k in 0..4.
    const QUARTER: [f64; 4] = [
        1.0,
        1.189_207_115_002_721,
        std::f64::consts::SQRT_2,
        1.681_792_830_507_429,
    ];
    let mut out = Order {
        scan: [0; AREA],
        padded: [0; AREA],
        class: [0; AREA],
        steps: [[0; AREA]; STRENGTHS],
    };
    let (mut place, mut diagonal) = (0, 0);
    while diagonal < 2 * side - 1 {
        let mut along = 0;
        while along <= diagonal {
            let across = diagonal - along;
            if along < side && across < side {
                let (row, col) = if diagonal.is_multiple_of(2) {
                    (across, along)
                } else {
                    (along, across)
                };
                out.scan[place] = (row * side + col) as u16;
                out.padded[place] = (row * (side + 2) + col) as u16;
                place += 1;
            }
            along += 1;
        }
        diagonal += 1;
    }
    let mut index = 0;
    while index < AREA {
        let (row, col) = (index / side, index % side);
        let band = (row + col + (1 << shift) - 1) >> shift;
        out.class[index] = CLASS[if band > 8 { 8 } else { band }];
        let weight = if index == 0 {
            0.8
        } else {
            1.0 + root((row * row + col * col) as f64) / side as f64
        };
        let mut strength = 0;
        while strength < STRENGTHS {
            let power = 9 + strength;
            let base = 0.5 * (1 << (power / 4)) as f64 * QUARTER[power % 4];
            out.steps[strength][index] = (base * weight * STEP_ONE as f64 + 0.5) as u16;
            strength += 1;
        }
        index += 1;
    }
    out
}

static ORDER_8: Order<64> = order(8, 0);
static ORDER_16: Order<256> = order(16, 1);
static ORDER_32: Order<1024> = order(32, 2);

/// The step a strength is built on, before its frequency weighting.
pub fn strength_base(strength: u8) -> f32 {
    0.5 * 2f32.powf((9.0 + f32::from(strength)) / 4.0)
}

/// Borrowed view of one [`Order`], so callers need not carry its area.
#[derive(Clone, Copy)]
pub struct Coefficients {
    pub scan: &'static [u16],
    pub padded: &'static [u16],
    pub class: &'static [u8],
    pub steps: &'static [u16],
}

const fn view<const AREA: usize>(order: &'static Order<AREA>, strength: usize) -> Coefficients {
    Coefficients {
        scan: &order.scan,
        padded: &order.padded,
        class: &order.class,
        steps: &order.steps[strength],
    }
}

/// Coefficient tables for transform size `size` (0, 1, 2 for 8, 16, 32).
pub fn coefficients(size: usize, strength: usize) -> Coefficients {
    match size {
        0 => view(&ORDER_8, strength),
        1 => view(&ORDER_16, strength),
        _ => view(&ORDER_32, strength),
    }
}

/// Which basis each direction of a transform uses.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Basis {
    pub vertical_sine: bool,
    pub horizontal_sine: bool,
}

impl Basis {
    pub const COSINE: Self = Self {
        vertical_sine: false,
        horizontal_sine: false,
    };
}

/// The transform sizes the format has. 32 has no sine basis: it codes smooth areas only.
pub trait Side<const N: usize> {
    const SIZE: usize;
    fn forward(sine: bool) -> &'static [[f32; N]; N];
    fn inverse(sine: bool) -> &'static [[i16; N]; N];
}

pub struct Transform;

impl Side<8> for Transform {
    const SIZE: usize = 0;
    fn forward(sine: bool) -> &'static [[f32; 8]; 8] {
        &FORWARD_8[usize::from(sine)]
    }
    fn inverse(sine: bool) -> &'static [[i16; 8]; 8] {
        &INVERSE_8[usize::from(sine)]
    }
}

impl Side<16> for Transform {
    const SIZE: usize = 1;
    fn forward(sine: bool) -> &'static [[f32; 16]; 16] {
        &FORWARD_16[usize::from(sine)]
    }
    fn inverse(sine: bool) -> &'static [[i16; 16]; 16] {
        &INVERSE_16[usize::from(sine)]
    }
}

impl Side<32> for Transform {
    const SIZE: usize = 2;
    fn forward(_: bool) -> &'static [[f32; 32]; 32] {
        &FORWARD_32
    }
    fn inverse(_: bool) -> &'static [[i16; 32]; 32] {
        &INVERSE_32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn orthonormal<const N: usize>(basis: &[[f64; N]; N]) {
        for a in 0..N {
            for b in 0..N {
                let dot: f64 = (0..N).map(|x| basis[a][x] * basis[b][x]).sum();
                assert!((dot - f64::from(u8::from(a == b))).abs() < 1e-12);
            }
        }
    }

    #[test]
    fn bases_are_orthonormal() {
        orthonormal::<8>(&cosine_basis());
        orthonormal::<16>(&cosine_basis());
        orthonormal::<32>(&cosine_basis());
        orthonormal::<8>(&sine_basis());
        orthonormal::<16>(&sine_basis());
        // Both start positive at the predicted edge.
        assert!(sine_basis::<8>()[0][0] > 0.0 && sine_basis::<16>()[15][0] > 0.0);
    }

    #[test]
    fn orders_visit_every_coefficient_once_from_the_lowest() {
        for (size, area) in [(0, 64), (1, 256), (2, 1024)] {
            let tables = coefficients(size, 0);
            let mut seen = vec![false; area];
            for place in tables.scan {
                assert!(!std::mem::replace(&mut seen[usize::from(*place)], true));
            }
            assert!(seen.iter().all(|seen| *seen));
            assert_eq!(tables.scan[..3], [0, tables.scan[1], tables.scan[2]]);
            assert!(tables.steps.iter().all(|step| *step >= 8));
        }
    }
}
