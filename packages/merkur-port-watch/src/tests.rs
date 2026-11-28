use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use super::{Change, Listener, Open, Transition, proc_net};

fn record(
    socket: u64,
    listening: u8,
    family: u16,
    port: u16,
    v4: [u8; 4],
    v6: [u8; 16],
) -> [u8; 40] {
    let mut record = [0; 40];
    record[..8].copy_from_slice(&socket.to_ne_bytes());
    record[8] = listening;
    record[10..12].copy_from_slice(&family.to_ne_bytes());
    record[12..14].copy_from_slice(&port.to_ne_bytes());
    record[16..20].copy_from_slice(&v4);
    record[24..40].copy_from_slice(&v6);
    record
}

fn local(port: u16) -> Listener {
    Listener {
        address: IpAddr::V4(Ipv4Addr::LOCALHOST),
        port,
    }
}

#[test]
fn a_record_names_its_socket_and_listener() {
    assert_eq!(
        Transition::from_record(&record(0xffff_0001, 1, 2, 5173, [127, 0, 0, 1], [0; 16])),
        Some(Transition {
            socket: 0xffff_0001,
            listening: true,
            listener: local(5173)
        })
    );
    let v6 = Listener {
        address: IpAddr::V6(Ipv6Addr::LOCALHOST),
        port: 8080,
    };
    assert_eq!(
        Transition::from_record(&record(
            7,
            0,
            10,
            8080,
            [0; 4],
            Ipv6Addr::LOCALHOST.octets()
        )),
        Some(Transition {
            socket: 7,
            listening: false,
            listener: v6
        })
    );
    assert_eq!(
        Transition::from_record(&record(1, 1, 1, 1, [0; 4], [0; 16])),
        None,
        "AF_UNIX"
    );
}

#[test]
fn a_socket_in_both_the_snapshot_and_the_ring_is_one_socket() {
    // The socket began listening after the program attached and before the snapshot read it.
    let mut open = Open::of([(0xa, local(3000))]);
    let began = Transition {
        socket: 0xa,
        listening: true,
        listener: local(3000),
    };
    assert_eq!(open.apply(began), None, "already known");
    let closed = Transition {
        socket: 0xa,
        listening: false,
        listener: local(3000),
    };
    assert_eq!(
        open.apply(closed),
        Some(Change::Closed(local(3000))),
        "its one close ends it"
    );
    assert_eq!(
        open.apply(closed),
        None,
        "a close for no socket changes nothing"
    );
    assert_eq!(open.listeners().count(), 0);
}

#[test]
fn sockets_sharing_a_port_are_one_listener_until_the_last_closes() {
    let mut open = Open::default();
    let socket = |socket, listening| Transition {
        socket,
        listening,
        listener: local(80),
    };
    assert_eq!(
        open.apply(socket(1, true)),
        Some(Change::Listening(local(80)))
    );
    assert_eq!(open.apply(socket(2, true)), None);
    assert_eq!(open.apply(socket(1, false)), None);
    assert_eq!(
        open.apply(socket(2, false)),
        Some(Change::Closed(local(80)))
    );
}

#[test]
fn a_reused_socket_stops_being_its_old_listener() {
    let mut open = Open::of([(9, local(1))]);
    let reused = Transition {
        socket: 9,
        listening: true,
        listener: local(2),
    };
    assert_eq!(open.apply(reused), Some(Change::Listening(local(2))));
    assert_eq!(open.listeners().collect::<Vec<_>>(), [local(2)]);
}

#[test]
fn a_fresh_snapshot_becomes_the_changes_that_make_up_the_difference() {
    let came = Listener {
        address: IpAddr::V6(Ipv6Addr::LOCALHOST),
        port: 3,
    };
    let mut open = Open::of([(1, local(1)), (2, local(2))]);
    assert_eq!(
        open.replace([(1, local(1)), (3, came)]),
        [Change::Closed(local(2)), Change::Listening(came)]
    );
    assert_eq!(open.listeners().collect::<Vec<_>>(), [local(1), came]);
}

