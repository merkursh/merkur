//! Measures the shipped tile path on generated images: pixels copied from a source into a
//! tile, encoded, and decoded again. Generated inputs keep this independent of private
//! terminal contents; they do not replace a photographic or physical-device corpus.
//!
//! ```sh
//! cargo run --release -p merkur-image-worker --example tile-codec-bench
//! cargo run --release -p merkur-image-worker --example tile-codec-bench -- <directory>
//! cargo run --release -p merkur-image-worker --example tile-codec-bench -- --vector \
//!   packages/graphics-wasm/test-vectors
//! ```
//!
//! With a directory it writes each tile and the pixels it decodes to, which
//! `scripts/bench-graphics-codec-browser.ts` decodes in browsers. `--vector` writes the tiles
//! that `packages/graphics-wasm/conformance.test.ts` holds the browser's decoder to.
use merkur_graphics::budget::Budget;
use merkur_graphics::processing::Pixels;
use merkur_graphics::tile::{TILE_ENCODED_BYTES, TILE_SIDE, TileShape};
use merkur_image_codec::Decoder;
use merkur_image_worker::tile::Encoder;
use std::hint::black_box;
use std::path::Path;
use std::time::{Duration, Instant};

const SIDE: usize = 1024;
const KINDS: [&str; 5] = ["diagram", "gradient", "alpha", "texture", "noise"];
/// The first pass warms the codec's state; the best of the others is reported.
const PASSES: usize = 6;

fn wave(x: f64, y: f64, height: f64) -> u8 {
    (x.sin() * y.cos() * height + 128.0) as u8
}

fn fixture(kind: &str) -> Pixels {
    let mut pixels = Vec::with_capacity(SIDE * SIDE * 4);
    let mut random = 0x1234_5678_9abc_def0u64;
    for y in 0..SIDE {
        for x in 0..SIDE {
            random ^= random << 13;
            random ^= random >> 7;
            random ^= random << 17;
            pixels.extend_from_slice(&match kind {
                "diagram" => {
                    if x % 128 < 3 || y % 96 < 3 {
                        [20, 90, 180, 255]
                    } else if (x / 12 + y / 20) % 11 == 0 {
                        [32, 36, 40, 255]
                    } else {
                        [245, 247, 249, 255]
                    }
                }
                "gradient" => [
                    (x * 255 / (SIDE - 1)) as u8,
                    (y * 255 / (SIDE - 1)) as u8,
                    ((x + y) * 255 / (2 * SIDE - 2)) as u8,
                    255,
                ],
                "alpha" => [200, (x % 251) as u8, 100, ((x ^ y) % 256) as u8],
                "texture" => {
                    let wave = wave(x as f64 * 0.03, y as f64 * 0.02, 80.0);
                    let noise = (random % 17) as u8;
                    [
                        wave.saturating_add(noise),
                        wave.saturating_sub(noise),
                        wave / 2 + noise,
                        255,
                    ]
                }
                "noise" => [
                    (random >> 8) as u8,
                    (random >> 16) as u8,
                    (random >> 24) as u8,
                    255,
                ],
                _ => unreachable!(),
            });
        }
    }
    Pixels::new(SIDE as u32, SIDE as u32, pixels.into()).unwrap()
}

struct Bench {
    encoder: Encoder,
    decoder: Decoder,
    output: Vec<u8>,
    shown: Vec<u8>,
}

impl Bench {
    fn new() -> Self {
        let budget = Budget::new(Encoder::charge());
        Self {
            encoder: Encoder::new(budget.reserve(Encoder::charge()).unwrap()).unwrap(),
            decoder: Decoder::new(),
            output: vec![0; TILE_ENCODED_BYTES],
            shown: Vec::new(),
        }
    }

    /// Encodes a tile and returns its shape, its object and how long that took.
    fn encode(&mut self, source: &Pixels, tile: [u32; 2]) -> (TileShape, &[u8], Duration) {
        let start = Instant::now();
        let encoded =
            self.encoder
                .encode_level(black_box(source), 0, tile, &mut self.output, || false);
        let took = start.elapsed();
        let (shape, length) = encoded.unwrap();
        (shape, &self.output[..length], took)
    }

    /// Decodes an object into `shown` and returns how long that took.
    fn decode(&mut self, shape: TileShape, object: &[u8]) -> Duration {
        self.shown.resize(shape.bytes(), 0);
        let start = Instant::now();
        assert!(self.decoder.decode(black_box(object), &mut self.shown));
        start.elapsed()
    }
}

fn tiles() -> impl Iterator<Item = [u32; 2]> {
    let side = SIDE.div_ceil(TILE_SIDE) as u32;
    (0..side).flat_map(move |y| (0..side).map(move |x| [x, y]))
}

