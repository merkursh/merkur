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
//!        info = len||box_id || len||origin || SHA-512(kem ciphertext) ||
//!        host_nonce)`, used once with ChaCha20-Poly1305 under a zero nonce and
//! associated data `"merkur-box-link-code\0" || len||box_id || len||origin ||
//! host_nonce`. The answer is `host_nonce || sealed code`.
//!
//! `host_nonce` is 32 fresh random bytes the host draws for every seal. The
//! server chooses which request reaches a host and when: it can delete a box
//! and ask for it again under the same request, and the host then seals a
//! second, different code. Without the host's nonce both codes would share one
//! key under one ChaCha20 nonce, giving away their XOR and the Poly1305 key
//! that forges an answer; with it every seal has a key of its own.
//!
//! Every box host keeps a key of its own, which never leaves it. The browser
//! pins no host key: it pins the box-host authority, an ML-DSA-87 key held
//! offline, and encapsulates only to a host key the authority certified for
//! that host and this application origin. The certificate is the authority's
//! signature under FIPS 204 context `merkur-box-host-link-key` over
//! `"merkur-box-host-link-key\0" || len||host_id || len||origin ||
//! encapsulation key`. Adding a host needs no new pin; revoking one rotates the
//! authority and re-certifies the hosts that remain.

use libcrux_ml_kem::mlkem1024::{self, MlKem1024Ciphertext, MlKem1024PrivateKey};
use sha2::{Digest, Sha512};
use zeroize::{Zeroize, Zeroizing};

use crate::hybrid::hkdf_sha512;
use crate::{
    DAEMON_IDENTITY_PUBLIC_KEY_BYTES, DAEMON_IDENTITY_SIGNATURE_BYTES,
    DAEMON_IDENTITY_SIGNING_RANDOM_BYTES, DaemonIdentitySigningKey, ML_KEM_CIPHERTEXT_BYTES,
    ML_KEM_DECAPSULATION_KEY_BYTES, ML_KEM_ENCAPS_RANDOM_BYTES, ML_KEM_ENCAPSULATION_KEY_BYTES,
    ML_KEM_KEYGEN_SEED_BYTES, SessionCryptoError, SessionServerEncapsulation,
};

/// A link code is a claim id of at most 128 characters, a dot and a 43-character
/// secret; this bounds what either side seals or opens.
pub const BOX_LINK_CODE_MAX_BYTES: usize = 256;
/// The Poly1305 tag a sealed code carries.
pub const BOX_LINK_TAG_BYTES: usize = 16;
/// The fresh random bytes a host draws for each seal, sent ahead of it.
pub const BOX_LINK_HOST_NONCE_BYTES: usize = 32;

const KEY_SALT: &[u8] = b"merkur-box-link\0";
const AD_DOMAIN: &[u8] = b"merkur-box-link-code\0";
/// The FIPS 204 context of a host key certificate, and its transcript's domain.
const CERTIFICATE_CONTEXT: &[u8] = b"merkur-box-host-link-key";
const CERTIFICATE_DOMAIN: &[u8] = b"merkur-box-host-link-key\0";

/// Why a box link could not be sealed or opened. Every case fails closed.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum BoxLinkError {
    Crypto(SessionCryptoError),
    /// The code is empty or longer than [`BOX_LINK_CODE_MAX_BYTES`].
    CodeLength,
    /// The sealed code did not authenticate under this request's key.
    Unauthentic,
    /// The host key carries no valid certificate from the pinned authority for
    /// this host and origin.
    Uncertified,
}

impl std::fmt::Display for BoxLinkError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Crypto(error) => write!(f, "box link: {error}"),
            Self::CodeLength => write!(f, "box link code has an invalid length"),
            Self::Unauthentic => write!(f, "box link code did not authenticate"),
            Self::Uncertified => write!(f, "box host key is not certified for this host"),
        }
    }
}

impl std::error::Error for BoxLinkError {}

impl From<SessionCryptoError> for BoxLinkError {
    fn from(error: SessionCryptoError) -> Self {
        Self::Crypto(error)
    }
}

