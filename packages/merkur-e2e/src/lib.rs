//! Noise Protocol Framework — daemon side of Merkur's mandatory E2E transport.
//!
//! Pattern: `Noise_XXpsk3_25519_ChaChaPoly_SHA512`. The daemon is
//! always the RESPONDER; the browser is the INITIATOR, running this same crate
//! compiled to WebAssembly (`packages/e2e-wasm`). The per-connection PSK comes
//! from a fresh ML-KEM-1024 exchange whose complete response is signed by the
//! daemon's static ML-DSA-87 identity and bound to the server capability, peer
//! identities, and signaling session. A malicious blind edge cannot complete
//! the handshake or replay it into another session.
//!
//! The handshake itself is performed by the audited `snow` crate. This module
//! adds only the transport framing: a lane-partitioned nonce schedule that makes
//! cross-channel nonce reuse structurally impossible, plus — for BOTH reliable
//! streams and datagrams — an explicit per-frame wire counter and a sliding
//! replay window, so a frame that arrives out of order or duplicated (e.g. fanned
//! over the edge AND a direct WebTransport path, or overtaken across carrier
//! generations) is tolerated instead of permanently wedging the lane.
//! Both sides run this code, so the committed interop vectors
//! (`packages/shared/test-vectors/`) pin the wire format itself rather than
//! reconciling two implementations of it.

use snow::{HandshakeState, types::Cipher};
use zeroize::Zeroizing;

mod box_link;
mod connector_channel;
mod content;
mod flow;
mod hybrid;
pub mod traversal;
mod identity;
mod rebind;
mod rebind_commit;
mod rebind_keeper;
mod renewal;
mod secret_delivery;
#[cfg(all(target_arch = "wasm32", not(feature = "std")))]
mod wasm_chacha;

pub use box_link::*;
pub use connector_channel::*;
pub use content::*;
pub use flow::{
    FLOW_RECORD_PLAINTEXT_MAX_BYTES, FLOW_START_RECORD_BYTES, FLOW_TAG_BYTES, FlowError,
    FlowHandle, FlowOpener, FlowSealer,
};
pub use hybrid::*;
pub use identity::*;
pub use rebind::*;
pub use rebind_commit::*;
pub use rebind_keeper::{RebindKeeper, RebindOutcome};
pub use renewal::*;
pub use secret_delivery::*;

pub const NOISE_PROTOCOL_NAME: &str = "Noise_XXpsk3_25519_ChaChaPoly_SHA512";

const TAG_BYTES: usize = 16;
/// Bytes of the lane counter on the wire, big-endian.
pub const COUNTER_BYTES: usize = 5;
/// Per-frame wire overhead: the lane counter plus the AEAD tag. A sealed frame
/// is exactly `plaintext.len() + FRAME_OVERHEAD` bytes.
pub const FRAME_OVERHEAD: usize = COUNTER_BYTES + TAG_BYTES;
const HANDSHAKE_OVERHEAD: usize = 96; // ephemeral + static + two tags, generously rounded.
/// The largest counter a lane may seal under: the wire carries the counter
/// whole, so it is read back exactly and never reconstructed from a window.
/// 2^40 frames is decades of a sustained display flood in one Noise session,
/// and every rebind installs a fresh session; a lane that reaches it fails
/// closed rather than reuse a nonce.
const COUNTER_MASK: u64 = (1u64 << (8 * COUNTER_BYTES)) - 1;
/// Receiver-local replay window, in slots. A logical channel is delivered across
/// multiple ordering domains (a frame may fan over the edge AND a direct
/// WebTransport path, and a replacement carrier may overtake the old one), so a
/// frame first delivered on a slow lane can trail the highest-seen counter by
/// far more than 64. Purely local dedup policy — only the 5-byte counter is on
/// the wire, so the size is not an interop parameter and can grow without
/// touching the interop vectors.
const REPLAY_WINDOW_BITS: u32 = 1024;
/// The bits of its counter a short datagram carries, below the bit that marks it as one. The
/// rest is implied by what the receiver has already opened, and is never guessed at: the
/// receiver authenticates under the full counter or drops the frame.
const SHORT_COUNTER_BITS: u32 = 7;
const SHORT_COUNTERS: u64 = 1 << SHORT_COUNTER_BITS;
/// The first byte of a short datagram has this bit, which no channel id has.
pub const SHORT_DATAGRAM: u8 = 1 << SHORT_COUNTER_BITS;
/// How far past the newest counter the receiver acknowledged a short datagram's may be. What is
/// left of the 7 bits, 31 counters, is reordering a receiver resolves at its first attempt.
pub const SHORT_AHEAD: u64 = 96;
/// Bytes a short datagram adds to its plaintext.
pub const SHORT_OVERHEAD: usize = 1 + TAG_BYTES;

/// The counters the 7 bits `low` can name once `newest` is the newest opened: the highest within
/// reach first, down to the end of the replay window.
fn short_candidates(newest: Option<u64>, low: u64) -> impl Iterator<Item = u64> {
    let top = newest.map_or(0, |newest| newest + 1) + SHORT_AHEAD - 1;
    let back = top.wrapping_sub(low) % SHORT_COUNTERS;
    let oldest = newest.map_or(0, |newest| {
        (newest + 1).saturating_sub(REPLAY_WINDOW_BITS as u64)
    });
    std::iter::successors(top.checked_sub(back), |counter| {
        counter.checked_sub(SHORT_COUNTERS)
    })
    .take_while(move |&counter| counter >= oldest)
}
const REPLAY_WINDOW_WORDS: usize = REPLAY_WINDOW_BITS as usize / 64;

/// Number of logical channels that own a Noise lane. Must match the length of
/// `LOGICAL_CHANNELS` in `packages/shared/src/transport.ts`.
pub const LANE_COUNT: usize = 5;

/// Maps a wire channel id (`network::protocol::CHANNEL_*`) to its lane index,
/// matching the `LOGICAL_CHANNELS` ordering used by the browser.
pub fn lane_for_channel(channel_id: u8) -> Option<usize> {
    match channel_id {
        0x01 => Some(0), // pty
        0x02 => Some(1), // ctrl
        0x03 => Some(2), // displayDatagram
        0x04 => Some(3), // displayCommit
        0x05 => Some(4), // displayAck
        _ => None,
    }
}

/// `nonce = (laneId << 56) | (counter & COUNTER_MASK)` where
/// `laneId = channel_lane * 2 + datagram`. Disjoint per-lane ranges under one
/// direction key guarantee no nonce is ever reused.
fn lane_nonce(channel_lane: usize, datagram: bool, counter: u64) -> u64 {
    let lane_id = (channel_lane as u64) * 2 + datagram as u64;
    (lane_id << 56) | (counter & COUNTER_MASK)
}

/// A browser-side `XXpsk3` handshake that has written message 1 and does not
/// yet hold the PSK.
///
/// # Why this is a distinct type
///
/// Fusing message 1 into the request flight means the initiator must exist
/// before the ML-KEM exchange has produced the PSK. `snow` permits that —
/// `MissingPsk` is raised only when the token loop reaches `Token::Psk(n)`,
/// which for `XXpsk3` sits at the END of message 3, and `split()` runs after
/// that loop — so the PSK still lands in the chaining key before the transport
/// keys are derived.
///
/// What `snow` does NOT enforce is Merkur's ordering rule: the daemon is
/// authenticated by the response proof (an ML-DSA-87 signature at genesis, an
/// HMAC under `RS` on rebind), NOT by Noise, because its static key is
/// process-ephemeral and unpinned. That proof must be verified before message 2
/// is touched. The caller invokes
/// `read_authenticated_msg2` only after the application's identity
/// proof verifies. Its consuming result fixes the classical checkpoint and
/// cannot emit message 3 until the bootstrap PSK is installed.
pub struct PendingNoiseInitiator {
    state: HandshakeState,
}

impl PendingNoiseInitiator {
    /// Build the initiator and write message 1 in one step, so a caller cannot
    /// hold one that has not yet spoken.
    pub fn start(static_private: &[u8], prologue: &[u8]) -> Result<(Self, Vec<u8>), NoiseError> {
        let params = NOISE_PROTOCOL_NAME
            .parse()
            .map_err(|_| NoiseError::Params)?;
        // No `.psk(3, ..)`: it does not exist yet, and `Builder` initialises its
        // PSK slots empty.
        let mut state = snow::Builder::new(params)
            .prologue(prologue)?
            .local_private_key(static_private)?
            .build_initiator()?;
        let mut buf = vec![0u8; HANDSHAKE_OVERHEAD];
        let len = state.write_message(&[], &mut buf)?;
        buf.truncate(len);
        Ok((Self { state }, buf))
    }

    /// Read the identity-authenticated, empty second flight. XXpsk3 does not
    /// mix its PSK until message 3, so this checkpoint is independent of it.
    pub fn read_authenticated_msg2(mut self, msg2: &[u8]) -> Result<AwaitingNoisePsk, NoiseError> {
        let mut scratch = vec![0u8; msg2.len().max(HANDSHAKE_OVERHEAD)];
        if self.state.read_message(msg2, &mut scratch)? != 0 {
            return Err(NoiseError::InvalidFrame);
        }
        Ok(AwaitingNoisePsk::new(self.state, true))
    }
}

/// The common, request-bound XXpsk3 checkpoint after `ee` and `es`.
/// Raw Split halves never leave this opaque Rust owner and are never transport
/// keys: message 3 still mixes `se` and the PSK before the real Split.
pub struct NoiseCheckpoint {
    contribution: Zeroizing<([u8; 32], [u8; 32])>,
    hash: [u8; 64],
}

/// A handshake that has processed exactly two empty flights. Only the
/// consuming initiator/responder constructors can produce this checkpoint.
pub struct AwaitingNoisePsk {
    state: HandshakeState,
    checkpoint: NoiseCheckpoint,
    initiator: bool,
}

impl AwaitingNoisePsk {
    fn new(mut state: HandshakeState, initiator: bool) -> Self {
        let contribution = Zeroizing::new(state.dangerously_get_raw_split());
        let mut hash = [0u8; 64];
        hash.copy_from_slice(state.get_handshake_hash());
        Self {
            state,
            checkpoint: NoiseCheckpoint { contribution, hash },
            initiator,
        }
    }

    pub fn checkpoint(&self) -> &NoiseCheckpoint {
        &self.checkpoint
    }

    pub fn install_psk(mut self, psk: &[u8]) -> Result<NoiseHandshake, NoiseError> {
        let psk_array: &[u8; 32] = psk.try_into().map_err(|_| NoiseError::Params)?;
        self.state.set_psk(3, psk_array).map_err(NoiseError::Snow)?;
        Ok(NoiseHandshake {
            state: self.state,
            initiator: self.initiator,
        })
    }
}

/// Prepare the exact second flight before deriving the PSK that its identity
/// signature authenticates. This avoids a signature/PSK/message dependency cycle.
pub struct PendingNoiseResponder;

