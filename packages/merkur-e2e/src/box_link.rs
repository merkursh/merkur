//! A hosted box's link code, sealed by the box host to the browser that asked
//! for the box.
//!
//! The application server relays box creation but must never learn the code:
//! whoever holds it can answer the link claim with a daemon key of its own,
//! which the browser's root would then bind. The browser therefore
//! encapsulates to the box host's pinned ML-KEM-1024 key and keeps the
//! opener; the box host decapsulates and returns the code sealed under the
//! derived key. The server carries a ciphertext each way and holds no key to
//! either.
//!
//! `key = HKDF-SHA-512(salt = "merkur-box-link\0", ikm = shared secret,
//!        info = len||box_id || len||origin || SHA-512(kem ciphertext))`, used
//! once with ChaCha20-Poly1305 under a zero nonce and associated data
//! `"merkur-box-link-code\0" || len||box_id || len||origin`.

use hkdf::Hkdf;
use libcrux_ml_kem::mlkem1024::{self, MlKem1024Ciphertext, MlKem1024PrivateKey};
use sha2::{Digest, Sha512};
use zeroize::{Zeroize, Zeroizing};

use crate::{
    ML_KEM_CIPHERTEXT_BYTES, ML_KEM_DECAPSULATION_KEY_BYTES, ML_KEM_ENCAPS_RANDOM_BYTES,
    ML_KEM_ENCAPSULATION_KEY_BYTES, ML_KEM_KEYGEN_SEED_BYTES, SessionCryptoError,
    SessionServerEncapsulation,
};

/// A link code is a claim id of at most 128 characters, a dot and a 43-character
/// secret; this bounds what either side seals or opens.
pub const BOX_LINK_CODE_MAX_BYTES: usize = 256;
/// The Poly1305 tag a sealed code carries.
pub const BOX_LINK_TAG_BYTES: usize = 16;

const KEY_SALT: &[u8] = b"merkur-box-link\0";
const AD_DOMAIN: &[u8] = b"merkur-box-link-code\0";

/// Why a box link could not be sealed or opened. Every case fails closed.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum BoxLinkError {
    Crypto(SessionCryptoError),
    /// The code is empty or longer than [`BOX_LINK_CODE_MAX_BYTES`].
    CodeLength,
    /// The sealed code did not authenticate under this request's key.
    Unauthentic,
}

impl std::fmt::Display for BoxLinkError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Crypto(error) => write!(f, "box link: {error}"),
            Self::CodeLength => write!(f, "box link code has an invalid length"),
            Self::Unauthentic => write!(f, "box link code did not authenticate"),
        }
    }
}

impl std::error::Error for BoxLinkError {}

impl From<SessionCryptoError> for BoxLinkError {
    fn from(error: SessionCryptoError) -> Self {
        Self::Crypto(error)
    }
}

fn length_prefixed(out: &mut Vec<u8>, value: &str) {
    out.extend_from_slice(&(value.len() as u64).to_be_bytes());
    out.extend_from_slice(value.as_bytes());
}

fn names(box_id: &str, origin: &str) -> Result<Vec<u8>, BoxLinkError> {
    if box_id.is_empty() {
        return Err(SessionCryptoError::EmptyField("box_id").into());
    }
    if origin.is_empty() {
        return Err(SessionCryptoError::EmptyField("origin").into());
    }
    let mut out = Vec::with_capacity(16 + box_id.len() + origin.len());
    length_prefixed(&mut out, box_id);
    length_prefixed(&mut out, origin);
    Ok(out)
}

fn derive_key(
    shared_secret: &[u8; 32],
    names: &[u8],
    ciphertext: &[u8; ML_KEM_CIPHERTEXT_BYTES],
) -> Result<Zeroizing<[u8; 32]>, BoxLinkError> {
    let mut key = Zeroizing::new([0; 32]);
    let ciphertext_digest: [u8; 64] = Sha512::digest(ciphertext).into();
    Hkdf::<Sha512>::new(Some(KEY_SALT), shared_secret)
        .expand_multi_info(&[names, &ciphertext_digest], &mut *key)
        .map_err(|_invalid_length| SessionCryptoError::Kdf)?;
    Ok(key)
}

fn associated_data(names: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(AD_DOMAIN.len() + names.len());
    out.extend_from_slice(AD_DOMAIN);
    out.extend_from_slice(names);
    out
}

/// The browser's half: the ciphertext the box host decapsulates, and the
/// one-use key that opens what it answers.
pub struct BoxLinkRequest {
    ciphertext: Box<[u8; ML_KEM_CIPHERTEXT_BYTES]>,
    key: Zeroizing<[u8; 32]>,
    associated_data: Vec<u8>,
}