pub(crate) fn length_prefixed(out: &mut Vec<u8>, value: &str) {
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
    host_nonce: &[u8; BOX_LINK_HOST_NONCE_BYTES],
) -> Result<Zeroizing<[u8; 32]>, BoxLinkError> {
    let mut key = Zeroizing::new([0; 32]);
    let ciphertext_digest: [u8; 64] = Sha512::digest(ciphertext).into();
    hkdf_sha512(KEY_SALT, shared_secret)?
        .expand_multi_info(&[names, &ciphertext_digest, host_nonce], &mut *key)
        .map_err(|_invalid_length| SessionCryptoError::Kdf)?;
    Ok(key)
}

fn associated_data(names: &[u8], host_nonce: &[u8; BOX_LINK_HOST_NONCE_BYTES]) -> Vec<u8> {
    let mut out = Vec::with_capacity(AD_DOMAIN.len() + names.len() + host_nonce.len());
    out.extend_from_slice(AD_DOMAIN);
    out.extend_from_slice(names);
    out.extend_from_slice(host_nonce);
    out
}

/// What a host key certificate signs: the host, the application origin and
/// the host's encapsulation key, each checked before anything is signed or
/// verified.
fn certificate_transcript(
    host_id: &str,
    app_origin: &str,
    encapsulation_key: &[u8],
) -> Result<Vec<u8>, BoxLinkError> {
    if host_id.is_empty() {
        return Err(SessionCryptoError::EmptyField("host_id").into());
    }
    if app_origin.is_empty() {
        return Err(SessionCryptoError::EmptyField("origin").into());
    }
    if encapsulation_key.len() != ML_KEM_ENCAPSULATION_KEY_BYTES {
        return Err(SessionCryptoError::InvalidLength {
            field: "box_host_link_key",
            expected: ML_KEM_ENCAPSULATION_KEY_BYTES,
            actual: encapsulation_key.len(),
        }
        .into());
    }
    let mut out = Vec::with_capacity(
        CERTIFICATE_DOMAIN.len() + 16 + host_id.len() + app_origin.len() + encapsulation_key.len(),
    );
    out.extend_from_slice(CERTIFICATE_DOMAIN);
    length_prefixed(&mut out, host_id);
    length_prefixed(&mut out, app_origin);
    out.extend_from_slice(encapsulation_key);
    Ok(out)
}

/// The box-host authority: the offline ML-DSA-87 key whose public half the
/// browser pins, and which certifies each host's link key. Its expanded
/// signing key is wiped on drop.
pub struct BoxHostAuthority {
    signing_key: DaemonIdentitySigningKey,
}

impl BoxHostAuthority {
    /// Expands the 32-byte seed, which is wiped even when its length is wrong.
    pub fn from_seed(seed: &mut [u8]) -> Result<Self, BoxLinkError> {
        Ok(Self {
            signing_key: DaemonIdentitySigningKey::from_seed(seed)?,
        })
    }

    /// The key browsers pin.
    pub fn public_key(&self) -> &[u8; DAEMON_IDENTITY_PUBLIC_KEY_BYTES] {
        self.signing_key.public_key()
    }

    /// Certifies `encapsulation_key` as host `host_id`'s link key for
    /// `app_origin`. The hedging randomness is wiped on every path.
    pub fn certify(
        &self,
        host_id: &str,
        app_origin: &str,
        encapsulation_key: &[u8],
        mut randomness: [u8; DAEMON_IDENTITY_SIGNING_RANDOM_BYTES],
    ) -> Result<[u8; DAEMON_IDENTITY_SIGNATURE_BYTES], BoxLinkError> {
        let transcript = match certificate_transcript(host_id, app_origin, encapsulation_key) {
            Ok(transcript) => transcript,
            Err(error) => {
                randomness.zeroize();
                return Err(error);
            }
        };
        Ok(self
            .signing_key
            .sign_with_context(CERTIFICATE_CONTEXT, &transcript, randomness)?)
    }
}

/// Accepts `encapsulation_key` as host `host_id`'s link key for `app_origin`
/// only under a certificate from the pinned authority. A malformed input of any
/// length is refused like a bad signature, never read further.
pub fn verify_box_host_link_key(
    authority_public_key: &[u8],
    host_id: &str,
    app_origin: &str,
    encapsulation_key: &[u8],
    signature: &[u8],
) -> Result<(), BoxLinkError> {
    let transcript = certificate_transcript(host_id, app_origin, encapsulation_key)?;
    crate::verify_ml_dsa87(
        authority_public_key,
        CERTIFICATE_CONTEXT,
        &transcript,
        signature,
    )
    .map_err(|error| {
        if error == SessionCryptoError::InvalidMlDsaSignature {
            BoxLinkError::Uncertified
        } else {
            BoxLinkError::Crypto(error)
        }
    })
}