fn main() {
    let mut arguments = std::env::args().skip(1);
    match (arguments.next().as_deref(), arguments.next()) {
        (None, _) => measure(),
        (Some("--vector"), Some(directory)) => write_vectors(Path::new(&directory)),
        (Some(directory), _) => write_browser_fixtures(Path::new(directory)),
    }
}

fn measure() {
    let mut bench = Bench::new();
    println!("fixture,tiles,rgba_bytes,object_bytes,encode_us_per_tile,decode_us_per_tile");
    for kind in KINDS {
        let source = fixture(kind);
        let (mut rgba, mut objects, mut count) = (0, 0, 0u32);
        let (mut encoding, mut decoding) = (Duration::ZERO, Duration::ZERO);
        for tile in tiles() {
            let (mut encode, mut decode) = (Duration::MAX, Duration::MAX);
            let mut length = 0;
            for pass in 0..PASSES {
                let (shape, object, took) = bench.encode(&source, tile);
                let object = object.to_vec();
                let decoded = bench.decode(shape, &object);
                if pass > 0 {
                    (encode, decode) = (encode.min(took), decode.min(decoded));
                }
                length = object.len();
            }
            rgba += bench.shown.len();
            objects += length;
            count += 1;
            encoding += encode;
            decoding += decode;
        }
        println!(
            "{kind},{count},{rgba},{objects},{:.0},{:.0}",
            encoding.as_secs_f64() * 1e6 / f64::from(count),
            decoding.as_secs_f64() * 1e6 / f64::from(count),
        );
    }
}

fn write_browser_fixtures(directory: &Path) {
    std::fs::create_dir_all(directory).unwrap();
    let mut bench = Bench::new();
    let mut entries = Vec::new();
    for kind in KINDS {
        let source = fixture(kind);
        for [x, y] in tiles() {
            let (shape, object, _) = bench.encode(&source, [x, y]);
            let object = object.to_vec();
            bench.decode(shape, &object);
            let name = format!("{kind}-{x}-{y}");
            std::fs::write(directory.join(format!("{name}.tile")), &object).unwrap();
            std::fs::write(directory.join(format!("{name}.rgba")), &bench.shown).unwrap();
            entries.push(format!(
                r#"{{"name":"{name}","kind":"{kind}","width":{},"height":{}}}"#,
                shape.width(),
                shape.height()
            ));
        }
    }
    let index = format!("[{}]", entries.join(","));
    std::fs::write(directory.join("index.json"), index).unwrap();
}

/// One small tile for each way the codec can spell a tile out. `mixed` also has alpha: clear,
/// solid, sharp and soft.
fn write_vectors(directory: &Path) {
    let (width, height) = (94, 62);
    let mut random = 0x1234_5678_9abc_def0u64;
    let mut bench = Bench::new();
    std::fs::create_dir_all(directory).unwrap();
    for style in ["few", "mixed", "smooth"] {
        let mut rgba = Vec::with_capacity(width * height * 4);
        for y in 0..height {
            for x in 0..width {
                random ^= random << 13;
                random ^= random >> 7;
                random ^= random << 17;
                let wave = wave(x as f64 * 0.21, y as f64 * 0.17, 90.0);
                rgba.extend_from_slice(&match (style, x / 24, y / 32) {
                    ("few", ..) => match (x / 3 * (y / 5) + x / 7) % 9 {
                        0..5 => [18, 18, 24, 255],
                        5..7 => [240, 200, 60, 255],
                        7 => [90, 140, 120, 255],
                        _ => [90, 160, 120, 255],
                    },
                    ("smooth", ..) => {
                        let noise = (random % 13) as u8;
                        [wave + noise, 240 - wave, wave / 2 + 2 * noise, 255]
                    }
                    (_, 0, 0) => [36, 40, 52, 255],
                    (_, 1, 0) if (x / 3 + y / 5) % 3 == 0 => [250, 120, 40, 255],
                    (_, 1, 0) => [36, 40, 52, 255],
                    (_, 2, 0) => [wave, 255 - wave, wave / 2 + 60, 255],
                    (_, 0, 1) => [90, 200, 120, 0],
                    (_, 1, 1) if (x + y) % 7 < 3 => [240, 240, 90, 255],
                    (_, 1, 1) => [0; 4],
                    (_, 2, 1) => [wave, 60, 180, (x * 10 % 256) as u8],
                    _ => [60, wave, wave, 255 - wave / 2],
                });
            }
        }
        let pixels = Pixels::new(width as u32, height as u32, rgba.into_boxed_slice()).unwrap();
        let (shape, object, _) = bench.encode(&pixels, [0, 0]);
        let object = object.to_vec();
        bench.decode(shape, &object);
        std::fs::write(directory.join(format!("{style}.object")), &object).unwrap();
        std::fs::write(directory.join(format!("{style}.rgba")), &bench.shown).unwrap();
    }
}
