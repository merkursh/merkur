//! Router answers a LAN host chose: NAT-PMP and PCP datagrams on 5351 and the
//! gateway announcements on 5350. The UPnP text parsers are private to their
//! module and run from `portmap::upnp::tests::fuzz` (`upnp.rs` here).
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use merkur_traversal::portmap::{announce, natpmp, pcp};

mod seeds {
    include!("seeds.rs");
}
mod bounded {
    include!("bounded.rs");
}
use bounded::bounded;

/// NAT-PMP's external-address answer (RFC 6886 §3.2).
fn natpmp_external(epoch: u32, address: Ipv4Addr) -> Vec<u8> {
    let mut bytes = vec![
        natpmp::VERSION,
        natpmp::OP_EXTERNAL_ADDRESS | natpmp::RESPONSE_BIT,
        0,
        0,
    ];
    bytes.extend_from_slice(&epoch.to_be_bytes());
    bytes.extend_from_slice(&address.octets());
    bytes
}

/// NAT-PMP's UDP map answer (RFC 6886 §3.3).
fn natpmp_map(epoch: u32, internal: u16, external: u16, lifetime: u32) -> Vec<u8> {
    let mut bytes = vec![natpmp::VERSION, 1 | natpmp::RESPONSE_BIT, 0, 0];
    bytes.extend_from_slice(&epoch.to_be_bytes());
    bytes.extend_from_slice(&internal.to_be_bytes());
    bytes.extend_from_slice(&external.to_be_bytes());
    bytes.extend_from_slice(&lifetime.to_be_bytes());
    bytes
}

/// A PCP response header (RFC 6887 §7.2) for `opcode`.
fn pcp_header(opcode: u8, result: u8, lifetime: u32, epoch: u32) -> Vec<u8> {
    let mut bytes = vec![pcp::VERSION, opcode | pcp::RESPONSE_BIT, 0, result];
    bytes.extend_from_slice(&lifetime.to_be_bytes());
    bytes.extend_from_slice(&epoch.to_be_bytes());
    bytes.extend_from_slice(&[0; 12]);
    bytes
}

/// A PCP MAP response (RFC 6887 §11.1) for `nonce` and `port`.
fn pcp_map(nonce: &[u8; 12], port: u16, external_port: u16, external: IpAddr) -> Vec<u8> {
    let mut bytes = pcp_header(1, 0, 7200, 9);
    bytes.extend_from_slice(nonce);
    bytes.extend_from_slice(&[17, 0, 0, 0]);
    bytes.extend_from_slice(&port.to_be_bytes());
    bytes.extend_from_slice(&external_port.to_be_bytes());
    bytes.extend_from_slice(&pcp::wire_address(external));
    bytes
}

fn be16(bytes: &[u8], at: usize) -> u16 {
    u16::from_be_bytes([bytes[at], bytes[at + 1]])
}

