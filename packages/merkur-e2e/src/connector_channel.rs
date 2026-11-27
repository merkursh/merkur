//! The channel a browser and a box host share for one connector job: an AI
//! provider sign-in or renewal that runs in a throwaway container on the host.
//!
//! The application server relays every message but must never read one: they
//! carry the provider's sign-in link, the code the user pastes back, a refresh
//! token and the credential the job yields. The browser therefore encapsulates
//! to the box host's certified ML-KEM-1024 link key (the key and certificate
//! [`crate::box_link`] uses). The host answers with 32 fresh random bytes of
//! its own, the host nonce, sent in the clear, and both ends derive one key per
//! direction:
//!
//! `key = HKDF-SHA-512(salt = "merkur-connector-channel\0", ikm = shared secret,
//!        info = names || SHA-512(kem ciphertext) || host_nonce || label)`,
//! where `names` is `len||job_id || len||host_id || len||origin ||
//! len||provider || len||kind` and `label` is `"browser-to-host\0"` or
//! `"host-to-browser\0"`.
//!
//! The host nonce is what makes every accept a new channel. Without it a server
//! that replays a browser's ciphertext and names would get the same keys with
//! both counters back at zero, and the host would seal a second message under
//! a key and nonce it had already used. The browser cannot seal or open until
//! it has bound the host nonce, so a renewal costs one relay hop before the
//! refresh token leaves. A tampered host nonce only makes the keys disagree.
//!
//! Each direction seals with ChaCha20-Poly1305 under a counter nonce that
//! starts at zero, with associated data `"merkur-connector-message\0" || names
//! || host_nonce || label || u64be(counter)`. Delivery is strictly in order:
//! open accepts only the next counter, and only a message that authenticates
//! advances it, so a relay that drops, replays, reorders or forges a message
//! within a channel stalls the job and learns nothing. The counter is not on
//! the wire.

use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha512};
use snow::types::Cipher;
use zeroize::{Zeroize, Zeroizing};

use crate::{
    BoxHostKey, ML_KEM_CIPHERTEXT_BYTES, ML_KEM_ENCAPS_RANDOM_BYTES, SessionCryptoError,
    SessionServerEncapsulation, box_link::length_prefixed,
};

/// The most plaintext one message carries: a provider credential with its
/// refresh token fits with room to spare.
pub const CONNECTOR_MESSAGE_MAX_BYTES: usize = 16_384;
/// The Poly1305 tag each sealed message carries.
pub const CONNECTOR_TAG_BYTES: usize = 16;
/// The longest job id, host id, origin, provider or kind either side accepts.
pub const CONNECTOR_NAME_MAX_BYTES: usize = 128;
/// The fresh random bytes the host contributes to each channel it accepts.
pub const CONNECTOR_HOST_NONCE_BYTES: usize = 32;

const KEY_SALT: &[u8] = b"merkur-connector-channel\0";
const AD_DOMAIN: &[u8] = b"merkur-connector-message\0";
const BROWSER_TO_HOST: &[u8] = b"browser-to-host\0";
const HOST_TO_BROWSER: &[u8] = b"host-to-browser\0";
const PROVIDERS: [&str; 2] = ["claude", "codex"];
const KINDS: [&str; 2] = ["sign-in", "renew"];

/// What one connector job is for. Both ends bind every field into the keys and
/// into every message.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ConnectorNames<'a> {
    pub job_id: &'a str,
    pub host_id: &'a str,
    pub origin: &'a str,
    /// `"claude"` or `"codex"`.
    pub provider: &'a str,
    /// `"sign-in"` or `"renew"`.
    pub kind: &'a str,
}

/// Why a connector message could not be sealed or opened, or a channel set up.
/// Every case fails closed.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ConnectorChannelError {
    Crypto(SessionCryptoError),
    /// A plaintext is empty or longer than [`CONNECTOR_MESSAGE_MAX_BYTES`], a
    /// sealed message is too short or too long to hold one, or a direction has
    /// used its every counter.
    Length,
    /// The message did not authenticate as the next one in its direction.
    Unauthentic,
    /// The named field is empty, longer than [`CONNECTOR_NAME_MAX_BYTES`], or
    /// not a known provider or kind.
    Name(&'static str),
    /// The browser's end sealed or opened before it bound the host nonce, or
    /// bound one a second time.
    Binding,
}