impl BoxLinkRequest {
    /// Encapsulates to the pinned box-host key with 32 fresh random bytes,
    /// which are wiped on every path.
    pub fn new(
        box_host_key: &[u8],
        box_id: &str,
        origin: &str,
        randomness: [u8; ML_KEM_ENCAPS_RANDOM_BYTES],
    ) -> Result<Self, BoxLinkError> {
        let names = names(box_id, origin)?;
        let encapsulation = SessionServerEncapsulation::new(box_host_key, randomness)?;
        let ciphertext = Box::new(*encapsulation.ciphertext());
        let key = derive_key(encapsulation.shared_secret(), &names, &ciphertext)?;
        Ok(Self {
            ciphertext,
            key,
            associated_data: associated_data(&names),
        })
    }

    pub fn ciphertext(&self) -> &[u8; ML_KEM_CIPHERTEXT_BYTES] {
        &self.ciphertext
    }

    /// Opens the box host's answer. Consumes the request: its key opens once.
    pub fn open(self, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>, BoxLinkError> {
        let Some(length) = sealed.len().checked_sub(BOX_LINK_TAG_BYTES) else {
            return Err(BoxLinkError::Unauthentic);
        };
        if length == 0 || length > BOX_LINK_CODE_MAX_BYTES {
            return Err(BoxLinkError::CodeLength);
        }
        let cipher = crate::transport_cipher(&self.key)
            .map_err(|_unresolved| BoxLinkError::Crypto(SessionCryptoError::Kdf))?;
        let mut code = Zeroizing::new(vec![0; length]);
        cipher
            .decrypt(0, &self.associated_data, sealed, &mut code)
            .map_err(|_decrypt| BoxLinkError::Unauthentic)?;
        Ok(code)
    }
}

/// The box host's static ML-KEM-1024 key. The expanded decapsulation key is
/// wiped on drop.
pub struct BoxHostKey {
    decapsulation_key: Zeroizing<[u8; ML_KEM_DECAPSULATION_KEY_BYTES]>,
    encapsulation_key: Box<[u8; ML_KEM_ENCAPSULATION_KEY_BYTES]>,
}

impl BoxHostKey {
    /// Expands the 64-byte seed the host keeps as a credential. The caller's
    /// buffer is wiped even when its length is wrong.
    pub fn from_seed(seed: &mut [u8]) -> Result<Self, BoxLinkError> {
        let actual = seed.len();
        let copied: Result<[u8; ML_KEM_KEYGEN_SEED_BYTES], _> = (*seed).try_into();
        seed.zeroize();
        let mut seed =
            Zeroizing::new(copied.map_err(|_length| SessionCryptoError::InvalidLength {
                field: "box_host_seed",
                expected: ML_KEM_KEYGEN_SEED_BYTES,
                actual,
            })?);
        let key_pair = mlkem1024::generate_key_pair(*seed);
        seed.zeroize();
        let (private_key, public_key) = key_pair.into_parts();
        let private_bytes: [u8; ML_KEM_DECAPSULATION_KEY_BYTES] = private_key.into();
        Ok(Self {
            decapsulation_key: Zeroizing::new(private_bytes),
            encapsulation_key: Box::new(public_key.into()),
        })
    }

    /// The key browsers pin.
    pub fn encapsulation_key(&self) -> &[u8; ML_KEM_ENCAPSULATION_KEY_BYTES] {
        &self.encapsulation_key
    }

