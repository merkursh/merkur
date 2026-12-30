//! Committed image tiles. Verification is independent of scene authority and of decoding:
//! it proves that an object is the one that was promised, in the shape that was promised.
//! `merkur-image-codec` defines the object and refuses one that is not sound.

use merkur_image_codec::{HEADER_BYTES, MAX_OBJECT_BYTES, MAX_SIDE, MIN_SIDE, header};

pub const TILE_SIDE: usize = 256;
pub const TILE_GUTTER: usize = 1;
pub const TILE_STORED_SIDE: usize = TILE_SIDE + TILE_GUTTER * 2;
pub const TILE_RGBA_BYTES: usize = TILE_STORED_SIDE * TILE_STORED_SIDE * 4;
/// The codec stores a tile as its pixels when coding does not pay, which bounds it.
pub const TILE_ENCODED_BYTES: usize = MAX_OBJECT_BYTES;
pub const VERIFY_CHUNK_BYTES: usize = 16 * 1024;
const DOMAIN: &[u8] = b"merkur.graphics.tile.image-codec.srgb.straight-alpha\0";

// Every shape a tile can have is one the codec takes, and the other way around.
const _: () = assert!(MIN_SIDE == 1 + 2 * TILE_GUTTER && MAX_SIDE == TILE_STORED_SIDE);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TileShape {
    width: u16,
    height: u16,
}

impl TileShape {
    pub fn new(width: u32, height: u32) -> Option<Self> {
        let valid = (1 + 2 * TILE_GUTTER) as u32..=TILE_STORED_SIDE as u32;
        (valid.contains(&width) && valid.contains(&height)).then_some(Self {
            width: width as u16,
            height: height as u16,
        })
    }
    pub fn width(self) -> u16 {
        self.width
    }
    pub fn height(self) -> u16 {
        self.height
    }
    pub fn stride(self) -> usize {
        usize::from(self.width) * 4
    }
    pub fn bytes(self) -> usize {
        self.stride() * usize::from(self.height)
    }
}

pub fn object_root(encoded: &[u8]) -> [u8; 32] {
    let mut hash = blake3::Hasher::new();
    hash.update(DOMAIN);
    hash.update(encoded);
    *hash.finalize().as_bytes()
}

struct Pending {
    total: usize,
    received: usize,
    shape: TileShape,
    root: [u8; 32],
    hash: blake3::Hasher,
    head: [u8; HEADER_BYTES],
}

/// Allocation-free streaming commitment and shape verification. Success permits bounded
/// decoding; it neither validates the coded body nor authorizes a scene.
#[derive(Default)]
pub struct TileVerifier {
    pending: Option<Pending>,
}

impl TileVerifier {
    pub fn clear(&mut self) {
        self.pending = None;
    }
    pub fn begin(&mut self, total: usize, shape: TileShape, root: [u8; 32]) -> bool {
        self.clear();
        if !(HEADER_BYTES + 1..=HEADER_BYTES + shape.bytes()).contains(&total) {
            return false;
        }
        let mut hash = blake3::Hasher::new();
        hash.update(DOMAIN);
        self.pending = Some(Pending {
            total,
            received: 0,
            shape,
            root,
            hash,
            head: [0; HEADER_BYTES],
        });
        true
    }
    pub fn update(&mut self, bytes: &[u8]) -> bool {
        let Some(p) = &mut self.pending else {
            return false;
        };
        if bytes.is_empty() || bytes.len() > p.total - p.received {
            self.clear();
            return false;
        }
        if let Some(head) = p.head.get_mut(p.received..) {
            for (head, byte) in head.iter_mut().zip(bytes) {
                *head = *byte;
            }
        }
        p.hash.update(bytes);
        p.received += bytes.len();
        true
    }
    pub fn finish(&mut self) -> bool {
        let Some(p) = self.pending.take() else {
            return false;
        };
        p.received == p.total
            && p.hash.finalize().as_bytes() == &p.root
            && header(&p.head).is_some_and(|header| {
                header.width() == usize::from(p.shape.width)
                    && header.height() == usize::from(p.shape.height)
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A 4x3 object's header before a body that codes nothing: verification is not decoding.
    fn object() -> Vec<u8> {
        let mut object = vec![1, 0, 1];
        object.extend(0..12);
        object
    }

    #[test]
    fn every_split_and_single_bytes_verify_and_consume_owner() {
        let b = object();
        let shape = TileShape::new(4, 3).unwrap();
        let mut v = TileVerifier::default();
        for split in 1..b.len() {
            assert!(v.begin(b.len(), shape, object_root(&b)));
            assert!(v.update(&b[..split]));
            assert!(v.update(&b[split..]));
            assert!(v.finish());
            assert!(!v.finish());
            assert!(!v.update(&b));
        }
        assert!(v.begin(b.len(), shape, object_root(&b)));
        for byte in &b {
            assert!(v.update(std::slice::from_ref(byte)));
        }
        assert!(v.finish());
    }

    #[test]
    fn mutation_truncation_overflow_and_replacement_revoke() {
        let b = object();
        let shape = TileShape::new(4, 3).unwrap();
        let mut v = TileVerifier::default();
        for i in 0..b.len() {
            let mut corrupt = b.clone();
            corrupt[i] ^= 1;
            assert!(v.begin(b.len(), shape, object_root(&b)));
            assert!(v.update(&corrupt));
            assert!(!v.finish());
        }
        // An honest root over another shape, or over no known form, is still refused.
        for (i, byte) in [(0, 0), (0, 2), (1, 1), (2, 3), (2, 255)] {
            let mut other = b.clone();
            other[i] = byte;
            assert!(v.begin(b.len(), shape, object_root(&other)));
            assert!(v.update(&other));
            assert!(!v.finish());
        }
        for end in 1..b.len() {
            assert!(v.begin(b.len(), shape, object_root(&b)));
            assert!(v.update(&b[..end]));
            assert!(!v.finish());
        }
        assert!(v.begin(b.len(), shape, object_root(&b)));
        assert!(!v.update(&vec![0; b.len() + 1]));
        assert!(!v.finish());
        assert!(v.begin(b.len(), shape, object_root(&b)));
        assert!(v.update(&b));
        assert!(!v.begin(usize::MAX, shape, [0; 32]));
        assert!(!v.finish());
        for (w, h) in [(0, 3), (3, 2), (259, 3), (65539, 3), (3, u32::MAX)] {
            assert!(TileShape::new(w, h).is_none());
        }
    }

    #[test]
    fn an_object_is_longer_than_its_header_and_no_longer_than_its_pixels() {
        let shape = TileShape::new(4, 3).unwrap();
        let mut v = TileVerifier::default();
        assert!(!v.begin(HEADER_BYTES, shape, [0; 32]));
        assert!(v.begin(HEADER_BYTES + 1, shape, [0; 32]));
        assert!(v.begin(HEADER_BYTES + shape.bytes(), shape, [0; 32]));
        assert!(!v.begin(HEADER_BYTES + shape.bytes() + 1, shape, [0; 32]));
        let full = TileShape::new(258, 258).unwrap();
        assert!(v.begin(TILE_ENCODED_BYTES, full, [0; 32]));
    }
}
