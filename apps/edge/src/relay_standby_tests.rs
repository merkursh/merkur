//! Daemon standbys against a real accept loop: a claim joins the splice as a
//! fresh tunnel would, a claim for another daemon ends the standby, and a
//! standby whose ticket lapses closes as expired. A spliced tunnel is held to
//! its tickets the same way.

use std::sync::Arc;
use std::time::Duration;

use merkur_edge_protocol::{
    PREFACE_VERSION, Role, RoutingAttachment, RoutingPreface, STANDBY_EXPIRED_CLOSE_CODE,
    STANDBY_EXPIRED_CLOSE_REASON, TICKET_EXPIRED_CLOSE_CODE, TICKET_EXPIRED_CLOSE_REASON,
};
use wtransport::endpoint::endpoint_side::Client;
use wtransport::error::ConnectionError;
use wtransport::tls::Sha256Digest;
use wtransport::{ClientConfig, Endpoint, SendStream};

use super::tests::{TEST_INCARNATION, attach_test_peer, read_test_lifecycle};
use super::{
    DELIVERY_QUOTE_STREAM_PREFACE, EndpointSecret, SpliceRegistry, accept_loop, build_server,
};
use crate::attach_ticket::{TEST_ACCOUNT_ID, TEST_DAEMON_ID, TicketRole, test_key};
use crate::cert::EdgeCert;

struct TestEdge {
    url: String,
    client: Endpoint<Client>,
    accept: tokio::task::JoinHandle<()>,
}

fn edge() -> TestEdge {
    let cert = EdgeCert::generate(&["localhost"]).expect("test edge certificate");
    let server = Arc::new(
        build_server(
            &cert,
            "127.0.0.1:0".parse().expect("bind address"),
            &EndpointSecret::generate().expect("secret"),
        )
        .expect("test edge server"),
    );
    let port = server.local_addr().expect("server address").port();
    let accept = tokio::spawn(accept_loop(
        server,
        SpliceRegistry::new(),
        test_key(),
        crate::egress_budget::test_open_budget(),
    ));
    let client = Endpoint::client(
        ClientConfig::builder()
            .with_bind_default()
            .with_server_certificate_hashes([Sha256Digest::new(cert.cert_hash)])
            .build(),
    )
    .expect("test client endpoint");
    TestEdge {
        url: format!("https://127.0.0.1:{port}"),
        client,
        accept,
    }
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock after the epoch")
        .as_secs()
}

/// A daemon preface of `attachment` for `session_id`, its ticket expiring at
/// `expiry`.
fn record(
    daemon_id: &str,
    session_id: &str,
    attachment: RoutingAttachment,
    expiry: u64,
) -> Vec<u8> {
    RoutingPreface {
        session_id: session_id.to_string(),
        role: Role::Daemon,
        version: PREFACE_VERSION,
        attachment,
        daemon_id: daemon_id.to_string(),
        ticket: test_key()
            .issue(TicketRole::Daemon, TEST_ACCOUNT_ID, daemon_id, "", expiry)
            .expect("daemon ticket"),
    }
    .encode()
}

fn standby() -> RoutingAttachment {
    RoutingAttachment::Standby {
        incarnation: TEST_INCARNATION.to_string(),
    }
}

fn tunnel() -> RoutingAttachment {
    RoutingAttachment::Tunnel {
        incarnation: TEST_INCARNATION.to_string(),
    }
}

/// A standby of `TEST_DAEMON_ID`, its preface stream open.
async fn open_standby(
    edge: &TestEdge,
    expiry: u64,
) -> (wtransport::Connection, SendStream, wtransport::RecvStream) {
    let connection = edge
        .client
        .connect(&edge.url)
        .await
        .expect("standby connects");
    let (mut send, recv) = connection
        .open_bi()
        .await
        .expect("open preface stream")
        .await
        .expect("establish preface stream");
    send.write_all(&record(TEST_DAEMON_ID, "", standby(), expiry))
        .await
        .expect("write standby preface");
    (connection, send, recv)
}