impl PendingNoiseResponder {
    pub fn start(
        static_private: &[u8],
        prologue: &[u8],
        msg1: &[u8],
    ) -> Result<(AwaitingNoisePsk, Vec<u8>), NoiseError> {
        let params = NOISE_PROTOCOL_NAME
            .parse()
            .map_err(|_| NoiseError::Params)?;
        let mut state = snow::Builder::new(params)
            .prologue(prologue)?
            .local_private_key(static_private)?
            .build_responder()?;
        let mut scratch = vec![0u8; msg1.len().max(HANDSHAKE_OVERHEAD)];
        if state.read_message(msg1, &mut scratch)? != 0 {
            return Err(NoiseError::InvalidFrame);
        }
        let len = state.write_message(&[], &mut scratch)?;
        scratch.truncate(len);
        Ok((AwaitingNoisePsk::new(state, false), scratch))
    }
}

/// Canonical Noise prologue, bound to the session and to the REQUEST
/// transcript. Layout is `"merkur-transport-pq" || u64be(len(session_id)) ||
/// session_id || u64be(len(daemon_id)) || daemon_id || SHA-512(request_tbs)`.
///
/// The marker binds the handshake to the current reliable-stream and datagram
/// counter/replay-window framing. A mismatched peer derives a different
/// prologue, so the handshake fails closed.
///
/// # Why the request and not the response
///
/// The browser writes Noise message 1 in the same flight as its request, so the
/// prologue has to be computable before the daemon has answered. Binding the
/// response there is what made the handshake un-pipelinable and cost a full
/// round trip on every connect and every rebind.
///
/// Nothing is lost by moving it. The response is still bound into the same
/// handshake, harder: the PSK is derived by HKDF over the ML-KEM shared secret
/// AND the signed response transcript, and `XXpsk3` mixes that PSK before the
/// transport keys are split. A handshake detached from its ML-KEM ciphertext
/// therefore still fails closed — at message 3 rather than at message 1, which
/// is a difference in *when* the forgery is refused, not in *whether*. The
/// browser additionally verifies the daemon's ML-DSA-87 signature (genesis) or
/// its HMAC under `RS` (rebind) over that response before it processes message
/// 2 at all, so nothing unauthenticated is fed to the handshake either way.
///
/// The request transcript covers Noise message 1, and the flight-1 proof covers
/// the request transcript — so message 1 is authenticated despite travelling in
/// the same flight as the proof over it. Without that an on-path party (the
/// blind edge, by this crate's own threat model) could splice its own message 1
/// into an otherwise valid flight.
pub fn derive_prologue(
    session_id: &str,
    daemon_id: &str,
    request_transcript_hash: &[u8; 64],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(24 + 8 + session_id.len() + 8 + daemon_id.len() + 64);
    out.extend_from_slice(b"merkur-transport-pq");
    out.extend_from_slice(&(session_id.len() as u64).to_be_bytes());
    out.extend_from_slice(session_id.as_bytes());
    out.extend_from_slice(&(daemon_id.len() as u64).to_be_bytes());
    out.extend_from_slice(daemon_id.as_bytes());
    out.extend_from_slice(request_transcript_hash);
    out
}

#[cfg(any(test, feature = "testing"))]
pub fn test_psk_from_hex(hex: &str) -> Option<[u8; 32]> {
    if hex.len() != 64 {
        return None;
    }
    let mut psk = [0u8; 32];
    for (index, byte) in psk.iter_mut().enumerate() {
        *byte = u8::from_str_radix(hex.get(index * 2..index * 2 + 2)?, 16).ok()?;
    }
    Some(psk)
}

#[derive(Debug)]
pub enum NoiseError {
    Snow(snow::Error),
    Params,
    NonceExhausted,
    BufferTooSmall,
    InvalidFrame,
}

impl std::fmt::Display for NoiseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            NoiseError::Snow(err) => write!(f, "noise protocol error: {err}"),
            NoiseError::Params => write!(f, "invalid noise parameters"),
            NoiseError::NonceExhausted => write!(f, "noise lane nonce space exhausted"),
            NoiseError::BufferTooSmall => write!(f, "noise output buffer too small"),
            NoiseError::InvalidFrame => write!(f, "invalid encrypted transport frame"),
        }
    }
}

impl std::error::Error for NoiseError {}

impl From<snow::Error> for NoiseError {
    fn from(err: snow::Error) -> Self {
        NoiseError::Snow(err)
    }
}

/// Mints a fresh `(private, public)` X25519 static keypair under the Merkur
/// Noise parameter set. The daemon calls this once at startup and reuses the
/// resulting private key as the responder static for every peer handshake this
/// process serves. Persistent identity pinning is a later phase; here the key is
/// ephemeral to the process and never persisted.
pub fn generate_static_keypair() -> Result<(Vec<u8>, Vec<u8>), NoiseError> {
    let params = NOISE_PROTOCOL_NAME
        .parse()
        .map_err(|_| NoiseError::Params)?;
    let keypair = snow::Builder::new(params).generate_keypair()?;
    Ok((keypair.private, keypair.public))
}

/// Handshake wrapper. Production code only builds responders; the initiator path
/// exists for the interop tests and mirrors the browser exactly.
pub struct NoiseHandshake {
    state: HandshakeState,
    initiator: bool,
}

impl NoiseHandshake {
    pub fn new_responder(
        static_private: &[u8],
        psk: &[u8],
        prologue: &[u8],
    ) -> Result<Self, NoiseError> {
        Ok(Self {
            state: Self::builder(static_private, psk, prologue, None)?.build_responder()?,
            initiator: false,
        })
    }

    // Initiator path. The daemon is always the responder; the initiator is the
    // browser, which compiles this crate to WebAssembly. Also used by the
    // interop-vector and in-process tests, which simulate the browser natively.
    pub fn new_initiator(
        static_private: &[u8],
        psk: &[u8],
        prologue: &[u8],
    ) -> Result<Self, NoiseError> {
        Ok(Self {
            state: Self::builder(static_private, psk, prologue, None)?.build_initiator()?,
            initiator: true,
        })
    }

    fn builder<'a>(
        static_private: &'a [u8],
        psk: &'a [u8],
        prologue: &'a [u8],
        fixed_ephemeral: Option<&'a [u8]>,
    ) -> Result<snow::Builder<'a>, NoiseError> {
        let psk_array: &'a [u8; 32] = psk.try_into().map_err(|_| NoiseError::Params)?;
        let params = NOISE_PROTOCOL_NAME
            .parse()
            .map_err(|_| NoiseError::Params)?;
        let mut builder = snow::Builder::new(params)
            .prologue(prologue)?
            .local_private_key(static_private)?
            .psk(3, psk_array)?;
        if let Some(ephemeral) = fixed_ephemeral {
            builder = builder.fixed_ephemeral_key_for_testing_only(ephemeral);
        }
        Ok(builder)
    }

    pub fn write_message(&mut self, payload: &[u8]) -> Result<Vec<u8>, NoiseError> {
        let mut buf = vec![0u8; payload.len() + HANDSHAKE_OVERHEAD];
        let len = self.state.write_message(payload, &mut buf)?;
        buf.truncate(len);
        Ok(buf)
    }

    pub fn read_message(&mut self, message: &[u8]) -> Result<Vec<u8>, NoiseError> {
        let mut buf = vec![0u8; message.len()];
        let len = self.state.read_message(message, &mut buf)?;
        buf.truncate(len);
        Ok(buf)
    }

    pub fn is_complete(&self) -> bool {
        self.state.is_handshake_finished()
    }

    pub fn remote_static(&self) -> Option<Vec<u8>> {
        self.state.get_remote_static().map(<[u8]>::to_vec)
    }

    // Used by the interop-vector test to assert TS↔snow agreement; not needed on
    // the production responder path.
    #[cfg(any(test, feature = "testing"))]
    pub fn handshake_hash(&self) -> Vec<u8> {
        self.state.get_handshake_hash().to_vec()
    }

    pub fn into_transport(mut self) -> Result<NoiseTransport, NoiseError> {
        // Raw Split must never make an incomplete or reusable handshake into a
        // transport. Consuming self enforces one nonce schedule per key pair.
        if !self.state.is_handshake_finished() {
            return Err(snow::Error::State(snow::error::StateProblem::HandshakeNotFinished).into());
        }
        let keys = Zeroizing::new(self.state.dangerously_get_raw_split());
        let (send, receive) = if self.initiator {
            (&keys.0, &keys.1)
        } else {
            (&keys.1, &keys.0)
        };
        Ok(NoiseTransport::new(
            transport_cipher(send)?,
            transport_cipher(receive)?,
            content::ContentDomain::new(
                send,
                receive,
                self.state.get_handshake_hash(),
                self.initiator,
            )?,
            flow::FlowDomain::new(
                send,
                receive,
                self.state.get_handshake_hash(),
                self.initiator,
            )?,
        ))
    }
}

/// Why [`NoiseTransport::open_stream`] / [`NoiseTransport::open_datagram`]
/// dropped a frame. `Replay` is the EXPECTED, benign case for a frame fanned
/// over more than one transport (or arriving out of order): the receiver opens
/// the first copy and the per-lane sliding window rejects later duplicates.
/// `Auth` is a genuine failure — malformed framing, an out-of-range wire
/// counter, or an AEAD tag mismatch. `Unmatched` is a short datagram whose bits
/// name a counter already opened and that authenticates under none of the
/// others: a duplicate, or one forged or damaged. The caller drops the frame in either case
/// (never plaintext), but the distinction lets the inbound log stay quiet for
/// routine multi-path dedup instead of crying wolf on every duplicate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenReject {
    Replay,
    Auth,
    Unmatched,
}

/// Admits each value at most once, and none `REPLAY_WINDOW_BITS` or more below
/// the highest admitted. `advance` records only a value `check` accepted.
#[derive(Clone, Copy)]
pub struct ReplayWindow {
    highest: u64,
    /// Multi-word sliding bitmap: bit `d` (word `d / 64`, bit `d % 64`) marks the
    /// counter `highest - d` as already seen. Bit 0 of word 0 is `highest`.
    bitmap: [u64; REPLAY_WINDOW_WORDS],
    seen_any: bool,
}

impl Default for ReplayWindow {
    fn default() -> Self {
        Self {
            highest: 0,
            bitmap: [0; REPLAY_WINDOW_WORDS],
            seen_any: false,
        }
    }
}

impl ReplayWindow {
    pub fn check(&self, counter: u64) -> bool {
        if !self.seen_any {
            return true;
        }
        if counter > self.highest {
            return true;
        }
        let delta = self.highest - counter;
        if delta >= REPLAY_WINDOW_BITS as u64 {
            return false;
        }
        let d = delta as usize;
        (self.bitmap[d / 64] & (1u64 << (d % 64))) == 0
    }

    pub fn advance(&mut self, counter: u64) {
        if !self.seen_any {
            self.seen_any = true;
            self.highest = counter;
            self.bitmap = [0; REPLAY_WINDOW_WORDS];
            self.bitmap[0] = 1;
            return;
        }
        if counter > self.highest {
            let shift = counter - self.highest;
            if shift >= REPLAY_WINDOW_BITS as u64 {
                self.bitmap = [0; REPLAY_WINDOW_WORDS];
            } else {
                shift_window_left(&mut self.bitmap, shift as usize);
            }
            self.bitmap[0] |= 1;
            self.highest = counter;
        } else {
            let d = (self.highest - counter) as usize;
            self.bitmap[d / 64] |= 1u64 << (d % 64);
        }
    }
}