/// The browser's half: the ciphertext the box host decapsulates, and the
/// shared secret that, with the nonce the host sends back, opens its answer
/// once.
pub struct BoxLinkRequest {
    ciphertext: Box<[u8; ML_KEM_CIPHERTEXT_BYTES]>,
    shared_secret: Zeroizing<[u8; 32]>,
    names: Vec<u8>,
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
        Ok(Self {
            ciphertext,
            shared_secret: Zeroizing::new(*encapsulation.shared_secret()),
            names,
        })
    }

    pub fn ciphertext(&self) -> &[u8; ML_KEM_CIPHERTEXT_BYTES] {
        &self.ciphertext
    }

    /// Opens the box host's answer, `host_nonce || sealed code`. Consumes the
    /// request: its secret opens once.
    pub fn open(self, answer: &[u8]) -> Result<Zeroizing<Vec<u8>>, BoxLinkError> {
        let Some((host_nonce, sealed)) = answer.split_first_chunk::<BOX_LINK_HOST_NONCE_BYTES>()
        else {
            return Err(BoxLinkError::Unauthentic);
        };
        let Some(length) = sealed.len().checked_sub(BOX_LINK_TAG_BYTES) else {
            return Err(BoxLinkError::Unauthentic);
        };
        if length == 0 || length > BOX_LINK_CODE_MAX_BYTES {
            return Err(BoxLinkError::CodeLength);
        }
        let key = derive_key(
            &self.shared_secret,
            &self.names,
            &self.ciphertext,
            host_nonce,
        )?;
        let cipher = crate::transport_cipher(&key)
            .map_err(|_unresolved| BoxLinkError::Crypto(SessionCryptoError::Kdf))?;
        // Decrypted in place in a buffer of the sealed length, so no unwiped
        // copy of the code is left behind, then cut to the code.
        let mut code = Zeroizing::new(vec![0; sealed.len()]);
        cipher
            .decrypt(
                0,
                &associated_data(&self.names, host_nonce),
                sealed,
                &mut code,
            )
            .map_err(|_decrypt| BoxLinkError::Unauthentic)?;
        code.truncate(length);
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

    /// Decapsulates a browser's ML-KEM ciphertext, refusing any other length
    /// before the key is touched. The copy of the expanded key the decapsulation
    /// needs is wiped before this returns, and the shared secret on drop.
    pub(crate) fn decapsulate(
        &self,
        ciphertext: &[u8],
        field: &'static str,
    ) -> Result<([u8; ML_KEM_CIPHERTEXT_BYTES], Zeroizing<[u8; 32]>), SessionCryptoError> {
        let ciphertext: [u8; ML_KEM_CIPHERTEXT_BYTES] =
            ciphertext
                .try_into()
                .map_err(|_length| SessionCryptoError::InvalidLength {
                    field,
                    expected: ML_KEM_CIPHERTEXT_BYTES,
                    actual: ciphertext.len(),
                })?;
        let private_key = MlKem1024PrivateKey::from(&*self.decapsulation_key);
        let kem_ciphertext = MlKem1024Ciphertext::from(ciphertext);
        let shared_secret = Zeroizing::new(mlkem1024::decapsulate(&private_key, &kem_ciphertext));
        let mut private_bytes: [u8; ML_KEM_DECAPSULATION_KEY_BYTES] = private_key.into();
        private_bytes.zeroize();
        Ok((ciphertext, shared_secret))
    }

    /// Seals `code` to the browser whose request carried `ciphertext`, for the
    /// box and origin that request named, under a key of its own: the answer
    /// is `host_nonce || sealed code`, where `host_nonce` is
    /// `host_randomness`, which must be fresh random bytes for every seal.
    pub fn seal_link_code(
        &self,
        ciphertext: &[u8],
        box_id: &str,
        origin: &str,
        code: &[u8],
        host_randomness: [u8; BOX_LINK_HOST_NONCE_BYTES],
    ) -> Result<Vec<u8>, BoxLinkError> {
        if code.is_empty() || code.len() > BOX_LINK_CODE_MAX_BYTES {
            return Err(BoxLinkError::CodeLength);
        }
        let names = names(box_id, origin)?;
        let (ciphertext, shared_secret) = self.decapsulate(ciphertext, "box_link_ciphertext")?;
        let key = derive_key(&shared_secret, &names, &ciphertext, &host_randomness)?;
        let cipher = crate::transport_cipher(&key)
            .map_err(|_unresolved| BoxLinkError::Crypto(SessionCryptoError::Kdf))?;
        let mut answer = vec![0; BOX_LINK_HOST_NONCE_BYTES + code.len() + BOX_LINK_TAG_BYTES];
        let (nonce_out, sealed) = answer.split_at_mut(BOX_LINK_HOST_NONCE_BYTES);
        nonce_out.copy_from_slice(&host_randomness);
        cipher.encrypt(0, &associated_data(&names, &host_randomness), code, sealed);
        Ok(answer)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGIN: &str = "https://app.merkur.test";
    const CODE: &[u8] = b"claim-1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const NONCE: [u8; BOX_LINK_HOST_NONCE_BYTES] = [9; BOX_LINK_HOST_NONCE_BYTES];

    fn host() -> BoxHostKey {
        BoxHostKey::from_seed(&mut [7; ML_KEM_KEYGEN_SEED_BYTES]).unwrap()
    }

    /// The code key is HKDF-SHA-512 as RFC 5869 defines it, fixed by a vector
    /// computed apart from this crate (OpenSSL, through Node's `hkdfSync`).
    #[test]
    fn the_code_key_is_the_fixed_hkdf_of_its_inputs() {
        let key = derive_key(
            &[1; 32],
            &names("box-1", ORIGIN).unwrap(),
            &[2; ML_KEM_CIPHERTEXT_BYTES],
            &[3; BOX_LINK_HOST_NONCE_BYTES],
        )
        .unwrap();
        let hex: String = key.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(hex, "ae901c6d2f0b39fb31feba21881631884f7e18c62aeff0e58a032ce3c11ef3b6");
    }

    #[test]
    fn a_code_of_the_largest_length_opens_and_one_byte_more_is_refused() {
        let host = host();
        let request =
            || BoxLinkRequest::new(host.encapsulation_key(), "box-1", ORIGIN, [3; 32]).unwrap();
        let largest = vec![b'c'; BOX_LINK_CODE_MAX_BYTES];
        let sealed = host
            .seal_link_code(request().ciphertext(), "box-1", ORIGIN, &largest, NONCE)
            .unwrap();
        assert_eq!(&**request().open(&sealed).unwrap(), &largest[..]);
        let longer = vec![b'c'; BOX_LINK_CODE_MAX_BYTES + 1];
        assert_eq!(
            host.seal_link_code(request().ciphertext(), "box-1", ORIGIN, &longer, NONCE)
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
            request()
                .open(&[0; BOX_LINK_HOST_NONCE_BYTES + BOX_LINK_TAG_BYTES])
                .err(),
            Some(BoxLinkError::CodeLength)
        );
        assert_eq!(
            request().open(&[0; BOX_LINK_HOST_NONCE_BYTES]).err(),
            Some(BoxLinkError::Unauthentic)
        );
    }

    #[test]
    fn the_associated_data_names_its_domain_then_the_box_origin_and_host_nonce() {
        let data = associated_data(b"names", &NONCE);
        assert!(data.starts_with(AD_DOMAIN));
        assert_eq!(&data[AD_DOMAIN.len()..AD_DOMAIN.len() + 5], b"names");
        assert_eq!(&data[AD_DOMAIN.len() + 5..], &NONCE);
    }

    #[test]
    fn the_browser_opens_the_code_the_box_host_sealed_to_its_request() {
        let host = host();
        let request =
            BoxLinkRequest::new(host.encapsulation_key(), "box-1", ORIGIN, [3; 32]).unwrap();
        let sealed = host
            .seal_link_code(request.ciphertext(), "box-1", ORIGIN, CODE, NONCE)
            .unwrap();
        assert_eq!(
            sealed.len(),
            BOX_LINK_HOST_NONCE_BYTES + CODE.len() + BOX_LINK_TAG_BYTES
        );
        assert_eq!(&sealed[..BOX_LINK_HOST_NONCE_BYTES], &NONCE);
        assert!(
            !sealed.windows(CODE.len()).any(|window| window == CODE),
            "the relay sees no code"
        );
        assert_eq!(&**request.open(&sealed).unwrap(), CODE);
    }

    #[test]
    fn a_request_replayed_to_its_host_gets_a_fresh_key_for_every_code() {
        // The server deletes the box and asks again under the same request:
        // the host seals a second code. With fresh host nonces the two share
        // no keystream, so their XOR is not the codes' XOR.
        let host = host();
        let request =
            || BoxLinkRequest::new(host.encapsulation_key(), "box-1", ORIGIN, [3; 32]).unwrap();
        let ciphertext = *request().ciphertext();
        let first_code = b"claim-1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let second_code = b"claim-2.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
        let first = host
            .seal_link_code(&ciphertext, "box-1", ORIGIN, first_code, [1; 32])
            .unwrap();
        let second = host
            .seal_link_code(&ciphertext, "box-1", ORIGIN, second_code, [2; 32])
            .unwrap();
        let body = |answer: &[u8]| answer[BOX_LINK_HOST_NONCE_BYTES..][..first_code.len()].to_vec();
        let sealed_xor: Vec<u8> = body(&first)
            .iter()
            .zip(body(&second))
            .map(|(a, b)| a ^ b)
            .collect();
        let codes_xor: Vec<u8> = first_code
            .iter()
            .zip(second_code)
            .map(|(a, b)| a ^ b)
            .collect();
        assert_ne!(sealed_xor, codes_xor);
        assert_eq!(&**request().open(&first).unwrap(), first_code);
        assert_eq!(&**request().open(&second).unwrap(), second_code);
    }

    #[test]
    fn an_answer_with_its_host_nonce_swapped_does_not_open() {
        let host = host();
        let request =
            || BoxLinkRequest::new(host.encapsulation_key(), "box-1", ORIGIN, [3; 32]).unwrap();
        let mut answer = host
            .seal_link_code(request().ciphertext(), "box-1", ORIGIN, CODE, NONCE)
            .unwrap();
        answer[0] ^= 1;
        assert_eq!(
            request().open(&answer).err(),
            Some(BoxLinkError::Unauthentic)
        );
    }

    #[test]
    fn a_code_sealed_for_another_box_origin_or_request_does_not_open() {
        let host = host();
        let other = BoxHostKey::from_seed(&mut [8; ML_KEM_KEYGEN_SEED_BYTES]).unwrap();
        let request =
            || BoxLinkRequest::new(host.encapsulation_key(), "box-1", ORIGIN, [3; 32]).unwrap();
        let ciphertext = *request().ciphertext();
        for sealed in [
            host.seal_link_code(&ciphertext, "box-2", ORIGIN, CODE, NONCE)
                .unwrap(),
            host.seal_link_code(&ciphertext, "box-1", "https://evil.test", CODE, NONCE)
                .unwrap(),
            other
                .seal_link_code(&ciphertext, "box-1", ORIGIN, CODE, NONCE)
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
            .seal_link_code(foreign.ciphertext(), "box-1", ORIGIN, CODE, NONCE)
            .unwrap();
        assert_eq!(
            request().open(&sealed).err(),
            Some(BoxLinkError::Unauthentic)
        );

        let mut tampered = host
            .seal_link_code(&ciphertext, "box-1", ORIGIN, CODE, NONCE)
            .unwrap();
        tampered[BOX_LINK_HOST_NONCE_BYTES] ^= 1;
        assert_eq!(
            request().open(&tampered).err(),
            Some(BoxLinkError::Unauthentic)
        );
    }

    fn authority_from(seed: u8) -> BoxHostAuthority {
        BoxHostAuthority::from_seed(&mut [seed; 32]).unwrap()
    }

    #[test]
    fn a_certified_host_key_verifies_for_its_host_and_origin_only() {
        let authority = authority_from(1);
        let key = host();
        let signature = authority
            .certify("fsn-1", ORIGIN, key.encapsulation_key(), [5; 32])
            .unwrap();
        let verify =
            |authority_key: &[u8], host_id: &str, origin: &str, link: &[u8], sig: &[u8]| {
                verify_box_host_link_key(authority_key, host_id, origin, link, sig)
            };
        let pin = authority.public_key();
        assert_eq!(
            verify(pin, "fsn-1", ORIGIN, key.encapsulation_key(), &signature),
            Ok(())
        );
        let other_key = BoxHostKey::from_seed(&mut [8; ML_KEM_KEYGEN_SEED_BYTES]).unwrap();
        let mut tampered = signature;
        tampered[0] ^= 1;
        for refused in [
            verify(pin, "fsn-2", ORIGIN, key.encapsulation_key(), &signature),
            verify(
                pin,
                "fsn-1",
                "https://evil.test",
                key.encapsulation_key(),
                &signature,
            ),
            verify(
                pin,
                "fsn-1",
                ORIGIN,
                other_key.encapsulation_key(),
                &signature,
            ),
            verify(pin, "fsn-1", ORIGIN, key.encapsulation_key(), &tampered),
            verify(
                authority_from(2).public_key(),
                "fsn-1",
                ORIGIN,
                key.encapsulation_key(),
                &signature,
            ),
        ] {
            assert_eq!(refused, Err(BoxLinkError::Uncertified));
        }
        // A key, signature or pin of the wrong length is refused, never read further.
        assert!(verify(pin, "fsn-1", ORIGIN, &[0; 12], &signature).is_err());
        assert!(
            verify(
                pin,
                "fsn-1",
                ORIGIN,
                key.encapsulation_key(),
                &signature[..10]
            )
            .is_err()
        );
        assert!(
            verify(
                &pin[..10],
                "fsn-1",
                ORIGIN,
                key.encapsulation_key(),
                &signature
            )
            .is_err()
        );
        assert!(verify(pin, "", ORIGIN, key.encapsulation_key(), &signature).is_err());
    }

    #[test]
    fn the_authority_refuses_to_certify_a_malformed_key_and_wipes_its_seed() {
        let authority = authority_from(1);
        assert!(
            authority
                .certify("fsn-1", ORIGIN, &[0; 12], [5; 32])
                .is_err()
        );
        assert!(
            authority
                .certify("", ORIGIN, host().encapsulation_key(), [5; 32])
                .is_err()
        );
        let mut seed = [9; 32];
        let _authority = BoxHostAuthority::from_seed(&mut seed).unwrap();
        assert_eq!(seed, [0; 32]);
        let mut short = [9; 12];
        assert!(BoxHostAuthority::from_seed(&mut short).is_err());
        assert_eq!(short, [0; 12]);
    }

    #[test]
    fn the_certificate_transcript_names_its_domain_then_host_origin_and_key() {
        let key = [3; ML_KEM_ENCAPSULATION_KEY_BYTES];
        let transcript = certificate_transcript("h", "o", &key).unwrap();
        let mut expected = CERTIFICATE_DOMAIN.to_vec();
        expected.extend_from_slice(&1u64.to_be_bytes());
        expected.push(b'h');
        expected.extend_from_slice(&1u64.to_be_bytes());
        expected.push(b'o');
        expected.extend_from_slice(&key);
        assert_eq!(transcript, expected);
    }

    #[test]
    fn lengths_and_keys_are_checked_before_anything_is_sealed() {
        let host = host();
        let request =
            BoxLinkRequest::new(host.encapsulation_key(), "box-1", ORIGIN, [3; 32]).unwrap();
        assert_eq!(
            host.seal_link_code(request.ciphertext(), "box-1", ORIGIN, &[], NONCE),
            Err(BoxLinkError::CodeLength)
        );
        assert_eq!(
            host.seal_link_code(request.ciphertext(), "box-1", ORIGIN, &[b'a'; 257], NONCE),
            Err(BoxLinkError::CodeLength)
        );
        assert!(BoxLinkRequest::new(&[0; 12], "box-1", ORIGIN, [3; 32]).is_err());
        assert!(BoxLinkRequest::new(host.encapsulation_key(), "", ORIGIN, [3; 32]).is_err());
        assert_eq!(
            request
                .open(&[0; BOX_LINK_HOST_NONCE_BYTES + BOX_LINK_TAG_BYTES])
                .err(),
            Some(BoxLinkError::CodeLength)
        );
        let mut short = [0; 12];
        assert!(BoxHostKey::from_seed(&mut short).is_err());
        assert_eq!(short, [0; 12], "a wrong-length seed is still wiped");
    }
}