#[tokio::test]
async fn a_claimed_standby_joins_the_splice_as_a_fresh_tunnel_does() {
    let edge = edge();
    let session_id = "standby-claimed";
    let (daemon, mut send, mut control) = open_standby(&edge, now_secs() + 90).await;
    // Idle past the pending pool's release, then renew the ticket once.
    tokio::time::sleep(Duration::from_millis(50)).await;
    send.write_all(&record(TEST_DAEMON_ID, "", standby(), now_secs() + 120))
        .await
        .expect("renew the standby's ticket");
    send.write_all(&record(
        TEST_DAEMON_ID,
        session_id,
        tunnel(),
        now_secs() + 90,
    ))
    .await
    .expect("claim the standby");
    let (mut quote_send, _quote_recv) = daemon
        .open_bi()
        .await
        .expect("open delivery-quote stream")
        .await
        .expect("establish delivery-quote stream");
    quote_send
        .write_all(DELIVERY_QUOTE_STREAM_PREFACE)
        .await
        .expect("write delivery-quote preface");
    read_test_lifecycle(&mut control).await;
    let (browser, _browser_send, mut browser_control, _) =
        attach_test_peer(&edge.client, &edge.url, session_id, Role::Browser).await;
    read_test_lifecycle(&mut browser_control).await;
    daemon
        .send_datagram(b"through-a-standby")
        .expect("daemon datagram");
    let received = tokio::time::timeout(Duration::from_secs(3), browser.receive_datagram())
        .await
        .expect("relayed datagram timeout")
        .expect("relayed datagram");
    assert_eq!(received.payload().as_ref(), b"through-a-standby");
    edge.accept.abort();
}

#[tokio::test]
async fn a_renewal_that_moves_no_expiry_later_ends_the_standby() {
    let edge = edge();
    let expiry = now_secs() + 90;
    let (daemon, mut send, _control) = open_standby(&edge, expiry).await;
    send.write_all(&record(TEST_DAEMON_ID, "", standby(), expiry))
        .await
        .expect("restate the same ticket");
    let closed = tokio::time::timeout(Duration::from_secs(3), daemon.closed())
        .await
        .expect("the edge ends the standby");
    let ConnectionError::ApplicationClosed(close) = closed else {
        panic!("closed by the edge: {closed:?}");
    };
    assert_eq!(close.reason(), b"bad-standby");
    edge.accept.abort();
}

#[tokio::test]
async fn a_claim_naming_another_daemon_ends_the_standby() {
    let edge = edge();
    let (daemon, mut send, _control) = open_standby(&edge, now_secs() + 90).await;
    send.write_all(&record(
        "another-daemon",
        "standby-stolen",
        tunnel(),
        now_secs() + 90,
    ))
    .await
    .expect("write the foreign claim");
    let closed = tokio::time::timeout(Duration::from_secs(3), daemon.closed())
        .await
        .expect("the edge ends the standby");
    let ConnectionError::ApplicationClosed(close) = closed else {
        panic!("closed by the edge: {closed:?}");
    };
    assert_eq!(close.reason(), b"bad-standby");
    edge.accept.abort();
}

#[tokio::test]
async fn a_standby_whose_ticket_lapses_closes_as_expired() {
    let edge = edge();
    // Verifies now, within the skew tolerance, and lapses a second later.
    let (daemon, _send, _control) = open_standby(&edge, now_secs() - 59).await;
    let closed = tokio::time::timeout(Duration::from_secs(5), daemon.closed())
        .await
        .expect("the edge expires the standby");
    let ConnectionError::ApplicationClosed(close) = closed else {
        panic!("closed by the edge: {closed:?}");
    };
    assert_eq!(
        close.code(),
        wtransport::VarInt::from_u32(STANDBY_EXPIRED_CLOSE_CODE)
    );
    assert_eq!(close.reason(), STANDBY_EXPIRED_CLOSE_REASON);
    edge.accept.abort();
}

