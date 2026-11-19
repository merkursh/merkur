//! Wire capture: every UDP payload the proxy receives, as a pcap file.
//!
//! `WIRE_CAPTURE_DIR` names a directory; the proxy then writes
//! `delay-proxy-<pid>.pcap` there, one record per datagram as it arrives, before
//! any impairment can drop it. A client's datagram is recorded from the client to
//! the relay's upstream, and the upstream's answer back to the client, so each
//! relay reads as one connection between its peer and the edge (or the daemon,
//! on a direct-path hop). The wire-plaintext gate decrypts the browser's QUIC
//! connections in it with the browser's TLS key log and fails on a marker typed
//! into the terminal. Without the variable nothing is recorded.
//!
//! Records use `LINKTYPE_RAW` with a synthesized IP and UDP header; the UDP
//! checksum is zero, which readers do not validate by default. Each record is
//! flushed as it is written, so a proxy killed at teardown leaves a whole file.

use std::fs::File;
use std::io::{BufWriter, Write};
use std::net::SocketAddr;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const LINKTYPE_RAW: u32 = 101;
const SNAPLEN: u32 = 262_144;
const UDP_HEADER_BYTES: usize = 8;
const IPV4_HEADER_BYTES: usize = 20;
const IPV6_HEADER_BYTES: usize = 40;
const IP_PROTOCOL_UDP: u8 = 17;

static CAPTURE: OnceLock<Option<Mutex<BufWriter<File>>>> = OnceLock::new();

/// Opens the capture named by `WIRE_CAPTURE_DIR`, once, before any relay runs.
#[expect(
    clippy::panic,
    reason = "a capture the gate asked for and cannot write must stop the proxy, not thin the run"
)]
pub fn init_from_env() {
    CAPTURE.get_or_init(|| {
        let directory = std::env::var_os("WIRE_CAPTURE_DIR")?;
        let path = Path::new(&directory).join(format!("delay-proxy-{}.pcap", std::process::id()));
        let file = File::create(&path)
            .unwrap_or_else(|error| panic!("WIRE_CAPTURE_DIR {}: {error}", path.display()));
        let mut writer = BufWriter::new(file);
        writer
            .write_all(&global_header())
            .and_then(|()| writer.flush())
            .unwrap_or_else(|error| panic!("write {}: {error}", path.display()));
        eprintln!("delay_proxy: wire capture {}", path.display());
        Some(Mutex::new(writer))
    });
}