impl std::fmt::Display for ConnectorChannelError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Crypto(error) => write!(f, "connector channel: {error}"),
            Self::Length => write!(f, "connector message has an invalid length"),
            Self::Unauthentic => write!(f, "connector message did not authenticate"),
            Self::Name(field) => write!(f, "connector channel {field} is not allowed"),
            Self::Binding => write!(
                f,
                "connector channel must be bound to the host nonce exactly once, before use"
            ),
        }
    }
}

impl std::error::Error for ConnectorChannelError {}

impl From<SessionCryptoError> for ConnectorChannelError {
    fn from(error: SessionCryptoError) -> Self {
        Self::Crypto(error)
    }
}

impl ConnectorNames<'_> {
    /// The length-prefixed names, once every field is checked.
    fn encode(&self) -> Result<Vec<u8>, ConnectorChannelError> {
        let fields = [
            ("job_id", self.job_id),
            ("host_id", self.host_id),
            ("origin", self.origin),
            ("provider", self.provider),
            ("kind", self.kind),
        ];
        for (field, value) in fields {
            if value.is_empty() || value.len() > CONNECTOR_NAME_MAX_BYTES {
                return Err(ConnectorChannelError::Name(field));
            }
        }
        if !PROVIDERS.contains(&self.provider) {
            return Err(ConnectorChannelError::Name("provider"));
        }
        if !KINDS.contains(&self.kind) {
            return Err(ConnectorChannelError::Name("kind"));
        }
        let mut out = Vec::with_capacity(
            fields.len() * 8 + fields.iter().map(|field| field.1.len()).sum::<usize>(),
        );
        for (_field, value) in fields {
            length_prefixed(&mut out, value);
        }
        Ok(out)
    }
}

/// One end's state: the cipher and next counter for each direction, and the
/// associated-data prefix every message of this channel shares.
struct Channel {
    associated_prefix: Vec<u8>,
    send_cipher: Box<dyn Cipher>,
    receive_cipher: Box<dyn Cipher>,
    send_label: &'static [u8],
    receive_label: &'static [u8],
    sent: u64,
    received: u64,
}

impl Channel {
    /// Derives both directions' keys and resolves their ciphers once. The
    /// pseudorandom key is extracted into a buffer this function wipes, as
    /// `expand_session_secrets` does; each key is wiped once its cipher holds it.
    fn new(
        shared_secret: &[u8; 32],
        names: &[u8],
        ciphertext: &[u8; ML_KEM_CIPHERTEXT_BYTES],
        host_nonce: &[u8; CONNECTOR_HOST_NONCE_BYTES],
        send_label: &'static [u8],
        receive_label: &'static [u8],
    ) -> Result<Self, ConnectorChannelError> {
        let ciphertext_digest: [u8; 64] = Sha512::digest(ciphertext).into();
        let mut extract = <Hmac<Sha512> as Mac>::new_from_slice(KEY_SALT)
            .map_err(|_invalid_length| SessionCryptoError::Kdf)?;
        extract.update(shared_secret);
        let mut prk = Zeroizing::new(<[u8; 64]>::from(extract.finalize().into_bytes()));
        let hkdf =
            Hkdf::<Sha512>::from_prk(&*prk).map_err(|_invalid_length| SessionCryptoError::Kdf)?;
        let cipher = |label: &[u8]| -> Result<Box<dyn Cipher>, ConnectorChannelError> {
            let mut key = Zeroizing::new([0; 32]);
            hkdf.expand_multi_info(&[names, &ciphertext_digest, host_nonce, label], &mut *key)
                .map_err(|_invalid_length| SessionCryptoError::Kdf)?;
            crate::transport_cipher(&key)
                .map_err(|_unresolved| ConnectorChannelError::Crypto(SessionCryptoError::Kdf))
        };
        let send_cipher = cipher(send_label)?;
        let receive_cipher = cipher(receive_label)?;
        prk.zeroize();
        let mut associated_prefix =
            Vec::with_capacity(AD_DOMAIN.len() + names.len() + CONNECTOR_HOST_NONCE_BYTES);
        associated_prefix.extend_from_slice(AD_DOMAIN);
        associated_prefix.extend_from_slice(names);
        associated_prefix.extend_from_slice(host_nonce);
        Ok(Self {
            associated_prefix,
            send_cipher,
            receive_cipher,
            send_label,
            receive_label,
            sent: 0,
            received: 0,
        })
    }

