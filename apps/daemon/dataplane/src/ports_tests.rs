use std::collections::BTreeSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use merkur_port_watch::Listener;
use merkur_wire::protocol::{MSG_TYPE_PORTS, PROTO_HEADER_BYTES};
use merkur_wire::tunnel::Ports;
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::sync::watch;

use super::{Told, reached_all, read};

fn listener(address: &str, port: u16) -> Listener {
    Listener {
        address: address.parse().unwrap(),
        port,
    }
}

fn told(frame: &[u8]) -> Ports {
    assert_eq!(frame.first(), Some(&MSG_TYPE_PORTS));
    Ports::parse(&frame[PROTO_HEADER_BYTES..]).unwrap()
}

fn ports_of(frame: &[u8]) -> Vec<(IpAddr, u16)> {
    told(frame).listeners().to_vec()
}

#[test]
fn a_listener_is_told_at_the_loopback_that_reaches_it() {
    let open = BTreeSet::from([
        listener("0.0.0.0", 3000),
        listener("::", 5173),
        listener("127.0.0.2", 8000),
        listener("::1", 8080),
        // Bound to the box's network address alone: a loopback connection does not reach it.
        listener("10.0.0.5", 9000),
        // Reached at 127.0.0.1 already.
        listener("127.0.0.1", 3000),
    ]);
    assert_eq!(
        reached_all(&open),
        [
            (IpAddr::V4(Ipv4Addr::LOCALHOST), 3000),
            (IpAddr::V4(Ipv4Addr::new(127, 0, 0, 2)), 8000),
            (IpAddr::V6(Ipv6Addr::LOCALHOST), 5173),
            (IpAddr::V6(Ipv6Addr::LOCALHOST), 8080),
        ]
    );
}

#[test]
fn past_the_bound_the_lowest_ports_are_told() {
    let open: BTreeSet<Listener> = (1..=400).map(|port| listener("127.0.0.1", port)).collect();
    let told = reached_all(&open);
    assert_eq!(told.len(), merkur_wire::tunnel::MAX_PORTS);
    assert_eq!(told.last().map(|(_, port)| *port), Some(256));
}

#[tokio::test]
async fn a_burst_is_one_frame_and_each_change_after_it_another() {
    let (mut watcher, ours) = tokio::net::UnixStream::pair().unwrap();
    let (latest, mut receiver) = watch::channel(None);
    let reading = tokio::spawn(async move {
        let mut told = Told::default();
        read(BufReader::new(ours), &latest, &mut told).await;
    });
    watcher
        .write_all(b"+ 127.0.0.1 5173\n+ :: 8080\n")
        .await
        .unwrap();
    receiver.changed().await.unwrap();
    let first = receiver.borrow_and_update().clone().unwrap();
    assert_eq!(
        ports_of(&first),
        [
            (IpAddr::V4(Ipv4Addr::LOCALHOST), 5173),
            (IpAddr::V6(Ipv6Addr::LOCALHOST), 8080)
        ]
    );
    watcher.write_all(b"- 127.0.0.1 5173\n").await.unwrap();
    receiver.changed().await.unwrap();
    let second = receiver.borrow_and_update().clone().unwrap();
    assert_eq!(ports_of(&second), [(IpAddr::V6(Ipv6Addr::LOCALHOST), 8080)]);
    assert_eq!(
        (told(&first).generation(), told(&second).generation()),
        (1, 2)
    );
    // A line that is not the watcher's ends the connection, whose last frame stands.
    watcher.write_all(b"? nonsense\n").await.unwrap();
    reading.await.unwrap();
    assert_eq!(receiver.borrow().as_deref(), Some(&*second));
}

/// A set told again is told under no new generation; each new one under the next.
#[test]
fn each_new_set_is_told_under_a_rising_generation() {
    let mut told_sets = Told::default();
    let one = vec![(IpAddr::V4(Ipv4Addr::LOCALHOST), 5173)];
    let first = told_sets.tell(one.clone()).unwrap();
    assert_eq!(told(&first).generation(), 1);
    assert_eq!(told_sets.tell(one), None);
    let none = told_sets.tell(Vec::new()).unwrap();
    assert_eq!(told(&none).generation(), 2);
    assert!(told(&none).listeners().is_empty());
}