fn be32(bytes: &[u8], at: usize) -> u32 {
    u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

/// Each parser decides from a fixed-length prefix of the datagram and reads
/// nothing past it, every accepted field is the byte it names, and the two
/// parsers of one answer (the probe's and the announcement listener's) agree.
fn check(bytes: &[u8]) {
    // The MAP parsers key on the port a request named; the harness names the
    // one the datagram carries, so a well-formed answer reaches the fields.
    let internal = bytes.get(8..10).map_or(0, |port| be16(port, 0));
    let nonce: [u8; 12] = bytes
        .get(24..36)
        .and_then(|nonce| nonce.try_into().ok())
        .unwrap_or([0; 12]);
    let pcp_port = bytes.get(40..42).map_or(0, |port| be16(port, 0));

    let answer = natpmp::parse_answer(bytes);
    assert_eq!(answer, natpmp::parse_answer(&bytes[..bytes.len().min(12)]));
    match answer {
        Some(natpmp::Answer::External { epoch, address }) => {
            assert_eq!(&bytes[..4], &[0, 0x80, 0, 0]);
            assert_eq!(epoch, be32(bytes, 4));
            assert_eq!(
                address,
                Ipv4Addr::new(bytes[8], bytes[9], bytes[10], bytes[11])
            );
            assert_eq!(natpmp_external(epoch, address), bytes[..12]);
        }
        Some(natpmp::Answer::PcpUnsupported) => assert_eq!(be16(bytes, 2), 1),
        Some(natpmp::Answer::Refused(code)) => {
            assert!(code > 1);
            assert_eq!(code, be16(bytes, 2));
        }
        None => {}
    }

    let mapped = natpmp::parse_map_response(bytes, internal);
    assert_eq!(
        mapped,
        natpmp::parse_map_response(&bytes[..bytes.len().min(16)], internal)
    );
    match mapped {
        Some(Ok(mapping)) => {
            assert_eq!(
                natpmp_map(
                    mapping.epoch,
                    internal,
                    mapping.external_port,
                    mapping.lifetime_secs
                ),
                bytes[..16]
            );
            // Bound to the request's internal port.
            assert_eq!(
                natpmp::parse_map_response(bytes, internal.wrapping_add(1)),
                None
            );
        }
        Some(Err(code)) => assert!(code != 0 && code == be16(bytes, 2)),
        None => {}
    }

    let announced = pcp::parse_announce(bytes);
    assert_eq!(
        announced,
        pcp::parse_announce(&bytes[..bytes.len().min(pcp::HEADER_LEN)])
    );
    match announced {
        Some(pcp::AnnounceAnswer::Present { epoch }) => {
            assert_eq!(&bytes[..2], &[2, 0x80]);
            assert_eq!(bytes[3], 0);
            assert_eq!(epoch, be32(bytes, 8));
        }
        Some(pcp::AnnounceAnswer::Refused(code)) => assert!(code != 0 && code == bytes[3]),
        None => {}
    }

    let map = pcp::parse_map_response(bytes, &nonce, pcp_port);
    assert_eq!(
        map,
        pcp::parse_map_response(&bytes[..bytes.len().min(60)], &nonce, pcp_port)
    );
    if let Some(Ok(mapping)) = map {
        assert_eq!(mapping.nonce, nonce);
        assert_eq!(mapping.lifetime_secs, be32(bytes, 4));
        assert_eq!(mapping.epoch, be32(bytes, 8));
        assert_eq!(mapping.assigned_external_port, be16(bytes, 42));
        let mut wire = [0; 16];
        wire.copy_from_slice(&bytes[44..60]);
        // An IPv4 answer travels mapped; either way the address is the bytes.
        assert_eq!(pcp::wire_address(mapping.assigned_external), wire);
        assert_eq!(
            pcp::unmapped(IpAddr::V6(Ipv6Addr::from(wire))),
            mapping.assigned_external
        );
        // Bound to the request's nonce.
        let mut other = nonce;
        other[0] ^= 1;
        assert_eq!(pcp::parse_map_response(bytes, &other, pcp_port), None);
    }

    let announcement = announce::decode(bytes);
    assert_eq!(
        announcement,
        announce::decode(&bytes[..bytes.len().min(pcp::HEADER_LEN)])
    );
    if let Some(announcement) = announcement {
        match announcement.external {
            Some(address) => assert_eq!(
                answer,
                Some(natpmp::Answer::External {
                    epoch: announcement.epoch,
                    address
                })
            ),
            None => assert_eq!(
                announced,
                Some(pcp::AnnounceAnswer::Present {
                    epoch: announcement.epoch
                })
            ),
        }
    }
    // Every answer either parser takes as an announcement, the other does too.
    if let Some(natpmp::Answer::External { epoch, address }) = answer {
        assert_eq!(
            announcement,
            Some(announce::Announcement {
                epoch,
                external: Some(address)
            })
        );
    }
    if let Some(pcp::AnnounceAnswer::Present { epoch }) = announced {
        assert_eq!(
            announcement,
            Some(announce::Announcement {
                epoch,
                external: None
            })
        );
    }
}

#[test]
fn fuzz_portmap() {
    let nonce = [5; 12];
    let seeds = vec![
        (
            "encoder-natpmp-external",
            natpmp_external(42, Ipv4Addr::new(203, 0, 113, 7)),
        ),
        (
            "encoder-natpmp-pcp-refusal",
            vec![0, 0x80, 0, 1, 0, 0, 0, 0],
        ),
        ("encoder-natpmp-map", natpmp_map(5, 44_433, 44_433, 7200)),
        ("encoder-natpmp-map-refused", vec![0, 0x81, 0, 2]),
        ("encoder-pcp-announce", pcp_header(0, 0, 0, 77)),
        ("encoder-pcp-announce-refused", pcp_header(0, 3, 0, 77)),
        (
            "encoder-pcp-map-v4",
            pcp_map(
                &nonce,
                44_433,
                44_433,
                IpAddr::V4(Ipv4Addr::new(198, 51, 100, 1)),
            ),
        ),
        (
            "encoder-pcp-map-v6",
            pcp_map(
                &nonce,
                44_433,
                50_000,
                IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1)),
            ),
        ),
        ("encoder-pcp-map-refused", pcp_header(1, 8, 0, 9)),
        (
            "encoder-pcp-request",
            pcp::announce_request(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 2))).to_vec(),
        ),
    ];
    seeds::persist(&seeds);
    for (name, seed) in &seeds {
        check(seed);
        // Each encoder seed is an answer its parser takes.
        let taken = natpmp::parse_answer(seed).is_some()
            || natpmp::parse_map_response(seed, be16(seed.get(8..10).unwrap_or(&[0, 0]), 0))
                .is_some()
            || pcp::parse_announce(seed).is_some()
            || pcp::parse_map_response(seed, &nonce, 44_433).is_some();
        assert!(taken || *name == "encoder-pcp-request", "{name}");
    }
    bolero::check!()
        .with_max_len(announce::MAX_ANNOUNCEMENT_LEN.max(pcp::MAX_RESPONSE_LEN))
        .for_each(check);
}

