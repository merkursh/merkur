//! MZ, the display codec for row payloads: every decision a screen's rows take, priced by a mix
//! of what the rows around it, the rows it replaces and the session so far suggest, on one rANS
//! stream.
//!
//! [`walk`] is the one description of a frame, taken by the encoder, the decoder and the learner
//! alike, over a model that starts from what training left (`model_data`) and learns only from
//! datagrams the browser acknowledged ([`sync`]). The decoder writes row-layout bytes, so the one
//! row validator reads an MZ frame exactly as it reads a raw one.

mod arena;
mod coder;
mod frame;
mod layout;
mod model_data;
mod predict;
mod screen;
mod shade;
mod sync;
#[doc(hidden)]
pub mod train;
mod walk;
pub use frame::{MzEncoder, MzRowCost, encode_alone};
pub use predict::Trained;
pub use screen::Item;
pub use sync::{MZ_REACH, MZ_WAITING_BYTES, MzError, MzHead, MzReceiver, MzSender, MzTold};
pub use walk::{Entry, Rows, Shown};

fn trained() -> &'static Trained {
    &model_data::TRAINED
}

#[cfg(test)]
mod tests;
