//! What a caller may rely on, for tiles of every shape and kind.
#![expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "patterns that wrap, and an alpha clamped to a byte"
)]

use merkur_image_codec::{
    Decoder, Encoder, Form, HEADER_BYTES, MAX_OBJECT_BYTES, MAX_SIDE, MIN_SIDE, header,
};

/// A fixed sequence, so that a failure can be repeated.
struct Dice(u32);

impl Dice {
    fn roll(&mut self) -> u32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 17;
        self.0 ^= self.0 << 5;
        self.0
    }
}

#[derive(Clone, Copy, Debug)]
enum Scene {
    /// One colour.
    Flat,
    /// A smooth shade across the tile.
    Shade,
    /// Small shapes in a few colours that recur.
    Marks,
    /// A bright disc whose edge fades out, over nothing.
    Glow,
    /// Clear, half clear and solid pixels side by side.
    Holes,
    /// Every byte random.
    Noise,
    /// Every colour random, all opaque.
    Grain,
}

const SCENES: [Scene; 7] = [
    Scene::Flat,
    Scene::Shade,
    Scene::Marks,
    Scene::Glow,
    Scene::Holes,
    Scene::Noise,
    Scene::Grain,
];

fn paint(scene: Scene, width: usize, height: usize) -> Vec<u8> {
    let mut dice = Dice(0x2545_F491);
    let mut out = Vec::with_capacity(width * height * 4);
    for y in 0..height {
        for x in 0..width {
            out.extend_from_slice(&match scene {
                Scene::Flat => [30, 90, 200, 255],
                Scene::Shade => [(x / 2) as u8, (y / 2) as u8, ((x + y) / 4) as u8, 255],
                Scene::Marks => match (x % 23 * (y % 17)) % 7 {
                    0..3 => [18, 18, 24, 255],
                    3..5 => [240, 200, 60, 255],
                    _ => [90, 200, 120, 255],
                },
                Scene::Glow => {
                    let (dx, dy) = (x as f32 - 90.0, y as f32 - 70.0);
                    let alpha = 300.0 - 3.0 * (dx * dx + dy * dy).sqrt();
                    [255, 160, 40, alpha.clamp(0.0, 255.0) as u8]
                }
                Scene::Holes => {
                    let alpha = [0, 255, 128, 255][(x / 5 + y / 3) % 4];
                    [(x * 3) as u8, (y * 5) as u8, 77, alpha]
                }
                Scene::Noise => dice.roll().to_le_bytes(),
                Scene::Grain => (dice.roll() | 0xff00_0000).to_le_bytes(),
            });
        }
    }
    out
}

fn encode(encoder: &mut Encoder, width: usize, height: usize, rgba: &[u8]) -> Vec<u8> {
    let mut out = vec![0; MAX_OBJECT_BYTES];
    let length = encoder
        .encode(width, height, rgba, &mut out, || false)
        .expect("nothing cancels this");
    assert!(out[length..].iter().all(|byte| *byte == 0));
    out.truncate(length);
    out
}

fn decode(decoder: &mut Decoder, object: &[u8]) -> Option<Vec<u8>> {
    let header = header(object)?;
    let mut rgba = vec![0; header.width() * header.height() * 4];
    decoder.decode(object, &mut rgba).then_some(rgba)
}

/// Mean absolute difference of the colours as they show over black, and the largest
/// difference in alpha.
fn difference(left: &[u8], right: &[u8]) -> (f32, u8) {
    let (mut colour, mut alpha) = (0.0, 0);
    let pixels = left.as_chunks::<4>().0.iter().zip(right.as_chunks::<4>().0);
    for ([r, g, b, a], [r2, g2, b2, a2]) in pixels {
        for (one, two) in [(r, r2), (g, g2), (b, b2)] {
            let shown = |value: &u8, alpha: &u8| f32::from(*value) * f32::from(*alpha) / 255.0;
            colour += (shown(one, a) - shown(two, a2)).abs();
        }
        alpha = alpha.max(a.abs_diff(*a2));
    }
    (colour / (left.len() / 4 * 3) as f32, alpha)
}

