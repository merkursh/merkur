//! The codec for terminal image tiles. `README.md` holds the format and the rules.
//!
//! ```
//! use merkur_image_codec::{Decoder, Encoder, MAX_OBJECT_BYTES, header};
//!
//! let rgba = [200, 80, 40, 255].repeat(64 * 48);
//! let mut object = vec![0; MAX_OBJECT_BYTES];
//! let length = Encoder::new().encode(64, 48, &rgba, &mut object, || false).unwrap();
//!
//! let header = header(&object[..length]).unwrap();
//! let mut shown = vec![0; header.width() * header.height() * 4];
//! assert!(Decoder::new().decode(&object[..length], &mut shown));
//! ```
#![forbid(unsafe_code)]

mod colour;
mod decode;
mod encode;
mod entropy;
mod history;
mod predict;
mod state;
mod syntax;
mod tables;
mod transform;

pub use decode::Decoder;
pub use encode::Encoder;
pub use encode::train::{Observations, start_table};

/// The shortest and longest side a tile can have: one pixel with a gutter around it,
/// and a full 256-pixel tile with one.
pub const MIN_SIDE: usize = 3;
pub const MAX_SIDE: usize = 258;
/// Both sides less [`MIN_SIDE`], then the form.
pub const HEADER_BYTES: usize = 3;
/// The largest object, by construction: a tile whose coded form would be longer than its
/// pixels is stored as its pixels.
pub const MAX_OBJECT_BYTES: usize = HEADER_BYTES + MAX_SIDE * MAX_SIDE * 4;

/// How an object's body holds its pixels. The values are the header's third byte.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Form {
    /// Coded, and every pixel is opaque.
    Opaque = 0,
    /// Coded, with alpha.
    Alpha = 1,
    /// RGBA bytes as they are.
    Plain = 2,
}

/// What an object says before its body.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Header {
    width: u8,
    height: u8,
    form: Form,
}

impl Header {
    pub fn width(self) -> usize {
        usize::from(self.width) + MIN_SIDE
    }

    pub fn form(self) -> Form {
        self.form
    }

    pub fn height(self) -> usize {
        usize::from(self.height) + MIN_SIDE
    }

    fn new(width: usize, height: usize, form: Form) -> Option<Self> {
        let side = |side: usize| u8::try_from(side.checked_sub(MIN_SIDE)?).ok();
        Some(Self {
            width: side(width)?,
            height: side(height)?,
            form,
        })
    }

    fn bytes(self) -> [u8; HEADER_BYTES] {
        [self.width, self.height, self.form as u8]
    }
}

/// Reads an object's header, or `None` when its first bytes are not one.
pub fn header(object: &[u8]) -> Option<Header> {
    let [width, height, form] = *object.first_chunk::<HEADER_BYTES>()?;
    let form = match form {
        0 => Form::Opaque,
        1 => Form::Alpha,
        2 => Form::Plain,
        _ => return None,
    };
    Some(Header {
        width,
        height,
        form,
    })
}

const _: () = assert!(MAX_SIDE - MIN_SIDE == u8::MAX as usize);

/// Probabilities every tile starts from. `examples/train.rs` makes them.
static START: &[u8] = include_bytes!("start.bin");

fn start_model() -> entropy::Model {
    entropy::Model::load(START, syntax::contexts::ALL)
}