/// A tunnel of `TEST_DAEMON_ID` for `session_id`, its ticket expiring at
/// `expiry`, attached and answered by the edge; its preface stream open.
async fn open_tunnel(
    edge: &TestEdge,
    session_id: &str,
    expiry: u64,
) -> (wtransport::Connection, SendStream, wtransport::RecvStream) {
    let connection = edge
        .client
        .connect(&edge.url)
        .await
        .expect("tunnel connects");
    let (mut send, mut control) = connection
        .open_bi()
        .await
        .expect("open preface stream")
        .await
        .expect("establish preface stream");
    send.write_all(&record(TEST_DAEMON_ID, session_id, tunnel(), expiry))
        .await
        .expect("write tunnel preface");
    let (mut quote_send, _quote_recv) = connection
        .open_bi()
        .await
        .expect("open delivery-quote stream")
        .await
        .expect("establish delivery-quote stream");
    quote_send
        .write_all(DELIVERY_QUOTE_STREAM_PREFACE)
        .await
        .expect("write delivery-quote preface");
    read_test_lifecycle(&mut control).await;
    (connection, send, control)
}

/// How the edge closed `connection`, waiting at most `within`.
async fn edge_close(connection: &wtransport::Connection, within: Duration) -> (u32, Vec<u8>) {
    let closed = tokio::time::timeout(within, connection.closed())
        .await
        .expect("the edge ends the tunnel");
    let ConnectionError::ApplicationClosed(close) = closed else {
        panic!("closed by the edge: {closed:?}");
    };
    let code = u32::try_from(close.code().into_inner()).expect("an edge close code");
    (code, close.reason().to_vec())
}

#[tokio::test]
async fn a_spliced_tunnel_whose_ticket_lapses_closes_as_expired() {
    let edge = edge();
    // Verifies now, within the skew tolerance, and lapses a second later.
    let (daemon, _send, _control) = open_tunnel(&edge, "tunnel-lapsed", now_secs() - 59).await;
    assert_eq!(
        edge_close(&daemon, Duration::from_secs(5)).await,
        (
            TICKET_EXPIRED_CLOSE_CODE,
            TICKET_EXPIRED_CLOSE_REASON.to_vec()
        )
    );
    edge.accept.abort();
}

#[tokio::test]
async fn a_tunnel_restated_under_a_later_ticket_outlives_the_first() {
    let edge = edge();
    let session_id = "tunnel-renewed";
    let (daemon, mut send, _control) = open_tunnel(&edge, session_id, now_secs() - 59).await;
    send.write_all(&record(
        TEST_DAEMON_ID,
        session_id,
        tunnel(),
        now_secs() + 90,
    ))
    .await
    .expect("restate the tunnel");
    assert!(
        tokio::time::timeout(Duration::from_secs(3), daemon.closed())
            .await
            .is_err(),
        "the renewed tunnel stays open past its first ticket"
    );
    edge.accept.abort();
}

#[tokio::test]
async fn a_restatement_for_another_session_or_no_later_expiry_ends_the_tunnel() {
    let edge = edge();
    let expiry = now_secs() + 90;
    let (moved, mut send, _control) = open_tunnel(&edge, "tunnel-moved", expiry).await;
    send.write_all(&record(
        TEST_DAEMON_ID,
        "tunnel-elsewhere",
        tunnel(),
        expiry + 30,
    ))
    .await
    .expect("restate for another session");
    assert_eq!(
        edge_close(&moved, Duration::from_secs(3)).await,
        (super::CLOSE_CODE, b"bad-tunnel".to_vec())
    );
    let (stale, mut send, _control) = open_tunnel(&edge, "tunnel-stale", expiry).await;
    send.write_all(&record(TEST_DAEMON_ID, "tunnel-stale", tunnel(), expiry))
        .await
        .expect("restate the same ticket");
    assert_eq!(
        edge_close(&stale, Duration::from_secs(3)).await,
        (super::CLOSE_CODE, b"bad-tunnel".to_vec())
    );
    edge.accept.abort();
}
