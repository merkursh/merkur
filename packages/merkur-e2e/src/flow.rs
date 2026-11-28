//! Flow segments: the byte streams a tunnel session carries, keyed apart from the terminal
//! lanes and from content transfers.
//!
//! A flow is one forwarded connection, exec or SSH connection. Each direction of a flow rides
//! one carrier stream at a time, a *segment*; a successor carrier carries the flow on a new
//! segment. Segment keys come from the session's Split keys and handshake hash like content
//! keys do, so a key cut gives every segment new keys, and a segment owner outliving its
//! transport is retired with it.
//!
//! Each side numbers the segments it sends `1, 2, …` across all its flows: the number names
//! the key, so no key ever seals twice. A receiver admits a segment number once, and only once
//! the segment's first record has opened under that number's key: a header nobody sealed moves
//! nothing. Records inside a segment open strictly in order; the stream is reliable and
//! ordered, and a record's index is its nonce.

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use hkdf::Hkdf;
use sha2::Sha512;
use snow::types::Cipher;
use zeroize::{Zeroize, Zeroizing};

use crate::hybrid::hkdf_sha512;
use crate::{NoiseError, NoiseTransport, ReplayWindow, transport_cipher};

#[cfg(test)]
mod tests;

/// Wire fact: the AEAD tag each record carries after its ciphertext.
pub const FLOW_TAG_BYTES: usize = 16;
/// Resource bound on one record's plaintext: a 16 KiB read of a forwarded socket plus the
/// record's type and header.
pub const FLOW_RECORD_PLAINTEXT_MAX_BYTES: usize = 16 * 1024 + 64;
/// Wire fact: record 0 seals the segment's u64 start offset.
pub const FLOW_START_RECORD_BYTES: usize = 8 + FLOW_TAG_BYTES;
const SEED_INFO: &[u8] = b"merkur.flow.direction\0";
const KEY_INFO: &[u8] = b"merkur.flow.segment\0";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FlowError {
    /// A segment number of zero, a record outside its size bounds, or an output too small.
    Invalid,
    /// A record that does not open, or any record after one did not: the segment is dead.
    Auth,
    /// A segment number this direction has already admitted, or one the window has passed.
    Replay,
    /// The direction has sealed its last segment, or the segment its last record.
    Exhausted,
    /// The Noise session that keyed the segment has ended.
    Retired,
}

impl std::fmt::Display for FlowError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Invalid => "invalid flow record",
            Self::Auth => "flow record authentication failed",
            Self::Replay => "flow segment already admitted",
            Self::Exhausted => "flow keys exhausted",
            Self::Retired => "flow session retired",
        })
    }
}

impl std::error::Error for FlowError {}

/// One Noise session's flow keys, owned by its transport. When the transport drops, every
/// [`FlowHandle`] it gave out, and every sealer and opener they made, refuses from then on, and
/// the direction seeds are wiped at once rather than when the last handle goes.
pub(crate) struct FlowDomain(FlowHandle);

/// The flow keys of one Noise session, for the tasks that carry its flows: cloned freely, and
/// locked once per segment, never per record.
#[derive(Clone)]
pub struct FlowHandle {
    keys: Arc<Mutex<Option<FlowKeys>>>,
    live: Arc<AtomicBool>,
}

struct FlowKeys {
    send: Zeroizing<[u8; 64]>,
    receive: Zeroizing<[u8; 64]>,
    next_segment: u64,
    admitted: ReplayWindow,
}

impl FlowDomain {
    pub(crate) fn new(
        send: &[u8; 32],
        receive: &[u8; 32],
        epoch: &[u8],
        initiator: bool,
    ) -> Result<Self, NoiseError> {
        let epoch: [u8; 64] = epoch.try_into().map_err(|_length| NoiseError::Params)?;
        let send_direction = u8::from(!initiator);
        let keys = FlowKeys {
            send: direction_seed(send, &epoch, send_direction)?,
            receive: direction_seed(receive, &epoch, send_direction ^ 1)?,
            next_segment: 1,
            admitted: ReplayWindow::default(),
        };
        Ok(Self(FlowHandle {
            keys: Arc::new(Mutex::new(Some(keys))),
            live: Arc::new(AtomicBool::new(true)),
        }))
    }

