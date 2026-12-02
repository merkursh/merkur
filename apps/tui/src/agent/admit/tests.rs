use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use super::{Flight, Gate, judge, ours, owner};

/// The kernel's record of a loopback connection's owner, read where the agent reads it, names
/// this user: on macOS this proves the record layout the lookup reads.
#[tokio::test]
async fn a_connection_from_this_user_is_this_users() {
    for address in [
        SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
        SocketAddr::from((Ipv6Addr::LOCALHOST, 0)),
    ] {
        let Ok(listener) = TcpListener::bind(address).await else {
            // A host with no IPv6 loopback.
            continue;
        };
        let _client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (accepted, _peer) = listener.accept().await.unwrap();
        assert!(ours(&accepted).await, "{address}");
    }
}

fn request(lines: &str) -> Vec<u8> {
    format!("{lines}\r\n\r\n").into_bytes()
}

#[test]
fn a_request_for_a_loopback_host_from_its_own_site_is_admitted() {
    for lines in [
        "GET / HTTP/1.1\r\nHost: localhost:5173",
        "GET / HTTP/1.1\r\nHost: 127.0.0.1:5173\r\nSec-Fetch-Site: none\r\nSec-Fetch-Mode: navigate",
        "GET /@vite/client HTTP/1.1\r\nHost: [::1]:5173\r\nSec-Fetch-Site: same-origin",
        "POST /api HTTP/1.1\r\nHost: localhost:5173\r\nOrigin: http://localhost:3000",
        "GET / HTTP/1.1\r\nHost: app.localhost:5173",
        "GET / HTTP/1.1\r\nHost: 127.0.0.2:5173",
        "GET / HTTP/1.1\r\nHost: localhost:5173\r\nSec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: document",
    ] {
        assert_eq!(judge(&request(lines), 5173), Flight::Admitted, "{lines}");
    }
    assert_eq!(
        judge(&request("GET / HTTP/1.1\r\nHost: localhost"), 80),
        Flight::Admitted
    );
}

/// A rebound name keeps its own `Host`; a page of another site says so.
#[test]
fn a_rebound_name_or_a_page_of_another_site_is_refused() {
    for lines in [
        "GET / HTTP/1.1\r\nHost: evil.example:5173",
        "GET / HTTP/1.1\r\nHost: localhost:5174",
        "GET / HTTP/1.1\r\nHost: localhost",
        "GET / HTTP/1.1",
        "POST / HTTP/1.1\r\nHost: localhost:5173\r\nSec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: no-cors",
        "GET /ws HTTP/1.1\r\nHost: localhost:5173\r\nUpgrade: websocket\r\nSec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: websocket",
        "GET / HTTP/1.1\r\nHost: localhost:5173\r\nSec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: iframe",
        "POST / HTTP/1.1\r\nHost: localhost:5173\r\nOrigin: https://evil.example",
        "POST / HTTP/1.1\r\nHost: localhost:5173\r\nOrigin: http://5173.box.localhost",
        "OPTIONS / HTTP/1.1\r\nHost: localhost:5173\r\nOrigin: null",
    ] {
        assert_eq!(judge(&request(lines), 5173), Flight::Refused, "{lines}");
    }
    let past = format!(
        "GET / HTTP/1.1\r\nX: {}\r\n",
        "a".repeat(super::HEAD_MAX_BYTES)
    );
    assert_eq!(judge(past.as_bytes(), 5173), Flight::Refused);
    // A page names any method token, which fetch sends as written.
    for method in ["patch", "Get", "G-ET", "1x", "M!#$%&'*+.^_`|~"] {
        let lines = format!("{method} /x HTTP/1.1\r\nHost: evil.example:5173");
        assert_eq!(judge(&request(&lines), 5173), Flight::Refused, "{method}");
        assert_eq!(
            judge(format!("{method} /x").as_bytes(), 5173),
            Flight::Unsure,
            "{method}"
        );
    }
    // A first read may end right after a long method's space.
    let method = format!("{} ", "A".repeat(4095));
    assert_eq!(judge(method.as_bytes(), 5173), Flight::Unsure);
    let whole = format!("{method}/x HTTP/1.1\r\nHost: evil.example:5173");
    assert_eq!(judge(&request(&whole), 5173), Flight::Refused);
    // No URL is long enough for its request line to pass unjudged.
    let long = format!("patch /{} HTTP/1.1", "a".repeat(super::HEAD_MAX_BYTES));
    assert_eq!(judge(long.as_bytes(), 5173), Flight::Refused);
}

/// What no browser sends goes on as it is, a client of a server that speaks first included.
#[test]
fn bytes_no_browser_sends_are_admitted() {
    for first in [
        &b"*1\r\n$4\r\nPING\r\n"[..],
        b"EHLO laptop\r\n",
        b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n",
        b"\x00\x00\x00\x08\x04\xd2\x16\x2f",
        b"SSH-2.0-OpenSSH_9.9\r\n",
    ] {
        assert_eq!(judge(first, 5432), Flight::Admitted, "{first:?}");
    }
    assert_eq!(judge(b"", 5173), Flight::Unsure);
    assert_eq!(judge(b"GET / HT", 5173), Flight::Unsure);
    assert_eq!(
        judge(b"GET / HTTP/1.1\r\nHost: localhost:5173\r\n", 5173),
        Flight::Unsure
    );
}