    fn associated_data(&self, label: &[u8], counter: u64) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.associated_prefix.len() + label.len() + 8);
        out.extend_from_slice(&self.associated_prefix);
        out.extend_from_slice(label);
        out.extend_from_slice(&counter.to_be_bytes());
        out
    }

    fn seal(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, ConnectorChannelError> {
        if plaintext.is_empty() || plaintext.len() > CONNECTOR_MESSAGE_MAX_BYTES {
            return Err(ConnectorChannelError::Length);
        }
        let counter = self.sent;
        let next = counter
            .checked_add(1)
            .ok_or(ConnectorChannelError::Length)?;
        let mut sealed = vec![0; plaintext.len() + CONNECTOR_TAG_BYTES];
        self.send_cipher.encrypt(
            counter,
            &self.associated_data(self.send_label, counter),
            plaintext,
            &mut sealed,
        );
        self.sent = next;
        Ok(sealed)
    }

    fn open(&mut self, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>, ConnectorChannelError> {
        let Some(length) = sealed.len().checked_sub(CONNECTOR_TAG_BYTES) else {
            return Err(ConnectorChannelError::Length);
        };
        if length == 0 || length > CONNECTOR_MESSAGE_MAX_BYTES {
            return Err(ConnectorChannelError::Length);
        }
        let counter = self.received;
        let next = counter
            .checked_add(1)
            .ok_or(ConnectorChannelError::Length)?;
        // The whole sealed length, so the native cipher decrypts in place rather
        // than through a copy of its own that it frees unwiped.
        let mut plaintext = Zeroizing::new(vec![0; sealed.len()]);
        self.receive_cipher
            .decrypt(
                counter,
                &self.associated_data(self.receive_label, counter),
                sealed,
                &mut plaintext,
            )
            .map_err(|_decrypt| ConnectorChannelError::Unauthentic)?;
        plaintext.truncate(length);
        self.received = next;
        Ok(plaintext)
    }
}

/// The browser's end: the ciphertext the box host decapsulates, then, once the
/// host nonce is bound, the ciphers that seal what the browser sends and open
/// what the host answers.
pub struct ConnectorChannelRequest {
    ciphertext: Box<[u8; ML_KEM_CIPHERTEXT_BYTES]>,
    names: Vec<u8>,
    shared_secret: Option<Zeroizing<[u8; 32]>>,
    channel: Option<Channel>,
}

impl ConnectorChannelRequest {
    /// Encapsulates to the box host's certified link key with 32 fresh random
    /// bytes, which are wiped on every path. The caller verifies the host key's
    /// certificate first.
    pub fn new(
        host_key: &[u8],
        names: &ConnectorNames,
        randomness: [u8; ML_KEM_ENCAPS_RANDOM_BYTES],
    ) -> Result<Self, ConnectorChannelError> {
        let randomness = Zeroizing::new(randomness);
        let names = names.encode()?;
        let encapsulation = SessionServerEncapsulation::new(host_key, *randomness)?;
        drop(randomness);
        Ok(Self {
            ciphertext: Box::new(*encapsulation.ciphertext()),
            names,
            shared_secret: Some(Zeroizing::new(*encapsulation.shared_secret())),
            channel: None,
        })
    }

    /// The ML-KEM ciphertext the box host decapsulates.
    pub fn ciphertext(&self) -> &[u8; ML_KEM_CIPHERTEXT_BYTES] {
        &self.ciphertext
    }

    /// Derives the channel's keys from the nonce the host answered with. Binds
    /// once: the shared secret is consumed, and wiped, on every path.
    pub fn bind(
        &mut self,
        host_nonce: &[u8; CONNECTOR_HOST_NONCE_BYTES],
    ) -> Result<(), ConnectorChannelError> {
        let shared_secret = self
            .shared_secret
            .take()
            .ok_or(ConnectorChannelError::Binding)?;
        self.channel = Some(Channel::new(
            &shared_secret,
            &self.names,
            &self.ciphertext,
            host_nonce,
            BROWSER_TO_HOST,
            HOST_TO_BROWSER,
        )?);
        Ok(())
    }

    /// Seals the browser's next message to the host.
    pub fn seal(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, ConnectorChannelError> {
        self.channel
            .as_mut()
            .ok_or(ConnectorChannelError::Binding)?
            .seal(plaintext)
    }

    /// Opens the host's next message.
    pub fn open(&mut self, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>, ConnectorChannelError> {
        self.channel
            .as_mut()
            .ok_or(ConnectorChannelError::Binding)?
            .open(sealed)
    }
}

/// The box host's end of one job's channel.
pub struct ConnectorChannelHost {
    host_nonce: [u8; CONNECTOR_HOST_NONCE_BYTES],
    channel: Channel,
}

impl ConnectorChannelHost {
    /// The nonce this host contributed, which the browser binds. Public.
    pub fn host_nonce(&self) -> &[u8; CONNECTOR_HOST_NONCE_BYTES] {
        &self.host_nonce
    }

    /// Seals the host's next message to the browser.
    pub fn seal(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, ConnectorChannelError> {
        self.channel.seal(plaintext)
    }

    /// Opens the browser's next message.
    pub fn open(&mut self, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>, ConnectorChannelError> {
        self.channel.open(sealed)
    }
}

impl BoxHostKey {
    /// Accepts the channel a browser opened to this host for the job `names`
    /// describes, under `host_randomness`: 32 fresh random bytes that become
    /// the host nonce, so no two accepts of one ciphertext share a key. The
    /// names are checked before the key is touched. A ciphertext made for
    /// another key still yields a channel (ML-KEM rejects implicitly), but
    /// nothing either end seals ever opens at the other.
    pub fn accept_connector_channel(
        &self,
        ciphertext: &[u8],
        names: &ConnectorNames,
        host_randomness: [u8; CONNECTOR_HOST_NONCE_BYTES],
    ) -> Result<ConnectorChannelHost, ConnectorChannelError> {
        let host_nonce = Zeroizing::new(host_randomness);
        let names = names.encode()?;
        let (ciphertext, shared_secret) =
            self.decapsulate(ciphertext, "connector_channel_ciphertext")?;
        let channel = Channel::new(
            &shared_secret,
            &names,
            &ciphertext,
            &host_nonce,
            HOST_TO_BROWSER,
            BROWSER_TO_HOST,
        )?;
        Ok(ConnectorChannelHost {
            host_nonce: *host_nonce,
            channel,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ML_KEM_KEYGEN_SEED_BYTES;

    const ORIGIN: &str = "https://app.merkur.test";
    const NAMES: ConnectorNames<'static> = ConnectorNames {
        job_id: "job-1",
        host_id: "fsn-1",
        origin: ORIGIN,
        provider: "codex",
        kind: "sign-in",
    };

    fn host() -> BoxHostKey {
        BoxHostKey::from_seed(&mut [7; ML_KEM_KEYGEN_SEED_BYTES]).unwrap()
    }

    fn request(host: &BoxHostKey) -> ConnectorChannelRequest {
        ConnectorChannelRequest::new(host.encapsulation_key(), &NAMES, [3; 32]).unwrap()
    }

    fn pair(host: &BoxHostKey) -> (ConnectorChannelRequest, ConnectorChannelHost) {
        let mut browser = request(host);
        let accepted = host
            .accept_connector_channel(browser.ciphertext(), &NAMES, [5; 32])
            .unwrap();
        browser.bind(accepted.host_nonce()).unwrap();
        (browser, accepted)
    }

    #[test]
    fn messages_round_trip_in_both_directions_in_order() {
        let host = host();
        let (mut browser, mut accepted) = pair(&host);
        for round in 0..4u8 {
            let link = [b'l', round];
            let sealed = accepted.seal(&link).unwrap();
            assert_eq!(sealed.len(), link.len() + CONNECTOR_TAG_BYTES);
            assert_eq!(&**browser.open(&sealed).unwrap(), &link);
            let code = br#"{"t":"code","code":"abc"}"#;
            let sealed = browser.seal(code).unwrap();
            assert!(
                !sealed.windows(4).any(|window| window == b"code"),
                "the relay sees no plaintext"
            );
            assert_eq!(&**accepted.open(&sealed).unwrap(), code);
        }
        // Two messages in a row in one direction.
        let first = browser.seal(b"one").unwrap();
        let second = browser.seal(b"two").unwrap();
        assert_ne!(first[..3], second[..3], "each counter seals differently");
        assert_eq!(&**accepted.open(&first).unwrap(), b"one");
        assert_eq!(&**accepted.open(&second).unwrap(), b"two");
    }

    #[test]
    fn a_replayed_ciphertext_gets_a_fresh_host_nonce_and_fresh_keys() {
        let host = host();
        let mut browser = request(&host);
        let mut first = host
            .accept_connector_channel(browser.ciphertext(), &NAMES, [5; 32])
            .unwrap();
        browser.bind(first.host_nonce()).unwrap();
        // The server replays the same ciphertext and names as a second job.
        let mut replayed = host
            .accept_connector_channel(browser.ciphertext(), &NAMES, [6; 32])
            .unwrap();
        assert_ne!(first.host_nonce(), replayed.host_nonce());
        // The host's first message in each channel is under a different key.
        let link = b"{\"t\":\"link\",\"url\":\"https://claude.ai/x\"}";
        let first_link = first.seal(link).unwrap();
        let replayed_link = replayed.seal(link).unwrap();
        assert_ne!(first_link, replayed_link);
        assert_eq!(
            browser.open(&replayed_link).err(),
            Some(ConnectorChannelError::Unauthentic)
        );
        assert_eq!(&**browser.open(&first_link).unwrap(), link);
        // What the browser sealed for the first channel opens in no other.
        let refresh = browser.seal(b"{\"t\":\"refresh\"}").unwrap();
        assert_eq!(
            replayed.open(&refresh).err(),
            Some(ConnectorChannelError::Unauthentic)
        );
        assert_eq!(&**first.open(&refresh).unwrap(), b"{\"t\":\"refresh\"}");
    }

    #[test]
    fn a_browser_bound_to_the_wrong_host_nonce_opens_nothing() {
        let host = host();
        let mut browser = request(&host);
        let mut accepted = host
            .accept_connector_channel(browser.ciphertext(), &NAMES, [5; 32])
            .unwrap();
        let mut tampered = *accepted.host_nonce();
        tampered[0] ^= 1;
        browser.bind(&tampered).unwrap();
        assert_eq!(
            browser.open(&accepted.seal(b"link").unwrap()).err(),
            Some(ConnectorChannelError::Unauthentic)
        );
        assert_eq!(
            accepted.open(&browser.seal(b"code").unwrap()).err(),
            Some(ConnectorChannelError::Unauthentic)
        );
    }

    #[test]
    fn the_browser_binds_once_and_cannot_seal_or_open_before() {
        let host = host();
        let mut browser = request(&host);
        let mut accepted = host
            .accept_connector_channel(browser.ciphertext(), &NAMES, [5; 32])
            .unwrap();
        let link = accepted.seal(b"link").unwrap();
        assert_eq!(browser.seal(b"code"), Err(ConnectorChannelError::Binding));
        assert_eq!(
            browser.open(&link).err(),
            Some(ConnectorChannelError::Binding)
        );
        browser.bind(accepted.host_nonce()).unwrap();
        assert_eq!(
            browser.bind(accepted.host_nonce()),
            Err(ConnectorChannelError::Binding)
        );
        assert_eq!(&**browser.open(&link).unwrap(), b"link");
    }

    #[test]
    fn a_channel_for_another_job_host_origin_provider_or_kind_does_not_open() {
        let host = host();
        let ciphertext = *request(&host).ciphertext();
        for names in [
            ConnectorNames {
                job_id: "job-2",
                ..NAMES
            },
            ConnectorNames {
                host_id: "fsn-2",
                ..NAMES
            },
            ConnectorNames {
                origin: "https://evil.test",
                ..NAMES
            },
            ConnectorNames {
                provider: "claude",
                ..NAMES
            },
            ConnectorNames {
                kind: "renew",
                ..NAMES
            },
        ] {
            let mut accepted = host
                .accept_connector_channel(&ciphertext, &names, [5; 32])
                .unwrap();
            let mut browser = request(&host);
            browser.bind(accepted.host_nonce()).unwrap();
            assert_eq!(
                browser.open(&accepted.seal(b"link").unwrap()).err(),
                Some(ConnectorChannelError::Unauthentic)
            );
            assert_eq!(
                accepted.open(&browser.seal(b"code").unwrap()).err(),
                Some(ConnectorChannelError::Unauthentic)
            );
        }
        // Another host key decapsulates to another secret.
        let other = BoxHostKey::from_seed(&mut [8; ML_KEM_KEYGEN_SEED_BYTES]).unwrap();
        let mut stranger = other
            .accept_connector_channel(&ciphertext, &NAMES, [5; 32])
            .unwrap();
        let mut browser = request(&host);
        browser.bind(stranger.host_nonce()).unwrap();
        assert_eq!(
            browser.open(&stranger.seal(b"link").unwrap()).err(),
            Some(ConnectorChannelError::Unauthentic)
        );
    }

    #[test]
    fn a_replayed_or_reordered_message_fails_and_the_next_in_order_still_opens() {
        let host = host();
        let (mut browser, mut accepted) = pair(&host);
        let first = accepted.seal(b"first").unwrap();
        let second = accepted.seal(b"second").unwrap();
        let third = accepted.seal(b"third").unwrap();
        assert_eq!(
            browser.open(&second).err(),
            Some(ConnectorChannelError::Unauthentic),
            "a message ahead of its turn"
        );
        assert_eq!(&**browser.open(&first).unwrap(), b"first");
        assert_eq!(
            browser.open(&first).err(),
            Some(ConnectorChannelError::Unauthentic),
            "a replay"
        );
        let mut tampered = second.clone();
        tampered[0] ^= 1;
        assert_eq!(
            browser.open(&tampered).err(),
            Some(ConnectorChannelError::Unauthentic)
        );
        assert_eq!(&**browser.open(&second).unwrap(), b"second");
        assert_eq!(&**browser.open(&third).unwrap(), b"third");
    }

    #[test]
    fn a_message_never_opens_in_the_direction_it_was_not_sealed_for() {
        let host = host();
        let (mut browser, mut accepted) = pair(&host);
        // The browser's own message, reflected back to it at counter 0.
        let reflected = browser.seal(b"code").unwrap();
        assert_eq!(
            browser.open(&reflected).err(),
            Some(ConnectorChannelError::Unauthentic)
        );
        let echoed = accepted.seal(b"link").unwrap();
        assert_eq!(
            accepted.open(&echoed).err(),
            Some(ConnectorChannelError::Unauthentic)
        );
        assert_eq!(&**accepted.open(&reflected).unwrap(), b"code");
        assert_eq!(&**browser.open(&echoed).unwrap(), b"link");
    }

    #[test]
    fn the_largest_message_opens_and_empty_or_longer_ones_are_refused() {
        let host = host();
        let (mut browser, mut accepted) = pair(&host);
        let largest = vec![b'x'; CONNECTOR_MESSAGE_MAX_BYTES];
        assert_eq!(CONNECTOR_MESSAGE_MAX_BYTES, 16_384);
        let sealed = browser.seal(&largest).unwrap();
        let opened = accepted.open(&sealed).unwrap();
        assert_eq!(&**opened, &largest[..]);
        let longer = vec![b'x'; CONNECTOR_MESSAGE_MAX_BYTES + 1];
        assert_eq!(browser.seal(&longer), Err(ConnectorChannelError::Length));
        assert_eq!(browser.seal(&[]), Err(ConnectorChannelError::Length));
        assert_eq!(accepted.seal(&longer), Err(ConnectorChannelError::Length));
        assert_eq!(accepted.seal(&[]), Err(ConnectorChannelError::Length));
        // A refused seal spends no counter: the next message still opens.
        assert_eq!(
            &**accepted.open(&browser.seal(b"next").unwrap()).unwrap(),
            b"next"
        );
    }

    #[test]
    fn a_sealed_message_of_the_wrong_length_is_refused_before_it_is_opened() {
        let host = host();
        let (mut browser, mut accepted) = pair(&host);
        let sealed = accepted.seal(b"link").unwrap();
        for wrong in [
            Vec::new(),
            vec![0; CONNECTOR_TAG_BYTES - 1],
            vec![0; CONNECTOR_TAG_BYTES],
            vec![0; CONNECTOR_MESSAGE_MAX_BYTES + CONNECTOR_TAG_BYTES + 1],
        ] {
            assert_eq!(
                browser.open(&wrong).err(),
                Some(ConnectorChannelError::Length)
            );
        }
        assert_eq!(
            browser.open(&sealed[..sealed.len() - 1]).err(),
            Some(ConnectorChannelError::Unauthentic),
            "a truncated message"
        );
        let mut extended = sealed.clone();
        extended.push(0);
        assert_eq!(
            browser.open(&extended).err(),
            Some(ConnectorChannelError::Unauthentic),
            "an extended message"
        );
        assert_eq!(&**browser.open(&sealed).unwrap(), b"link");
    }

    #[test]
    fn names_and_keys_are_checked_before_a_channel_exists() {
        let host = host();
        let long = "x".repeat(CONNECTOR_NAME_MAX_BYTES + 1);
        let longest = "x".repeat(CONNECTOR_NAME_MAX_BYTES);
        let refused = [
            (
                ConnectorNames {
                    job_id: "",
                    ..NAMES
                },
                "job_id",
            ),
            (
                ConnectorNames {
                    host_id: "",
                    ..NAMES
                },
                "host_id",
            ),
            (
                ConnectorNames {
                    origin: "",
                    ..NAMES
                },
                "origin",
            ),
            (
                ConnectorNames {
                    job_id: &long,
                    ..NAMES
                },
                "job_id",
            ),
            (
                ConnectorNames {
                    host_id: &long,
                    ..NAMES
                },
                "host_id",
            ),
            (
                ConnectorNames {
                    origin: &long,
                    ..NAMES
                },
                "origin",
            ),
            (
                ConnectorNames {
                    provider: "",
                    ..NAMES
                },
                "provider",
            ),
            (
                ConnectorNames {
                    provider: "gemini",
                    ..NAMES
                },
                "provider",
            ),
            (
                ConnectorNames {
                    provider: "Claude",
                    ..NAMES
                },
                "provider",
            ),
            (ConnectorNames { kind: "", ..NAMES }, "kind"),
            (
                ConnectorNames {
                    kind: "refresh",
                    ..NAMES
                },
                "kind",
            ),
        ];
        let ciphertext = *request(&host).ciphertext();
        for (names, field) in refused {
            assert_eq!(
                ConnectorChannelRequest::new(host.encapsulation_key(), &names, [3; 32]).err(),
                Some(ConnectorChannelError::Name(field))
            );
            assert_eq!(
                host.accept_connector_channel(&ciphertext, &names, [5; 32])
                    .err(),
                Some(ConnectorChannelError::Name(field))
            );
        }
        let largest = ConnectorNames {
            job_id: &longest,
            host_id: &longest,
            origin: &longest,
            provider: "claude",
            kind: "renew",
        };
        let mut browser =
            ConnectorChannelRequest::new(host.encapsulation_key(), &largest, [3; 32]).unwrap();
        let mut accepted = host
            .accept_connector_channel(browser.ciphertext(), &largest, [5; 32])
            .unwrap();
        browser.bind(accepted.host_nonce()).unwrap();
        assert_eq!(
            &**accepted.open(&browser.seal(b"refresh").unwrap()).unwrap(),
            b"refresh"
        );

        assert!(matches!(
            ConnectorChannelRequest::new(&[0; 12], &NAMES, [3; 32]),
            Err(ConnectorChannelError::Crypto(_))
        ));
        for wrong in [&ciphertext[..ML_KEM_CIPHERTEXT_BYTES - 1], &[0; 0][..]] {
            assert!(matches!(
                host.accept_connector_channel(wrong, &NAMES, [5; 32]),
                Err(ConnectorChannelError::Crypto(
                    SessionCryptoError::InvalidLength { .. }
                ))
            ));
        }
    }

    #[test]
    fn the_names_are_length_prefixed_in_order() {
        let names = ConnectorNames {
            job_id: "j",
            host_id: "h",
            origin: "o",
            provider: "codex",
            kind: "renew",
        }
        .encode()
        .unwrap();
        let mut expected = Vec::new();
        for value in ["j", "h", "o", "codex", "renew"] {
            expected.extend_from_slice(&(value.len() as u64).to_be_bytes());
            expected.extend_from_slice(value.as_bytes());
        }
        assert_eq!(names, expected);
    }

    #[test]
    fn the_associated_data_names_its_domain_names_host_nonce_direction_and_counter() {
        let host = host();
        let (_browser, accepted) = pair(&host);
        let data = accepted.channel.associated_data(BROWSER_TO_HOST, 5);
        let mut expected = AD_DOMAIN.to_vec();
        expected.extend_from_slice(&NAMES.encode().unwrap());
        expected.extend_from_slice(&[5; CONNECTOR_HOST_NONCE_BYTES]);
        expected.extend_from_slice(BROWSER_TO_HOST);
        expected.extend_from_slice(&5u64.to_be_bytes());
        assert_eq!(data, expected);
    }
}