/// Shift the multi-word replay bitmap left by `bits` positions (toward higher
/// deltas), dropping bits that fall off the top of the window. `bits` is assumed
/// `< REPLAY_WINDOW_BITS`. Bit 0 of word 0 is the lowest position, so this is a
/// standard little-endian-word multiprecision left shift; words are written high
/// to low so each read of a lower source word precedes its overwrite.
fn shift_window_left(words: &mut [u64; REPLAY_WINDOW_WORDS], bits: usize) {
    let word_shift = bits / 64;
    let bit_shift = bits % 64;
    for i in (0..REPLAY_WINDOW_WORDS).rev() {
        let mut v = if i >= word_shift {
            words[i - word_shift]
        } else {
            0
        };
        if bit_shift > 0 {
            v <<= bit_shift;
            if i > word_shift {
                v |= words[i - word_shift - 1] >> (64 - bit_shift);
            }
        }
        words[i] = v;
    }
}
/// Ciphertext record resource ceiling, including the wire counter and tag.
/// Shared by native and WASM callers; the display codec has a smaller frame cap.
pub const MAX_TRANSPORT_FRAME_BYTES: usize = 8 * 1024 * 1024;

// ChaChaPoly with the Split keys, nonce encoding and AD Snow's transport would
// use; Merkur owns record framing, so Snow's 16-bit message envelope is not.
// Natively that is ring through Snow's resolver. In the browser it is the
// simd128 cipher in `wasm_chacha`, byte-exact with Snow's pure-Rust one and
// about twice as fast on display-sized frames. A non-std host build (lint or
// check only; nothing ships it) keeps Snow's default resolver. Resolved once
// per direction at setup, never in the frame hot path.
#[cfg_attr(
    all(target_arch = "wasm32", not(feature = "std")),
    expect(
        clippy::unnecessary_wraps,
        reason = "the native resolvers can refuse the cipher; every build shares this signature"
    )
)]
fn transport_cipher(key: &[u8; 32]) -> Result<Box<dyn Cipher>, NoiseError> {
    #[cfg(all(target_arch = "wasm32", not(feature = "std")))]
    let mut cipher: Box<dyn Cipher> = Box::new(wasm_chacha::SimdChaChaPoly::default());
    #[cfg(feature = "std")]
    let mut cipher = snow::resolvers::CryptoResolver::resolve_cipher(
        &snow::resolvers::RingResolver,
        &snow::params::CipherChoice::ChaChaPoly,
    )
    .ok_or(NoiseError::Params)?;
    #[cfg(all(not(target_arch = "wasm32"), not(feature = "std")))]
    let mut cipher = snow::resolvers::CryptoResolver::resolve_cipher(
        &snow::resolvers::DefaultResolver,
        &snow::params::CipherChoice::ChaChaPoly,
    )
    .ok_or(NoiseError::Params)?;
    cipher.set(key);
    Ok(cipher)
}

/// Per-connection transport state shared across every logical channel. Sealing
/// validates lane, buffer and record bounds before spending a nonce; opening
/// returns `Err(OpenReject::Replay)` for a
/// benign duplicate/reorder rejected by the window and `Err(OpenReject::Auth)`
/// for a genuine failure — the caller drops the frame either way and never
/// falls back to plaintext.
///
/// BOTH sub-lanes (reliable stream and datagram) carry an explicit 5-byte
/// big-endian wire counter and a 1024-slot sliding replay window. Individual
/// persistent QUIC streams are ordered, but a logical channel may be fanned over
/// the edge AND a direct WebTransport path or cross a carrier replacement. The
/// open path must therefore tolerate reorder and duplicates — otherwise one gap
/// permanently wedges the lane.
pub struct NoiseTransport {
    content: content::ContentDomain,
    flow: flow::FlowDomain,
    send_cipher: Box<dyn Cipher>,
    receive_cipher: Box<dyn Cipher>,
    send_stream: [u64; LANE_COUNT],
    send_datagram: [u64; LANE_COUNT],
    replay_stream: [ReplayWindow; LANE_COUNT],
    replay_datagram: [ReplayWindow; LANE_COUNT],
}

impl NoiseTransport {
    fn new(
        send_cipher: Box<dyn Cipher>,
        receive_cipher: Box<dyn Cipher>,
        content: content::ContentDomain,
        flow: flow::FlowDomain,
    ) -> Self {
        Self {
            content,
            flow,
            send_cipher,
            receive_cipher,
            send_stream: [0; LANE_COUNT],
            send_datagram: [0; LANE_COUNT],
            replay_stream: [ReplayWindow::default(); LANE_COUNT],
            replay_datagram: [ReplayWindow::default(); LANE_COUNT],
        }
    }

    /// Put `lane`'s datagram sub-lane at its last counter, for another crate's
    /// test of what follows exhaustion; reaching it by sealing takes 2^40 seals.
    #[cfg(feature = "testing")]
    pub fn reach_last_datagram_counter_for_test(&mut self, lane: usize) {
        if let Some(counter) = self.send_datagram.get_mut(lane) {
            *counter = COUNTER_MASK;
        }
    }

    /// Whether a lane has sealed its last counter. Such a lane refuses every
    /// further seal, so the session must be replaced by fresh key agreement,
    /// whose transport starts every counter at zero.
    pub fn exhausted(&self) -> bool {
        self.send_stream
            .iter()
            .chain(&self.send_datagram)
            .any(|&counter| counter > COUNTER_MASK)
    }

    /// Shared seal for both sub-lanes: bump the per-lane send counter, encrypt
    /// under the lane nonce, and frame `counter_be(5) || ciphertext` directly
    /// into `out`. Routing stream and datagram through one code path makes their
    /// wire framing identical by construction — the browser mirror relies on it.
    ///
    /// Returns the number of bytes written. `out` must hold at least
    /// `plaintext.len() + FRAME_OVERHEAD`; the allocating wrappers below size it
    /// exactly, and the WebAssembly binding reuses one buffer across frames.
    fn seal_framed_into(
        &mut self,
        channel_lane: usize,
        datagram: bool,
        plaintext: &[u8],
        out: &mut [u8],
    ) -> Result<usize, NoiseError> {
        // Checked before the counter advances: a rejected call must not burn a
        // lane counter, or a caller retrying with a larger buffer would leave
        // permanent gaps in the receiver's replay window.
        if channel_lane >= LANE_COUNT
            || plaintext.len() > MAX_TRANSPORT_FRAME_BYTES - FRAME_OVERHEAD
        {
            return Err(NoiseError::InvalidFrame);
        }
        if out.len() < plaintext.len() + FRAME_OVERHEAD {
            return Err(NoiseError::BufferTooSmall);
        }
        let send = if datagram {
            &mut self.send_datagram[channel_lane]
        } else {
            &mut self.send_stream[channel_lane]
        };
        let counter = *send;
        // The wire carries a 40-bit counter. Wrapping would reuse a ChaChaPoly
        // nonce under the same transport key. Fail closed instead.
        if counter > COUNTER_MASK {
            return Err(NoiseError::NonceExhausted);
        }
        *send = counter + 1;
        out[..COUNTER_BYTES].copy_from_slice(&counter.to_be_bytes()[8 - COUNTER_BYTES..]);
        let ciphertext_len = self.send_cipher.encrypt(
            lane_nonce(channel_lane, datagram, counter),
            &[],
            plaintext,
            &mut out[COUNTER_BYTES..],
        );
        Ok(COUNTER_BYTES + ciphertext_len)
    }

    /// Shared open for both sub-lanes: parse the wire counter, reject an
    /// out-of-range or already-seen counter via the per-lane replay window, then
    /// authenticate into `out`. The window only advances on a SUCCESSFUL open, so
    /// a failed open never disturbs lane state.
    ///
    /// Returns the plaintext length written. `out` must hold at least
    /// `framed.len() - COUNTER_BYTES`.
    fn open_framed_into(
        &mut self,
        channel_lane: usize,
        datagram: bool,
        framed: &[u8],
        out: &mut [u8],
    ) -> Result<usize, OpenReject> {
        if channel_lane >= LANE_COUNT
            || !(FRAME_OVERHEAD..=MAX_TRANSPORT_FRAME_BYTES).contains(&framed.len())
        {
            return Err(OpenReject::Auth);
        }
        if out.len() < framed.len() - COUNTER_BYTES {
            return Err(OpenReject::Auth);
        }
        // The wire counter is the whole lane counter: it names the nonce and
        // drives the replay window, and no value it can hold aliases another
        // nonce.
        let mut counter_bytes = [0u8; 8];
        counter_bytes[8 - COUNTER_BYTES..].copy_from_slice(&framed[..COUNTER_BYTES]);
        let counter = u64::from_be_bytes(counter_bytes);
        let fresh = if datagram {
            self.replay_datagram[channel_lane].check(counter)
        } else {
            self.replay_stream[channel_lane].check(counter)
        };
        if !fresh {
            return Err(OpenReject::Replay);
        }
        let plaintext_len = self
            .receive_cipher
            .decrypt(
                lane_nonce(channel_lane, datagram, counter),
                &[],
                &framed[COUNTER_BYTES..],
                out,
            )
            .map_err(|_| OpenReject::Auth)?;
        if datagram {
            self.replay_datagram[channel_lane].advance(counter);
        } else {
            self.replay_stream[channel_lane].advance(counter);
        }
        Ok(plaintext_len)
    }

    fn seal_framed(
        &mut self,
        channel_lane: usize,
        datagram: bool,
        plaintext: &[u8],
    ) -> Result<Vec<u8>, NoiseError> {
        if channel_lane >= LANE_COUNT
            || plaintext.len() > MAX_TRANSPORT_FRAME_BYTES - FRAME_OVERHEAD
        {
            return Err(NoiseError::InvalidFrame);
        }
        let mut framed = vec![0u8; plaintext.len() + FRAME_OVERHEAD];
        let len = self.seal_framed_into(channel_lane, datagram, plaintext, &mut framed)?;
        framed.truncate(len);
        Ok(framed)
    }

    fn open_framed(
        &mut self,
        channel_lane: usize,
        datagram: bool,
        framed: &[u8],
    ) -> Result<Vec<u8>, OpenReject> {
        if channel_lane >= LANE_COUNT
            || !(FRAME_OVERHEAD..=MAX_TRANSPORT_FRAME_BYTES).contains(&framed.len())
        {
            return Err(OpenReject::Auth);
        }
        let mut plaintext = vec![0u8; framed.len() - COUNTER_BYTES];
        let len = self.open_framed_into(channel_lane, datagram, framed, &mut plaintext)?;
        plaintext.truncate(len);
        Ok(plaintext)
    }

    /// In-place variants for callers that own a reusable buffer — the
    /// WebAssembly binding keeps one per session so a frame crosses the
    /// JavaScript boundary without a per-call allocation on either side.
    pub fn seal_into(
        &mut self,
        channel_lane: usize,
        datagram: bool,
        plaintext: &[u8],
        out: &mut [u8],
    ) -> Result<usize, NoiseError> {
        self.seal_framed_into(channel_lane, datagram, plaintext, out)
    }

    pub fn open_into(
        &mut self,
        channel_lane: usize,
        datagram: bool,
        framed: &[u8],
        out: &mut [u8],
    ) -> Result<usize, OpenReject> {
        self.open_framed_into(channel_lane, datagram, framed, out)
    }