const TCP: &str = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 ffff9a0001 100 0 0 10 0
   1: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 222 1 ffff9a0002 100 0 0 10 0
   2: 0100007F:1435 0100007F:C000 01 00000000:00000000 00:00000000 00000000  1000        0 333 1 ffff9a0003 100 0 0 10 0
";

#[test]
fn the_proc_tables_name_a_users_listening_sockets() {
    assert_eq!(
        proc_net::listeners(TCP, 1000),
        Ok(vec![(0x00ff_ff9a_0001, local(0x1435))])
    );
    let tcp6 = "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 444 1 ffff9a0004 100 0 0 10 0
";
    assert_eq!(
        proc_net::listeners(tcp6, 1000),
        Ok(vec![(
            0x00ff_ff9a_0004,
            Listener {
                address: IpAddr::V6(Ipv6Addr::LOCALHOST),
                port: 8080
            }
        )])
    );
}

#[test]
fn hidden_socket_addresses_are_refused() {
    assert_eq!(
        proc_net::listeners(&TCP.replace("ffff9a0001", "0000000000000000"), 1000),
        Err(proc_net::Hidden)
    );
}

#[test]
fn only_kptr_restrict_1_shows_raw_socket_addresses() {
    assert_eq!(proc_net::addresses_shown("1\n"), Ok(()));
    assert_eq!(
        proc_net::addresses_shown("0\n"),
        Err(proc_net::Hidden),
        "hashed"
    );
    assert_eq!(
        proc_net::addresses_shown("2\n"),
        Err(proc_net::Hidden),
        "zero"
    );
}

#[test]
fn a_change_travels_as_one_line() {
    for change in [
        Change::Listening(local(5173)),
        Change::Closed(Listener {
            address: IpAddr::V6(Ipv6Addr::UNSPECIFIED),
            port: 8080,
        }),
    ] {
        let line = change.line();
        assert_eq!(Change::parse(line.trim_end()), Some(change), "{line}");
    }
    for bad in [
        "",
        "+",
        "+ 127.0.0.1",
        "* 127.0.0.1 1",
        "+ host 1",
        "+ ::1 70000",
        "+ ::1 1 2",
    ] {
        assert_eq!(Change::parse(bad), None, "{bad}");
    }
}

/// The transitions a watch sees for `listener` within five seconds.
#[cfg(all(target_os = "linux", target_endian = "little"))]
async fn seen_for(watch: &mut super::Watch, listener: Listener) -> Vec<bool> {
    let seen = tokio::time::timeout(std::time::Duration::from_secs(5), watch.changes())
        .await
        .expect("something arrives")
        .unwrap();
    match seen {
        super::Seen::Changes(transitions) => transitions
            .into_iter()
            .filter(|transition| transition.listener == listener)
            .map(|transition| transition.listening)
            .collect(),
        super::Seen::Stale(sockets) => panic!("a stale view: {sockets:?}"),
    }
}

/// Loads the program for this process's user, opens and closes a listener, and expects both.
#[cfg(all(target_os = "linux", target_endian = "little"))]
#[tokio::test]
#[ignore = "needs CAP_BPF, CAP_PERFMON and CAP_SYSLOG on Linux; run alone: --test-threads=1"]
async fn a_listener_is_seen_opening_and_closing() {
    // SAFETY: getuid has no preconditions.
    let uid = unsafe { libc::getuid() };
    let (mut watch, _open) = super::Watch::start(uid).expect("the program loads and attaches");
    let socket = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let listener = local(socket.local_addr().unwrap().port());
    assert_eq!(seen_for(&mut watch, listener).await, [true]);
    drop(socket);
    assert_eq!(seen_for(&mut watch, listener).await, [false]);
}

/// A listener of another user is not reported: the program filters by uid in the kernel.
#[cfg(all(target_os = "linux", target_endian = "little"))]
#[tokio::test]
#[ignore = "needs CAP_BPF, CAP_PERFMON and CAP_SYSLOG on Linux; run alone: --test-threads=1"]
async fn another_users_listener_is_not_seen() {
    // SAFETY: getuid has no preconditions.
    let someone_else = unsafe { libc::getuid() }.wrapping_add(4242);
    let (mut watch, open) = super::Watch::start(someone_else).expect("the program loads");
    assert!(open.is_empty(), "{open:?}");
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let seen = tokio::time::timeout(std::time::Duration::from_millis(300), watch.changes()).await;
    assert!(
        seen.is_err(),
        "nothing of this user's is reported: {seen:?}"
    );
    drop(listener);
}

