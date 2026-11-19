//! Channel `0x00` signaling JSON, which the edge forwards from peers it never
//! authenticates: what a client sends the dataplane and what the dataplane
//! sends back. A module of `wire.rs`, so it shares that harness's seeds.
use std::net::{IpAddr, Ipv4Addr, SocketAddr};

use merkur_authorization::{DelegationCertificate, decode_len, encode};
use merkur_wire::signaling::*;
use merkur_wire::traversal::{Binding, Candidate, Observation, Offer, Snapshot};

use super::seeds;

const VECTORS: &str =
    include_str!("../../packages/shared/test-vectors/user-authorization-mldsa87.json");

fn b64(byte: u8, len: usize) -> String {
    encode(&vec![byte; len])
}

fn certificate() -> Box<DelegationCertificate> {
    let vectors: serde_json::Value = serde_json::from_str(VECTORS).expect("the vector file");
    Box::new(
        serde_json::from_value(vectors["certificate"].clone()).expect("the vector certificate"),
    )
}

/// The field is the one unpadded base64url spelling of exactly `len` bytes.
fn canonical(field: &str, len: usize) {
    let decoded = decode_len(field, len, "field").expect("an admitted field decodes");
    assert_eq!(decoded.len(), len);
    assert_eq!(encode(&decoded), field);
}

/// A Noise message: canonical base64url of 1 to 256 bytes.
fn canonical_noise(field: &str) {
    let decoded =
        decode_len(field, field.len() * 3 / 4, "noise").expect("an admitted message decodes");
    assert!((1..=MAX_NOISE_MESSAGE_BYTES).contains(&decoded.len()));
    assert_eq!(encode(&decoded), field);
}

fn client_fields(signal: &ClientSignal) {
    match signal {
        ClientSignal::SessionAuth(message) => {
            assert!(is_session_id(&message.session_id));
            canonical(&message.client_nonce, SESSION_NONCE_BYTES);
            canonical(&message.encapsulation_key, ML_KEM_ENCAPSULATION_KEY_BYTES);
            canonical(&message.delegation_signature, ML_DSA_87_SIGNATURE_BYTES);
            canonical_noise(&message.noise_msg1);
        }
        ClientSignal::NoiseFinal(message) => {
            canonical_noise(&message.data);
            canonical(&message.mac, SESSION_REBIND_MAC_BYTES);
        }
        ClientSignal::SessionRebind(message) => {
            assert!(is_session_id(&message.session_id) && is_session_id(&message.browser_node_id));
            assert!(message.rebind_counter < MAX_SAFE_INTEGER);
            assert!((1..=MAX_SAFE_INTEGER).contains(&message.attempt));
            canonical(&message.client_nonce, SESSION_NONCE_BYTES);
            canonical(&message.encapsulation_key, ML_KEM_ENCAPSULATION_KEY_BYTES);
            canonical(&message.mac, SESSION_REBIND_MAC_BYTES);
            canonical_noise(&message.noise_msg1);
        }
        ClientSignal::RebindFinal(message) => {
            canonical_noise(&message.data);
            canonical(&message.mac, SESSION_REBIND_MAC_BYTES);
        }
        ClientSignal::SessionRenew(message) => {
            assert!(message.rebind_counter < MAX_SAFE_INTEGER);
            canonical(&message.client_nonce, SESSION_NONCE_BYTES);
            canonical(&message.mac, SESSION_REBIND_MAC_BYTES);
            canonical(&message.delegation_signature, ML_DSA_87_SIGNATURE_BYTES);
        }
        ClientSignal::SessionRebindReconcile(message) => {
            assert!(message.rebind_counter < MAX_SAFE_INTEGER);
            canonical(&message.client_nonce, SESSION_NONCE_BYTES);
            canonical(&message.attempt_digest, 64);
            canonical(&message.mac, SESSION_REBIND_MAC_BYTES);
            canonical(&message.successor_mac, SESSION_REBIND_MAC_BYTES);
        }
        ClientSignal::WebtransportAdmissionDone { mac, .. } => {
            canonical(mac, SESSION_REBIND_MAC_BYTES);
        }
        ClientSignal::WebtransportDirectLost { temp_peer_id, mac } => {
            canonical(mac, SESSION_REBIND_MAC_BYTES);
            let serial = temp_peer_id
                .strip_prefix("wt-pending-")
                .expect("the prefix");
            assert_eq!(
                serial
                    .parse::<u64>()
                    .map(|serial| serial.to_string())
                    .as_deref(),
                Ok(serial)
            );
        }
        ClientSignal::WebtransportOutcome(report) => {
            assert!(report.candidates.len() <= MAX_REPORT_CANDIDATES);
        }
        ClientSignal::DataAttach(claim) | ClientSignal::DataReceived(claim) => {
            assert_eq!(claim.nonce.len(), DATA_ATTACH_NONCE_HEX_CHARS);
        }
        _ => {}
    }
}