/// Records one datagram from `source` to `destination`, when capturing.
#[expect(
    clippy::panic,
    reason = "a capture that misses a datagram would let the plaintext gate pass on what it never saw"
)]
pub fn record(source: SocketAddr, destination: SocketAddr, payload: &[u8]) {
    let Some(Some(capture)) = CAPTURE.get() else {
        return;
    };
    let Some(packet) = ip_packet(source, destination, payload) else {
        return;
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let length = u32::try_from(packet.len()).unwrap_or(u32::MAX);
    let mut header = [0u8; 16];
    header[0..4].copy_from_slice(
        &u32::try_from(now.as_secs())
            .unwrap_or(u32::MAX)
            .to_le_bytes(),
    );
    header[4..8].copy_from_slice(&now.subsec_micros().to_le_bytes());
    header[8..12].copy_from_slice(&length.to_le_bytes());
    header[12..16].copy_from_slice(&length.to_le_bytes());
    let mut writer = capture
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    // A capture that cannot be written must fail the gate, not thin it out.
    writer
        .write_all(&header)
        .and_then(|()| writer.write_all(&packet))
        .and_then(|()| writer.flush())
        .unwrap_or_else(|error| panic!("wire capture write: {error}"));
}

fn global_header() -> [u8; 24] {
    let mut header = [0u8; 24];
    header[0..4].copy_from_slice(&0xa1b2_c3d4_u32.to_le_bytes());
    header[4..6].copy_from_slice(&2u16.to_le_bytes());
    header[6..8].copy_from_slice(&4u16.to_le_bytes());
    header[16..20].copy_from_slice(&SNAPLEN.to_le_bytes());
    header[20..24].copy_from_slice(&LINKTYPE_RAW.to_le_bytes());
    header
}

/// An address as IPv6, IPv4 ones mapped.
fn as_v6(address: SocketAddr) -> SocketAddr {
    match address {
        SocketAddr::V4(v4) => SocketAddr::new(v4.ip().to_ipv6_mapped().into(), v4.port()),
        SocketAddr::V6(_) => address,
    }
}

/// The datagram behind an IP and UDP header, or `None` when the payload cannot
/// fit one UDP datagram. Addresses of two families are both written as IPv6.
fn ip_packet(source: SocketAddr, destination: SocketAddr, payload: &[u8]) -> Option<Vec<u8>> {
    let (source, destination) = if source.is_ipv4() == destination.is_ipv4() {
        (source, destination)
    } else {
        (as_v6(source), as_v6(destination))
    };
    let udp_length = u16::try_from(UDP_HEADER_BYTES + payload.len()).ok()?;
    let mut udp = [0u8; UDP_HEADER_BYTES];
    udp[0..2].copy_from_slice(&source.port().to_be_bytes());
    udp[2..4].copy_from_slice(&destination.port().to_be_bytes());
    udp[4..6].copy_from_slice(&udp_length.to_be_bytes());
    let mut packet = match (source, destination) {
        (SocketAddr::V4(from), SocketAddr::V4(to)) => {
            let total = u16::try_from(IPV4_HEADER_BYTES + usize::from(udp_length)).ok()?;
            let mut header = [0u8; IPV4_HEADER_BYTES];
            header[0] = 0x45;
            header[2..4].copy_from_slice(&total.to_be_bytes());
            header[8] = 64;
            header[9] = IP_PROTOCOL_UDP;
            header[12..16].copy_from_slice(&from.ip().octets());
            header[16..20].copy_from_slice(&to.ip().octets());
            let checksum = ipv4_checksum(&header);
            header[10..12].copy_from_slice(&checksum.to_be_bytes());
            let mut packet = Vec::with_capacity(usize::from(total));
            packet.extend_from_slice(&header);
            packet
        }
        (SocketAddr::V6(from), SocketAddr::V6(to)) => {
            let mut header = [0u8; IPV6_HEADER_BYTES];
            header[0] = 0x60;
            header[4..6].copy_from_slice(&udp_length.to_be_bytes());
            header[6] = IP_PROTOCOL_UDP;
            header[7] = 64;
            header[8..24].copy_from_slice(&from.ip().octets());
            header[24..40].copy_from_slice(&to.ip().octets());
            let mut packet = Vec::with_capacity(IPV6_HEADER_BYTES + usize::from(udp_length));
            packet.extend_from_slice(&header);
            packet
        }
        _ => return None,
    };
    packet.extend_from_slice(&udp);
    packet.extend_from_slice(payload);
    Some(packet)
}

fn ipv4_checksum(header: &[u8; IPV4_HEADER_BYTES]) -> u16 {
    let mut sum = 0u32;
    for pair in header.as_chunks::<2>().0 {
        sum += u32::from(u16::from_be_bytes(*pair));
    }
    while sum > 0xffff {
        sum = (sum & 0xffff) + (sum >> 16);
    }
    !u16::try_from(sum).unwrap_or(u16::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ipv6_packet_carries_the_payload_behind_a_udp_header() {
        let source: SocketAddr = "[::1]:4436".parse().expect("source");
        let destination: SocketAddr = "[::1]:4433".parse().expect("destination");
        let packet = ip_packet(source, destination, b"abc").expect("packet");
        assert_eq!(packet.len(), IPV6_HEADER_BYTES + UDP_HEADER_BYTES + 3);
        assert_eq!(packet[0] >> 4, 6);
        assert_eq!(u16::from_be_bytes([packet[4], packet[5]]), 11);
        assert_eq!(packet[6], IP_PROTOCOL_UDP);
        assert_eq!(u16::from_be_bytes([packet[40], packet[41]]), 4436);
        assert_eq!(u16::from_be_bytes([packet[42], packet[43]]), 4433);
        assert_eq!(&packet[48..], b"abc");
    }

    #[test]
    fn ipv4_header_checksum_verifies() {
        let source: SocketAddr = "127.0.0.1:5000".parse().expect("source");
        let destination: SocketAddr = "127.0.0.1:6000".parse().expect("destination");
        let packet = ip_packet(source, destination, b"payload").expect("packet");
        let mut header = [0u8; IPV4_HEADER_BYTES];
        header.copy_from_slice(&packet[..IPV4_HEADER_BYTES]);
        // A header whose checksum field is right sums to all ones.
        let mut sum = 0u32;
        for pair in header.as_chunks::<2>().0 {
            sum += u32::from(u16::from_be_bytes(*pair));
        }
        while sum > 0xffff {
            sum = (sum & 0xffff) + (sum >> 16);
        }
        assert_eq!(sum, 0xffff);
    }

    #[test]
    fn mixed_families_are_recorded_as_ipv6() {
        let source: SocketAddr = "127.0.0.1:5000".parse().expect("source");
        let destination: SocketAddr = "[::1]:6000".parse().expect("destination");
        let packet = ip_packet(source, destination, b"x").expect("packet");
        assert_eq!(packet[0] >> 4, 6);
        assert_eq!(
            &packet[8..24],
            &"::ffff:127.0.0.1"
                .parse::<std::net::Ipv6Addr>()
                .expect("mapped")
                .octets()
        );
        assert_eq!(&packet[48..], b"x");
    }
}
