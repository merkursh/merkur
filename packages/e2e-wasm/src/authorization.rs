//! ML-DSA-87 and the plain digests behind Merkur's TypeScript authorization
//! records: user-root delegations, daemon bindings, revocations, account
//! deletion, the server's session capability, daemon management proofs, and
//! release and build manifests.
//!
//! The same `merkur-e2e` code the daemon links, so the browser, the server and
//! the daemon sign and verify with one implementation. These calls run on cold
//! paths (sign-in, one per session connect, one per issuance or daemon proof),
//! so they return owned copies rather than lending linear-memory views.

use std::mem::MaybeUninit;

use merkur_e2e::{
    DAEMON_IDENTITY_SEED_BYTES, DAEMON_IDENTITY_SIGNING_RANDOM_BYTES, DaemonIdentitySigningKey,
};
use wasm_bindgen::prelude::*;
use zeroize::{Zeroize, Zeroizing};

/// An expanded ML-DSA-87 signing key held only in linear memory.
///
/// The 4,896-byte secret never becomes a JavaScript value; `free()` drops it,
/// and the core key wipes itself on drop. Callers free it in a `finally`.
#[wasm_bindgen]
pub struct MlDsa87SigningKey {
    key: MaybeUninit<DaemonIdentitySigningKey>,
    populated: bool,
}

#[wasm_bindgen]
impl MlDsa87SigningKey {
    /// Expands a 32-byte FIPS 204 seed. The caller's seed is copied, not
    /// consumed: the browser keeps seeds sealed in its vault and derives the
    /// key again for each signature.
    #[wasm_bindgen(js_name = fromSeed)]
    pub fn from_seed(seed: &[u8]) -> Result<MlDsa87SigningKey, JsError> {
        let mut copy = Zeroizing::new([0u8; DAEMON_IDENTITY_SEED_BYTES]);
        if seed.len() != DAEMON_IDENTITY_SEED_BYTES {
            return Err(JsError::new("ML-DSA-87 seed must be exactly 32 bytes"));
        }
        copy.copy_from_slice(seed);
        let key = DaemonIdentitySigningKey::from_seed(&mut *copy)
            .map_err(|error| JsError::new(&error.to_string()))?;
        Ok(Self {
            key: MaybeUninit::new(key),
            populated: true,
        })
    }

    /// The 2,592-byte verification key, as a copy.
    #[wasm_bindgen(getter, js_name = publicKey)]
    pub fn public_key(&self) -> Vec<u8> {
        self.key().public_key().to_vec()
    }

    /// Hedged FIPS 204 signature under an external context of at most 255
    /// bytes. `randomness` is 32 fresh bytes from the caller; it is copied in,
    /// so tests can pin it.
    pub fn sign(
        &self,
        context: &[u8],
        message: &[u8],
        randomness: &[u8],
    ) -> Result<Vec<u8>, JsError> {
        let randomness: [u8; DAEMON_IDENTITY_SIGNING_RANDOM_BYTES] = randomness
            .try_into()
            .map_err(|_| JsError::new("ML-DSA-87 signing randomness must be exactly 32 bytes"))?;
        self.key()
            .sign_with_context(context, message, randomness)
            .map(|signature| signature.to_vec())
            .map_err(|error| JsError::new(&error.to_string()))
    }
}

impl MlDsa87SigningKey {
    fn key(&self) -> &DaemonIdentitySigningKey {
        if !self.populated {
            wasm_bindgen::throw_str("ML-DSA-87 signer was consumed");
        }
        // SAFETY: only from_seed sets populated, after initializing the slot;
        // take_key clears it before moving the key, under an exclusive borrow.
        unsafe { self.key.assume_init_ref() }
    }

    pub(crate) fn take_key(&mut self) -> Result<DaemonIdentitySigningKey, JsError> {
        if !self.populated {
            return Err(JsError::new("ML-DSA-87 signer was consumed"));
        }
        self.populated = false;
        // SAFETY: populated proved initialization, and clearing it prevents a
        // second read or drop. The mutable WASM borrow keeps this slot in place.
        let key = unsafe { self.key.assume_init_read() };
        // SAFETY: this is exactly the MaybeUninit slot's writable byte range.
        // Wipe it before returning: an owned wasm-bindgen argument would first
        // move the inline key out of its allocation without wiping that copy.
        let source = unsafe {
            std::slice::from_raw_parts_mut(
                self.key.as_mut_ptr().cast::<u8>(),
                std::mem::size_of::<DaemonIdentitySigningKey>(),
            )
        };
        source.zeroize();
        Ok(key)
    }
}