fn daemon_fields(signal: &DaemonSignal) {
    match signal {
        DaemonSignal::SessionReady {
            daemon_nonce,
            ciphertext,
            next_expected_input_seq,
            daemon_signature,
            p256_signature,
            noise_msg2,
        } => {
            canonical(daemon_nonce, SESSION_NONCE_BYTES);
            canonical(ciphertext, ML_KEM_CIPHERTEXT_BYTES);
            assert!(
                *next_expected_input_seq >= 1 && *next_expected_input_seq <= u64::from(u32::MAX)
            );
            canonical(daemon_signature, ML_DSA_87_SIGNATURE_BYTES);
            canonical(p256_signature, P256_SIGNATURE_BYTES);
            canonical_noise(noise_msg2);
        }
        DaemonSignal::SessionRebound {
            daemon_nonce,
            ciphertext,
            mac,
            noise_msg2,
            ..
        } => {
            canonical(daemon_nonce, SESSION_NONCE_BYTES);
            canonical(ciphertext, ML_KEM_CIPHERTEXT_BYTES);
            canonical(mac, SESSION_REBIND_MAC_BYTES);
            canonical_noise(noise_msg2);
        }
        DaemonSignal::SessionRebindRefused { mac, .. } => canonical(mac, SESSION_REBIND_MAC_BYTES),
        DaemonSignal::SessionRebindReconciled {
            client_nonce, mac, ..
        } => {
            canonical(client_nonce, SESSION_NONCE_BYTES);
            canonical(mac, SESSION_REBIND_MAC_BYTES);
        }
        DaemonSignal::SessionRenewed {
            client_nonce,
            mac,
            rebind_counter,
            generation_base,
            ..
        } => {
            canonical(client_nonce, SESSION_NONCE_BYTES);
            canonical(mac, SESSION_REBIND_MAC_BYTES);
            assert!(generation_base <= rebind_counter);
        }
        DaemonSignal::WebtransportManifest {
            mac, candidates, ..
        } => {
            canonical(mac, 64);
            assert!(candidates.len() <= MAX_WEBTRANSPORT_OFFER_CANDIDATES);
        }
        DaemonSignal::WebtransportPunch { mac, .. } => canonical(mac, 64),
        _ => {}
    }
}

fn check(bytes: &[u8]) {
    let admitted = ClientSignal::admit(bytes);
    assert_eq!(ClientSignal::parse(bytes), admitted.clone().ok());
    match admitted {
        Ok(signal) => {
            // An admitted signal re-serialises to the one spelling that
            // re-parses to itself, and every bounded field kept its bound.
            assert!(signal.is_valid());
            client_fields(&signal);
            let json = signal.to_json();
            let reparsed =
                ClientSignal::parse(json.as_bytes()).expect("an admitted signal re-parses");
            assert_eq!(reparsed, signal);
            assert_eq!(reparsed.to_json(), json);
        }
        // A refusal reports a session id only when it is one a message could
        // carry, and only for a refused `session_rebind`.
        Err(RefusedEnvelope::SessionRebind {
            session_id: Some(id),
        }) => {
            assert!(is_session_id(&id));
            let text = String::from_utf8_lossy(bytes);
            assert!(text.contains("session_rebind") || text.contains("\\u"));
        }
        Err(_) => {}
    }

    if let Some(signal) = DaemonSignal::parse(bytes) {
        assert!(signal.is_valid());
        daemon_fields(&signal);
        let json = signal.to_json();
        let reparsed = DaemonSignal::parse(json.as_bytes()).expect("an accepted signal re-parses");
        assert_eq!(reparsed, signal);
        assert_eq!(reparsed.to_json(), json);
        if let Some(transcript) = signal.direct_transcript() {
            assert_eq!(reparsed.direct_transcript(), Some(transcript));
        }
    }
}

