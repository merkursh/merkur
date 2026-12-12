use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;

use merkur_client_native::account::devices::{BoxSize, Device, IdentityBackend, Status};
use merkur_client_native::driver::Tunnel;
use merkur_tunnel::Budgets;
use merkur_wire::tunnel::Ports;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{Semaphore, watch};

use super::super::{Held, ports_shown};
use super::{
    Open, Served, Shared, bind, cross_site, forward_request, host, labels, listener, serve,
};

fn machine(id: &str, name: &str) -> Device {
    Device {
        id: id.into(),
        user_id: "user".into(),
        name: name.into(),
        platform: "linux".into(),
        last_seen: None,
        status: Status::Online,
        version: None,
        identity_seal_backend: IdentityBackend::Software,
        box_size: Some(BoxSize::Small),
    }
}

#[test]
fn a_box_is_labelled_by_its_name_and_by_its_id_when_that_is_not_its_own() {
    let (web, api, twin, other_twin, blank) = (
        machine("a1b2c3d4", "Web box"),
        machine("e5f6a7b8", "api"),
        machine("11223344", "Dev"),
        machine("55667788", "dev"),
        machine("99aabbcc", "…"),
    );
    let labelled = labels(&[&web, &api, &twin, &other_twin, &blank]);
    let mut pairs: Vec<(&str, &str)> = labelled
        .iter()
        .map(|(label, id)| (label.as_str(), id.as_str()))
        .collect();
    pairs.sort_unstable();
    assert_eq!(
        pairs,
        [
            ("99aabb", "99aabbcc"),
            ("api", "e5f6a7b8"),
            ("dev-112233", "11223344"),
            ("dev-556677", "55667788"),
            ("web-box", "a1b2c3d4"),
        ]
    );
}

#[test]
fn a_host_names_a_port_and_a_box() {
    let head = |host: &str| format!("GET / HTTP/1.1\r\nAccept: */*\r\n{host}\r\n\r\n");
    assert_eq!(
        host(head("Host: 5173.web-box.localhost").as_bytes()),
        Some((5173, "web-box".into()))
    );
    assert_eq!(
        host(head("host: 8080.API.LOCALHOST:80").as_bytes()),
        Some((8080, "api".into()))
    );
    for refused in [
        "Host: web-box.localhost",
        "Host: 5173.web-box.localhost:8080",
        "Host: 0.web-box.localhost",
        "Host: 5173.a.web-box.localhost",
        "Host: 5173.web-box.example",
        "Host: 70000.web-box.localhost",
        "Referer: 5173.web-box.localhost",
    ] {
        assert_eq!(host(head(refused).as_bytes()), None, "{refused}");
    }
}

/// A local server listening on the wildcard address keeps its port: the agent takes no loopback
/// socket on it, which `SO_REUSEADDR` would let it do on macOS.
#[tokio::test]
async fn a_port_a_local_server_holds_is_not_taken() {
    let local = std::net::TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0)).unwrap();
    let port = local.local_addr().unwrap().port();
    assert!(bind(port).await.is_none());
    let (v4, v6) = bind(0).await.unwrap();
    assert!(v4.local_addr().unwrap().ip().is_loopback());
    if let Some(v6) = v6 {
        assert_eq!(
            v6.local_addr().unwrap().ip(),
            IpAddr::V6(Ipv6Addr::LOCALHOST)
        );
    }
}

#[test]
fn the_ports_shown_say_where_each_is_reached() {
    assert_eq!(
        ports_shown(&[]),
        "No box listens on a port yet; Ctrl-C stops\n"
    );
    let shown = ports_shown(&[
        Served {
            label: "web-box".into(),
            port: 5173,
            localhost: true,
        },
        Served {
            label: "web-box".into(),
            port: 8080,
            localhost: false,
        },
    ]);
    assert_eq!(
        shown,
        "Box ports; Ctrl-C stops\n  http://5173.web-box.localhost  localhost:5173\n  \
         http://8080.web-box.localhost  localhost:8080 is taken here\n"
    );
}

/// A session with no daemon behind it: what a box's serving holds of it, and the senders that
/// tell it ports and end it.
fn held() -> (
    Held,
    watch::Sender<Option<Ports>>,
    watch::Sender<Option<String>>,
) {
    let tunnel = Tunnel::new(Budgets::new(1 << 20, 1 << 20));
    let (telling, ports) = watch::channel(None);
    let (ending, ended) = watch::channel(None);
    let held = Held {
        flows: tunnel.flows,
        ended,
        connections: Arc::new(Semaphore::new(4)),
        ports,
    };
    (held, telling, ending)
}

fn opened(shared: &Shared, id: &str, label: &str, held: &Held) {
    let mut boxes = shared.boxes();
    boxes.labels.insert(label.into(), id.into());
    boxes.open.insert(
        id.into(),
        Open {
            held: held.clone(),
            ports: std::collections::BTreeMap::new(),
            here: std::collections::BTreeSet::new(),
        },
    );
}