/// A burst larger than the ring drops records, and the watch says its view is stale with a fresh
/// snapshot that names every socket still listening.
#[cfg(all(target_os = "linux", target_endian = "little"))]
#[tokio::test]
#[ignore = "needs CAP_BPF, CAP_PERFMON and CAP_SYSLOG on Linux; run alone: --test-threads=1"]
async fn a_burst_past_the_ring_reports_a_fresh_snapshot() {
    // SAFETY: getuid has no preconditions.
    let uid = unsafe { libc::getuid() };
    let (mut watch, _open) = super::Watch::start(uid).expect("the program loads");
    // Each open and close is two records of 48 bytes: 8 000 of them overflow 256 KiB.
    for _ in 0..4_000 {
        drop(std::net::TcpListener::bind("127.0.0.1:0").unwrap());
    }
    let kept = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let listener = local(kept.local_addr().unwrap().port());
    let mut stale = None;
    for _ in 0..8 {
        match tokio::time::timeout(std::time::Duration::from_secs(5), watch.changes()).await {
            Ok(Ok(super::Seen::Stale(sockets))) => {
                stale = Some(sockets);
                break;
            }
            Ok(Ok(super::Seen::Changes(_))) => {}
            other => panic!("{other:?}"),
        }
    }
    let sockets = stale.expect("the overflow is reported");
    assert!(
        sockets.iter().any(|(_, seen)| *seen == listener),
        "{sockets:?}"
    );
    drop(kept);
}

/// The next line a reader of `serve` is sent.
#[cfg(all(target_os = "linux", target_endian = "little"))]
async fn next_line(
    lines: &mut tokio::io::Lines<tokio::io::BufReader<tokio::net::UnixStream>>,
) -> String {
    tokio::time::timeout(std::time::Duration::from_secs(5), lines.next_line())
        .await
        .expect("a line arrives")
        .unwrap()
        .expect("the server is still there")
}

/// A reader of `serve` is sent the open listeners, then each change.
#[cfg(all(target_os = "linux", target_endian = "little"))]
#[tokio::test]
#[ignore = "needs CAP_BPF, CAP_PERFMON and CAP_SYSLOG on Linux; run alone: --test-threads=1"]
async fn a_reader_is_sent_the_snapshot_then_each_change() {
    use tokio::io::AsyncBufReadExt;
    // SAFETY: getuid has no preconditions.
    let uid = unsafe { libc::getuid() };
    let already = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let already_port = already.local_addr().unwrap().port();
    let path = std::env::temp_dir().join(format!("merkur-ports-{}.sock", std::process::id()));
    let _stale = std::fs::remove_file(&path);
    let socket = std::os::unix::net::UnixListener::bind(&path).unwrap();
    tokio::spawn(super::serve(uid, socket));
    let reader = tokio::net::UnixStream::connect(&path).await.unwrap();
    let mut lines = tokio::io::BufReader::new(reader).lines();
    let fresh = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let fresh_port = fresh.local_addr().unwrap().port();
    let wanted = format!("+ 127.0.0.1 {fresh_port}");
    let mut snapshot = Vec::new();
    loop {
        let line = next_line(&mut lines).await;
        if line == wanted {
            break;
        }
        snapshot.push(line);
    }
    assert!(
        snapshot.contains(&format!("+ 127.0.0.1 {already_port}")),
        "{snapshot:?}"
    );
    drop(fresh);
    assert_eq!(
        next_line(&mut lines).await,
        format!("- 127.0.0.1 {fresh_port}")
    );
    drop(already);
}

/// Run without systemd's socket, the entry point refuses at once.
#[cfg(all(target_os = "linux", target_endian = "little"))]
#[test]
fn without_systemds_socket_the_watcher_refuses_to_start() {
    assert_eq!(super::run_from_systemd(&["--uid".into(), "1000".into()]), 2);
    assert_eq!(
        super::run_from_systemd(&["--uid".into(), "nobody".into()]),
        2
    );
}