fn client_seeds() -> Vec<(&'static str, ClientSignal)> {
    let observation = Observation {
        ticket: "t".repeat(55),
        transaction: "x".repeat(16),
        mapped: SocketAddr::from(([198, 51, 100, 7], 40_000)),
        observer: SocketAddr::from(([203, 0, 113, 1], 3478)),
        receipt: "r".repeat(43),
    };
    vec![
        (
            "encoder-session-auth",
            ClientSignal::SessionAuth(SessionAuth {
                session_token: "token".into(),
                session_id: "session-1".into(),
                client_nonce: b64(1, SESSION_NONCE_BYTES),
                encapsulation_key: b64(2, ML_KEM_ENCAPSULATION_KEY_BYTES),
                delegation_certificate: certificate(),
                delegation_signature: b64(3, ML_DSA_87_SIGNATURE_BYTES),
                noise_msg1: b64(4, 32),
            }),
        ),
        (
            "encoder-noise-final",
            ClientSignal::NoiseFinal(NoiseFinal {
                data: b64(5, 64),
                mac: b64(6, 64),
            }),
        ),
        (
            "encoder-session-rebind",
            ClientSignal::SessionRebind(SessionRebind {
                session_id: "session-1".into(),
                browser_node_id: "node-1".into(),
                rebind_counter: 3,
                attempt: 1,
                client_nonce: b64(1, SESSION_NONCE_BYTES),
                encapsulation_key: b64(2, ML_KEM_ENCAPSULATION_KEY_BYTES),
                mac: b64(6, 64),
                noise_msg1: b64(4, 32),
            }),
        ),
        (
            "encoder-rebind-final",
            ClientSignal::RebindFinal(RebindFinal {
                data: b64(5, 64),
                mac: b64(6, 64),
            }),
        ),
        (
            "encoder-session-renew",
            ClientSignal::SessionRenew(SessionRenew {
                session_id: "session-1".into(),
                browser_node_id: "node-1".into(),
                rebind_counter: 3,
                client_nonce: b64(1, SESSION_NONCE_BYTES),
                session_token: "token".into(),
                delegation_certificate: certificate(),
                delegation_signature: b64(3, ML_DSA_87_SIGNATURE_BYTES),
                mac: b64(6, 64),
            }),
        ),
        (
            "encoder-rebind-reconcile",
            ClientSignal::SessionRebindReconcile(SessionRebindReconcile {
                session_id: "session-1".into(),
                browser_node_id: "node-1".into(),
                rebind_counter: 3,
                client_nonce: b64(1, SESSION_NONCE_BYTES),
                attempt_digest: b64(7, 64),
                mac: b64(6, 64),
                successor_mac: b64(8, 64),
            }),
        ),
        (
            "encoder-upgrade-init",
            ClientSignal::WebtransportUpgradeInit(WebtransportUpgradeInit {
                browser_node_id: "node-1".into(),
            }),
        ),
        (
            "encoder-upgrade-proof",
            ClientSignal::WebtransportUpgradeProof(WebtransportUpgradeProof {
                proof_hex: "0a".repeat(64),
            }),
        ),
        (
            "encoder-outcome",
            ClientSignal::WebtransportOutcome(WebtransportOutcome {
                outcome: "selected".into(),
                admission_stage: "ack".into(),
                admission_reason: "none".into(),
                nat_type: "endpoint_independent".into(),
                winner_kind: Some("srflx".into()),
                candidates: vec![CandidateOutcome {
                    kind: "srflx".into(),
                    disposition: "won".into(),
                }],
            }),
        ),
        (
            "encoder-admission-done",
            ClientSignal::WebtransportAdmissionDone {
                generation: 4,
                mac: b64(6, 64),
            },
        ),
        (
            "encoder-direct-lost",
            ClientSignal::WebtransportDirectLost {
                temp_peer_id: "wt-pending-3".into(),
                mac: b64(6, 64),
            },
        ),
        (
            "encoder-network-change",
            ClientSignal::NetworkChange(NetworkChange {
                browser_node_id: "node-1".into(),
            }),
        ),
        ("encoder-pong", ClientSignal::SignalingPong {}),
        (
            "encoder-data-attach",
            ClientSignal::DataAttach(DataClaim {
                lane: DataLane::Interactive,
                nonce: "ab".repeat(16),
            }),
        ),
        (
            "encoder-data-received",
            ClientSignal::DataReceived(DataClaim {
                lane: DataLane::Bulk,
                nonce: "cd".repeat(16),
            }),
        ),
        (
            "encoder-candidates",
            ClientSignal::WebtransportCandidates(Snapshot {
                generation: 2,
                bindings: vec![Binding {
                    id: 1,
                    family: 4,
                    candidates: vec![Candidate {
                        address: observation.mapped,
                        kind: CandidateKind::Srflx,
                        observation,
                    }],
                }],
                mac: "m".repeat(86),
            }),
        ),
    ]
}

