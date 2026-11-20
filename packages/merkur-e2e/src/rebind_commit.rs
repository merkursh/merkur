//! Authenticate final-flight admission and reconcile an uncertain key cut.

use sha2::{Digest, Sha512};

use crate::hybrid::{BinaryTranscript, SessionCryptoError, has_domain, require_nonempty};
use crate::rebind::{rebind_mac, verify_rebind_mac};

const REQUEST: &[u8] = b"merkur-rebind-reconcile/request";
const REQUEST_MAC: &[u8] = b"merkur-rebind-reconcile/request-mac\0";
const RESPONSE_MAC: &[u8] = b"merkur-rebind-reconcile/response-mac\0";
const FINAL_MAC: &[u8] = b"merkur-rebind-final/mac\0";

/// Extract the exact attempt from the canonical reconciliation request. A
/// delayed, valid incumbent answer has no authority over a later attempt.
pub(crate) fn reconciliation_attempt(request: &[u8]) -> Option<[u8; 64]> {
    let mut fields = request.strip_prefix(REQUEST)?.strip_prefix(&[0])?;
    let mut attempt = None;
    for tag in 1..=7 {
        let (&actual, rest) = fields.split_first()?;
        if actual != tag || rest.len() < 8 {
            return None;
        }
        let len = usize::try_from(u64::from_be_bytes(rest[..8].try_into().ok()?)).ok()?;
        let body = rest.get(8..)?;
        let value = body.get(..len)?;
        fields = body.get(len..)?;
        if (tag <= 3 && value.is_empty())
            || (tag == 4 && len != 64)
            || (tag == 5 && len != 8)
            || (tag == 6 && len != 64)
            || (tag == 7 && len != 32)
        {
            return None;
        }
        if tag == 6 {
            attempt = Some(value.try_into().ok()?);
        }
    }
    if fields.is_empty() { attempt } else { None }
}

pub fn build_rebind_reconciliation(
    session: &str,
    browser: &str,
    daemon: &str,
    lineage: &[u8; 64],
    counter: u64,
    attempt: &[u8; 64],
    nonce: &[u8; 32],
) -> Result<Vec<u8>, SessionCryptoError> {
    require_nonempty("session", session.as_bytes())?;
    require_nonempty("browser", browser.as_bytes())?;
    require_nonempty("daemon", daemon.as_bytes())?;
    let mut t = BinaryTranscript::new(REQUEST);
    t.field(1, session.as_bytes());
    t.field(2, browser.as_bytes());
    t.field(3, daemon.as_bytes());
    t.field(4, lineage);
    t.field(5, &counter.to_be_bytes());
    t.field(6, attempt);
    t.field(7, nonce);
    Ok(t.finish())
}

pub fn compute_rebind_reconciliation_mac(
    secret: &[u8; 64],
    request: &[u8],
) -> Result<[u8; 64], SessionCryptoError> {
    if !has_domain(request, REQUEST) {
        return Err(SessionCryptoError::InvalidTranscript);
    }
    rebind_mac(secret, REQUEST_MAC, request)
}

pub fn verify_rebind_reconciliation_mac(
    secret: &[u8; 64],
    request: &[u8],
    mac: &[u8],
) -> Result<(), SessionCryptoError> {
    if !has_domain(request, REQUEST) {
        return Err(SessionCryptoError::InvalidTranscript);
    }
    verify_rebind_mac(secret, REQUEST_MAC, request, mac)
}

fn response(request: &[u8], counter: u64) -> Result<Vec<u8>, SessionCryptoError> {
    if !has_domain(request, REQUEST) {
        return Err(SessionCryptoError::InvalidTranscript);
    }
    let mut t = BinaryTranscript::new(b"merkur-rebind-reconcile/response");
    t.field(1, &Sha512::digest(request));
    t.field(2, &counter.to_be_bytes());
    Ok(t.finish())
}

