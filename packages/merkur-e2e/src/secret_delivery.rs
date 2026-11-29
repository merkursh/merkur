//! A secret profile, sealed by the browser to one box's daemon.
//!
//! The application server stores and relays a box's secrets but must never
//! read them. Each daemon therefore holds a static ML-KEM-1024 key derived from
//! its identity custody, and announces its encapsulation key in a statement its
//! permanent identity signs (ML-DSA-87 and P-256, both mandatory). The browser
//! checks that statement against the identity its user root bound, then
//! encapsulates to the key for every delivery; the server carries ciphertext
//! and holds no key that opens it.
//!
//! `key = HKDF-SHA-512(salt = "merkur-secret-delivery\0", ikm = shared secret,
//!        info = len||daemon_id || challenge || SHA-512(kem ciphertext))`,
//! used once with ChaCha20-Poly1305 under a zero nonce and associated data
//! `"merkur-secret-delivery-plaintext\0" || len||daemon_id || challenge`.
//! The challenge is 32 random bytes the daemon holds and announces; it opens a
//! delivery only under the challenge it holds now, and draws a new one before
//! it writes what the delivery carries. A server learns a challenge only once
//! the daemon has drawn it, so every delivery a daemon applies was sealed after
//! the one it applied before, and no delivery ever applies twice.

use libcrux_ml_kem::mlkem1024::{
    self, MlKem1024Ciphertext, MlKem1024PrivateKey, MlKem1024PublicKey,
};
use sha2::{Digest, Sha512};
use zeroize::{Zeroize, Zeroizing};

use crate::hybrid::hkdf_sha512;
use crate::{
    ML_KEM_CIPHERTEXT_BYTES, ML_KEM_DECAPSULATION_KEY_BYTES, ML_KEM_ENCAPS_RANDOM_BYTES,
    ML_KEM_ENCAPSULATION_KEY_BYTES, ML_KEM_KEYGEN_SEED_BYTES, SessionCryptoError,
    SessionServerEncapsulation, daemon_p256_digest, verify_daemon_p256_signature, verify_ml_dsa87,
};

/// The context the daemon identity signs its delivery key under. It joins the
/// prefix-free set of daemon signing contexts (`identity.rs`).
pub const SECRET_DELIVERY_KEY_CONTEXT: &[u8] = b"merkur-secret-delivery-key";
/// The most plaintext one delivery carries: the box's whole environment and its
/// AI subscription connections, as the browser encodes them. A resource bound:
/// the sealed form, base64url (about 24 KiB), has to fit one daemon control
/// frame (64 KiB) beside the browser's delegation certificate and signature
/// that authorize it (about 16 KiB together).
pub const SECRET_DELIVERY_PLAINTEXT_MAX_BYTES: usize = 16_384;
/// The Poly1305 tag a delivery carries.
pub const SECRET_DELIVERY_TAG_BYTES: usize = 16;
/// The daemon's delivery challenge: a wire fact, as the control link and the
/// browser carry it.
pub const SECRET_DELIVERY_CHALLENGE_BYTES: usize = 32;

const KEY_SALT: &[u8] = b"merkur-secret-delivery\0";
const AD_DOMAIN: &[u8] = b"merkur-secret-delivery-plaintext\0";

/// Why a delivery could not be sealed, opened or its key verified. Every case
/// fails closed.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SecretDeliveryError {
    Crypto(SessionCryptoError),
    /// The plaintext is longer than [`SECRET_DELIVERY_PLAINTEXT_MAX_BYTES`], or
    /// a sealed delivery is too short or too long to hold one.
    Length,
    /// The delivery did not authenticate under this daemon's key, id and challenge.
    Unauthentic,
}

impl std::fmt::Display for SecretDeliveryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Crypto(error) => write!(f, "secret delivery: {error}"),
            Self::Length => write!(f, "secret delivery has an invalid length"),
            Self::Unauthentic => write!(f, "secret delivery did not authenticate"),
        }
    }
}

impl std::error::Error for SecretDeliveryError {}

impl From<SessionCryptoError> for SecretDeliveryError {
    fn from(error: SessionCryptoError) -> Self {
        Self::Crypto(error)
    }
}