fn daemon_seeds() -> Vec<(&'static str, DaemonSignal)> {
    vec![
        (
            "encoder-session-ready",
            DaemonSignal::SessionReady {
                daemon_nonce: b64(1, SESSION_NONCE_BYTES),
                ciphertext: b64(2, ML_KEM_CIPHERTEXT_BYTES),
                next_expected_input_seq: 1,
                daemon_signature: b64(3, ML_DSA_87_SIGNATURE_BYTES),
                p256_signature: b64(4, P256_SIGNATURE_BYTES),
                noise_msg2: b64(5, 96),
            },
        ),
        (
            "encoder-auth-failed",
            DaemonSignal::AuthFailed {
                reason: "expired".into(),
            },
        ),
        (
            "encoder-session-rebound",
            DaemonSignal::SessionRebound {
                daemon_nonce: b64(1, SESSION_NONCE_BYTES),
                ciphertext: b64(2, ML_KEM_CIPHERTEXT_BYTES),
                next_expected_input_seq: 9,
                mac: b64(6, 64),
                noise_msg2: b64(5, 96),
            },
        ),
        (
            "encoder-rebind-refused",
            DaemonSignal::SessionRebindRefused {
                reason: "stale".into(),
                mac: b64(6, 64),
            },
        ),
        (
            "encoder-rebind-reconciled",
            DaemonSignal::SessionRebindReconciled {
                client_nonce: b64(1, 32),
                rebind_counter: 4,
                mac: b64(6, 64),
            },
        ),
        (
            "encoder-session-renewed",
            DaemonSignal::SessionRenewed {
                client_nonce: b64(1, 32),
                rebind_counter: 4,
                accepted: true,
                expires_at_ms: 1_800_000_000_000,
                generation_base: 2,
                mac: b64(6, 64),
            },
        ),
        (
            "encoder-traversal-offer",
            DaemonSignal::WebtransportTraversalOffer(Offer {
                client_generation: 2,
                generation: 3,
                cert_hash: "A".repeat(43) + "=",
                candidates: vec![DirectCandidate {
                    addr: IpAddr::V4(Ipv4Addr::new(198, 51, 100, 9)),
                    port: 4433,
                    kind: CandidateKind::NatMap,
                    scope: CandidateScope::Public,
                    admission: 0,
                }],
                mac: "m".repeat(86),
            }),
        ),
        (
            "encoder-manifest",
            DaemonSignal::WebtransportManifest {
                generation: 5,
                cert_hash: "A".repeat(43) + "=",
                candidates: vec![DirectCandidate {
                    addr: IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20)),
                    port: 4433,
                    kind: CandidateKind::Host4,
                    scope: CandidateScope::Local,
                    admission: 1,
                }],
                nat: NatSignature {
                    public_ip: Some("198.51.100.9".into()),
                    nat_type: NatType::EndpointIndependent,
                    hairpin: true,
                    nat_filtering: NatFiltering::PortDependent,
                },
                browser_address: IpAddr::V4(Ipv4Addr::new(203, 0, 113, 5)),
                punch: PunchState::Pending,
                admission_pending: false,
                mac: b64(9, 64),
            },
        ),
        (
            "encoder-punch",
            DaemonSignal::WebtransportPunch {
                generation: 5,
                outcome: PunchOutcome::Dispatched,
                mac: b64(9, 64),
            },
        ),
        (
            "encoder-upgrade-challenge",
            DaemonSignal::WebtransportUpgradeChallenge {
                nonce_hex: "0f".repeat(32),
                temp_peer_id: "wt-pending-0".into(),
            },
        ),
    ]
}

#[test]
fn fuzz_signaling() {
    let mut seeds = Vec::new();
    for (name, signal) in client_seeds() {
        assert!(signal.is_valid(), "{name}");
        seeds.push((name, signal.to_json().into_bytes()));
    }
    for (name, signal) in daemon_seeds() {
        assert!(signal.is_valid(), "{name}");
        seeds.push((name, signal.to_json().into_bytes()));
    }
    // A refused rebind still names its session for the tally.
    seeds.push((
        "encoder-refused-rebind",
        br#"{"type":"session_rebind","session_id":"session-1","attempt":0}"#.to_vec(),
    ));
    seeds::persist(&seeds);
    for (name, seed) in &seeds {
        check(seed);
        if *name != "encoder-refused-rebind" {
            assert!(
                ClientSignal::parse(seed).is_some() || DaemonSignal::parse(seed).is_some(),
                "{name}"
            );
        }
    }
    assert_eq!(
        ClientSignal::admit(&seeds.last().expect("the refused rebind").1),
        Err(RefusedEnvelope::SessionRebind {
            session_id: Some("session-1".into())
        })
    );
    bolero::check!().with_max_len(32 * 1024).for_each(check);
}