impl Drop for MlDsa87SigningKey {
    fn drop(&mut self) {
        if self.populated {
            // SAFETY: populated means the initialized key has not been moved.
            unsafe { self.key.assume_init_drop() };
        }
    }
}

/// Verifies an ML-DSA-87 signature. Any malformed input is `false`, never an
/// exception: every caller treats a bad length and a bad signature alike.
#[wasm_bindgen(js_name = mlDsa87Verify)]
pub fn ml_dsa87_verify(
    public_key: &[u8],
    context: &[u8],
    message: &[u8],
    signature: &[u8],
) -> bool {
    merkur_e2e::verify_ml_dsa87(public_key, context, message, signature).is_ok()
}

/// Whether the daemon identity announced `encapsulation_key` as its secret
/// delivery key: both identity signatures over `len||daemon_id || key`, and a
/// valid ML-KEM-1024 key. Any malformed input is `false`.
#[wasm_bindgen(js_name = verifySecretDeliveryKey)]
pub fn verify_secret_delivery_key(
    identity_public_key: &[u8],
    p256_public_key: &[u8],
    daemon_id: &str,
    encapsulation_key: &[u8],
    signature: &[u8],
    p256_signature: &[u8],
) -> bool {
    merkur_e2e::verify_secret_delivery_key(
        identity_public_key,
        p256_public_key,
        daemon_id,
        encapsulation_key,
        signature,
        p256_signature,
    )
    .is_ok()
}

/// Seals a box's environment to its daemon's verified delivery key, for that
/// daemon and the challenge it announced. `randomness` is 32 fresh bytes, wiped.
#[wasm_bindgen(js_name = sealSecretDelivery)]
pub fn seal_secret_delivery(
    encapsulation_key: &[u8],
    daemon_id: &str,
    challenge: &[u8],
    plaintext: &[u8],
    randomness: &mut [u8],
) -> Result<Vec<u8>, JsError> {
    let copied: Result<[u8; merkur_e2e::ML_KEM_ENCAPS_RANDOM_BYTES], _> = (*randomness).try_into();
    randomness.zeroize();
    let randomness = Zeroizing::new(copied.map_err(|_wrong_length| {
        JsError::new("secret delivery randomness must be exactly 32 bytes")
    })?);
    let challenge: &[u8; merkur_e2e::SECRET_DELIVERY_CHALLENGE_BYTES] =
        challenge.try_into().map_err(|_wrong_length| {
            JsError::new("secret delivery challenge must be exactly 32 bytes")
        })?;
    merkur_e2e::seal_secret_delivery(
        encapsulation_key,
        daemon_id,
        challenge,
        plaintext,
        *randomness,
    )
    .map_err(|error| JsError::new(&error.to_string()))
}

#[wasm_bindgen]
pub fn sha256(message: &[u8]) -> Vec<u8> {
    merkur_e2e::sha256(message).to_vec()
}

#[wasm_bindgen]
pub fn sha512(message: &[u8]) -> Vec<u8> {
    merkur_e2e::sha512(message).to_vec()
}

#[wasm_bindgen(js_name = hmacSha512)]
pub fn hmac_sha512(key: &[u8], message: &[u8]) -> Result<Vec<u8>, JsError> {
    merkur_e2e::hmac_sha512(key, message)
        .map(|mac| mac.to_vec())
        .map_err(|error| JsError::new(&error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signer_transfer_wipes_the_source_storage() {
        let mut signer = MlDsa87SigningKey::from_seed(&[2; 32]).unwrap();
        let public_key = signer.public_key();
        let signature = signer.sign(b"transfer", b"session", &[3; 32]).unwrap();
        let moved = signer.take_key().unwrap();
        assert_eq!(moved.public_key().as_slice(), public_key);
        assert_eq!(
            moved
                .sign_with_context(b"transfer", b"session", [3; 32])
                .unwrap()
                .as_slice(),
            signature
        );
        assert!(!signer.populated);
        // SAFETY: take_key initialized every byte of the slot with zero.
        let source = unsafe {
            std::slice::from_raw_parts(
                signer.key.as_ptr().cast::<u8>(),
                std::mem::size_of::<DaemonIdentitySigningKey>(),
            )
        };
        assert!(source.iter().all(|byte| *byte == 0));
        println!(
            "key_bytes={} wrapper_bytes={}",
            std::mem::size_of::<DaemonIdentitySigningKey>(),
            std::mem::size_of::<MlDsa87SigningKey>()
        );
    }
}