    /// Seals `code` to the browser whose request carried `ciphertext`, for the
    /// box and origin that request named.
    pub fn seal_link_code(
        &self,
        ciphertext: &[u8],
        box_id: &str,
        origin: &str,
        code: &[u8],
    ) -> Result<Vec<u8>, BoxLinkError> {
        if code.is_empty() || code.len() > BOX_LINK_CODE_MAX_BYTES {
            return Err(BoxLinkError::CodeLength);
        }
        let names = names(box_id, origin)?;
        let ciphertext: [u8; ML_KEM_CIPHERTEXT_BYTES] =
            ciphertext
                .try_into()
                .map_err(|_length| SessionCryptoError::InvalidLength {
                    field: "box_link_ciphertext",
                    expected: ML_KEM_CIPHERTEXT_BYTES,
                    actual: ciphertext.len(),
                })?;
        let private_key = MlKem1024PrivateKey::from(&*self.decapsulation_key);
        let kem_ciphertext = MlKem1024Ciphertext::from(ciphertext);
        let shared_secret = Zeroizing::new(mlkem1024::decapsulate(&private_key, &kem_ciphertext));
        let mut private_bytes: [u8; ML_KEM_DECAPSULATION_KEY_BYTES] = private_key.into();
        private_bytes.zeroize();
        let key = derive_key(&shared_secret, &names, &ciphertext)?;
        let cipher = crate::transport_cipher(&key)
            .map_err(|_unresolved| BoxLinkError::Crypto(SessionCryptoError::Kdf))?;
        let mut sealed = vec![0; code.len() + BOX_LINK_TAG_BYTES];
        cipher.encrypt(0, &associated_data(&names), code, &mut sealed);
        Ok(sealed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGIN: &str = "https://app.merkur.test";
    const CODE: &[u8] = b"claim-1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

    fn host() -> BoxHostKey {
        BoxHostKey::from_seed(&mut [7; ML_KEM_KEYGEN_SEED_BYTES]).unwrap()
    }

    #[test]
    fn a_code_of_the_largest_length_opens_and_one_byte_more_is_refused() {
        let host = host();
        let request =
            || BoxLinkRequest::new(host.encapsulation_key(), "box-1", ORIGIN, [3; 32]).unwrap();
        let largest = vec![b'c'; BOX_LINK_CODE_MAX_BYTES];
        let sealed = host
            .seal_link_code(request().ciphertext(), "box-1", ORIGIN, &largest)
            .unwrap();
        assert_eq!(&**request().open(&sealed).unwrap(), &largest[..]);
        let longer = vec![b'c'; BOX_LINK_CODE_MAX_BYTES + 1];
        assert_eq!(
            host.seal_link_code(request().ciphertext(), "box-1", ORIGIN, &longer)
                .err(),
            Some(BoxLinkError::CodeLength)
        );
        let mut oversized = sealed;
        oversized.push(0);
        assert_eq!(
            request().open(&oversized).err(),
            Some(BoxLinkError::CodeLength)
        );
        assert_eq!(
            request().open(&[0; BOX_LINK_TAG_BYTES]).err(),
            Some(BoxLinkError::CodeLength)
        );
    }

    #[test]
    fn the_associated_data_names_its_domain_then_the_box_and_origin() {
        let data = associated_data(b"names");
        assert!(data.starts_with(AD_DOMAIN));
        assert_eq!(&data[AD_DOMAIN.len()..], b"names");
    }

    #[test]
    fn the_browser_opens_the_code_the_box_host_sealed_to_its_request() {
        let host = host();
        let request =
            BoxLinkRequest::new(host.encapsulation_key(), "box-1", ORIGIN, [3; 32]).unwrap();
        let sealed = host
            .seal_link_code(request.ciphertext(), "box-1", ORIGIN, CODE)
            .unwrap();
        assert_eq!(sealed.len(), CODE.len() + BOX_LINK_TAG_BYTES);
        assert_ne!(&sealed[..CODE.len()], CODE, "the relay sees no code");
        assert_eq!(&**request.open(&sealed).unwrap(), CODE);
    }

    #[test]
    fn a_code_sealed_for_another_box_origin_or_request_does_not_open() {
        let host = host();
        let other = BoxHostKey::from_seed(&mut [8; ML_KEM_KEYGEN_SEED_BYTES]).unwrap();
        let request =
            || BoxLinkRequest::new(host.encapsulation_key(), "box-1", ORIGIN, [3; 32]).unwrap();
        let ciphertext = *request().ciphertext();
        for sealed in [
            host.seal_link_code(&ciphertext, "box-2", ORIGIN, CODE)
                .unwrap(),
            host.seal_link_code(&ciphertext, "box-1", "https://evil.test", CODE)
                .unwrap(),
            other
                .seal_link_code(&ciphertext, "box-1", ORIGIN, CODE)
                .unwrap(),
        ] {
            assert_eq!(
                request().open(&sealed).err(),
                Some(BoxLinkError::Unauthentic)
            );
        }
        // A request another browser made never opens this one's answer.
        let foreign =
            BoxLinkRequest::new(host.encapsulation_key(), "box-1", ORIGIN, [4; 32]).unwrap();
        let sealed = host
            .seal_link_code(foreign.ciphertext(), "box-1", ORIGIN, CODE)
            .unwrap();
        assert_eq!(
            request().open(&sealed).err(),
            Some(BoxLinkError::Unauthentic)
        );

        let mut tampered = host
            .seal_link_code(&ciphertext, "box-1", ORIGIN, CODE)
            .unwrap();
        tampered[0] ^= 1;
        assert_eq!(
            request().open(&tampered).err(),
            Some(BoxLinkError::Unauthentic)
        );
    }

    #[test]
    fn lengths_and_keys_are_checked_before_anything_is_sealed() {
        let host = host();
        let request =
            BoxLinkRequest::new(host.encapsulation_key(), "box-1", ORIGIN, [3; 32]).unwrap();
        assert_eq!(
            host.seal_link_code(request.ciphertext(), "box-1", ORIGIN, &[]),
            Err(BoxLinkError::CodeLength)
        );
        assert_eq!(
            host.seal_link_code(request.ciphertext(), "box-1", ORIGIN, &[b'a'; 257]),
            Err(BoxLinkError::CodeLength)
        );
        assert!(BoxLinkRequest::new(&[0; 12], "box-1", ORIGIN, [3; 32]).is_err());
        assert!(BoxLinkRequest::new(host.encapsulation_key(), "", ORIGIN, [3; 32]).is_err());
        assert_eq!(
            request.open(&[0; BOX_LINK_TAG_BYTES]).err(),
            Some(BoxLinkError::CodeLength)
        );
        let mut short = [0; 12];
        assert!(BoxHostKey::from_seed(&mut short).is_err());
        assert_eq!(short, [0; 12], "a wrong-length seed is still wiped");
    }
}