fn names(
    daemon_id: &str,
    challenge: &[u8; SECRET_DELIVERY_CHALLENGE_BYTES],
) -> Result<Vec<u8>, SecretDeliveryError> {
    if daemon_id.is_empty() {
        return Err(SessionCryptoError::EmptyField("daemon_id").into());
    }
    let mut out = Vec::with_capacity(8 + daemon_id.len() + SECRET_DELIVERY_CHALLENGE_BYTES);
    out.extend_from_slice(&(daemon_id.len() as u64).to_be_bytes());
    out.extend_from_slice(daemon_id.as_bytes());
    out.extend_from_slice(challenge);
    Ok(out)
}

fn derive_key(
    shared_secret: &[u8; 32],
    names: &[u8],
    ciphertext: &[u8; ML_KEM_CIPHERTEXT_BYTES],
) -> Result<Zeroizing<[u8; 32]>, SecretDeliveryError> {
    let mut key = Zeroizing::new([0; 32]);
    let ciphertext_digest: [u8; 64] = Sha512::digest(ciphertext).into();
    hkdf_sha512(KEY_SALT, shared_secret)?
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

/// What the daemon identity signs: `len||daemon_id || encapsulation key`.
/// Naming the daemon keeps one daemon's statement from vouching for a key under
/// another's id, even if two identities were ever the same.
pub fn secret_delivery_key_statement(
    daemon_id: &str,
    encapsulation_key: &[u8; ML_KEM_ENCAPSULATION_KEY_BYTES],
) -> Result<Vec<u8>, SecretDeliveryError> {
    if daemon_id.is_empty() {
        return Err(SessionCryptoError::EmptyField("daemon_id").into());
    }
    let mut out = Vec::with_capacity(8 + daemon_id.len() + ML_KEM_ENCAPSULATION_KEY_BYTES);
    out.extend_from_slice(&(daemon_id.len() as u64).to_be_bytes());
    out.extend_from_slice(daemon_id.as_bytes());
    out.extend_from_slice(encapsulation_key);
    Ok(out)
}

/// Verifies that the daemon identity (`identity_public_key`, `p256_public_key`)
/// announced `encapsulation_key` as its delivery key, and that the key is a
/// valid ML-KEM-1024 key. Both signatures are required.
pub fn verify_secret_delivery_key(
    identity_public_key: &[u8],
    p256_public_key: &[u8],
    daemon_id: &str,
    encapsulation_key: &[u8],
    signature: &[u8],
    p256_signature: &[u8],
) -> Result<(), SecretDeliveryError> {
    let key: [u8; ML_KEM_ENCAPSULATION_KEY_BYTES] =
        encapsulation_key
            .try_into()
            .map_err(|_length| SessionCryptoError::InvalidLength {
                field: "secret_delivery_key",
                expected: ML_KEM_ENCAPSULATION_KEY_BYTES,
                actual: encapsulation_key.len(),
            })?;
    if !mlkem1024::validate_public_key(&MlKem1024PublicKey::from(key)) {
        return Err(SessionCryptoError::InvalidEncapsulationKey.into());
    }
    let statement = secret_delivery_key_statement(daemon_id, &key)?;
    verify_ml_dsa87(
        identity_public_key,
        SECRET_DELIVERY_KEY_CONTEXT,
        &statement,
        signature,
    )?;
    verify_daemon_p256_signature(
        p256_public_key,
        &daemon_p256_digest(SECRET_DELIVERY_KEY_CONTEXT, &statement),
        p256_signature,
    )?;
    Ok(())
}

/// Seals `plaintext` to the daemon's delivery key, for that daemon and the
/// challenge it announced, with 32 fresh random bytes that are wiped on every
/// path. The result is the ML-KEM ciphertext followed by the sealed plaintext.
pub fn seal_secret_delivery(
    encapsulation_key: &[u8],
    daemon_id: &str,
    challenge: &[u8; SECRET_DELIVERY_CHALLENGE_BYTES],
    plaintext: &[u8],
    randomness: [u8; ML_KEM_ENCAPS_RANDOM_BYTES],
) -> Result<Vec<u8>, SecretDeliveryError> {
    let mut randomness = Zeroizing::new(randomness);
    if plaintext.len() > SECRET_DELIVERY_PLAINTEXT_MAX_BYTES {
        return Err(SecretDeliveryError::Length);
    }
    let names = names(daemon_id, challenge)?;
    let encapsulation = SessionServerEncapsulation::new(encapsulation_key, *randomness)?;
    randomness.zeroize();
    let ciphertext = *encapsulation.ciphertext();
    let key = derive_key(encapsulation.shared_secret(), &names, &ciphertext)?;
    let cipher = crate::transport_cipher(&key)
        .map_err(|_unresolved| SecretDeliveryError::Crypto(SessionCryptoError::Kdf))?;
    let mut sealed = vec![0; ML_KEM_CIPHERTEXT_BYTES + plaintext.len() + SECRET_DELIVERY_TAG_BYTES];
    let (head, body) = sealed
        .split_first_chunk_mut::<ML_KEM_CIPHERTEXT_BYTES>()
        .ok_or(SecretDeliveryError::Length)?;
    *head = ciphertext;
    cipher.encrypt(0, &associated_data(&names), plaintext, body);
    Ok(sealed)
}

/// The daemon's static ML-KEM-1024 delivery key. The expanded decapsulation key
/// is wiped on drop.
pub struct SecretDeliveryKey {
    decapsulation_key: Zeroizing<[u8; ML_KEM_DECAPSULATION_KEY_BYTES]>,
    encapsulation_key: Box<[u8; ML_KEM_ENCAPSULATION_KEY_BYTES]>,
}

impl SecretDeliveryKey {
    /// Expands the 64-byte seed the daemon derives from its custody. The
    /// caller's buffer is wiped even when its length is wrong.
    pub fn from_seed(seed: &mut [u8]) -> Result<Self, SecretDeliveryError> {
        let actual = seed.len();
        let copied: Result<[u8; ML_KEM_KEYGEN_SEED_BYTES], _> = (*seed).try_into();
        seed.zeroize();
        let mut seed =
            Zeroizing::new(copied.map_err(|_length| SessionCryptoError::InvalidLength {
                field: "secret_delivery_seed",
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

    /// The key browsers seal to, once they have verified the statement over it.
    pub fn encapsulation_key(&self) -> &[u8; ML_KEM_ENCAPSULATION_KEY_BYTES] {
        &self.encapsulation_key
    }

    /// Opens a delivery sealed for this daemon and this challenge.
    pub fn open(
        &self,
        sealed: &[u8],
        daemon_id: &str,
        challenge: &[u8; SECRET_DELIVERY_CHALLENGE_BYTES],
    ) -> Result<Zeroizing<Vec<u8>>, SecretDeliveryError> {
        let Some(length) = sealed
            .len()
            .checked_sub(ML_KEM_CIPHERTEXT_BYTES + SECRET_DELIVERY_TAG_BYTES)
        else {
            return Err(SecretDeliveryError::Length);
        };
        if length > SECRET_DELIVERY_PLAINTEXT_MAX_BYTES {
            return Err(SecretDeliveryError::Length);
        }
        let names = names(daemon_id, challenge)?;
        let (ciphertext, body) = sealed
            .split_first_chunk::<ML_KEM_CIPHERTEXT_BYTES>()
            .ok_or(SecretDeliveryError::Length)?;
        let ciphertext = *ciphertext;
        let private_key = MlKem1024PrivateKey::from(&*self.decapsulation_key);
        let kem_ciphertext = MlKem1024Ciphertext::from(ciphertext);
        let shared_secret = Zeroizing::new(mlkem1024::decapsulate(&private_key, &kem_ciphertext));
        let mut private_bytes: [u8; ML_KEM_DECAPSULATION_KEY_BYTES] = private_key.into();
        private_bytes.zeroize();
        let key = derive_key(&shared_secret, &names, &ciphertext)?;
        let cipher = crate::transport_cipher(&key)
            .map_err(|_unresolved| SecretDeliveryError::Crypto(SessionCryptoError::Kdf))?;
        // The whole sealed length, so the native cipher decrypts in place rather
        // than through a copy of its own that it frees unwiped.
        let mut plaintext = Zeroizing::new(vec![0; body.len()]);
        cipher
            .decrypt(0, &associated_data(&names), body, &mut plaintext)
            .map_err(|_decrypt| SecretDeliveryError::Unauthentic)?;
        plaintext.truncate(length);
        Ok(plaintext)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DaemonIdentitySigningKey, SoftwareP256SigningKey};

    const SECRETS: &[u8] = br#"[["GITHUB_TOKEN","ghp_example"]]"#;
    const CHALLENGE: [u8; SECRET_DELIVERY_CHALLENGE_BYTES] = [3; SECRET_DELIVERY_CHALLENGE_BYTES];

    fn daemon() -> SecretDeliveryKey {
        SecretDeliveryKey::from_seed(&mut [7; ML_KEM_KEYGEN_SEED_BYTES]).unwrap()
    }

    #[test]
    fn the_daemon_opens_what_the_browser_sealed_for_its_id_and_challenge() {
        let daemon = daemon();
        let sealed = seal_secret_delivery(
            daemon.encapsulation_key(),
            "daemon-1",
            &CHALLENGE,
            SECRETS,
            [9; 32],
        )
        .unwrap();
        assert_eq!(
            sealed.len(),
            ML_KEM_CIPHERTEXT_BYTES + SECRETS.len() + SECRET_DELIVERY_TAG_BYTES
        );
        assert!(
            !sealed
                .windows(SECRETS.len())
                .any(|window| window == SECRETS),
            "the relay sees no secret"
        );
        assert_eq!(
            &**daemon.open(&sealed, "daemon-1", &CHALLENGE).unwrap(),
            SECRETS
        );
    }

    #[test]
    fn a_delivery_for_another_daemon_challenge_or_key_does_not_open() {
        let daemon = daemon();
        let other = SecretDeliveryKey::from_seed(&mut [8; ML_KEM_KEYGEN_SEED_BYTES]).unwrap();
        let sealed = seal_secret_delivery(
            daemon.encapsulation_key(),
            "daemon-1",
            &CHALLENGE,
            SECRETS,
            [9; 32],
        )
        .unwrap();
        let mut next = CHALLENGE;
        next[31] ^= 1;
        for (key, id, challenge) in [
            (&daemon, "daemon-2", &CHALLENGE),
            (&daemon, "daemon-1", &next),
            (&other, "daemon-1", &CHALLENGE),
        ] {
            assert_eq!(
                key.open(&sealed, id, challenge).err(),
                Some(SecretDeliveryError::Unauthentic)
            );
        }
        let mut tampered = sealed.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 1;
        assert_eq!(
            daemon.open(&tampered, "daemon-1", &CHALLENGE).err(),
            Some(SecretDeliveryError::Unauthentic)
        );
        let mut swapped_kem = sealed;
        swapped_kem[0] ^= 1;
        assert_eq!(
            daemon.open(&swapped_kem, "daemon-1", &CHALLENGE).err(),
            Some(SecretDeliveryError::Unauthentic)
        );
    }

    #[test]
    fn the_largest_plaintext_seals_and_one_byte_more_is_refused() {
        let daemon = daemon();
        let largest = vec![b'x'; SECRET_DELIVERY_PLAINTEXT_MAX_BYTES];
        let sealed = seal_secret_delivery(
            daemon.encapsulation_key(),
            "daemon-1",
            &CHALLENGE,
            &largest,
            [1; 32],
        )
        .unwrap();
        assert_eq!(
            &**daemon.open(&sealed, "daemon-1", &CHALLENGE).unwrap(),
            &largest[..]
        );
        assert_eq!(
            seal_secret_delivery(
                daemon.encapsulation_key(),
                "daemon-1",
                &CHALLENGE,
                &[b'x'; SECRET_DELIVERY_PLAINTEXT_MAX_BYTES + 1],
                [1; 32]
            ),
            Err(SecretDeliveryError::Length)
        );
        let mut longer = sealed;
        longer.push(0);
        assert_eq!(
            daemon.open(&longer, "daemon-1", &CHALLENGE).err(),
            Some(SecretDeliveryError::Length)
        );
        assert_eq!(
            daemon
                .open(&[0; ML_KEM_CIPHERTEXT_BYTES + 15], "daemon-1", &CHALLENGE)
                .err(),
            Some(SecretDeliveryError::Length)
        );
        // An empty environment is a delivery too: it clears the box's secrets.
        let empty = seal_secret_delivery(
            daemon.encapsulation_key(),
            "daemon-1",
            &CHALLENGE,
            &[],
            [1; 32],
        )
        .unwrap();
        assert!(
            daemon
                .open(&empty, "daemon-1", &CHALLENGE)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn the_key_statement_verifies_only_with_both_signatures_over_this_daemon_and_key() {
        let daemon = daemon();
        let mut seed = [0x44; 32];
        let identity = DaemonIdentitySigningKey::from_seed(&mut seed.clone()).unwrap();
        let p256 = SoftwareP256SigningKey::from_seed(&seed).unwrap();
        seed.zeroize();
        let statement =
            secret_delivery_key_statement("daemon-1", daemon.encapsulation_key()).unwrap();
        let signature = identity
            .sign_with_context(SECRET_DELIVERY_KEY_CONTEXT, &statement, [5; 32])
            .unwrap();
        let p256_signature = p256
            .sign_digest(&daemon_p256_digest(SECRET_DELIVERY_KEY_CONTEXT, &statement))
            .unwrap();
        let verify = |id: &str, key: &[u8], signature: &[u8], p256_signature: &[u8]| {
            verify_secret_delivery_key(
                identity.public_key(),
                &p256.public_key(),
                id,
                key,
                signature,
                p256_signature,
            )
        };
        assert!(
            verify(
                "daemon-1",
                daemon.encapsulation_key(),
                &signature,
                &p256_signature
            )
            .is_ok()
        );
        assert!(
            verify(
                "daemon-2",
                daemon.encapsulation_key(),
                &signature,
                &p256_signature
            )
            .is_err()
        );
        let other = SecretDeliveryKey::from_seed(&mut [8; ML_KEM_KEYGEN_SEED_BYTES]).unwrap();
        assert!(
            verify(
                "daemon-1",
                other.encapsulation_key(),
                &signature,
                &p256_signature
            )
            .is_err()
        );
        assert!(verify("daemon-1", daemon.encapsulation_key(), &signature, &[0; 64]).is_err());
        let mut bad = signature;
        bad[0] ^= 1;
        assert!(
            verify(
                "daemon-1",
                daemon.encapsulation_key(),
                &bad,
                &p256_signature
            )
            .is_err()
        );
        assert!(verify("daemon-1", &[0; 12], &signature, &p256_signature).is_err());
    }

    /// The values `packages/shared/test-vectors/secret-delivery.json` pins.
    fn vector_values() -> serde_json::Value {
        use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
        let daemon = daemon();
        let seed = [0x44; 32];
        let identity = DaemonIdentitySigningKey::from_seed(&mut seed.clone()).unwrap();
        let p256 = SoftwareP256SigningKey::from_seed(&seed).unwrap();
        let statement =
            secret_delivery_key_statement("daemon-1", daemon.encapsulation_key()).unwrap();
        let signature = identity
            .sign_with_context(SECRET_DELIVERY_KEY_CONTEXT, &statement, [5; 32])
            .unwrap();
        let p256_signature = p256
            .sign_digest(&daemon_p256_digest(SECRET_DELIVERY_KEY_CONTEXT, &statement))
            .unwrap();
        let sealed = seal_secret_delivery(
            daemon.encapsulation_key(),
            "daemon-1",
            &CHALLENGE,
            SECRETS,
            [9; 32],
        )
        .unwrap();
        serde_json::json!({
            "daemonId": "daemon-1",
            "deliveryKeySeed": URL_SAFE_NO_PAD.encode([7u8; ML_KEM_KEYGEN_SEED_BYTES]),
            "identityPublicKey": URL_SAFE_NO_PAD.encode(identity.public_key()),
            "identityP256PublicKey": URL_SAFE_NO_PAD.encode(p256.public_key()),
            "publicKey": URL_SAFE_NO_PAD.encode(daemon.encapsulation_key()),
            "signature": URL_SAFE_NO_PAD.encode(signature),
            "p256Signature": URL_SAFE_NO_PAD.encode(p256_signature),
            "challenge": URL_SAFE_NO_PAD.encode(CHALLENGE),
            "plaintext": std::str::from_utf8(SECRETS).unwrap(),
            "sealed": URL_SAFE_NO_PAD.encode(&sealed),
        })
    }

    #[test]
    fn the_typescript_vector_is_what_this_code_derives_and_opens() {
        use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../shared/test-vectors/secret-delivery.json"
        );
        // Rewrites the vector from this code; the next build compares against it.
        if std::env::var_os("MERKUR_WRITE_SECRET_DELIVERY_VECTOR").is_some() {
            let mut text = serde_json::to_string_pretty(&vector_values()).unwrap();
            text.push('\n');
            std::fs::write(path, text).unwrap();
        }
        let vector: serde_json::Value = serde_json::from_str(include_str!(
            "../../shared/test-vectors/secret-delivery.json"
        ))
        .unwrap();
        assert_eq!(vector, vector_values());
        let sealed = URL_SAFE_NO_PAD
            .decode(vector["sealed"].as_str().unwrap())
            .unwrap();
        assert_eq!(
            &**daemon().open(&sealed, "daemon-1", &CHALLENGE).unwrap(),
            vector["plaintext"].as_str().unwrap().as_bytes()
        );
    }

    #[test]
    fn a_wrong_length_seed_is_refused_and_still_wiped() {
        let mut short = [3; 12];
        assert!(SecretDeliveryKey::from_seed(&mut short).is_err());
        assert_eq!(short, [0; 12]);
    }
}