    pub(crate) fn handle(&self) -> FlowHandle {
        self.0.clone()
    }
}

impl Drop for FlowDomain {
    fn drop(&mut self) {
        self.0.live.store(false, Ordering::Release);
        // A panic while the lock was held leaves the keys as they were: wipe them all the same.
        let keys = match self.0.keys.lock() {
            Ok(mut keys) => keys.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        };
        drop(keys);
    }
}

/// Two handles are equal when they hold the same session's keys.
impl PartialEq for FlowHandle {
    fn eq(&self, other: &Self) -> bool {
        self.is_same_session(other)
    }
}

impl Eq for FlowHandle {}

/// Opaque: a handle names a session, and shows none of its keys.
impl std::fmt::Debug for FlowHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FlowHandle")
            .field("live", &self.is_live())
            .finish_non_exhaustive()
    }
}

impl FlowHandle {
    /// Whether the session that keyed these flows is still the one in place: false from the
    /// moment its transport dropped, or once a panic poisoned the keys, which every call then
    /// refuses.
    pub fn is_live(&self) -> bool {
        self.live.load(Ordering::Acquire) && !self.keys.is_poisoned()
    }

    /// Whether `other` is a handle on this same session's keys.
    pub fn is_same_session(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.live, &other.live)
    }

    fn with_keys<T>(
        &self,
        use_keys: impl FnOnce(&mut FlowKeys) -> Result<T, FlowError>,
    ) -> Result<T, FlowError> {
        if !self.live.load(Ordering::Acquire) {
            return Err(FlowError::Retired);
        }
        let mut keys = self.keys.lock().map_err(|_poisoned| FlowError::Retired)?;
        use_keys(keys.as_mut().ok_or(FlowError::Retired)?)
    }

    /// A new segment of `flow` in this side's direction, under a segment number no other
    /// sealer of this session has had. Allocate it just before its header is written, so the
    /// numbers a receiver sees stay close together.
    pub fn sealer(&self, flow: u64) -> Result<FlowSealer, FlowError> {
        self.with_keys(|keys| {
            let segment = keys.next_segment;
            let next = segment.checked_add(1).ok_or(FlowError::Exhausted)?;
            let cipher = segment_cipher(&keys.send, flow, segment)?;
            keys.next_segment = next;
            Ok(FlowSealer {
                cipher,
                segment,
                next: 0,
                live: Arc::clone(&self.live),
            })
        })
    }

    /// Admits the peer's segment `segment` of `flow` by opening its record 0, the segment's
    /// start offset: the number is consumed only once that record authenticates under its key
    /// and holds exactly an offset. Returns the opener, at record 1, and the offset.
    pub fn opener(
        &self,
        flow: u64,
        segment: u64,
        first: &[u8],
    ) -> Result<(FlowOpener, u64), FlowError> {
        if segment == 0 || first.len() != FLOW_START_RECORD_BYTES {
            return Err(FlowError::Invalid);
        }
        self.with_keys(|keys| {
            if !keys.admitted.check(segment) {
                return Err(FlowError::Replay);
            }
            let mut opener = FlowOpener {
                cipher: segment_cipher(&keys.receive, flow, segment)?,
                next: 0,
                dead: false,
                live: Arc::clone(&self.live),
            };
            let mut out = [0; FLOW_START_RECORD_BYTES];
            let opened = opener.open_into(first, &mut out)?;
            let Some(offset) = out.first_chunk::<8>().filter(|_| opened == 8) else {
                return Err(FlowError::Invalid);
            };
            let offset = u64::from_be_bytes(*offset);
            keys.admitted.advance(segment);
            Ok((opener, offset))
        })
    }
}

impl NoiseTransport {
    /// This session's flow keys, for the tasks that carry its flows.
    pub fn flows(&self) -> FlowHandle {
        self.flow.handle()
    }
}

impl FlowSealer {
    /// Seals record 0, the segment's start `offset` in its flow's direction, into `out`.
    pub fn seal_start(
        &mut self,
        offset: u64,
        out: &mut [u8; FLOW_START_RECORD_BYTES],
    ) -> Result<(), FlowError> {
        if self.next != 0 {
            return Err(FlowError::Invalid);
        }
        self.seal_record(&offset.to_be_bytes(), out).map(drop)
    }
}

