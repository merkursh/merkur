//! User-authorization records: hostile input from the browser and the server.
//! Every record is canonical JSON whose base64url fields have one spelling, so
//! an accepted record is exactly the bytes its own encoder writes.
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use merkur_authorization::*;

mod seeds {
    include!("seeds.rs");
}

const VECTORS: &str =
    include_str!("../../packages/shared/test-vectors/user-authorization-mldsa87.json");

fn vectors() -> serde_json::Value {
    serde_json::from_str(VECTORS).expect("the committed vector file")
}

fn text(vectors: &serde_json::Value, key: &str) -> String {
    vectors[key].as_str().expect("a vector string").to_string()
}

fn certificate() -> DelegationCertificate {
    serde_json::from_value(vectors()["certificate"].clone()).expect("the vector certificate")
}

fn binding() -> DaemonBinding {
    serde_json::from_value(vectors()["daemonBinding"].clone()).expect("the vector binding")
}

fn link_claim() -> LinkPublicClaim {
    let vectors = vectors();
    LinkPublicClaim {
        link_claim_id: "vector-link-claim".into(),
        daemon_id: "vector-daemon".into(),
        daemon_identity_public_key: text(&vectors, "daemonIdentityPublicKey"),
        daemon_identity_p256_public_key: text(&vectors, "daemonIdentityP256PublicKey"),
        daemon_identity_key_commitment: text(&vectors, "daemonIdentityKeyCommitment"),
        name: "workstation".into(),
        platform: "darwin-arm64".into(),
        identity_seal_backend: DaemonIdentitySealBackend::Hardware,
        claim_commitment: encode(&[0x5c; HASH_BYTES]),
    }
}

fn link_approval() -> LinkApproval {
    let vectors = vectors();
    LinkApproval::create(
        LinkApprovalPayload {
            link_claim_id: "vector-link-claim".into(),
            claim_commitment: encode(&[0x5c; HASH_BYTES]),
            user_root_public_key: text(&vectors, "rootPublicKey"),
            root_epoch: 1,
            daemon_binding: binding(),
        },
        &[3; NONCE_BYTES],
        &[4; SEED_BYTES],
    )
    .expect("a valid approval")
}

fn account_deletion() -> AccountDeletionStatement {
    AccountDeletionStatement {
        user_id: "vector-user".into(),
        root_key_commitment: certificate().root_key_commitment,
        root_epoch: 2,
        issued_at: 1_800_000_000_000,
        nonce: encode(&[9; NONCE_BYTES]),
        signature: encode(&[7; SIGNATURE_BYTES]),
    }
}

fn revocation() -> RevocationStatement {
    serde_json::from_value(vectors()["revocation"].clone()).expect("the vector revocation")
}

fn capability_json(iat: u64, e: u64) -> String {
    let payload = SessionCapabilityPayload {
        u: "vector-user".into(),
        g: "vector-delegation".into(),
        b: "node-1".into(),
        d: "vector-daemon".into(),
        s: "session-1".into(),
        k: encode(&[7; HASH_BYTES]),
        q: encode(&[8; HASH_BYTES]),
        iat,
        e,
    };
    serde_json::to_string(&payload).expect("a payload serializes")
}

/// `R::parse` accepts exactly the canonical JSON `to_json` writes for `R`: the
/// record re-serializes to its input, and reading that again gives it back.
macro_rules! canonical_record {
    ($json:expr, $record:ty) => {
        if let Ok(record) = <$record>::parse($json) {
            assert_eq!(record.to_json(), $json, stringify!($record));
            assert_eq!(<$record>::parse(&record.to_json()).as_ref(), Ok(&record));
        }
    };
}

fn check_records(bytes: &[u8]) {
    let Ok(json) = std::str::from_utf8(bytes) else {
        return;
    };
    canonical_record!(json, DelegationCertificate);
    canonical_record!(json, DaemonBinding);
    canonical_record!(json, RevocationStatement);
    canonical_record!(json, AccountDeletionStatement);
    canonical_record!(json, LinkPublicClaim);
    canonical_record!(json, LinkApproval);
    if let Ok(certificate) = DelegationCertificate::parse(json) {
        assert!(certificate.validate().is_ok());
        assert_eq!(
            decode_exact::<PUBLIC_KEY_BYTES>(&certificate.delegate_public_key, "key")
                .map(|key| encode(&key)),
            Ok(certificate.delegate_public_key.clone())
        );
        assert_eq!(
            certificate.expires_at - certificate.issued_at,
            DELEGATION_LIFETIME_MS
        );
        assert!(certificate.expires_at <= MAX_SAFE_INTEGER && certificate.root_epoch >= 1);
    }
    if let Ok(statement) = RevocationStatement::parse(json) {
        assert!(!statement.targets.is_empty() && statement.targets.len() <= 32);
        assert!(
            statement
                .targets
                .windows(2)
                .all(|pair| pair[0].delegation_id < pair[1].delegation_id)
        );
    }
    if let Ok(claim) = LinkPublicClaim::parse(json) {
        // The commitment ties the claim to its own keys.
        let public_key = decode_len(&claim.daemon_identity_public_key, PUBLIC_KEY_BYTES, "key")
            .expect("validated");
        let p256 = decode_len(
            &claim.daemon_identity_p256_public_key,
            P256_PUBLIC_KEY_BYTES,
            "key",
        )
        .expect("validated");
        assert_eq!(
            daemon_identity_key_commitment(&public_key, &p256),
            Ok(claim.daemon_identity_key_commitment.clone())
        );
    }
}