/// Sides around every block boundary the codec has, and both limits.
const SIDES: [usize; 15] = [3, 4, 7, 8, 9, 15, 16, 17, 31, 32, 33, 130, 255, 257, 258];

#[test]
fn every_shape_and_scene_comes_back_close() {
    let mut encoder = Encoder::new();
    let mut decoder = Decoder::new();
    for (i, width) in SIDES.into_iter().enumerate() {
        for (j, height) in SIDES.into_iter().enumerate() {
            // Large tiles take turns, or this would take minutes without optimization.
            for (k, scene) in SCENES.into_iter().enumerate() {
                if width * height > 33 * 33 && (i + j) % SCENES.len() != k {
                    continue;
                }
                let rgba = paint(scene, width, height);
                let object = encode(&mut encoder, width, height, &rgba);
                assert!(object.len() <= HEADER_BYTES + rgba.len());
                let header = header(&object).unwrap();
                assert_eq!((header.width(), header.height()), (width, height));
                let shown = decode(&mut decoder, &object).expect("a sound object");
                let (colour, alpha) = difference(&rgba, &shown);
                let most = match scene {
                    Scene::Flat => 0.0,
                    Scene::Shade | Scene::Glow => 2.0,
                    Scene::Marks | Scene::Holes => 4.0,
                    Scene::Noise | Scene::Grain => 40.0,
                };
                assert!(
                    colour <= most && (alpha <= 8 || matches!(scene, Scene::Noise)),
                    "{scene:?} {width}x{height}: colour {colour}, alpha {alpha}"
                );
            }
        }
    }
}

#[test]
fn clear_and_solid_pixels_stay_so() {
    let mut encoder = Encoder::new();
    let mut decoder = Decoder::new();
    for scene in [Scene::Glow, Scene::Holes, Scene::Noise] {
        let rgba = paint(scene, 130, 97);
        let object = encode(&mut encoder, 130, 97, &rgba);
        let shown = decode(&mut decoder, &object).unwrap();
        for (from, to) in rgba.chunks(4).zip(shown.chunks(4)) {
            if from[3] == 0 || from[3] == 255 {
                assert!(from[3].abs_diff(to[3]) <= 1, "{scene:?}");
            }
        }
    }
}

/// A resumed transfer encodes the tile again and must get the same bytes.
#[test]
fn a_tile_of_one_colour_is_exact() {
    let mut encoder = Encoder::new();
    let mut decoder = Decoder::new();
    let levels = [0, 1, 85, 127, 128, 254, 255];
    for (width, height) in [(3, 3), (258, 17), (258, 258)] {
        for red in levels {
            for green in levels {
                for (blue, alpha) in [(0, 255), (128, 255), (255, 255), (255, 128), (7, 64)] {
                    let rgba = [red, green, blue, alpha].repeat(width * height);
                    let object = encode(&mut encoder, width, height, &rgba);
                    assert!(object.len() < 40, "{} bytes", object.len());
                    let shown = decode(&mut decoder, &object).expect("a sound object");
                    assert!(
                        shown == rgba,
                        "{width}x{height} {red} {green} {blue} {alpha}"
                    );
                }
            }
        }
    }
}

#[test]
fn a_tile_encodes_the_same_whatever_came_before() {
    let mut used = Encoder::new();
    let mut objects = Vec::new();
    for round in 0..3 {
        for (index, scene) in SCENES.into_iter().enumerate() {
            let (width, height) = [(130, 66), (66, 130), (40, 40)][index % 3];
            let rgba = paint(scene, width, height);
            let object = encode(&mut used, width, height, &rgba);
            if round == 0 {
                assert_eq!(object, encode(&mut Encoder::new(), width, height, &rgba));
                objects.push(object);
            } else {
                assert!(object == objects[index], "{scene:?} in round {round}");
            }
            if round == 1 {
                used.wipe();
            }
        }
    }
}