// Bounded proofs. Each answer is a fixed layout, so Kani checks every
// datagram up to a little past the longest prefix the parser reads.

/// The external-address answer is decided by its first twelve bytes, and every
/// accepted field is the byte that names it.
#[test]
#[cfg_attr(kani, kani::proof)]
#[cfg_attr(kani, kani::unwind(18))]
fn proof_natpmp_answer() {
    bounded::<16>(|bytes: &[u8]| {
        let answer = natpmp::parse_answer(bytes);
        assert_eq!(answer, natpmp::parse_answer(&bytes[..bytes.len().min(12)]));
        match answer {
            Some(natpmp::Answer::External { epoch, address }) => {
                #[cfg(kani)]
                kani::cover!(bytes.len() > 12, "a longer answer decodes");
                assert!(bytes.len() >= 12);
                assert_eq!(&bytes[..4], &[0, 0x80, 0, 0]);
                assert_eq!(epoch, be32(bytes, 4));
                assert_eq!(address.octets(), [bytes[8], bytes[9], bytes[10], bytes[11]]);
            }
            Some(natpmp::Answer::PcpUnsupported) => {
                #[cfg(kani)]
                kani::cover!(bytes.len() == 4, "a bare refusal decodes");
                assert_eq!(be16(bytes, 2), 1);
            }
            Some(natpmp::Answer::Refused(code)) => assert!(code > 1 && code == be16(bytes, 2)),
            None => {}
        }
    });
}

/// A PCP ANNOUNCE answer is decided by its 24-byte header alone.
#[test]
#[cfg_attr(kani, kani::proof)]
#[cfg_attr(kani, kani::unwind(30))]
fn proof_pcp_announce() {
    bounded::<28>(|bytes: &[u8]| {
        let announced = pcp::parse_announce(bytes);
        assert_eq!(
            announced,
            pcp::parse_announce(&bytes[..bytes.len().min(pcp::HEADER_LEN)])
        );
        match announced {
            Some(pcp::AnnounceAnswer::Present { epoch }) => {
                #[cfg(kani)]
                kani::cover!(
                    bytes.len() > pcp::HEADER_LEN,
                    "an announce with options decodes"
                );
                assert!(bytes.len() >= pcp::HEADER_LEN);
                assert_eq!((bytes[0], bytes[1], bytes[3]), (2, 0x80, 0));
                assert_eq!(epoch, be32(bytes, 8));
            }
            Some(pcp::AnnounceAnswer::Refused(code)) => assert!(code != 0 && code == bytes[3]),
            None => {}
        }
    });
}

/// The announcement listener and the probe parsers agree on every datagram
/// either takes, so a gateway restart is read the same way on both ports.
#[test]
#[cfg_attr(kani, kani::proof)]
#[cfg_attr(kani, kani::unwind(30))]
fn proof_announcement_agrees() {
    bounded::<28>(|bytes: &[u8]| {
        let announcement = announce::decode(bytes);
        match announcement.map(|announcement| announcement.external) {
            Some(Some(address)) => {
                #[cfg(kani)]
                kani::cover!(true, "a NAT-PMP announcement decodes");
                assert_eq!(
                    natpmp::parse_answer(bytes),
                    announcement.map(|announcement| natpmp::Answer::External {
                        epoch: announcement.epoch,
                        address
                    })
                );
            }
            Some(None) => {
                #[cfg(kani)]
                kani::cover!(true, "a PCP announcement decodes");
                assert_eq!(
                    pcp::parse_announce(bytes),
                    announcement.map(|announcement| pcp::AnnounceAnswer::Present {
                        epoch: announcement.epoch
                    })
                );
            }
            None => {
                assert!(!matches!(
                    natpmp::parse_answer(bytes),
                    Some(natpmp::Answer::External { .. })
                ));
                assert!(!matches!(
                    pcp::parse_announce(bytes),
                    Some(pcp::AnnounceAnswer::Present { .. })
                ));
            }
        }
    });
}