pub fn compute_rebind_reconciliation_response_mac(
    secret: &[u8; 64],
    request: &[u8],
    counter: u64,
) -> Result<[u8; 64], SessionCryptoError> {
    rebind_mac(secret, RESPONSE_MAC, &response(request, counter)?)
}

pub fn verify_rebind_reconciliation_response_mac(
    secret: &[u8; 64],
    request: &[u8],
    counter: u64,
    mac: &[u8],
) -> Result<(), SessionCryptoError> {
    verify_rebind_mac(secret, RESPONSE_MAC, &response(request, counter)?, mac)
}

const JOIN: &[u8] = b"merkur-rebind-join/request";
const JOIN_MAC: &[u8] = b"merkur-rebind-join/request-mac\0";
const JOINED_MAC: &[u8] = b"merkur-rebind-join/response-mac\0";

/// A join of candidate `nonce` to generation `counter`, which another carrier
/// committed. The nonce is the routing nonce the edge forwards for the
/// candidate, so a join captured on one candidate selects no other.
pub fn build_rebind_join(
    session: &str,
    browser: &str,
    daemon: &str,
    lineage: &[u8; 64],
    counter: u64,
    nonce: &[u8; 32],
) -> Result<Vec<u8>, SessionCryptoError> {
    require_nonempty("session", session.as_bytes())?;
    require_nonempty("browser", browser.as_bytes())?;
    require_nonempty("daemon", daemon.as_bytes())?;
    let mut t = BinaryTranscript::new(JOIN);
    t.field(1, session.as_bytes());
    t.field(2, browser.as_bytes());
    t.field(3, daemon.as_bytes());
    t.field(4, lineage);
    t.field(5, &counter.to_be_bytes());
    t.field(6, nonce);
    Ok(t.finish())
}

fn joined(request: &[u8]) -> Result<Vec<u8>, SessionCryptoError> {
    if !has_domain(request, JOIN) {
        return Err(SessionCryptoError::InvalidTranscript);
    }
    let mut t = BinaryTranscript::new(b"merkur-rebind-join/response");
    t.field(1, &Sha512::digest(request));
    Ok(t.finish())
}

pub fn compute_rebind_join_mac(
    secret: &[u8; 64],
    request: &[u8],
) -> Result<[u8; 64], SessionCryptoError> {
    if !has_domain(request, JOIN) {
        return Err(SessionCryptoError::InvalidTranscript);
    }
    rebind_mac(secret, JOIN_MAC, request)
}

pub fn verify_rebind_join_mac(
    secret: &[u8; 64],
    request: &[u8],
    mac: &[u8],
) -> Result<(), SessionCryptoError> {
    if !has_domain(request, JOIN) {
        return Err(SessionCryptoError::InvalidTranscript);
    }
    verify_rebind_mac(secret, JOIN_MAC, request, mac)
}

pub fn compute_rebind_joined_mac(
    secret: &[u8; 64],
    request: &[u8],
) -> Result<[u8; 64], SessionCryptoError> {
    rebind_mac(secret, JOINED_MAC, &joined(request)?)
}

pub fn verify_rebind_joined_mac(
    secret: &[u8; 64],
    request: &[u8],
    mac: &[u8],
) -> Result<(), SessionCryptoError> {
    verify_rebind_mac(secret, JOINED_MAC, &joined(request)?, mac)
}

fn final_transcript(attempt: &[u8; 64], message: &[u8]) -> Vec<u8> {
    let mut t = BinaryTranscript::new(b"merkur-rebind-final");
    t.field(1, attempt);
    t.field(2, message);
    t.finish()
}

pub fn compute_rebind_final_mac(
    secret: &[u8; 64],
    attempt: &[u8; 64],
    message: &[u8],
) -> Result<[u8; 64], SessionCryptoError> {
    rebind_mac(secret, FINAL_MAC, &final_transcript(attempt, message))
}

