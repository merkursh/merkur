//! A connection without a verified ticket holds only a pending place, never a
//! session task, and a full pending pool still lets a ticketed peer in.
use super::retirement_tests::endpoints;
use super::tests::{attach_test_peer, read_test_lifecycle};
use super::*;
use crate::admission::FairPool;
use crate::splice::MAX_SPLICE_SESSION_TASKS;

#[tokio::test]
async fn a_full_pending_pool_retries_a_dial_that_then_displaces_an_unticketed_one() {
    let (server, client, url) = endpoints();
    let registry = SpliceRegistry::new();
    let accept = tokio::spawn(accept_loop_with(
        Arc::new(server),
        registry.clone(),
        crate::attach_ticket::test_key(),
        crate::egress_budget::test_open_budget(),
        FairPool::with_capacity(1),
    ));

    // Completes its handshake and never sends a preface: the pool's only place.
    let stalled = client
        .connect(&url)
        .await
        .expect("unticketed peer connects");
    assert_eq!(
        registry.available_session_tasks(),
        MAX_SPLICE_SESSION_TASKS,
        "a peer without a verified ticket took a session task"
    );

    // Its first packet finds the pool full and unproven, so it is asked to
    // retry; proven, it takes the unticketed peer's place at once, well before
    // that peer's admission deadline could have freed it.
    let (_browser, _browser_control, mut browser_lifecycle, _) = tokio::time::timeout(
        ADMISSION_TIMEOUT / 4,
        attach_test_peer(&client, &url, "admitted", Role::Browser),
    )
    .await
    .expect("the ticketed peer waited for the pending place to expire");
    assert!(matches!(
        read_test_lifecycle(&mut browser_lifecycle).await,
        SpliceControlEvent::CounterpartPresent { present: false, .. }
    ));
    tokio::time::timeout(Duration::from_secs(5), stalled.closed())
        .await
        .expect("the displaced unticketed peer was not closed");

    let (_daemon, _daemon_control, _daemon_lifecycle, _quote) =
        attach_test_peer(&client, &url, "admitted", Role::Daemon).await;
    let event = read_test_lifecycle(&mut browser_lifecycle).await;
    assert!(
        matches!(event, SpliceControlEvent::CounterpartAttached { .. }),
        "{event:?}"
    );
    accept.abort();
}

#[tokio::test]
async fn a_stalled_proven_place_of_the_dialers_own_network_yields_after_its_tenure() {
    const TENURE: Duration = Duration::from_millis(300);
    let (server, client, url) = endpoints();
    let registry = SpliceRegistry::new();
    let accept = tokio::spawn(accept_loop_with(
        Arc::new(server),
        registry.clone(),
        crate::attach_ticket::test_key(),
        crate::egress_budget::test_open_budget(),
        FairPool::with_tenure(2, TENURE),
    ));

    // Two stalls fill the pool unproven; two more, retried into proof, take
    // their places. The pool now holds two proven stalls of this network, which
    // no share rule can take for a dial from the same network.
    let mut stalled = Vec::new();
    for _ in 0..4 {
        stalled.push(client.connect(&url).await.expect("stalled peer connects"));
    }
    let started = tokio::time::Instant::now();
    let (_browser, _control, mut lifecycle, _) = tokio::time::timeout(
        ADMISSION_TIMEOUT / 2,
        attach_test_peer(&client, &url, "tenure", Role::Browser),
    )
    .await
    .expect("the dial waited for a stalled place's admission deadline");
    assert!(
        started.elapsed() >= TENURE,
        "a place yielded before its tenure"
    );
    assert!(matches!(
        read_test_lifecycle(&mut lifecycle).await,
        SpliceControlEvent::CounterpartPresent { present: false, .. }
    ));
    let mut closed = tokio::task::JoinSet::new();
    for peer in &stalled {
        let peer = peer.quic_connection().clone();
        closed.spawn(async move { peer.closed().await });
    }
    tokio::time::timeout(Duration::from_secs(5), closed.join_next())
        .await
        .expect("the displaced stalled peer was not closed");
    accept.abort();
}