/// A ClientHello: `server_name` when `name` is some, in `records` records.
fn hello(name: Option<&str>, records: usize) -> Vec<u8> {
    let mut body = vec![3, 3];
    body.extend_from_slice(&[7; 32]);
    body.push(0);
    body.extend_from_slice(&[0, 2, 0x13, 0x01, 1, 0]);
    let mut extensions = Vec::new();
    if let Some(name) = name {
        let name = name.as_bytes();
        let length = u16::try_from(name.len()).unwrap();
        extensions.extend_from_slice(&[0, 0]);
        extensions.extend_from_slice(&(length + 5).to_be_bytes());
        extensions.extend_from_slice(&(length + 3).to_be_bytes());
        extensions.push(0);
        extensions.extend_from_slice(&length.to_be_bytes());
        extensions.extend_from_slice(name);
    }
    // A key share's worth, so the hello spans records when asked to.
    extensions.extend_from_slice(&[0, 51]);
    extensions.extend_from_slice(&1200u16.to_be_bytes());
    extensions.extend_from_slice(&[9; 1200]);
    body.extend_from_slice(&u16::try_from(extensions.len()).unwrap().to_be_bytes());
    body.extend_from_slice(&extensions);
    let mut handshake = vec![1];
    handshake.extend_from_slice(&u32::try_from(body.len()).unwrap().to_be_bytes()[1..]);
    handshake.extend_from_slice(&body);
    let size = handshake.len().div_ceil(records);
    let mut wire = Vec::new();
    for fragment in handshake.chunks(size) {
        wire.extend_from_slice(&[0x16, 3, 1]);
        wire.extend_from_slice(&u16::try_from(fragment.len()).unwrap().to_be_bytes());
        wire.extend_from_slice(fragment);
    }
    wire
}

#[test]
fn a_hello_asking_for_a_loopback_host_or_none_is_admitted() {
    for records in [1, 2] {
        for name in [None, Some("localhost"), Some("app.localhost")] {
            assert_eq!(
                judge(&hello(name, records), 5173),
                Flight::Admitted,
                "{name:?}"
            );
        }
        assert_eq!(
            judge(&hello(Some("evil.example"), records), 5173),
            Flight::Refused
        );
    }
    let split = hello(Some("evil.example"), 2);
    assert_eq!(judge(&split[..split.len() / 2], 5173), Flight::Unsure);
    // A ChangeCipherSpec and early data may follow the hello in the same flight.
    let mut flight = hello(Some("localhost"), 1);
    flight.extend_from_slice(&[0x14, 3, 3, 0, 1, 1, 0x17, 3, 3, 0, 4, 1, 2, 3, 4]);
    assert_eq!(judge(&flight, 5173), Flight::Admitted);
}

/// A refused first flight is a failed read: the flow is reset, and the server is sent nothing.
#[tokio::test]
async fn a_gate_hands_on_admitted_bytes_and_fails_on_refused_ones() {
    for (sent, admitted) in [
        (
            &b"GET / HTTP/1.1\r\nHost: localhost:5173\r\n\r\nbody"[..],
            true,
        ),
        (b"GET / HTTP/1.1\r\nHost: evil.example:5173\r\n\r\n", false),
    ] {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let mut client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (accepted, _peer) = listener.accept().await.unwrap();
        let (read, _write) = accepted.into_split();
        let mut gate = Gate::judging(read, 5173);
        // Sent in two pieces, as a request may arrive.
        let (first, second) = sent.split_at(10);
        client.write_all(first).await.unwrap();
        let writing = tokio::spawn(async move {
            client.write_all(second).await.unwrap();
            client.shutdown().await.unwrap();
            client
        });
        let mut all = Vec::new();
        let read = gate.read_to_end(&mut all).await;
        let _client = writing.await.unwrap();
        if admitted {
            read.unwrap();
            assert_eq!(all, sent);
        } else {
            assert!(read.is_err());
            assert!(all.is_empty());
        }
    }
}

/// A client that wrote and closed before the agent looked: macOS keeps its socket's owner, so it is
/// found. Linux records it as no one's (uid 0) once it is in TIME_WAIT, and, on older kernels,
/// while it is still closing; then it is refused, as any connection the agent cannot place is:
/// admitting it would admit any user's request sent and hung up on.
#[tokio::test]
async fn a_client_that_closed_before_the_lookup_is_placed_as_its_kernel_records_it() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let mut client = TcpStream::connect(listener.local_addr().unwrap())
        .await
        .unwrap();
    client.write_all(b"GET / HTTP/1.1\r\n\r\n").await.unwrap();
    drop(client);
    let (accepted, _peer) = listener.accept().await.unwrap();
    // The client's FIN has arrived: its socket is the kernel's alone now.
    let mut gone = [0u8; 64];
    let mut accepted = accepted;
    let mut read = 0;
    while let Ok(more) = accepted.read(&mut gone[read..]).await {
        if more == 0 {
            break;
        }
        read += more;
    }
    let found = ours(&accepted).await;
    if cfg!(target_os = "macos") {
        assert!(found, "macOS keeps a closed socket's owner");
    } else if !rustix::process::geteuid().is_root() {
        // Root's own uid is the one Linux gives a socket it records as no one's.
        let us = rustix::process::geteuid().as_raw();
        // Read after the agent's lookup: a closing socket's record only ever moves from its owner
        // to no one, so one the agent refused cannot be recorded as ours now.
        let recorded = owner(
            accepted.local_addr().unwrap(),
            accepted.peer_addr().unwrap(),
        )
        .unwrap();
        assert!(
            recorded == us || recorded == 0,
            "Linux records a closed socket as its owner's or no one's, not {recorded}"
        );
        assert!(
            found || recorded != us,
            "the agent refused a socket recorded as ours"
        );
    }
}