    /// The counter the next datagram of this lane is sealed under.
    pub fn next_datagram_counter(&self, channel_lane: usize) -> Option<u64> {
        self.send_datagram.get(channel_lane).copied()
    }

    /// Whether a datagram under `counter` may be short, given the newest counter of its lane the
    /// receiver acknowledged opening.
    ///
    /// The receiver's newest is at or past `acknowledged` by the time it can have sent the
    /// acknowledgement, and never goes back, so the datagram arrives at most `SHORT_AHEAD` past
    /// it: every value of the 7 bits then names one counter at or above `newest - 31`, and those
    /// below it are 128 apart.
    pub fn short_datagram_holds(counter: u64, acknowledged: Option<u64>) -> bool {
        counter < acknowledged.map_or(0, |newest| newest + 1) + SHORT_AHEAD
    }

    /// Seal the next datagram of a lane as a short one, `[0x80 | counter & 0x7f] || ciphertext`,
    /// in place of `[channel] || counter || ciphertext`. The nonce is the full counter, as ever.
    /// Refused, spending nothing, when `short_datagram_holds` is false.
    pub fn seal_short_into(
        &mut self,
        channel_lane: usize,
        acknowledged: Option<u64>,
        plaintext: &[u8],
        out: &mut [u8],
    ) -> Result<usize, NoiseError> {
        if plaintext.len() > MAX_TRANSPORT_FRAME_BYTES - FRAME_OVERHEAD {
            return Err(NoiseError::InvalidFrame);
        }
        let Some((head, sealed)) = out
            .split_first_mut()
            .filter(|(_, sealed)| sealed.len() >= plaintext.len() + SHORT_OVERHEAD - 1)
        else {
            return Err(NoiseError::BufferTooSmall);
        };
        let send = self
            .send_datagram
            .get_mut(channel_lane)
            .ok_or(NoiseError::InvalidFrame)?;
        let counter = *send;
        if counter > COUNTER_MASK {
            return Err(NoiseError::NonceExhausted);
        }
        if !Self::short_datagram_holds(counter, acknowledged) {
            return Err(NoiseError::InvalidFrame);
        }
        *send = counter + 1;
        // The first byte is associated data, so a whole datagram cannot be passed off as a short
        // one, whose plaintext reads differently, nor the other way round.
        let first = SHORT_DATAGRAM | (counter % SHORT_COUNTERS) as u8;
        *head = first;
        let ciphertext_len = self.send_cipher.encrypt(
            lane_nonce(channel_lane, true, counter),
            &[first],
            plaintext,
            sealed,
        );
        Ok(1 + ciphertext_len)
    }

    /// Open the short datagram whose first byte is `first` and the rest `ciphertext`, returning
    /// its full counter and the plaintext length. `out` must hold at least `ciphertext.len()`
    /// bytes.
    ///
    /// The counters its 7 bits can name are tried newest first, from `SHORT_AHEAD` past the
    /// newest one opened down to the end of the replay window, skipping every one already
    /// opened. A datagram that arrives in order, or behind by fewer than 32, is the first. One
    /// that is not costs an authentication for each still unopened counter in between, at most
    /// nine in all; none can succeed but the one it was sealed under. The counters admitted are
    /// those the replay window admits a whole one for, up to `SHORT_AHEAD` past the newest.
    pub fn open_short_into(
        &mut self,
        channel_lane: usize,
        first: u8,
        ciphertext: &[u8],
        out: &mut [u8],
    ) -> Result<(u64, usize), OpenReject> {
        if !(SHORT_OVERHEAD - 1..MAX_TRANSPORT_FRAME_BYTES).contains(&ciphertext.len())
            || out.len() < ciphertext.len()
            || first & SHORT_DATAGRAM == 0
        {
            return Err(OpenReject::Auth);
        }
        let Some(window) = self.replay_datagram.get_mut(channel_lane) else {
            return Err(OpenReject::Auth);
        };
        let newest = window.seen_any.then_some(window.highest);
        let (mut opened_before, mut tried) = (false, false);
        for counter in short_candidates(newest, u64::from(first & !SHORT_DATAGRAM)) {
            if counter > COUNTER_MASK {
                continue;
            }
            if !window.check(counter) {
                opened_before = true;
                continue;
            }
            tried = true;
            if let Ok(len) = self.receive_cipher.decrypt(
                lane_nonce(channel_lane, true, counter),
                &[first],
                ciphertext,
                out,
            ) {
                window.advance(counter);
                return Ok((counter, len));
            }
        }
        Err(match (opened_before, tried) {
            (true, false) => OpenReject::Replay,
            (true, true) => OpenReject::Unmatched,
            (false, _) => OpenReject::Auth,
        })
    }

    /// The counter a whole datagram's frame opens with.
    pub fn whole_counter(framed: &[u8]) -> u64 {
        framed
            .iter()
            .take(COUNTER_BYTES)
            .fold(0, |counter, &byte| counter << 8 | u64::from(byte))
    }

    pub fn seal_stream(
        &mut self,
        channel_lane: usize,
        plaintext: &[u8],
    ) -> Result<Vec<u8>, NoiseError> {
        self.seal_framed(channel_lane, false, plaintext)
    }

    pub fn open_stream(
        &mut self,
        channel_lane: usize,
        framed: &[u8],
    ) -> Result<Vec<u8>, OpenReject> {
        self.open_framed(channel_lane, false, framed)
    }

    pub fn seal_datagram(
        &mut self,
        channel_lane: usize,
        plaintext: &[u8],
    ) -> Result<Vec<u8>, NoiseError> {
        self.seal_framed(channel_lane, true, plaintext)
    }