/// Seals one segment's records in order.
pub struct FlowSealer {
    cipher: Box<dyn Cipher>,
    segment: u64,
    next: u64,
    live: Arc<AtomicBool>,
}

impl FlowSealer {
    pub fn segment(&self) -> u64 {
        self.segment
    }

    /// Seals the segment's next flow record into `out`, which must hold the plaintext and
    /// [`FLOW_TAG_BYTES`]; returns the sealed length. Record 0 is the start offset, which only
    /// [`Self::seal_start`] seals. A refusal spends no index.
    pub fn seal_into(&mut self, plaintext: &[u8], out: &mut [u8]) -> Result<usize, FlowError> {
        if self.next == 0 {
            return Err(FlowError::Invalid);
        }
        self.seal_record(plaintext, out)
    }

    fn seal_record(&mut self, plaintext: &[u8], out: &mut [u8]) -> Result<usize, FlowError> {
        if !self.live.load(Ordering::Acquire) {
            return Err(FlowError::Retired);
        }
        let sealed = plaintext.len() + FLOW_TAG_BYTES;
        if plaintext.len() > FLOW_RECORD_PLAINTEXT_MAX_BYTES {
            return Err(FlowError::Invalid);
        }
        let Some(out) = out.get_mut(..sealed) else {
            return Err(FlowError::Invalid);
        };
        let index = self.next;
        let next = index.checked_add(1).ok_or(FlowError::Exhausted)?;
        let written = self.cipher.encrypt(index, &[], plaintext, out);
        self.next = next;
        Ok(written)
    }
}

/// Opens one segment's records in order. The first record that fails kills the segment.
pub struct FlowOpener {
    cipher: Box<dyn Cipher>,
    next: u64,
    dead: bool,
    live: Arc<AtomicBool>,
}

impl FlowOpener {
    /// Opens the segment's next record into `out`, which must hold the whole record: the
    /// cipher then decrypts in place rather than through a copy of its own. Returns the
    /// plaintext length, `out[..len]`. Any refusal kills the segment.
    pub fn open_into(&mut self, record: &[u8], out: &mut [u8]) -> Result<usize, FlowError> {
        if !self.live.load(Ordering::Acquire) {
            return Err(FlowError::Retired);
        }
        if self.dead {
            return Err(FlowError::Auth);
        }
        let plaintext = record.len().checked_sub(FLOW_TAG_BYTES);
        let out = match plaintext {
            Some(length) if length <= FLOW_RECORD_PLAINTEXT_MAX_BYTES => {
                out.get_mut(..record.len())
            }
            _ => None,
        };
        let (Some(out), Some(next)) = (out, self.next.checked_add(1)) else {
            self.dead = true;
            return Err(FlowError::Invalid);
        };
        match self.cipher.decrypt(self.next, &[], record, out) {
            Ok(opened) => {
                self.next = next;
                Ok(opened)
            }
            Err(_unauthentic) => {
                out.zeroize();
                self.dead = true;
                Err(FlowError::Auth)
            }
        }
    }
}

fn direction_seed(
    key: &[u8; 32],
    epoch: &[u8; 64],
    direction: u8,
) -> Result<Zeroizing<[u8; 64]>, NoiseError> {
    let mut seed = Zeroizing::new([0; 64]);
    hkdf_sha512(epoch, key)
        .map_err(|_kdf| NoiseError::Params)?
        .expand_multi_info(&[SEED_INFO, &[direction]], &mut *seed)
        .map_err(|_length| NoiseError::Params)?;
    Ok(seed)
}

fn segment_cipher(seed: &[u8; 64], flow: u64, segment: u64) -> Result<Box<dyn Cipher>, FlowError> {
    let mut key = Zeroizing::new([0; 32]);
    Hkdf::<Sha512>::from_prk(seed)
        .map_err(|_prk| FlowError::Invalid)?
        .expand_multi_info(
            &[KEY_INFO, &flow.to_be_bytes(), &segment.to_be_bytes()],
            &mut *key,
        )
        .map_err(|_length| FlowError::Invalid)?;
    transport_cipher(&key).map_err(|_cipher| FlowError::Invalid)
}
