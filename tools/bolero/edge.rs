//! The edge's own records: the routing preface every attachment opens with,
//! which the edge reads from peers it has not admitted, and the splice-control
//! events it writes back, which clients and daemons read. Both are
//! `[u32 BE length][JSON]` on the attachment's first stream.
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use merkur_edge_protocol::*;

mod seeds {
    include!("seeds.rs");
}
mod bounded {
    include!("bounded.rs");
}
use bounded::bounded;

/// The body of one record the way the edge reads it: a length in bounds, then
/// exactly that many bytes. `None` for a length the edge refuses or a record
/// the stream does not hold whole.
fn record_body(bytes: &[u8]) -> Option<&[u8]> {
    let length = u32::from_be_bytes(bytes.get(..4)?.try_into().ok()?) as usize;
    if length == 0 || length > MAX_PREFACE_LEN {
        return None;
    }
    bytes.get(4..4 + length)
}

fn check(bytes: &[u8]) {
    // A record and its bare body both reach the parsers; a body is never longer
    // than the edge reads.
    let bare = (!bytes.is_empty() && bytes.len() <= MAX_PREFACE_LEN).then_some(bytes);
    for body in [bare, record_body(bytes)].into_iter().flatten() {
        if let Ok(preface) = serde_json::from_slice::<RoutingPreface>(body) {
            // An accepted preface has one record, which reads back to it.
            let record = preface.encode();
            let reread = record_body(&record).expect("a preface record in bounds");
            assert_eq!(reread.len() + 4, record.len());
            assert_eq!(
                serde_json::from_slice::<RoutingPreface>(reread).ok(),
                Some(preface.clone())
            );
            assert_eq!(
                serde_json::from_slice::<RoutingPreface>(reread)
                    .map(|p| p.encode())
                    .ok(),
                Some(record)
            );
        }
        let event = SpliceControlEvent::decode(body);
        if let Some(event) = event {
            let record = event.encode();
            let reread = record_body(&record).expect("an event record in bounds");
            assert_eq!(SpliceControlEvent::decode(reread), Some(event));
            assert_eq!(
                SpliceControlEvent::decode(reread).map(|e| e.encode()),
                Some(record)
            );
        }
        // A record the edge would refuse by its length decodes no event, and
        // trailing bytes after a body never make it one.
        let mut trailing = body.to_vec();
        trailing.extend_from_slice(b"{}");
        assert_eq!(SpliceControlEvent::decode(&trailing), None);
    }
}

fn preface(role: Role, attachment: RoutingAttachment, session_id: &str) -> RoutingPreface {
    RoutingPreface {
        session_id: session_id.into(),
        role,
        version: PREFACE_VERSION,
        attachment,
        daemon_id: "daemon-1".into(),
        ticket: "dGlja2V0".into(),
    }
}

#[test]
fn fuzz_edge_protocol() {
    let incarnation = "AAAAAAAAAAAAAAAAAAAAAA".to_string();
    let mut seeds = vec![
        (
            "encoder-preface-primary",
            preface(Role::Browser, RoutingAttachment::Primary, "s-1").encode(),
        ),
        (
            "encoder-preface-candidate",
            preface(
                Role::Browser,
                RoutingAttachment::Candidate {
                    nonce: "A".repeat(43),
                },
                "s-1#signaling",
            )
            .encode(),
        ),
        (
            "encoder-preface-tunnel",
            preface(
                Role::Daemon,
                RoutingAttachment::Tunnel {
                    incarnation: incarnation.clone(),
                },
                "s-1",
            )
            .encode(),
        ),
        (
            "encoder-preface-announce",
            preface(
                Role::Daemon,
                RoutingAttachment::Announce {
                    incarnation: incarnation.clone(),
                },
                "",
            )
            .encode(),
        ),
        (
            "encoder-preface-standby",
            preface(
                Role::Daemon,
                RoutingAttachment::Standby { incarnation },
                "",
            )
            .encode(),
        ),
    ];
    let events = [
        SpliceControlEvent::RelayDataPaused { paused: true },
        SpliceControlEvent::CounterpartPresent {
            present: true,
            counterpart_attachment_id: Some(4),
        },
        SpliceControlEvent::CounterpartPresent {
            present: false,
            counterpart_attachment_id: None,
        },
        SpliceControlEvent::CounterpartAttached {
            counterpart_attachment_id: 7,
        },
        SpliceControlEvent::CounterpartResponsive {
            counterpart_attachment_id: 7,
        },
        SpliceControlEvent::CounterpartProbing {
            counterpart_attachment_id: 7,
            wait_ms: 1_500,
        },
        SpliceControlEvent::CounterpartDetached {
            counterpart_attachment_id: 7,
            rebind_window_remaining_ms: 59_000,
        },
        SpliceControlEvent::ObservedPath {
            address: IpAddr::V4(Ipv4Addr::new(198, 51, 100, 4)),
        },
        SpliceControlEvent::CounterpartPath {
            counterpart_attachment_id: 7,
            address: IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1)),
        },
    ];
    let names = [
        "encoder-event-paused",
        "encoder-event-present",
        "encoder-event-absent",
        "encoder-event-attached",
        "encoder-event-responsive",
        "encoder-event-probing",
        "encoder-event-detached",
        "encoder-event-observed",
        "encoder-event-path",
    ];
    for (name, event) in names.into_iter().zip(events) {
        seeds.push((name, event.encode()));
    }
    seeds::persist(&seeds);
    for (name, seed) in &seeds {
        check(seed);
        let body = record_body(seed).expect("an encoder record in bounds");
        assert!(
            serde_json::from_slice::<RoutingPreface>(body).is_ok()
                || SpliceControlEvent::decode(body).is_some(),
            "{name}"
        );
    }
    bolero::check!()
        .with_max_len(MAX_PREFACE_LEN + 4)
        .for_each(check);
}

/// Every splice event a body of up to 40 bytes decodes to reads back from its
/// own record. The shortest event is `{"type":"observed_path","address":"::"}`,
/// 39 bytes. Random engine only: Kani reached no verdict at 40 bytes in its
/// budget, unrolling serde_json's number and string scanners, and half that
/// bound is shorter than any event, which would leave nothing to check.
#[test]
fn proof_splice_event() {
    bounded::<40>(|bytes: &[u8]| {
        if let Some(event) = SpliceControlEvent::decode(bytes) {
            let record = event.encode();
            assert_eq!(SpliceControlEvent::decode(&record[4..]), Some(event));
        }
    });
}