pub fn verify_rebind_final_mac(
    secret: &[u8; 64],
    attempt: &[u8; 64],
    message: &[u8],
    mac: &[u8],
) -> Result<(), SessionCryptoError> {
    verify_rebind_mac(secret, FINAL_MAC, &final_transcript(attempt, message), mac)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A reconciliation request spelled field by field, so each field's tag,
    /// length and value can be bent on its own.
    fn spelled(fields: &[(u8, Vec<u8>)]) -> Vec<u8> {
        let mut out = REQUEST.to_vec();
        out.push(0);
        for (tag, value) in fields {
            out.push(*tag);
            out.extend_from_slice(&(value.len() as u64).to_be_bytes());
            out.extend_from_slice(value);
        }
        out
    }

    fn canonical_fields() -> Vec<(u8, Vec<u8>)> {
        vec![
            (1, b"s".to_vec()),
            (2, b"b".to_vec()),
            (3, b"d".to_vec()),
            (4, vec![3; 64]),
            (5, 7u64.to_be_bytes().to_vec()),
            (6, vec![9; 64]),
            (7, vec![4; 32]),
        ]
    }

    #[test]
    fn the_attempt_is_read_only_from_a_canonical_request() {
        let request =
            build_rebind_reconciliation("s", "b", "d", &[3; 64], 7, &[9; 64], &[4; 32]).unwrap();
        assert_eq!(request, spelled(&canonical_fields()));
        assert_eq!(reconciliation_attempt(&request), Some([9; 64]));
        let other =
            build_rebind_reconciliation("s", "b", "d", &[3; 64], 7, &[8; 64], &[4; 32]).unwrap();
        assert_eq!(reconciliation_attempt(&other), Some([8; 64]));

        // Every truncation and any trailing byte is refused.
        for cut in 0..request.len() {
            assert_eq!(
                reconciliation_attempt(&request[..cut]),
                None,
                "cut at {cut}"
            );
        }
        let mut trailing = request.clone();
        trailing.push(0);
        assert_eq!(reconciliation_attempt(&trailing), None);

        // The domain and its separator are exact.
        let mut domain = request.clone();
        domain[0] ^= 1;
        assert_eq!(reconciliation_attempt(&domain), None);
        let mut separator = request.clone();
        separator[REQUEST.len()] = 1;
        assert_eq!(reconciliation_attempt(&separator), None);

        for index in 0..7 {
            // A field under another tag.
            let mut fields = canonical_fields();
            fields[index].0 = if index == 6 { 1 } else { fields[index].0 + 1 };
            assert_eq!(
                reconciliation_attempt(&spelled(&fields)),
                None,
                "tag {index}"
            );
            // A field one byte longer or shorter, and an empty one.
            for change in [1isize, -1] {
                let mut fields = canonical_fields();
                let value = &mut fields[index].1;
                if change > 0 {
                    value.push(0);
                } else {
                    value.pop();
                }
                let refused = reconciliation_attempt(&spelled(&fields)).is_none();
                // A one-byte name stays a valid (non-empty) string when grown.
                assert!(
                    refused || (index < 3 && change > 0),
                    "length {index} {change}"
                );
            }
            let mut fields = canonical_fields();
            fields[index].1.clear();
            assert_eq!(
                reconciliation_attempt(&spelled(&fields)),
                None,
                "empty {index}"
            );
        }

        // A declared length past the end is refused, not trusted.
        let mut lying = request;
        let length = REQUEST.len() + 2;
        lying[length..length + 8].copy_from_slice(&u64::MAX.to_be_bytes());
        assert_eq!(reconciliation_attempt(&lying), None);
    }

    #[test]
    fn a_reconciliation_proof_binds_its_secret_request_and_domain() {
        let secret = [1; 64];
        let request =
            build_rebind_reconciliation("s", "b", "d", &[3; 64], 7, &[2; 64], &[4; 32]).unwrap();
        let proof = compute_rebind_reconciliation_mac(&secret, &request).unwrap();
        verify_rebind_reconciliation_mac(&secret, &request, &proof).unwrap();
        assert!(verify_rebind_reconciliation_mac(&[2; 64], &request, &proof).is_err());
        let mut forged = proof;
        forged[63] ^= 1;
        assert!(verify_rebind_reconciliation_mac(&secret, &request, &forged).is_err());
        let mut other = request.clone();
        let last = other.len() - 1;
        other[last] ^= 1;
        assert!(verify_rebind_reconciliation_mac(&secret, &other, &proof).is_err());
        assert_eq!(
            verify_rebind_reconciliation_mac(&secret, b"merkur-rebind-final\0", &proof),
            Err(SessionCryptoError::InvalidTranscript)
        );
        assert_eq!(
            compute_rebind_reconciliation_mac(&secret, b"not a request"),
            Err(SessionCryptoError::InvalidTranscript)
        );
        // The request MAC is not the response MAC: the two directions differ.
        let answer = compute_rebind_reconciliation_response_mac(&secret, &request, 7).unwrap();
        assert_ne!(answer, proof);
    }
    #[test]
    fn commit_proofs_bind_attempt_direction_nonce_and_generation() {
        let secret = [1; 64];
        let attempt = [2; 64];
        let request =
            build_rebind_reconciliation("s", "b", "d", &[3; 64], 7, &attempt, &[4; 32]).unwrap();
        let proof = compute_rebind_reconciliation_mac(&secret, &request).unwrap();
        verify_rebind_reconciliation_mac(&secret, &request, &proof).unwrap();
        assert!(verify_rebind_reconciliation_response_mac(&secret, &request, 7, &proof).is_err());
        let answer = compute_rebind_reconciliation_response_mac(&secret, &request, 8).unwrap();
        verify_rebind_reconciliation_response_mac(&secret, &request, 8, &answer).unwrap();
        assert!(verify_rebind_reconciliation_response_mac(&secret, &request, 7, &answer).is_err());
        let other =
            build_rebind_reconciliation("s", "b", "d", &[3; 64], 7, &attempt, &[5; 32]).unwrap();
        assert!(verify_rebind_reconciliation_response_mac(&secret, &other, 8, &answer).is_err());
        let final_mac = compute_rebind_final_mac(&secret, &attempt, b"msg3").unwrap();
        verify_rebind_final_mac(&secret, &attempt, b"msg3", &final_mac).unwrap();
        assert!(verify_rebind_final_mac(&secret, &[3; 64], b"msg3", &final_mac).is_err());
        assert!(verify_rebind_final_mac(&secret, &attempt, b"forged", &final_mac).is_err());
    }

    #[test]
    fn a_join_binds_its_secret_generation_and_candidate_nonce() {
        let secret = [1; 64];
        let request = build_rebind_join("s", "b", "d", &[3; 64], 8, &[4; 32]).unwrap();
        let proof = compute_rebind_join_mac(&secret, &request).unwrap();
        verify_rebind_join_mac(&secret, &request, &proof).unwrap();
        assert!(verify_rebind_join_mac(&[2; 64], &request, &proof).is_err());
        // Another candidate's nonce, or another generation, is another join.
        let other = build_rebind_join("s", "b", "d", &[3; 64], 8, &[5; 32]).unwrap();
        assert!(verify_rebind_join_mac(&secret, &other, &proof).is_err());
        let later = build_rebind_join("s", "b", "d", &[3; 64], 9, &[4; 32]).unwrap();
        assert!(verify_rebind_join_mac(&secret, &later, &proof).is_err());
        // Neither direction's proof stands for the other, nor for a reconcile.
        let answer = compute_rebind_joined_mac(&secret, &request).unwrap();
        verify_rebind_joined_mac(&secret, &request, &answer).unwrap();
        assert!(verify_rebind_joined_mac(&secret, &request, &proof).is_err());
        assert!(verify_rebind_joined_mac(&secret, &other, &answer).is_err());
        let reconcile =
            build_rebind_reconciliation("s", "b", "d", &[3; 64], 8, &[2; 64], &[4; 32]).unwrap();
        assert_eq!(
            verify_rebind_join_mac(&secret, &reconcile, &proof),
            Err(SessionCryptoError::InvalidTranscript)
        );
    }
}