#[test]
fn decoding_does_not_depend_on_the_tile_before() {
    let mut encoder = Encoder::new();
    let mut used = Decoder::new();
    let objects = SCENES.map(|scene| encode(&mut encoder, 66, 50, &paint(scene, 66, 50)));
    for object in objects.iter().chain(objects.iter().rev()) {
        let fresh = decode(&mut Decoder::new(), object).unwrap();
        assert!(decode(&mut used, object).unwrap() == fresh);
    }
}

/// The bound on an object's length holds because a tile can be stored as it is.
#[test]
fn a_plain_object_is_exact() {
    let rgba = paint(Scene::Noise, 5, 3);
    let mut object = vec![2, 0, Form::Plain as u8];
    object.extend_from_slice(&rgba);
    let mut decoder = Decoder::new();
    assert_eq!(decode(&mut decoder, &object).unwrap(), rgba);
    assert!(decode(&mut decoder, &object[..object.len() - 1]).is_none());
    object.push(0);
    assert!(decode(&mut decoder, &object).is_none());
}

#[test]
fn a_tile_that_does_not_pay_is_stored_plain() {
    // Alpha is close to exact, so nine random pixels cost more coded than as they are.
    let mut dice = Dice(7);
    let mut encoder = Encoder::new();
    let mut plain = 0;
    for _ in 0..64 {
        let rgba: Vec<u8> = (0..9).flat_map(|_| dice.roll().to_le_bytes()).collect();
        let object = encode(&mut encoder, 3, 3, &rgba);
        assert!(object.len() <= HEADER_BYTES + rgba.len());
        if object[2] == Form::Plain as u8 {
            plain += 1;
            assert_eq!(decode(&mut Decoder::new(), &object).unwrap(), rgba);
        }
    }
    assert!(plain > 0);
}

#[test]
fn encoding_stops_when_asked() {
    let rgba = paint(Scene::Shade, 258, 258);
    let mut encoder = Encoder::new();
    let mut out = vec![0; MAX_OBJECT_BYTES];
    let mut asked = 0;
    let stopped = encoder.encode(258, 258, &rgba, &mut out, || {
        asked += 1;
        asked == 3
    });
    assert_eq!((stopped, asked), (None, 3));
    let after = encode(&mut encoder, 258, 258, &rgba);
    assert!(after == encode(&mut Encoder::new(), 258, 258, &rgba));
}

/// A damaged object is refused or decodes to something; it never panics, reads outside
/// the object or shows pixels of an earlier tile.
#[test]
fn damaged_objects_are_harmless() {
    let mut encoder = Encoder::new();
    let mut decoder = Decoder::new();
    let mut dice = Dice(0x9E37_79B9);
    for scene in SCENES {
        let object = encode(&mut encoder, 82, 50, &paint(scene, 82, 50));
        for _ in 0..200 {
            let mut damaged = object.clone();
            for _ in 0..1 + dice.roll() % 3 {
                let at = dice.roll() as usize % damaged.len();
                damaged[at] ^= 1 << (dice.roll() % 8);
            }
            if dice.roll().is_multiple_of(4) {
                damaged.truncate(dice.roll() as usize % (damaged.len() + 1));
            }
            let shown = decode(&mut decoder, &damaged);
            assert!(shown == decode(&mut Decoder::new(), &damaged));
        }
    }
    for _ in 0..500 {
        let length = dice.roll() as usize % 400;
        let mut random: Vec<u8> = (0..length).map(|_| dice.roll() as u8).collect();
        if let Some(form) = random.get_mut(2) {
            *form %= 2;
        }
        decode(&mut decoder, &random);
    }
}

#[test]
fn headers_say_only_what_they_can() {
    assert!(header(&[]).is_none());
    assert!(header(&[0, 0]).is_none());
    assert!(header(&[0, 0, 3]).is_none());
    let smallest = header(&[0, 0, 0]).unwrap();
    assert_eq!((smallest.width(), smallest.height()), (MIN_SIDE, MIN_SIDE));
    let largest = header(&[255, 255, 1]).unwrap();
    assert_eq!((largest.width(), largest.height()), (MAX_SIDE, MAX_SIDE));
    // A buffer of the wrong size is refused rather than partly filled.
    assert!(!Decoder::new().decode(&[0, 0, 2, 0], &mut [0; 4]));
}