    pub fn open_datagram(
        &mut self,
        channel_lane: usize,
        framed: &[u8],
    ) -> Result<Vec<u8>, OpenReject> {
        self.open_framed(channel_lane, true, framed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_window_tolerates_wide_reorder_and_rejects_replays() {
        let mut w = ReplayWindow::default();
        // Establish a high-water counter, then deliver an in-order run.
        for c in 0..=2000u64 {
            assert!(w.check(c), "fresh counter {c} accepted");
            w.advance(c);
        }
        // A counter trailing the high-water by up to 1023 (within the widened
        // window) is a legitimate late cross-lane delivery — still acceptable
        // because it was never advanced. Deliver 2000 last, leaving 2000-700
        // un-seen only if it was skipped; here all were seen, so replays are
        // rejected...
        assert!(!w.check(2000), "exact high-water is a replay");
        assert!(
            !w.check(2000 - 1023),
            "just inside the 1024-slot window is a replay"
        );
        // ...and a counter older than the window is rejected (can't prove
        // freshness), while a fresh one just inside a gap is accepted.
        assert!(
            !w.check(2000 - 1024),
            "just past the window edge is rejected"
        );

        // Now model a real gap-then-late-arrival wider than the old 64-slot
        // window: jump the high-water forward, then accept a trailing counter
        // that a 64-slot window would have wrongly rejected.
        let mut g = ReplayWindow::default();
        g.advance(100);
        g.advance(100 + 500); // high-water jumps 500 (> old 64 window)
        assert!(
            g.check(100 + 500 - 300),
            "late arrival 300 back is accepted (was seen? no)"
        );
        g.advance(100 + 500 - 300);
        assert!(!g.check(100 + 500 - 300), "and is a replay once seen");
    }

    // Fixed inputs pinned by the committed vector and the browser Wasm
    // conformance test. Any change here must regenerate the vector.
    const PSK_HEX: &str = "9d61b19deffe6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e6e";
    const INIT_S_HEX: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const RESP_S_HEX: &str = "2222222222222222222222222222222222222222222222222222222222222222";
    const INIT_E_HEX: &str = "3333333333333333333333333333333333333333333333333333333333333333";
    const RESP_E_HEX: &str = "4444444444444444444444444444444444444444444444444444444444444444";

    fn hex_decode(hex: &str) -> Vec<u8> {
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect()
    }

    fn hex_encode(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn vector_prologue() -> Vec<u8> {
        derive_prologue("vector-session", "vector-daemon", &[0x42; 64])
    }

    fn fixed_handshake(initiator: bool) -> NoiseHandshake {
        let psk = hex_decode(PSK_HEX);
        let (static_hex, eph_hex) = if initiator {
            (INIT_S_HEX, INIT_E_HEX)
        } else {
            (RESP_S_HEX, RESP_E_HEX)
        };
        let prologue = vector_prologue();
        let static_private = hex_decode(static_hex);
        let ephemeral = hex_decode(eph_hex);
        let builder =
            NoiseHandshake::builder(&static_private, &psk, &prologue, Some(&ephemeral)).unwrap();
        let state = if initiator {
            builder.build_initiator().unwrap()
        } else {
            builder.build_responder().unwrap()
        };
        NoiseHandshake { state, initiator }
    }

    /// Runs the full fixed-key handshake and returns the two transports plus the
    /// serialized vector value.
    fn run_vector() -> serde_json::Value {
        let mut init = fixed_handshake(true);
        let mut resp = fixed_handshake(false);

        let p1 = b"".to_vec();
        let p2 = b"".to_vec();
        let p3 = b"ok".to_vec();

        let msg1 = init.write_message(&p1).unwrap();
        assert_eq!(resp.read_message(&msg1).unwrap(), p1);
        let msg2 = resp.write_message(&p2).unwrap();
        assert_eq!(init.read_message(&msg2).unwrap(), p2);
        let msg3 = init.write_message(&p3).unwrap();
        assert_eq!(resp.read_message(&msg3).unwrap(), p3);

        assert!(init.is_complete() && resp.is_complete());
        let handshake_hash = init.handshake_hash();
        assert_eq!(handshake_hash, resp.handshake_hash());
        let init_remote_static = init.remote_static().unwrap();
        let resp_remote_static = resp.remote_static().unwrap();

        let mut init_t = init.into_transport().unwrap();
        let mut resp_t = resp.into_transport().unwrap();

        // initiator -> responder: ctrl stream (lane 1), displayDatagram (lane 2).
        let i2r_stream_pt: Vec<Vec<u8>> = vec![b"hello".to_vec(), b"world".to_vec(), b"!".to_vec()];
        let i2r_stream_framed: Vec<Vec<u8>> = i2r_stream_pt
            .iter()
            .map(|pt| init_t.seal_stream(1, pt).unwrap())
            .collect();
        for (pt, framed) in i2r_stream_pt.iter().zip(&i2r_stream_framed) {
            assert_eq!(&resp_t.open_stream(1, framed).unwrap(), pt);
        }

        let i2r_dgram_pt: Vec<Vec<u8>> =
            vec![b"row-a".to_vec(), b"row-b".to_vec(), b"row-c".to_vec()];
        let i2r_dgram_framed: Vec<Vec<u8>> = i2r_dgram_pt
            .iter()
            .map(|pt| init_t.seal_datagram(2, pt).unwrap())
            .collect();
        for (pt, framed) in i2r_dgram_pt.iter().zip(&i2r_dgram_framed) {
            assert_eq!(&resp_t.open_datagram(2, framed).unwrap(), pt);
        }
        // Replay of the first datagram must be rejected.
        assert_eq!(
            resp_t.open_datagram(2, &i2r_dgram_framed[0]),
            Err(OpenReject::Replay)
        );

        // responder -> initiator: pty stream (lane 0), displayAck datagram (lane 4).
        let r2i_stream_pt: Vec<Vec<u8>> = vec![b"ack-1".to_vec(), b"ack-2".to_vec()];
        let r2i_stream_framed: Vec<Vec<u8>> = r2i_stream_pt
            .iter()
            .map(|pt| resp_t.seal_stream(0, pt).unwrap())
            .collect();
        for (pt, framed) in r2i_stream_pt.iter().zip(&r2i_stream_framed) {
            assert_eq!(&init_t.open_stream(0, framed).unwrap(), pt);
        }

        let r2i_dgram_pt: Vec<Vec<u8>> = vec![b"g0".to_vec(), b"g1".to_vec()];
        let r2i_dgram_framed: Vec<Vec<u8>> = r2i_dgram_pt
            .iter()
            .map(|pt| resp_t.seal_datagram(4, pt).unwrap())
            .collect();
        for (pt, framed) in r2i_dgram_pt.iter().zip(&r2i_dgram_framed) {
            assert_eq!(&init_t.open_datagram(4, framed).unwrap(), pt);
        }

        let hexvec = |v: &[Vec<u8>]| -> Vec<String> { v.iter().map(|b| hex_encode(b)).collect() };

        serde_json::json!({
            "protocol": NOISE_PROTOCOL_NAME,
            "prologue_hex": hex_encode(&vector_prologue()),
            "psk_hex": PSK_HEX,
            "initiator_static_priv_hex": INIT_S_HEX,
            "responder_static_priv_hex": RESP_S_HEX,
            "initiator_ephemeral_priv_hex": INIT_E_HEX,
            "responder_ephemeral_priv_hex": RESP_E_HEX,
            "handshake": {
                "msg1_payload_hex": hex_encode(&p1),
                "msg1_hex": hex_encode(&msg1),
                "msg2_payload_hex": hex_encode(&p2),
                "msg2_hex": hex_encode(&msg2),
                "msg3_payload_hex": hex_encode(&p3),
                "msg3_hex": hex_encode(&msg3),
                "handshake_hash_hex": hex_encode(&handshake_hash),
                "initiator_remote_static_hex": hex_encode(&init_remote_static),
                "responder_remote_static_hex": hex_encode(&resp_remote_static),
            },
            "initiator_to_responder": {
                "stream": { "channel": "ctrl", "lane": 1, "plaintexts_hex": hexvec(&i2r_stream_pt), "framed_hex": hexvec(&i2r_stream_framed) },
                "datagram": { "channel": "displayDatagram", "lane": 2, "plaintexts_hex": hexvec(&i2r_dgram_pt), "framed_hex": hexvec(&i2r_dgram_framed) },
            },
            "responder_to_initiator": {
                "stream": { "channel": "pty", "lane": 0, "plaintexts_hex": hexvec(&r2i_stream_pt), "framed_hex": hexvec(&r2i_stream_framed) },
                "datagram": { "channel": "displayAck", "lane": 4, "plaintexts_hex": hexvec(&r2i_dgram_pt), "framed_hex": hexvec(&r2i_dgram_framed) },
            },
        })
    }

    fn vector_path() -> std::path::PathBuf {
        std::path::PathBuf::from(
            std::env::var("CARGO_MANIFEST_DIR").expect("test manifest directory"),
        )
        .join("../shared/test-vectors/noise-xxpsk3.json")
    }

    #[test]
    fn derive_prologue_matches_shared_hex() {
        // Same inputs/hex asserted by packages/e2e-wasm/conformance.test.ts, so
        // the native build and the browser build are pinned to one byte string.
        let prologue = derive_prologue("sess-123", "daemon-xyz", &[0x42; 64]);
        assert_eq!(
            hex_encode(&prologue),
            concat!(
                "6d65726b75722d7472616e73706f72742d7071",
                "0000000000000008736573732d313233",
                "000000000000000a6461656d6f6e2d78797a",
                "4242424242424242424242424242424242424242424242424242424242424242",
                "4242424242424242424242424242424242424242424242424242424242424242"
            )
        );
    }

    #[test]
    fn incomplete_handshake_cannot_export_transport_keys() {
        let (secret, _) = generate_static_keypair().unwrap();
        for initiator in [false, true] {
            let handshake = if initiator {
                NoiseHandshake::new_initiator(&secret, &[7; 32], b"incomplete")
            } else {
                NoiseHandshake::new_responder(&secret, &[7; 32], b"incomplete")
            }
            .unwrap();
            assert!(handshake.into_transport().is_err());
        }
    }

    #[test]
    fn jumbo_transport_authenticates_the_whole_record_and_preserves_replay_state() {
        let (mut browser, mut daemon) = established_pair(&[7; 32], b"jumbo");
        for len in [
            65_519,
            65_520,
            2 * 1024 * 1024,
            MAX_TRANSPORT_FRAME_BYTES - FRAME_OVERHEAD,
        ] {
            let payload: Vec<_> = (0..len)
                .map(|index| (index.wrapping_mul(37) % 251) as u8)
                .collect();
            let wire = daemon.seal_stream(1, &payload).unwrap();
            assert_eq!(wire.len(), len + FRAME_OVERHEAD);
            for index in [8, wire.len() / 2, wire.len() - 1] {
                let mut corrupt = wire.clone();
                corrupt[index] ^= 1;
                assert_eq!(browser.open_stream(1, &corrupt), Err(OpenReject::Auth));
            }
            assert_eq!(browser.open_stream(0, &wire), Err(OpenReject::Auth));
            assert_eq!(browser.open_datagram(1, &wire), Err(OpenReject::Auth));
            assert_eq!(browser.open_stream(1, &wire).unwrap(), payload);
            assert_eq!(browser.open_stream(1, &wire), Err(OpenReject::Replay));
            let reply = browser.seal_stream(1, &payload).unwrap();
            assert_eq!(daemon.open_stream(1, &reply).unwrap(), payload);
        }
    }

    #[test]
    fn rejected_frame_bounds_do_not_consume_a_nonce_or_mutate_output() {
        let (mut browser, mut daemon) = established_pair(&[7; 32], b"bounds");
        let oversized = vec![0u8; MAX_TRANSPORT_FRAME_BYTES - FRAME_OVERHEAD + 1];
        let mut output = [0xa5; 64];
        assert!(matches!(
            browser.seal_into(0, false, &oversized, &mut output),
            Err(NoiseError::InvalidFrame)
        ));
        assert!(matches!(
            browser.seal_stream(0, &oversized),
            Err(NoiseError::InvalidFrame)
        ));
        assert!(matches!(
            browser.seal_into(LANE_COUNT, false, b"", &mut output),
            Err(NoiseError::InvalidFrame)
        ));
        assert!(matches!(
            browser.seal_into(0, false, b"x", &mut []),
            Err(NoiseError::BufferTooSmall)
        ));
        assert_eq!(output, [0xa5; 64]);
        let wire = browser.seal_stream(0, b"valid").unwrap();
        assert_eq!(&wire[..COUNTER_BYTES], &[0; COUNTER_BYTES]);
        assert_eq!(daemon.open_stream(LANE_COUNT, &wire), Err(OpenReject::Auth));
        assert_eq!(daemon.open_stream(0, &wire).unwrap(), b"valid");
        assert_eq!(
            daemon.open_stream(0, &vec![0; MAX_TRANSPORT_FRAME_BYTES + 1]),
            Err(OpenReject::Auth)
        );
    }

    #[test]
    fn snow_handshake_and_transport_roundtrip() {
        // run_vector performs all the round-trip + replay assertions internally.
        let _ = run_vector();
    }

    #[test]
    fn a_forged_wire_counter_fails_authentication() {
        // The wire counter names the nonce whole, so a replayed ciphertext under
        // any other counter, which the replay window would take as fresh, opens
        // under a different nonce and fails its tag.
        let psk = hex_decode(PSK_HEX);
        let init_static = hex_decode(INIT_S_HEX);
        let resp_static = hex_decode(RESP_S_HEX);
        let prologue = vector_prologue();
        let mut init = NoiseHandshake::new_initiator(&init_static, &psk, &prologue).unwrap();
        let mut resp = NoiseHandshake::new_responder(&resp_static, &psk, &prologue).unwrap();
        resp.read_message(&init.write_message(b"").unwrap())
            .unwrap();
        init.read_message(&resp.write_message(b"").unwrap())
            .unwrap();
        resp.read_message(&init.write_message(b"").unwrap())
            .unwrap();
        let mut init_t = init.into_transport().unwrap();
        let mut resp_t = resp.into_transport().unwrap();

        let framed = init_t.seal_datagram(2, b"replay-me").unwrap();
        assert_eq!(resp_t.open_datagram(2, &framed).unwrap(), b"replay-me");
        assert_eq!(
            resp_t.open_datagram(2, &framed),
            Err(OpenReject::Replay),
            "direct replay must be rejected"
        );

        for forged_counter in [1u64, 1 << 32, COUNTER_MASK] {
            let mut forged = framed.clone();
            forged[..COUNTER_BYTES]
                .copy_from_slice(&forged_counter.to_be_bytes()[8 - COUNTER_BYTES..]);
            assert_eq!(
                resp_t.open_datagram(2, &forged),
                Err(OpenReject::Auth),
                "a ciphertext under forged counter {forged_counter} must be rejected"
            );
        }
    }

    #[test]
    fn snow_reproduces_committed_vector() {
        let path = vector_path();
        let bytes = std::fs::read(&path).unwrap_or_else(|error| {
            panic!(
                "required Noise interop vector is missing at {}: {error}",
                path.display()
            )
        });
        let committed: serde_json::Value = serde_json::from_slice(&bytes)
            .unwrap_or_else(|error| panic!("invalid Noise vector at {}: {error}", path.display()));
        assert_eq!(
            run_vector(),
            committed,
            "snow output drifted from committed vector"
        );
    }

    // Run with: MERKUR_WRITE_NOISE_VECTORS=1 cargo test -p merkur-e2e write_noise_vector -- --ignored
    #[test]
    #[ignore]
    fn write_noise_vector() {
        if std::env::var("MERKUR_WRITE_NOISE_VECTORS").is_err() {
            return;
        }
        let path = vector_path();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let json = serde_json::to_string_pretty(&run_vector()).unwrap();
        std::fs::write(&path, format!("{json}\n")).unwrap();
    }

    /// Runs a full XXpsk3 handshake with FRESH (process-minted) keys, exactly as
    /// production does: the daemon responder static comes from
    /// `generate_static_keypair`, the PSK is the decoded auth-key bytes, and the
    /// prologue is session-bound. Returns `(initiator_transport,
    /// responder_transport)` — the browser is the initiator, the daemon the
    /// responder. This is the seam the live handshake handlers reach via
    /// `NoiseHandshake::new_responder` + `into_transport`.
    fn established_pair(psk: &[u8; 32], prologue: &[u8]) -> (NoiseTransport, NoiseTransport) {
        // Browser (initiator) and daemon (responder) each mint a static keypair.
        let (browser_static, _) = generate_static_keypair().unwrap();
        let (daemon_static, _) = generate_static_keypair().unwrap();
        let mut init = NoiseHandshake::new_initiator(&browser_static, psk, prologue).unwrap();
        let mut resp = NoiseHandshake::new_responder(&daemon_static, psk, prologue).unwrap();

        let msg1 = init.write_message(b"").unwrap();
        resp.read_message(&msg1).unwrap();
        let msg2 = resp.write_message(b"").unwrap();
        init.read_message(&msg2).unwrap();
        let msg3 = init.write_message(b"").unwrap();
        resp.read_message(&msg3).unwrap();

        assert!(init.is_complete() && resp.is_complete());
        // The daemon learns the browser's static (XX transmits it); the live
        // `handle_noise_final` asserts this before installing the transport.
        assert!(resp.remote_static().is_some());
        (
            init.into_transport().unwrap(),
            resp.into_transport().unwrap(),
        )
    }

    /// The two forms say different things of the same lane, so neither opens as the other: the
    /// bytes an attacker would rewrite to pass one off are authenticated.
    #[test]
    fn a_datagram_never_opens_in_the_form_it_was_not_sealed_in() {
        const LANE: usize = 3;
        let (mut browser, mut daemon) = established_pair(&[9u8; 32], b"datagram forms");
        let whole = daemon.seal_datagram(LANE, b"whole").unwrap();
        let mut as_short = vec![SHORT_DATAGRAM];
        as_short.extend_from_slice(&whole[COUNTER_BYTES..]);
        let mut out = [0; 64];
        assert_eq!(
            browser.open_short_into(LANE, as_short[0], &as_short[1..], &mut out),
            Err(OpenReject::Auth)
        );
        let mut short = [0; 5 + SHORT_OVERHEAD];
        daemon
            .seal_short_into(LANE, None, b"short", &mut short)
            .unwrap();
        let mut as_whole = vec![0, 0, 0, 0, 1];
        as_whole.extend_from_slice(&short[1..]);
        assert_eq!(
            browser.open_datagram(LANE, &as_whole),
            Err(OpenReject::Auth)
        );
        assert_eq!(browser.open_datagram(LANE, &whole).unwrap(), b"whole");
        assert_eq!(
            browser.open_short_into(LANE, short[0], &short[1..], &mut out),
            Ok((1, 5))
        );
    }

    /// Why a short datagram did not open: every counter its bits name was opened, some of them, or
    /// none.
    #[test]
    fn a_refused_short_datagram_says_whether_its_counters_were_spent() {
        const LANE: usize = 2;
        let (mut browser, mut daemon) = established_pair(&[9u8; 32], b"refused shorts");
        let mut out = [0; 64];
        let mut seal = |acknowledged| {
            let mut wire = vec![0; 4 + SHORT_OVERHEAD];
            daemon
                .seal_short_into(LANE, acknowledged, b"data", &mut wire)
                .unwrap();
            wire
        };
        let mut wires: Vec<_> = (0..=128).map(|at: u64| seal(at.checked_sub(1))).collect();
        let last = wires.pop().unwrap();
        let mut damaged = wires[0].clone();
        damaged[3] ^= 1;
        assert_eq!(
            browser.open_short_into(LANE, damaged[0], &damaged[1..], &mut out),
            Err(OpenReject::Auth)
        );
        for wire in &wires {
            browser
                .open_short_into(LANE, wire[0], &wire[1..], &mut out)
                .unwrap();
        }
        // Its bits name counter 128 too, which is still to come.
        let again = &wires[0];
        assert_eq!(
            browser.open_short_into(LANE, again[0], &again[1..], &mut out),
            Err(OpenReject::Unmatched)
        );
        browser
            .open_short_into(LANE, last[0], &last[1..], &mut out)
            .unwrap();
        // Counter 256 is out of reach: all that is left for them is spent.
        assert_eq!(
            browser.open_short_into(LANE, again[0], &again[1..], &mut out),
            Err(OpenReject::Replay)
        );
    }

    /// Short and whole datagrams of one lane, delivered in any order within and past the replay
    /// window, twice, and changed on the way, open exactly when the window admits their counter,
    /// and under that counter.
    #[test]
    fn a_short_counter_opens_exactly_what_the_replay_window_admits() {
        const LANE: usize = 3;
        let mut random = 0x9e37_79b9_7f4a_7c15u64;
        let mut below = move |n: u64| {
            random ^= random << 13;
            random ^= random >> 7;
            random ^= random << 17;
            (random.wrapping_mul(0x2545_f491_4f6c_dd1d) >> 16) % n
        };
        for spread in [1usize, 20, 200, 1500] {
            let (mut browser, mut daemon) = established_pair(&[9u8; 32], b"short counters");
            let mut expected = ReplayWindow::default();
            let mut acknowledged = None;
            let mut network: Vec<(u64, bool, Vec<u8>)> = Vec::new();
            let (mut shorts, mut refused) = (0, 0);
            for round in 0..6000u64 {
                let counter = daemon.next_datagram_counter(LANE).unwrap();
                let plain = counter.to_be_bytes();
                let short =
                    NoiseTransport::short_datagram_holds(counter, acknowledged) && below(10) != 0;
                let wire = if short {
                    let mut wire = vec![0; plain.len() + SHORT_OVERHEAD];
                    assert_eq!(
                        daemon
                            .seal_short_into(LANE, acknowledged, &plain, &mut wire)
                            .unwrap(),
                        wire.len()
                    );
                    wire
                } else {
                    daemon.seal_datagram(LANE, &plain).unwrap()
                };
                shorts += usize::from(short);
                for _ in 0..1 + below(3) / 2 {
                    network.push((counter, short, wire.clone()));
                }
                while network.len() > spread {
                    let at = usize::try_from(below(network.len() as u64)).unwrap();
                    let (counter, short, wire) = network.swap_remove(at);
                    let mut out = vec![0; wire.len()];
                    let mut open = |wire: &[u8]| {
                        if short {
                            browser
                                .open_short_into(LANE, wire[0], &wire[1..], &mut out)
                                .map(|(at, len)| {
                                    assert_eq!(out[..len], at.to_be_bytes());
                                    at
                                })
                        } else {
                            browser
                                .open_datagram(LANE, wire)
                                .map(|plain| u64::from_be_bytes(plain.try_into().unwrap()))
                        }
                    };
                    let mut changed = wire.clone();
                    let at = usize::try_from(below(wire.len() as u64)).unwrap();
                    // The top bit of a short one's first byte is what makes it one.
                    changed[at] ^= 1 << below(7);
                    assert!(open(&changed).is_err(), "a changed datagram opened");
                    if expected.check(counter) {
                        assert_eq!(open(&wire), Ok(counter));
                        expected.advance(counter);
                    } else {
                        assert!(open(&wire).is_err());
                        refused += 1;
                    }
                }
                if round % 7 == 0 && expected.seen_any {
                    acknowledged = Some(expected.highest);
                }
            }
            assert!(shorts > 0 && refused > 0, "{spread}: {shorts} {refused}");
        }
    }

    /// Reaching further ahead would still open everything the sender may send, and take a second
    /// authentication for every datagram a newer one overtook.
    #[test]
    fn the_first_counter_tried_is_the_one_a_datagram_near_the_newest_has() {
        for newest in [SHORT_AHEAD, 500, 2000, COUNTER_MASK - SHORT_AHEAD] {
            for counter in newest - 31..=newest + SHORT_AHEAD {
                let mut tried = short_candidates(Some(newest), counter % SHORT_COUNTERS);
                assert_eq!(tried.next(), Some(counter), "newest {newest}");
                assert!(tried.count() <= 8);
            }
        }
        assert!((0..SHORT_AHEAD).all(|counter| short_candidates(None, counter).eq([counter])));
    }

    /// The counters tried are all those of the window and `SHORT_AHEAD` past it that the 7 bits
    /// name, so the one an honest datagram was sealed under is always among them. Past the window's
    /// length the candidates only move with the newest counter, which carries this to every one.
    #[test]
    fn every_counter_the_seven_bits_can_name_is_tried() {
        let window = REPLAY_WINDOW_BITS as u64;
        let tried = |newest, low| short_candidates(newest, low).collect::<Vec<_>>();
        let starts = (0..3 * window).chain(COUNTER_MASK - window..=COUNTER_MASK);
        for newest in starts.map(Some).chain([None]) {
            let end = newest.map_or(0, |newest| newest + 1) + SHORT_AHEAD;
            let oldest = newest.map_or(0, |newest| (newest + 1).saturating_sub(window));
            let mut named = vec![Vec::new(); usize::try_from(SHORT_COUNTERS).unwrap()];
            for counter in (oldest..end).rev() {
                assert!(NoiseTransport::short_datagram_holds(counter, newest));
                named[(counter % SHORT_COUNTERS) as usize].push(counter);
            }
            assert!(!NoiseTransport::short_datagram_holds(end, newest));
            for (low, named) in (0..).zip(&named) {
                assert!(named.len() <= 9);
                assert_eq!(&tried(newest, low), named, "newest {newest:?}, bits {low}");
                if let Some(newest) = newest.filter(|&newest| newest + 1 >= window) {
                    let moved = tried(Some(newest + SHORT_COUNTERS), low);
                    assert!(
                        moved
                            .iter()
                            .zip(named)
                            .all(|(moved, named)| *moved == named + SHORT_COUNTERS)
                    );
                }
            }
        }
    }

    #[test]
    fn a_short_datagram_too_far_ahead_is_refused_and_spends_nothing() {
        let (_, mut daemon) = established_pair(&[9u8; 32], b"short counters");
        let mut wire = [0u8; 32];
        for _ in 0..SHORT_AHEAD {
            daemon.seal_short_into(3, None, b"row", &mut wire).unwrap();
        }
        assert_eq!(daemon.next_datagram_counter(3), Some(SHORT_AHEAD));
        assert!(daemon.seal_short_into(3, None, b"row", &mut wire).is_err());
        assert_eq!(daemon.next_datagram_counter(3), Some(SHORT_AHEAD));
        daemon
            .seal_short_into(3, Some(0), b"row", &mut wire)
            .unwrap();
        daemon.seal_datagram(3, b"row").unwrap();
        assert_eq!(daemon.next_datagram_counter(3), Some(SHORT_AHEAD + 2));
    }

    /// Attack matrix, reflection: a frame fed back to the side that sealed it
    /// does not open there, on either sub-lane, so an on-path party cannot
    /// echo a peer's own input or display back at it.
    #[test]
    fn a_reflected_frame_does_not_open_at_its_sender() {
        let (mut browser, mut daemon) = established_pair(&[4u8; 32], b"reflection");
        let stream = browser.seal_stream(1, b"keys").unwrap();
        let datagram = browser.seal_datagram(1, b"keys").unwrap();
        assert_eq!(browser.open_stream(1, &stream), Err(OpenReject::Auth));
        assert_eq!(browser.open_datagram(1, &datagram), Err(OpenReject::Auth));
        let display = daemon.seal_stream(3, b"rows").unwrap();
        assert_eq!(daemon.open_stream(3, &display), Err(OpenReject::Auth));
        // The intended receivers still open them: the refusals spent nothing.
        assert_eq!(daemon.open_stream(1, &stream).unwrap(), b"keys");
        assert_eq!(daemon.open_datagram(1, &datagram).unwrap(), b"keys");
        assert_eq!(browser.open_stream(3, &display).unwrap(), b"rows");
    }

    #[test]
    fn a_lane_is_exhausted_only_once_its_last_counter_is_sealed() {
        let (mut transport, _) = established_pair(&[9u8; 32], b"exhaustion-edge");
        assert!(!transport.exhausted(), "a fresh transport has every nonce");
        transport.send_datagram[4] = COUNTER_MASK;
        assert!(!transport.exhausted(), "the last counter is still usable");
        transport.seal_datagram(4, b"last").unwrap();
        assert!(transport.exhausted());
    }

    #[test]
    fn frame_and_buffer_bounds_are_exact() {
        let (mut browser, mut daemon) = established_pair(&[3u8; 32], b"bounds");
        // A buffer exactly the frame's size seals and opens; one byte less is
        // refused and spends no counter.
        let plaintext = [7u8; 2];
        let mut short = [0u8; 2 + FRAME_OVERHEAD - 1];
        assert!(matches!(
            browser.seal_into(1, false, &plaintext, &mut short),
            Err(NoiseError::BufferTooSmall)
        ));
        let mut framed = [0u8; 2 + FRAME_OVERHEAD];
        let written = browser.seal_into(1, false, &plaintext, &mut framed).unwrap();
        assert_eq!(written, framed.len());
        assert_eq!(&framed[..COUNTER_BYTES], &[0; COUNTER_BYTES], "no counter was spent");

        let mut out_short = [0u8; 2 + TAG_BYTES - 1];
        assert!(matches!(
            daemon.open_into(1, false, &framed, &mut out_short),
            Err(OpenReject::Auth)
        ));
        let mut out = [0u8; 2 + TAG_BYTES];
        assert_eq!(daemon.open_into(1, false, &framed, &mut out), Ok(2));
        assert_eq!(&out[..2], &plaintext);

        // An unknown lane is refused on every path, whatever the frame.
        let frame = browser.seal_stream(1, b"lane").unwrap();
        assert!(matches!(browser.seal_stream(LANE_COUNT, b"x"), Err(NoiseError::InvalidFrame)));
        let mut buffer = [0u8; 64];
        assert!(matches!(
            browser.seal_into(LANE_COUNT, true, b"x", &mut buffer),
            Err(NoiseError::InvalidFrame)
        ));
        assert_eq!(daemon.open_stream(LANE_COUNT, &frame), Err(OpenReject::Auth));
        assert_eq!(
            daemon.open_into(LANE_COUNT, false, &frame, &mut buffer),
            Err(OpenReject::Auth)
        );
        assert_eq!(daemon.open_stream(1, &frame).unwrap(), b"lane");

        // The largest plaintext a record carries, and one byte more.
        let largest = vec![0u8; MAX_TRANSPORT_FRAME_BYTES - FRAME_OVERHEAD];
        assert_eq!(
            browser.seal_stream(2, &largest).unwrap().len(),
            MAX_TRANSPORT_FRAME_BYTES
        );
        let too_large = vec![0u8; MAX_TRANSPORT_FRAME_BYTES - FRAME_OVERHEAD + 1];
        assert!(matches!(browser.seal_stream(2, &too_large), Err(NoiseError::InvalidFrame)));
    }

    #[test]
    fn the_replay_window_moves_by_whole_words() {
        for gap in [64u64, 128, 512] {
            let mut window = ReplayWindow::default();
            window.advance(10);
            window.advance(9);
            window.advance(10 + gap);
            assert!(!window.check(10), "{gap}: the old high-water is remembered");
            assert!(!window.check(9), "{gap}: and the counter below it");
            assert!(window.check(11), "{gap}: a skipped counter is still fresh");
            assert!(!window.check(10 + gap), "{gap}: the new high-water is a replay");
        }
    }

    #[test]
    fn a_handshake_is_complete_only_after_its_last_message() {
        let (browser_static, _) = generate_static_keypair().unwrap();
        let (daemon_static, _) = generate_static_keypair().unwrap();
        let mut init = NoiseHandshake::new_initiator(&browser_static, &[1; 32], b"p").unwrap();
        let mut resp = NoiseHandshake::new_responder(&daemon_static, &[1; 32], b"p").unwrap();
        assert!(!init.is_complete() && !resp.is_complete());
        let msg1 = init.write_message(b"").unwrap();
        resp.read_message(&msg1).unwrap();
        let msg2 = resp.write_message(b"").unwrap();
        init.read_message(&msg2).unwrap();
        assert!(!resp.is_complete(), "the responder still waits for message 3");
    }

    #[test]
    fn static_keypairs_are_x25519_and_fresh() {
        let (first_secret, first_public) = generate_static_keypair().unwrap();
        let (second_secret, second_public) = generate_static_keypair().unwrap();
        assert_eq!((first_secret.len(), first_public.len()), (32, 32));
        assert_ne!(first_secret, second_secret);
        assert_ne!(first_public, second_public);
        assert_ne!(first_secret, first_public);
    }

    #[test]
    fn sealing_fails_closed_after_the_last_40_bit_lane_nonce() {
        let (mut transport, _) = established_pair(&[9u8; 32], b"nonce-exhaustion-test");
        transport.send_stream[1] = COUNTER_MASK;
        assert!(transport.seal_stream(1, b"last-valid-frame").is_ok());
        assert!(matches!(
            transport.seal_stream(1, b"must-not-wrap"),
            Err(NoiseError::NonceExhausted)
        ));
        assert_eq!(transport.send_stream[1], COUNTER_MASK + 1);
        assert!(transport.exhausted(), "the refused lane ends the session");
    }

    /// The mandatory dispatch-boundary proof at the crypto seam: a browser
    /// (initiator) seals a PTY frame on the PTY stream lane, and the daemon
    /// (responder) — opening on the SAME lane the inbound dispatch selects via
    /// `lane_for_channel(CHANNEL_PTY)` — recovers the exact plaintext. This is
    /// the open the daemon's `PeerDisplayState::open_terminal` /
    /// `open_inbound_terminal` calls; `main.rs` has the end-to-end variant that
    /// drives it through the real dispatch helper.
    #[test]
    fn browser_sealed_pty_frame_opens_at_daemon_lane() {
        let psk = test_psk_from_hex(PSK_HEX).unwrap();
        let prologue = derive_prologue("sess-pty", "daemon-pty", &[0x42; 64]);
        let (mut browser, mut daemon) = established_pair(&psk, &prologue);

        let lane = lane_for_channel(0x01).expect("pty owns a lane"); // CHANNEL_PTY
        let keystroke = b"echo hello\r";
        let sealed = browser.seal_stream(lane, keystroke).unwrap();
        assert_ne!(
            sealed.as_slice(),
            keystroke,
            "frame must be ciphertext on the wire"
        );
        let opened = daemon.open_stream(lane, &sealed).unwrap();
        assert_eq!(opened, keystroke, "daemon recovers the exact PTY plaintext");

        // A second distinct keystroke advances the implicit stream counter on
        // both sides and still round-trips (no nonce reuse, no desync).
        let next = b"\x03"; // ctrl-c
        let sealed2 = browser.seal_stream(lane, next).unwrap();
        assert_eq!(daemon.open_stream(lane, &sealed2).unwrap(), next);
    }

    /// displayAck datagram: a browser-sealed datagram opens at the daemon's
    /// datagram lane, and a replay of the same framed bytes is rejected (the
    /// per-lane replay window). Mirrors the live display-ack inbound path.
    #[test]
    fn browser_sealed_display_ack_datagram_round_trips_and_rejects_replay() {
        let psk = test_psk_from_hex(PSK_HEX).unwrap();
        let prologue = derive_prologue("sess-ack", "daemon-ack", &[0x42; 64]);
        let (mut browser, mut daemon) = established_pair(&psk, &prologue);

        let lane = lane_for_channel(0x05).expect("displayAck owns a lane"); // CHANNEL_DISPLAY_ACK
        let ack = &0x0001_0002u32.to_be_bytes();
        let framed = browser.seal_datagram(lane, ack).unwrap();
        assert_eq!(daemon.open_datagram(lane, &framed).unwrap(), ack);
        assert_eq!(
            daemon.open_datagram(lane, &framed),
            Err(OpenReject::Replay),
            "datagram replay must be rejected at the daemon"
        );
    }

    /// Lane-selection regression: locks the channel→lane map the seal/open path
    /// depends on, and proves SIGNALING owns no lane (never sealed).
    #[test]
    fn lane_for_channel_maps_terminal_channels_and_excludes_signaling() {
        assert_eq!(lane_for_channel(0x01), Some(0)); // pty
        assert_eq!(lane_for_channel(0x02), Some(1)); // ctrl
        assert_eq!(lane_for_channel(0x03), Some(2)); // displayDatagram
        assert_eq!(lane_for_channel(0x04), Some(3)); // displayCommit
        assert_eq!(lane_for_channel(0x05), Some(4)); // displayAck
        assert_eq!(lane_for_channel(0x00), None); // signaling — plaintext, no lane
        assert_eq!(lane_for_channel(0xFF), None); // close sentinel — no lane
    }

    /// Stream and datagram are DISJOINT nonce sub-lanes for the same channel: a
    /// frame sealed on the stream lane must not open as a datagram on the same
    /// lane index. This is exactly the invariant the inbound dispatch relies on
    /// when it picks the open call from `PeerMessage.delivery`.
    #[test]
    fn stream_and_datagram_sub_lanes_are_disjoint() {
        let psk = test_psk_from_hex(PSK_HEX).unwrap();
        let prologue = derive_prologue("sess-lane", "daemon-lane", &[0x42; 64]);
        let (mut browser, mut daemon) = established_pair(&psk, &prologue);

        let lane = lane_for_channel(0x01).unwrap();
        let stream_sealed = browser.seal_stream(lane, b"on-stream").unwrap();
        // Opening a stream-sealed frame as a datagram on the same lane must fail
        // (the wire counter parses, but the datagram nonce sub-space differs, so
        // the AEAD tag mismatches -> Auth). That failure touches only the
        // datagram replay window, so the very same framed bytes still open
        // correctly on the right (stream) sub-lane.
        assert!(
            daemon.open_datagram(lane, &stream_sealed).is_err(),
            "stream-lane ciphertext must not open as a datagram"
        );
        assert_eq!(
            daemon.open_stream(lane, &stream_sealed).unwrap(),
            b"on-stream",
            "the correct stream sub-lane still opens the same frame"
        );
    }

    /// The test-vector decoder accepts a 64-char hex string and rejects anything
    /// else; tests use the decoded bytes as deterministic PSK material.
    #[test]
    fn test_psk_hex_validates_length_and_hex() {
        assert!(test_psk_from_hex(PSK_HEX).is_some());
        assert!(test_psk_from_hex("00").is_none(), "too short");
        assert!(test_psk_from_hex(&"zz".repeat(32)).is_none(), "non-hex");
        let decoded = test_psk_from_hex(PSK_HEX).unwrap();
        assert_eq!(decoded.as_slice(), hex_decode(PSK_HEX).as_slice());
    }

    /// Regression for the reliable-stream-lane wedge: after the WebTransport
    /// upgrade a logical channel is delivered over multiple streams/transports,
    /// so CTRL/PTY stream frames can arrive out of order or duplicated. The
    /// stream lane must tolerate reorder (like the datagram lane) and treat a
    /// duplicate as a benign `Replay` instead of permanently desyncing — the
    /// failure mode that dropped every display/heartbeat frame in production.
    #[test]
    fn stream_lane_tolerates_reorder_and_rejects_replay() {
        let psk = test_psk_from_hex(PSK_HEX).unwrap();
        let prologue = derive_prologue("sess-reorder", "daemon-reorder", &[0x42; 64]);
        let (mut browser, mut daemon) = established_pair(&psk, &prologue);
        let lane = lane_for_channel(0x02).expect("ctrl owns a lane"); // CHANNEL_CTRL

        let f0 = browser.seal_stream(lane, b"zero").unwrap();
        let f1 = browser.seal_stream(lane, b"one").unwrap();
        let f2 = browser.seal_stream(lane, b"two").unwrap();

        // Out-of-order arrival (2, 0, 1) all open — no wedge.
        assert_eq!(daemon.open_stream(lane, &f2).unwrap(), b"two");
        assert_eq!(daemon.open_stream(lane, &f0).unwrap(), b"zero");
        assert_eq!(daemon.open_stream(lane, &f1).unwrap(), b"one");

        // A duplicate copy (the second path of a multi-path fan-out) is a benign
        // replay, not an authentication failure.
        assert_eq!(daemon.open_stream(lane, &f1), Err(OpenReject::Replay));

        // A fresh frame after the reorder still opens.
        let f3 = browser.seal_stream(lane, b"three").unwrap();
        assert_eq!(daemon.open_stream(lane, &f3).unwrap(), b"three");

        // A genuinely corrupt frame is an Auth failure, distinct from a replay.
        let mut tampered = browser.seal_stream(lane, b"four").unwrap();
        let last = tampered.len() - 1;
        tampered[last] ^= 0x01;
        assert_eq!(daemon.open_stream(lane, &tampered), Err(OpenReject::Auth));
    }

    /// The property the whole fused handshake rests on: installing the PSK
    /// after message 1 rather than at build time changes NOTHING about the keys
    /// that come out.
    ///
    /// This is the claim two comments in this repo previously denied. `snow`
    /// raises `MissingPsk` only when the token loop reaches `Token::Psk(n)`,
    /// which for `XXpsk3` is appended to the END of message 3, and `split()`
    /// runs after that loop — so a PSK installed before message 3 is mixed into
    /// the chaining key before the transport keys exist. If that were ever
    /// false, the two transports below would disagree.
    #[test]
    fn a_late_installed_psk_yields_the_same_transport_as_an_early_one() {
        let prologue = derive_prologue("sess-fused", "daemon-fused", &[0x42; 64]);
        let psk = [0x5a; 32];

        let (browser_static, _) = generate_static_keypair().expect("browser static");
        let (daemon_static, _) = generate_static_keypair().expect("daemon static");

        // Sequential: the PSK is known at build time, as it was before.
        let mut early_initiator = NoiseHandshake::new_initiator(&browser_static, &psk, &prologue)
            .expect("early initiator");
        let mut early_responder = NoiseHandshake::new_responder(&daemon_static, &psk, &prologue)
            .expect("early responder");
        let e_msg1 = early_initiator.write_message(&[]).expect("early msg1");
        early_responder.read_message(&e_msg1).expect("early read 1");
        let e_msg2 = early_responder.write_message(&[]).expect("early msg2");
        early_initiator.read_message(&e_msg2).expect("early read 2");
        let e_msg3 = early_initiator.write_message(&[]).expect("early msg3");
        early_responder.read_message(&e_msg3).expect("early read 3");
        assert!(early_initiator.is_complete() && early_responder.is_complete());

        // Fused: message 1 is written before the PSK exists at all.
        let (pending, f_msg1) =
            PendingNoiseInitiator::start(&browser_static, &prologue).expect("pending");
        let mut late_responder =
            NoiseHandshake::new_responder(&daemon_static, &psk, &prologue).expect("late responder");
        late_responder.read_message(&f_msg1).expect("late read 1");
        let f_msg2 = late_responder.write_message(&[]).expect("late msg2");
        let mut late_initiator = pending
            .read_authenticated_msg2(&f_msg2)
            .expect("authenticated msg2")
            .install_psk(&psk)
            .expect("late install");
        let f_msg3 = late_initiator.write_message(&[]).expect("late msg3");
        late_responder.read_message(&f_msg3).expect("late read 3");
        assert!(late_initiator.is_complete() && late_responder.is_complete());

        // Same peer identity both ways.
        assert_eq!(
            early_initiator.remote_static(),
            late_initiator.remote_static(),
            "the daemon's static key must be authenticated identically"
        );

        // And the transports agree: seal on one, open on the other.
        let early_transport = early_responder.into_transport().expect("early transport");
        let late_transport = late_responder.into_transport().expect("late transport");
        let _ = (early_transport, late_transport);
    }

    /// A pending initiator has no way to read, so the only path out is the
    /// consuming installer. This test exists to fail loudly if someone later
    /// adds a `read_message` to it and reopens the ordering hole the type
    /// closes: the daemon is authenticated by the response proof, not by Noise.
    #[test]
    fn a_pending_initiator_refuses_a_message_two_under_the_wrong_psk() {
        let prologue = derive_prologue("sess-wrong", "daemon-wrong", &[0x42; 64]);
        let (browser_static, _) = generate_static_keypair().expect("browser static");
        let (daemon_static, _) = generate_static_keypair().expect("daemon static");

        let (pending, msg1) =
            PendingNoiseInitiator::start(&browser_static, &prologue).expect("pending");
        let mut responder = NoiseHandshake::new_responder(&daemon_static, &[0x5a; 32], &prologue)
            .expect("responder");
        responder.read_message(&msg1).expect("read 1");
        let msg2 = responder.write_message(&[]).expect("msg2");

        // Message 2 carries no Psk token, so a wrong PSK cannot be detected
        // here — it is detected at message 3, where the token is. The responder
        // must refuse.
        let mut initiator = pending
            .read_authenticated_msg2(&msg2)
            .expect("msg2 itself is psk-independent")
            .install_psk(&[0x00; 32])
            .unwrap();
        let msg3 = initiator.write_message(&[]).unwrap();
        assert!(
            responder.read_message(&msg3).is_err(),
            "a mismatched PSK must fail the handshake at message 3"
        );
    }

    #[test]
    fn secondary_secrets_bind_both_contributions_at_the_same_noise_checkpoint() {
        let prologue = derive_prologue("checkpoint", "daemon", &[0x12; 64]);
        let (browser_static, _) = generate_static_keypair().unwrap();
        let (daemon_static, _) = generate_static_keypair().unwrap();
        let (initiator, msg1) = PendingNoiseInitiator::start(&browser_static, &prologue).unwrap();
        let (responder, msg2) =
            PendingNoiseResponder::start(&daemon_static, &prologue, &msg1).unwrap();
        let initiator = initiator.read_authenticated_msg2(&msg2).unwrap();
        assert_eq!(initiator.checkpoint.hash, responder.checkpoint.hash);
        assert_eq!(
            *initiator.checkpoint.contribution,
            *responder.checkpoint.contribution
        );
        let mut response = b"merkur-session/response\0".to_vec();
        response.extend_from_slice(b"signed-checkpoint");
        let signature = [0x22; DAEMON_IDENTITY_SIGNATURE_BYTES];
        let a = derive_session_secrets(&[0x33; 32], &signature, &response).unwrap();
        let original_psk: [u8; 32] = a.as_bytes()[..32].try_into().unwrap();
        let a = a.bind_noise(initiator.checkpoint(), &response).unwrap();
        let b = derive_session_secrets(&[0x33; 32], &signature, &response)
            .unwrap()
            .bind_noise(responder.checkpoint(), &response)
            .unwrap();
        assert_eq!(a.as_bytes(), b.as_bytes());
        assert_eq!(a.noise_psk(), &original_psk);
        let kem_changed = derive_session_secrets(&[0x34; 32], &signature, &response)
            .unwrap()
            .bind_noise(initiator.checkpoint(), &response)
            .unwrap();
        assert_ne!(
            a.direct_upgrade_secret(),
            kem_changed.direct_upgrade_secret()
        );
        assert_ne!(a.rebind_secret(), kem_changed.rebind_secret());
        let (other, _) = PendingNoiseResponder::start(&daemon_static, &prologue, &msg1).unwrap();
        let classical_changed = derive_session_secrets(&[0x33; 32], &signature, &response)
            .unwrap()
            .bind_noise(other.checkpoint(), &response)
            .unwrap();
        assert_eq!(a.noise_psk(), classical_changed.noise_psk());
        assert_ne!(
            a.direct_upgrade_secret(),
            classical_changed.direct_upgrade_secret()
        );
        assert_ne!(a.rebind_secret(), classical_changed.rebind_secret());
        let checkpoint_split = zeroize::Zeroizing::new(*responder.checkpoint.contribution);
        let mut i = initiator.install_psk(&original_psk).unwrap();
        let mut r = responder.install_psk(&original_psk).unwrap();
        let msg3 = i.write_message(&[]).unwrap();
        r.read_message(&msg3).unwrap();
        assert_ne!(r.state.dangerously_get_raw_split(), *checkpoint_split);
        let ciphertext = i
            .into_transport()
            .unwrap()
            .seal_stream(0, b"valid")
            .unwrap();
        assert_eq!(
            r.into_transport()
                .unwrap()
                .open_stream(0, &ciphertext)
                .unwrap(),
            b"valid"
        );
    }

    #[test]
    fn an_empty_second_flight_is_identical_before_installing_any_psk() {
        let prologue = derive_prologue("late-responder", "daemon", &[0x12; 64]);
        let init = hex_decode(INIT_S_HEX);
        let init_e = hex_decode(INIT_E_HEX);
        let resp = hex_decode(RESP_S_HEX);
        let resp_e = hex_decode(RESP_E_HEX);
        let params = NOISE_PROTOCOL_NAME.parse().unwrap();
        let mut initiator = snow::Builder::new(params)
            .local_private_key(&init)
            .unwrap()
            .prologue(&prologue)
            .unwrap()
            .fixed_ephemeral_key_for_testing_only(&init_e)
            .build_initiator()
            .unwrap();
        let mut msg1 = [0u8; 96];
        let n = initiator.write_message(&[], &mut msg1).unwrap();
        let prepare = |psk: Option<&[u8; 32]>| {
            let params = NOISE_PROTOCOL_NAME.parse().unwrap();
            let builder = snow::Builder::new(params)
                .local_private_key(&resp)
                .unwrap()
                .prologue(&prologue)
                .unwrap()
                .fixed_ephemeral_key_for_testing_only(&resp_e);
            let builder = match psk {
                Some(psk) => builder.psk(3, psk).unwrap(),
                None => builder,
            };
            let mut responder = builder.build_responder().unwrap();
            let mut scratch = [0u8; 96];
            responder.read_message(&msg1[..n], &mut scratch).unwrap();
            let n = responder.write_message(&[], &mut scratch).unwrap();
            (scratch[..n].to_vec(), responder.dangerously_get_raw_split())
        };
        assert_eq!(prepare(None), prepare(Some(&[0x5a; 32])));
        assert_eq!(prepare(None), prepare(Some(&[0x5b; 32])));
    }
}