/// A port free here is the box's at `localhost:<port>` from when it is told until its session
/// ends; one a local server holds is shown as taken.
#[tokio::test]
async fn a_box_port_is_served_here_until_its_session_ends() {
    let shared = Arc::new(Shared::new());
    let (held, telling, ending) = held();
    opened(&shared, "box", "web-box", &held);
    let mut served = shared.subscribe();
    let serving = tokio::spawn(serve(Arc::clone(&shared), "box".into(), held));
    let free = {
        let (v4, _v6) = bind(0).await.unwrap();
        v4.local_addr().unwrap().port()
    };
    let local = std::net::TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0)).unwrap();
    let taken = local.local_addr().unwrap().port();
    telling.send_replace(Ports::new(
        1,
        vec![
            (IpAddr::V4(Ipv4Addr::LOCALHOST), free),
            (IpAddr::V6(Ipv6Addr::LOCALHOST), taken),
        ],
    ));
    let shown = served
        .wait_for(|served| served.len() == 2)
        .await
        .unwrap()
        .clone();
    let mut expected = vec![
        Served {
            label: "web-box".into(),
            port: free,
            localhost: true,
        },
        Served {
            label: "web-box".into(),
            port: taken,
            localhost: false,
        },
    ];
    expected.sort();
    assert_eq!(shown, expected);
    assert!(
        TcpStream::connect((Ipv4Addr::LOCALHOST, free))
            .await
            .is_ok()
    );

    ending.send_replace(Some("stopped".into()));
    serving.await.unwrap();
    assert!(shared.subscribe().borrow().is_empty());
    // The connection it accepted may linger on the port: it is free to bind as the agent binds.
    assert!(
        bind(free).await.is_some(),
        "the port is free again once the session ended"
    );
}

/// A request for no box port is answered by the router itself.
#[tokio::test]
async fn the_router_answers_a_request_for_no_box_port() {
    let shared = Shared::new();
    let (held, _telling, _ending) = held();
    opened(&shared, "box", "web-box", &held);
    let router = listener(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)), false).unwrap();
    let address = router.local_addr().unwrap();
    for (request, status) in [
        ("Host: 5173.web-box.localhost", "HTTP/1.1 404 Not Found"),
        ("Host: 5173.nobody.localhost", "HTTP/1.1 404 Not Found"),
        ("Host: example.com", "HTTP/1.1 400 Bad Request"),
    ] {
        let mut client = TcpStream::connect(address).await.unwrap();
        let (server, _peer) = router.accept().await.unwrap();
        client
            .write_all(format!("GET / HTTP/1.1\r\n{request}\r\n\r\n").as_bytes())
            .await
            .unwrap();
        forward_request(&shared, server, ()).await.unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).await.unwrap();
        assert!(response.starts_with(status), "{request}: {response}");
    }
}

#[tokio::test]
async fn a_routed_connection_reads_its_head_then_the_rest() {
    let router = listener(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)), false).unwrap();
    let mut client = TcpStream::connect(router.local_addr().unwrap())
        .await
        .unwrap();
    let (server, _peer) = router.accept().await.unwrap();
    let (read, _write) = server.into_split();
    let mut gate = super::admit::Gate::admitted(read, b"GET / HTTP/1.1\r\n\r\n".to_vec());
    client.write_all(b"body").await.unwrap();
    client.shutdown().await.unwrap();
    let mut all = Vec::new();
    gate.read_to_end(&mut all).await.unwrap();
    assert_eq!(all, b"GET / HTTP/1.1\r\n\r\nbody");
}

#[test]
fn a_page_of_another_site_reaches_no_box_port_but_a_link_to_one_opens_it() {
    let head = |lines: &str| format!("{lines}\r\nHost: 5173.web-box.localhost\r\n\r\n");
    let refused = [
        "POST / HTTP/1.1\r\nSec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: document",
        "GET / HTTP/1.1\r\nSec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: iframe",
        "GET /api HTTP/1.1\r\nSec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: cors",
        "POST / HTTP/1.1\r\nOrigin: https://evil.example",
        "GET /socket HTTP/1.1\r\nOrigin: http://5173.other-box.localhost",
        "POST / HTTP/1.1\r\nOrigin: null",
    ];
    for lines in refused {
        assert!(cross_site(head(lines).as_bytes(), "web-box"), "{lines}");
    }
    let taken = [
        "GET / HTTP/1.1\r\nSec-Fetch-Site: none\r\nSec-Fetch-Mode: navigate",
        "GET / HTTP/1.1\r\nSec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: document",
        "POST /api HTTP/1.1\r\nSec-Fetch-Site: same-site\r\nSec-Fetch-Mode: cors",
        "POST /api HTTP/1.1\r\nOrigin: http://3000.web-box.localhost",
        "GET / HTTP/1.1",
    ];
    for lines in taken {
        assert!(!cross_site(head(lines).as_bytes(), "web-box"), "{lines}");
    }
}

/// A port the box stops listening on is free here again, and taken back when it listens again.
#[tokio::test]
async fn a_port_the_box_closes_is_given_back_and_taken_again() {
    let shared = Arc::new(Shared::new());
    let (held, telling, ending) = held();
    opened(&shared, "box", "web-box", &held);
    let mut served = shared.subscribe();
    let serving = tokio::spawn(serve(Arc::clone(&shared), "box".into(), held));
    let free = {
        let (v4, _v6) = bind(0).await.unwrap();
        v4.local_addr().unwrap().port()
    };
    let listening =
        |generation| Ports::new(generation, vec![(IpAddr::V4(Ipv4Addr::LOCALHOST), free)]);
    telling.send_replace(listening(1));
    served.wait_for(|served| served.len() == 1).await.unwrap();
    // A connection the agent accepted and closed first leaves TIME_WAIT on the port.
    let connected = TcpStream::connect((Ipv4Addr::LOCALHOST, free))
        .await
        .unwrap();
    drop(connected);
    telling.send_replace(Ports::new(2, Vec::new()));
    served.wait_for(Vec::is_empty).await.unwrap();
    assert!(
        listener(SocketAddr::from((Ipv4Addr::LOCALHOST, free)), true).is_ok(),
        "the port is free here once the box closed it"
    );
    telling.send_replace(listening(3));
    let shown = served
        .wait_for(|served| served.len() == 1)
        .await
        .unwrap()
        .clone();
    assert!(shown.iter().all(|served| served.localhost), "{shown:?}");
    ending.send_replace(Some("stopped".into()));
    serving.await.unwrap();
}