fn check_capability(bytes: &[u8]) {
    // The segment as sent, and the input as the JSON inside a segment.
    let segments = [
        std::str::from_utf8(bytes).ok().map(str::to_owned),
        Some(encode(bytes)),
    ];
    for segment in segments.into_iter().flatten() {
        let Ok(capability) = parse_session_capability(&segment) else {
            continue;
        };
        let payload = &capability.payload;
        assert_eq!(
            encode(&serde_json::to_vec(payload).expect("serializes")),
            segment
        );
        assert_eq!(encode(&capability.daemon_identity_key_hash), payload.k);
        assert_eq!(encode(&capability.request_commitment), payload.q);
        assert!(
            payload.e > payload.iat
                && payload.e - payload.iat <= SESSION_CAPABILITY_MAX_LIFETIME_MS
        );
        for id in [&payload.u, &payload.g, &payload.b, &payload.d, &payload.s] {
            assert!(require_id(id, "id").is_ok());
        }
    }
}

fn check_link_code(bytes: &[u8]) {
    let Ok(code) = std::str::from_utf8(bytes) else {
        return;
    };
    if let Ok((id, secret)) = parse_link_code(code) {
        assert_eq!(format_link_code(&id, &secret).as_deref(), Ok(code));
    }
}

/// `decode_len` is the strict, canonical decoder: it agrees with the base64
/// crate's strict decode followed by a re-encode check (an empty field is
/// never one), and `encode` output always reads back.
fn check_base64url(bytes: &[u8]) {
    let expected = usize::from(bytes.first().copied().unwrap_or(0));
    let value = String::from_utf8_lossy(bytes.get(1..).unwrap_or_default());
    let decoded = decode_len(&value, expected, "field");
    let reference = URL_SAFE_NO_PAD
        .decode(value.as_bytes())
        .ok()
        .filter(|decoded| {
            !value.is_empty() && decoded.len() == expected && encode(decoded) == value
        });
    assert_eq!(decoded.as_ref().ok(), reference.as_ref());
    if let Ok(decoded) = &decoded {
        assert_eq!(value.len(), encoded_len(expected));
        assert_eq!(encode(decoded), value);
    }
    if expected == 32 {
        assert_eq!(
            decode_exact::<32>(&value, "field").ok().map(Vec::from),
            decoded.clone().ok()
        );
    }
    let raw = bytes.get(1..).unwrap_or_default();
    assert_eq!(encoded_len(raw.len()), encode(raw).len());
    if !raw.is_empty() {
        assert_eq!(
            decode_len(&encode(raw), raw.len(), "field").as_deref(),
            Ok(raw)
        );
    }
}

#[test]
fn fuzz_authorization_records() {
    let seeds = vec![
        ("encoder-delegation", certificate().to_json().into_bytes()),
        ("encoder-daemon-binding", binding().to_json().into_bytes()),
        ("encoder-revocation", revocation().to_json().into_bytes()),
        (
            "encoder-account-deletion",
            account_deletion().to_json().into_bytes(),
        ),
        ("encoder-link-claim", link_claim().to_json().into_bytes()),
        (
            "encoder-link-approval",
            link_approval().to_json().into_bytes(),
        ),
    ];
    seeds::persist(&seeds);
    for (name, seed) in &seeds {
        check_records(seed);
        let json = std::str::from_utf8(seed).expect("JSON text");
        let accepted = DelegationCertificate::parse(json).is_ok()
            || DaemonBinding::parse(json).is_ok()
            || RevocationStatement::parse(json).is_ok()
            || AccountDeletionStatement::parse(json).is_ok()
            || LinkPublicClaim::parse(json).is_ok()
            || LinkApproval::parse(json).is_ok();
        assert!(accepted, "{name}");
    }
    bolero::check!()
        .with_max_len(16 * 1024)
        .for_each(check_records);
}

#[test]
fn fuzz_session_capability() {
    let seeds = vec![
        (
            "encoder-capability-json",
            capability_json(1_000, 61_000).into_bytes(),
        ),
        (
            "encoder-capability-segment",
            encode(capability_json(5, 300_005).as_bytes()).into_bytes(),
        ),
    ];
    seeds::persist(&seeds);
    for (_, seed) in &seeds {
        check_capability(seed);
    }
    assert!(parse_session_capability(&encode(capability_json(1_000, 61_000).as_bytes())).is_ok());
    bolero::check!()
        .with_max_len(2048)
        .for_each(check_capability);
}

#[test]
fn fuzz_link_code_and_base64url() {
    let seeds = vec![
        (
            "encoder-link-code",
            format_link_code("vector-link-claim", &[4; SEED_BYTES])
                .expect("a code")
                .into_bytes(),
        ),
        (
            "encoder-base64url-32",
            [&[32u8][..], encode(&[0xa5; 32]).as_bytes()].concat(),
        ),
        (
            "encoder-base64url-1",
            [&[1u8][..], encode(&[0xff]).as_bytes()].concat(),
        ),
        (
            "encoder-base64url-64",
            [&[64u8][..], encode(&[0x0f; 64]).as_bytes()].concat(),
        ),
    ];
    seeds::persist(&seeds);
    let check = |bytes: &[u8]| {
        check_link_code(bytes);
        check_base64url(bytes);
    };
    for (_, seed) in &seeds {
        check(seed);
    }
    assert!(parse_link_code(std::str::from_utf8(&seeds[0].1).expect("text")).is_ok());
    bolero::check!().with_max_len(512).for_each(check);
}
