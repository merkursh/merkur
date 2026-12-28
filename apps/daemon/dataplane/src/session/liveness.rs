//! Per-path liveness: heartbeat ping/pong, RTT attribution, staleness
//! sweep, and auth-timeout eviction.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use tokio::sync::RwLock;
use tracing::{info, warn};

use crate::auth::DaemonIdentity;
use crate::connection::{PeerDisplayState, PeerMap, PeerTransport};
use crate::ipc::events::*;
use crate::network::NetworkState;
use crate::network::peer::{DeliveryMode, PeerMessage, ReliablePayload};
use crate::network::protocol::*;
use crate::session::policy::SessionPolicy;
use crate::session::resume::{ParkedPeers, park_disconnected_peer};
use crate::session::wt_upgrade_flow::{WT_UPGRADE_PENDING_TTL_MS, WtUpgradePending};
use crate::transport::{
    transport_send_datagram, transport_send_recoverable, transport_send_reliable_with_fallback,
};
use crate::{now_ms_since, send_json_event};

/// Tell the client its resume repair is complete, once every row it selected
/// has reached a transport.
///
/// The browser holds new pixels until this lands or its visual frame bound expires,
/// which is what turns a reconnect repaint from a row-by-row reveal into one
/// step. The marker names every display sequence that admitted at least one of
/// those rows. A largest-sequence watermark would lie in the presence of a
/// datagram hole. Sent on the reliable CTRL lane; the arming is retired only
/// after that lane accepts the marker, so immediate carrier refusal can retry.
pub(crate) async fn send_resume_repair_end_if_complete(
    peers: &mut PeerMap,
    peer_id: &str,
    now_ms: f64,
) {
    let Some(peer) = peers.get_mut(peer_id) else {
        return;
    };
    if !peer.authenticated {
        return;
    }
    if peer.display_cache.resume_repair_requires_snapshot() {
        warn!(
            "resume repair membership overflow, replacing with snapshot: peer={} generation={}",
            peer.peer_id, peer.generation,
        );
        peer.display_cache.abandon_resume_repair();
        peer.needs_snapshot = true;
        return;
    }
    let Some((repair_id, repair_members)) = peer.display_cache.completed_resume_repair() else {
        return;
    };
    let generation = peer.generation;
    const CTRL_PROTO_HEADER: usize = 4;
    const FIXED_BODY_BYTES: usize = 10;
    const MEMBER_BYTES: usize = 6;
    let body_len = FIXED_BODY_BYTES + repair_members.len().saturating_mul(MEMBER_BYTES);
    let mut payload: Vec<u8> = Vec::with_capacity(CTRL_PROTO_HEADER + body_len);
    payload.push(MSG_TYPE_DISPLAY_REPAIR_END);
    let body_len_u32 = u32::try_from(body_len).unwrap_or(0);
    payload.push(((body_len_u32 >> 16) & 0xff) as u8);
    payload.push(((body_len_u32 >> 8) & 0xff) as u8);
    payload.push((body_len_u32 & 0xff) as u8);
    payload.extend_from_slice(&generation.to_be_bytes());
    payload.extend_from_slice(&repair_id.to_be_bytes());
    payload.extend_from_slice(&(repair_members.len() as u16).to_be_bytes());
    for member in repair_members {
        payload.extend_from_slice(&member.row.to_be_bytes());
        payload.extend_from_slice(&member.minimum_seq.to_be_bytes());
    }
    let Some(payload) = peer.seal_stream(CHANNEL_CTRL, &payload) else {
        return;
    };
    let primary = peer.primary_path(now_ms);
    let edge = peer.edge_tunnel.clone();
    let sent_path = transport_send_reliable_with_fallback(
        &mut peer.paths,
        primary,
        CHANNEL_CTRL,
        ReliablePayload::Heap(payload),
        peer.direct_session.as_ref(),
        edge.as_ref(),
        now_ms,
    );
    if sent_path.is_some() {
        peer.display_cache.finish_resume_repair_marker();
    }
}

/// Send the screen check no display datagram took: the interval ended with nothing to send, or
/// the datagram that had it was lost.
pub(crate) fn send_screen_check_if_due(peers: &mut PeerMap, peer_id: &str, now_ms: f64) {
    let Some(peer) = peers.get_mut(peer_id) else {
        return;
    };
    if !peer.authenticated
        || !peer.views_terminal()
        || !peer.display_cache.initialized
        || peer.needs_snapshot
    {
        return;
    }
    let Some(check) = peer.display_cache.screen_check_due(None, now_ms) else {
        return;
    };
    let mut body = Vec::with_capacity(48);
    // The highest seq handed to a transport, as a failed send consumes one that never arrives.
    check.write_record(
        peer.generation,
        peer.last_display_seq_sent,
        peer.display_cache.sent_row_hashes.len(),
        &mut body,
    );
    let frame = encode_proto_frame(MSG_TYPE_DISPLAY_SCREEN_CHECK, &body);
    let Some(payload) = peer.seal_stream(CHANNEL_CTRL, &frame) else {
        return;
    };
    let primary = peer.primary_path(now_ms);
    let edge = peer.edge_tunnel.clone();
    let sent = transport_send_reliable_with_fallback(
        &mut peer.paths,
        primary,
        CHANNEL_CTRL,
        ReliablePayload::Heap(payload),
        peer.direct_session.as_ref(),
        edge.as_ref(),
        now_ms,
    );
    if sent.is_some() {
        peer.display_cache.note_screen_checked(now_ms);
        peer.display_cache.screen_checks.note_recorded(&check);
    }
}

pub(crate) fn handle_heartbeat_ping(
    msg: &PeerMessage,
    body: &[u8],
    peers: &mut PeerMap,
    now_ms: f64,
) {
    let Some(HeartbeatPing { token, echo }) = HeartbeatPing::parse(body) else {
        return;
    };
    // The inbound PING was opened at the dispatch gate, so the peer is E2E-ready
    // here (a pre-E2E PING would have been dropped before this handler ran).
    // Fetch the peer mutably up front: the PONG echo must be sealed, and the
    // same borrow records the liveness evidence.
    let Some(peer) = peers.get_mut(&*msg.peer_node_id) else {
        return;
    };
    // Echo the PONG on the SAME path the PING arrived on — never a fanout. This
    // is how the originator attributes RTT to the correct path, and the browser
    // seals its own ping once per provider precisely so each path is measured by
    // its own round trip. A ping that came reliably asks for a reliable answer
    // beside the timed one: the session has lost something, or waited an RTO.
    let pong_us = send_pong_datagram(peer, msg, token);
    if msg.delivery == DeliveryMode::Stream {
        send_pong_twin(peer, msg, token);
    }
    let path = peer.paths.get_mut(msg.via_transport);
    // The PING itself proves the DOWNLINK only — it is the browser's frame. The
    // PONG it echoes is the answer to ours: that one arrived.
    path.record_inbound_activity();
    if let Some(echo) = echo {
        if let Some(rtt_ms) = echo_rtt_ms(echo, pong_us) {
            path.record_authenticated_activity(now_ms);
            path.record_rtt_sample(rtt_ms);
            path.record_network_rtt_sample(rtt_ms);
        }
    } else if path.pong_sent {
        // The last PONG has not arrived. Ask now rather than wait out the interval.
        path.heartbeat_probe_requested = true;
    }
    path.pong_sent = true;
}

/// The low half of a pong's clock, which is what a ping echoes of it.
fn echoed_clock(us: u64) -> u32 {
    let [.., a, b, c, d] = us.to_be_bytes();
    u32::from_be_bytes([a, b, c, d])
}

/// The round trip of the pong a ping echoes: from its clock to `now_us`, less the time the browser
/// held it. One clock, this daemon's, and one duration of the browser's.
fn echo_rtt_ms(echo: PongEcho, now_us: u64) -> Option<f64> {
    let since_us = echoed_clock(now_us).wrapping_sub(echo.clock_us);
    let rtt_ms = f64::from(since_us) / 1_000.0 - f64::from(echo.held_ms);
    // The browser's milliseconds are whole, so a short round trip can come out below none.
    (-1.0..=SessionPolicy::PATH_STALE_THRESHOLD_MS)
        .contains(&rtt_ms)
        .then(|| rtt_ms.max(1.0))
}

/// An input run's request for a reliable answer.
#[derive(Clone, Copy, Debug)]
pub(crate) struct InputProbe {
    /// The run's last sequence.
    pub(crate) top_seq: u32,
    /// The run was sent again, so an answer to it was not heard.
    pub(crate) again: bool,
}

/// Give an input run the reliable answer it asked for, on the
/// carrier that delivered it, after its entries were offered to the PTY.
///
/// The browser arms its deadline on the emit, and the display frame that states
/// the input retracts it. That frame is one datagram. When it is lost the browser
/// sends the run again, and on a long round trip the second answer would come
/// after the deadline, so there it asks for one that is retransmitted:
///
/// - `ack_follows`: the PTY writer had nothing outstanding when the run arrived
///   and took every entry of it, so its input ACK leaves within a turn or two.
///   That ACK then takes the reliable lane although a display frame states it.
/// - Otherwise (a reorder gap, a refusal, retained reliable input, or a writer
///   still busy with earlier writes, as a stopped foreground process leaves it)
///   no ACK can be promised: an empty pong goes now, as a datagram and reliably.
///   It is proof and no sample.
///
/// One case stays uncovered: the writer was idle and took the run, but this
/// very write is the first to block on a full kernel input queue. The browser's
/// deadline lapses once, its standby dial starts, and the ladder's CTRL probe,
/// never permit- or PTY-gated, answers and retires it. No eviction: that needs
/// two unanswered round trips.
///
/// A run arrives as a datagram and on the stream; the second copy is silent,
/// unless the browser says it sent the run again.
pub(crate) fn answer_input_probe(
    msg: &PeerMessage,
    InputProbe { top_seq, again }: InputProbe,
    ack_follows: bool,
    peers: &mut PeerMap,
) {
    let Some(peer) = peers.get_mut(&*msg.peer_node_id) else {
        return;
    };
    let answered = peer
        .input_answers
        .probe
        .is_some_and(|answered| !crate::connection::seq_lt(answered, top_seq));
    if answered && !again {
        return;
    }
    if !answered {
        peer.input_answers.probe = Some(top_seq);
    }
    if ack_follows {
        peer.input_answers.reliable_owed = Some(top_seq);
        return;
    }
    let frame = [MSG_TYPE_HEARTBEAT_PONG, 0, 0, 0];
    if let Some(wire) = peer.seal_control_wire(CHANNEL_CTRL, &frame) {
        transport_send_datagram(
            msg.via_transport,
            &wire,
            peer.direct_session.as_ref(),
            peer.edge_tunnel.as_ref(),
        );
    }
    send_reliable_twin(peer, msg, &frame);
}

/// Admitted on the exact arriving carrier or not at all: a refused queue costs this copy.
fn send_reliable_twin(peer: &mut PeerDisplayState, msg: &PeerMessage, frame: &[u8]) {
    let Some(sealed) = peer.seal_stream(CHANNEL_CTRL, frame) else {
        return;
    };
    let _ = transport_send_recoverable(
        msg.via_transport,
        CHANNEL_CTRL,
        ReliablePayload::Heap(sealed),
        peer.direct_session.as_ref(),
        peer.edge_tunnel.as_ref(),
    );
}

/// A pong's `[type][len:u24][token]`, for a body of `len`.
fn pong_head(
    len: usize,
    token: [u8; HEARTBEAT_TOKEN_BYTES],
) -> [u8; PROTO_HEADER_BYTES + HEARTBEAT_TOKEN_BYTES] {
    let mut head = [0; PROTO_HEADER_BYTES + HEARTBEAT_TOKEN_BYTES];
    head[0] = MSG_TYPE_HEARTBEAT_PONG;
    head[1..PROTO_HEADER_BYTES].copy_from_slice(&crate::connection::proto_body_len(len));
    head[PROTO_HEADER_BYTES..].copy_from_slice(&token);
    head
}

/// The DATAGRAM echo is the RTT sample. Nothing retransmits it and no
/// application queue sits ahead of it, so it measures the network and nothing
/// else. The browser opens it by delivery mode (openDatagram on CTRL's datagram
/// sub-lane). Returns the clock it carries.
fn send_pong_datagram(
    peer: &mut PeerDisplayState,
    msg: &PeerMessage,
    token: [u8; HEARTBEAT_TOKEN_BYTES],
) -> u64 {
    // Built on the stack: `[type][len:u24][token][monotonic µs:u64]`.
    let mut frame = [0; PROTO_HEADER_BYTES + HEARTBEAT_TIMED_PONG_BYTES];
    let (head, clock) = frame.split_at_mut(PROTO_HEADER_BYTES + HEARTBEAT_TOKEN_BYTES);
    head.copy_from_slice(&pong_head(HEARTBEAT_TIMED_PONG_BYTES, token));
    let now_us = merkur_graphics::animation::monotonic_us();
    clock.copy_from_slice(&now_us.to_be_bytes());
    if let Some(wire) = peer.seal_control_wire(CHANNEL_CTRL, &frame) {
        transport_send_datagram(
            msg.via_transport,
            &wire,
            peer.direct_session.as_ref(),
            peer.edge_tunnel.as_ref(),
        );
    }
    now_us
}

/// The reliable CTRL twin is LIVENESS proof, not a sample. The browser arms a
/// one-RTO pong deadline, and a dropped datagram pong is indistinguishable there
/// from a dead uplink: on a path that loses datagrams, every lost echo would
/// escalate to the probe ladder and — with a warm standby held — evict a healthy
/// carrier. With the twin, a lost datagram pong becomes a LATE pong instead of a
/// missing one, so a browser whose session has lost something asks for it by
/// pinging on the stream. Receiving both is harmless by construction: the browser calls
/// `recordPongProof` (idempotent probe cancellation) on every pong and
/// `resolvePongRtt` dedups per (timestamp, path), so the second copy contributes
/// no second RTT sample. Sealed separately because Noise nonces are per
/// sub-lane; the ciphertext cannot be shared.
///
/// Admitted on the EXACT arriving carrier, with no fallback: a refused queue
/// costs this one twin and nothing else. Falling through to the other path
/// would answer on a carrier that never carried this ping, and the browser
/// dedups its RTT sample per (timestamp, path) — so the echo would spend the
/// other path's slot for this timestamp on THIS path's latency, and the sample
/// that primary-path selection compares would be attributed to the wrong
/// carrier.
///
/// The admission outcome is deliberately NOT accounted against path health, in
/// either direction. `record_inbound_activity()` owns this path's health for a
/// ping: the PING itself is the evidence, and it just proved the downlink. A
/// refused twin is ordinary local backpressure on a shared reliable queue — the
/// same category `transport_try_send_maintenance_reliable_with_fallback`
/// documents as not-a-path-failure — so charging it toward
/// `PATH_SEND_FAILURE_THRESHOLD` would let a CTRL queue that is merely full
/// during bulk output mark a live carrier unavailable, and crediting the
/// success would zero a display path's genuine failure count with a probe that
/// proves nothing about it.
///
/// It carries no clock, because the browser reads one only off the copy it times.
fn send_pong_twin(
    peer: &mut PeerDisplayState,
    msg: &PeerMessage,
    token: [u8; HEARTBEAT_TOKEN_BYTES],
) {
    send_reliable_twin(peer, msg, &pong_head(HEARTBEAT_TOKEN_BYTES, token));
}

/// RTT of a heartbeat round-trip: the PONG echoes the PING's unix-epoch-ms
/// send timestamp, which this daemon stamped — same clock, no peer-clock
/// trust needed. Returns None for nonsense samples (clock stepped backwards,
/// or an echo so old the path was already considered stale).
pub(crate) fn pong_rtt_sample_ms(echoed_unix_ms: u64, now_unix_ms: u64) -> Option<f64> {
    if now_unix_ms < echoed_unix_ms {
        return None;
    }
    let rtt_ms = (now_unix_ms - echoed_unix_ms) as f64;
    if rtt_ms > SessionPolicy::PATH_STALE_THRESHOLD_MS {
        return None;
    }
    Some(rtt_ms.max(1.0))
}

pub(crate) fn handle_heartbeat_pong(
    msg: &PeerMessage,
    body: &[u8],
    peers: &mut PeerMap,
    start_instant: Instant,
) {
    if let Some(peer) = peers.get_mut(&*msg.peer_node_id) {
        let path = peer.paths.get_mut(msg.via_transport);
        path.record_authenticated_activity(now_ms_since(start_instant));
        // The client replies on the same path the PING arrived, so this is
        // a correctly-attributed per-path RTT sample. It keeps a path's
        // EWMA current for liveness timing and the resend floor before the
        // browser's announcement arrives; a sleeping radio answers it late,
        // which is why it ranks no carrier.
        let echoed_unix_ms = u64::from_be_bytes([
            body[0], body[1], body[2], body[3], body[4], body[5], body[6], body[7],
        ]);
        let now_unix_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        if let Some(rtt_sample_ms) = pong_rtt_sample_ms(echoed_unix_ms, now_unix_ms) {
            path.record_rtt_sample(rtt_sample_ms);
            // Heartbeat PONG = pure network round-trip (no frame apply latency).
            // Feed the network-only EWMA that the datagram rate-limiter reads.
            path.record_network_rtt_sample(rtt_sample_ms);
        }
    }
}

/// One tick of the daemon heartbeat: prune stale pending WT upgrades,
/// send per-path pings, sweep stale paths, evict dead peers, and enforce
/// auth timeouts. Extracted verbatim from the run-loop select arm.
fn path_heartbeat_due(path: &crate::connection::PathHealth, now_ms: f64) -> bool {
    if path.heartbeat_probe_requested {
        return true;
    }
    if !path.available {
        return false;
    }
    // The browser's pings and display ACKs complete round trips too: while they
    // do, this end has nothing to ask.
    let since_ping = now_ms - path.last_heartbeat_sent_ms;
    if since_ping.min(now_ms - path.last_ack_at_ms) >= SessionPolicy::PATH_HEARTBEAT_INTERVAL_MS {
        return true;
    }
    let rto = SessionPolicy::rto_ms(path.rtt_ewma_ms, path.jitter_ewma_ms);
    let suspect = path.last_ack_at_ms > 0.0
        && (now_ms - path.last_ack_at_ms)
            > SessionPolicy::path_suspect_after_ms(rto, now_ms, path.oldest_unanswered_send_ms);
    suspect && since_ping >= SessionPolicy::HEARTBEAT_TICK_MS as f64
}

/// What to do about a peer whose browser has left the splice.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CounterpartDetachAction {
    /// A direct WebTransport carrier still owns this peer; the edge is a
    /// redundant path and nothing changes.
    Ignore,
    /// Hold the edge tunnel and the peer's state for a returning browser.
    Rebind,
    /// Preserve display state for a full fresh authentication, but give up the
    /// tunnel. This is the behaviour every reconnect had before rebind existed,
    /// and every abandoned rebind lands back on it.
    Park,
    /// Nothing worth preserving: no authenticated session or no display cache.
    Retire,
}

/// Decide how a browser departure should be handled for one peer.
pub(crate) fn classify_counterpart_detach(
    peer: &PeerDisplayState,
    _now_ms: f64,
) -> CounterpartDetachAction {
    if peer.paths.webtransport.available {
        return CounterpartDetachAction::Ignore;
    }
    if !peer.holds_retained_session() {
        return CounterpartDetachAction::Retire;
    }
    if peer.rebind.is_none() {
        return CounterpartDetachAction::Park;
    }
    // Retention is a resource window, independent of authorization. An expired
    // epoch may be renewed on this signaling lane; it still cannot admit a rebind.
    CounterpartDetachAction::Rebind
}

/// An authenticated, display-holding peer with a rebind lineage and no live
/// path, as a browser that just went away leaves it.
#[cfg(test)]
pub(crate) fn lineage_peer(now_ms: f64) -> PeerDisplayState {
    let mut peer = PeerDisplayState::new("direct-browser".into(), PeerTransport::WebTransport);
    peer.authenticated = true;
    peer.display_cache.resize(1, 1);
    peer.display_cache.initialized = true;
    peer.rebind = Some(crate::connection::RebindState {
        secret: [0x5a; 64],
        counter: 3,
        lineage_digest: [0x5b; 64],
        genesis_at_ms: now_ms - 1_000.0,
        authorization: crate::session::authorization_epoch::AuthorizationEpoch::new(
            u64::MAX,
            [0; 64],
            0,
            now_ms,
        ),
        highest_attempt: 0,
        in_flight: None,
        pending_refusal: None,
    });
    peer.paths.webtransport.available = false;
    peer.paths.edge.available = false;
    peer
}

/// Whether `peer` is the authenticated lineage of `session_id` a returning
/// browser can still rebind: it is live or held (a parked peer has left the
/// peer map), and it keeps the chaining secret.
pub(crate) fn holds_lineage(peer: &PeerDisplayState, session_id: &str) -> bool {
    peer.authenticated && peer.rebind.is_some() && peer.signal_session_id == session_id
}

/// A peer with no live path: hold it for its returning browser, or say it is
/// not worth holding. Every place that finds a peer's last path gone asks
/// here, so whether the lineage survives never depends on which path died
/// last.
///
/// An armed window already owns the peer's liveness, so it holds. Otherwise
/// only `Rebind` arms one: `Ignore` needs an available direct path, which a
/// caller here has just lost, and `Park`/`Retire` keep nothing to rebind.
pub(crate) fn hold_for_rebind(peer: &mut PeerDisplayState, now_ms: f64) -> bool {
    if peer.edge_rebind.is_some() {
        return true;
    }
    if classify_counterpart_detach(peer, now_ms) != CounterpartDetachAction::Rebind {
        return false;
    }
    peer.edge_rebind = Some(crate::connection::EdgeRebindWindow {
        deadline_ms: now_ms + SessionPolicy::carrier_gap_window_ms(),
        rebinds_used: peer.rebind.as_ref().map_or(0, |state| state.counter),
    });
    close_if_edge_silent(peer);
    true
}

/// Close the edge tunnel of a peer whose browser is quiet if its edge is quiet
/// too. One whose edge still answers is kept: the silence is on the browser's
/// side of it, and the browser's next frame ends the gap (`end_silence`). A new
/// one would cost that frame a dial and fresh keys.
///
/// Closed, NOT taken: the tunnel's bridge task is awaiting exactly this, and
/// the `EdgeLaneClosed` it publishes is what drives the redial and the rest of
/// the lane-close accounting. Taking the Arc here would leave
/// `handle_edge_lane_closed` with no owning peer, so it would request no dial
/// at all.
fn close_if_edge_silent(peer: &PeerDisplayState) {
    if let Some(tunnel) = peer.edge_tunnel.as_ref()
        && !tunnel.edge_answers()
    {
        tunnel.close();
    }
}

/// A frame the session's own keys opened came over the edge tunnel this peer
/// kept through a silence: the browser never left, so the gap ends and the
/// session goes on where it was. Rows sent into the silence are owed as any
/// unconfirmed ones are.
///
/// Nothing less ends it. The edge's word that a browser attached is a routing
/// fact, and a frame that does not open says nothing about who sent it.
pub(crate) fn end_silence(peer: &mut PeerDisplayState, now_ms: f64) {
    if peer.edge_rebind.is_none()
        || !peer
            .edge_tunnel
            .as_ref()
            .is_some_and(|tunnel| tunnel.has_reliable_counterpart())
    {
        return;
    }
    peer.edge_rebind = None;
    peer.paths.edge.resume_after_silence(now_ms);
}

/// Converge each peer's rebind window against what the edge reports about its
/// browser half.
///
/// Reconciliation rather than event delivery is deliberate. The pairing signal
/// is a latest-value cell on the tunnel, so a lost or delayed notification
/// degrades to a tick of latency instead of a peer stuck in a window nobody
/// disarms — or worse, one holding a tunnel forever because the arming event
/// never landed. Arming late is harmless: the browser is already gone, the
/// tunnel is quiesced, and it is the browser's own rebind request that drives
/// recovery.
fn reconcile_rebind_windows(peers: &mut PeerMap, now_ms: f64) {
    for (peer_id, peer) in peers.iter_mut() {
        let Some(tunnel) = peer.edge_tunnel.as_ref() else {
            // No tunnel to reconcile against — but an armed window is NOT
            // stale here. `handle_edge_lane_closed` arms one when the daemon
            // loses its own tunnel, and that window is satisfied by the redial
            // re-attaching under the same routing label, not by a tunnel we
            // already hold. Clearing it was what made the park guard below
            // unreachable on exactly the path it exists for: both paths go
            // unavailable, the peer parks, and the Noise session and rebind
            // lineage are destroyed for a gap the redial was about to close.
            // Only the deadline closes a window.
            continue;
        };
        match tunnel.counterpart_state() {
            // Still waiting for its first browser. Nothing to reconcile.
            crate::edge_tunnel::CounterpartState::Pending => {}
            crate::edge_tunnel::CounterpartState::Attached { .. } => {
                // Deliberately does NOT disarm the window. A peer attaching at
                // the edge is unauthenticated — the edge is a routing layer,
                // not an authentication boundary, and anyone who learns a
                // session id can produce this signal. Disarming here would also
                // race the legitimate browser: its rebind request arrives on
                // the very carrier that produced this event, and admission
                // requires the window to still be armed. Only a proven rebind, a
                // frame under the session's keys or the deadline closes it.
                //
                // A tunnel kept through a silence is worth keeping only while
                // its edge answers: the keep-alive goes on asking.
                if peer.is_rebinding() {
                    close_if_edge_silent(peer);
                }
            }
            crate::edge_tunnel::CounterpartState::Detached {
                rebind_window_remaining_ms,
            } => {
                if peer.is_rebinding() {
                    continue;
                }
                if classify_counterpart_detach(peer, now_ms) != CounterpartDetachAction::Rebind {
                    // Park and Retire are driven by the ordinary lane-close and
                    // liveness paths; nothing to arm here.
                    continue;
                }
                // Land inside the edge's own half-paired expiry so the daemon
                // gives up first and the slot empties cleanly, rather than
                // racing the edge's prune. One tick of slack covers the up-to-a-
                // tick delay in observing the transition.
                let window_ms = (rebind_window_remaining_ms as f64)
                    .min(SessionPolicy::REBIND_WINDOW_MS as f64)
                    - SessionPolicy::HEARTBEAT_TICK_MS as f64;
                let rebinds_used = peer
                    .edge_rebind
                    .map_or(peer.rebind.as_ref().map_or(0, |state| state.counter), |w| {
                        w.rebinds_used
                    });
                peer.paths.edge.available = false;
                peer.edge_rebind = Some(crate::connection::EdgeRebindWindow {
                    deadline_ms: now_ms + window_ms.max(0.0),
                    rebinds_used,
                });
                info!(
                    peer = &**peer_id,
                    "browser detached; holding edge tunnel for rebind"
                );
            }
        }
    }
}

pub(crate) async fn heartbeat_tick(
    peers: &mut PeerMap,
    wt_upgrade_pending: &mut HashMap<String, WtUpgradePending>,
    parked: &mut ParkedPeers,
    _daemon_identity: &Option<DaemonIdentity>,
    network_state: &Arc<RwLock<NetworkState>>,
    event_tx: &EventSink,
    rebind_telemetry: &mut crate::session::rebind_flow::RebindTelemetry,
    start_instant: Instant,
) -> Vec<Arc<str>> {
    let now_ms = now_ms_since(start_instant);
    {
        let network = network_state.read().await;
        for tunnel in network.edge_signaling.values() {
            // The QUIC PING keeps the durable daemon leg alive even while its
            // browser counterpart is absent. The edge keeps the browser's.
            tunnel.heartbeat_signaling();
        }
    }
    wt_upgrade_pending.retain(|_, p| now_ms - p.issued_at_ms <= WT_UPGRADE_PENDING_TTL_MS);
    reconcile_rebind_windows(peers, now_ms);
    // Refill before expiring, so an expiry storm inside one tick is bounded by
    // this tick's budget rather than the previous one's remainder.
    rebind_telemetry.refill();
    crate::session::rebind_flow::expire_stale_rebind_attempts(peers, rebind_telemetry, now_ms);
    // The run-loop drains ParkedPeers' removal notifications before selecting
    // another event and retires every carrier owned by the expired identities.
    let _expired_peer_ids = parked.prune(now_ms);
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    // One plaintext PING template per tick, `[type][len:u24][timestamp:u64]`;
    // sealed per-peer below (each peer's Noise transport owns its own nonce
    // counters, so the ciphertext differs per peer).
    let mut ping = [0; PROTO_HEADER_BYTES + 8];
    ping[0] = MSG_TYPE_HEARTBEAT_PING;
    ping[3] = 8;
    ping[4..].copy_from_slice(&timestamp.to_be_bytes());

    // Per-path heartbeat: each available path on each peer gets its
    // own ping cadence. PONG attribution (via PeerMessage.via_transport)
    // updates `path.last_ack_at_ms`, which gates `is_live()`.
    //
    // A path is pinged on its steady cadence — or, once suspect (quiet past
    // one heartbeat + one RTO), on every tick, which is the probe escalation:
    // probes at max(RTO, tick) spacing until the path answers or the dead
    // threshold (suspect point + full probe budget) passes.
    for peer in peers.values_mut().filter(|peer| peer.authenticated) {
        // Both verdicts come from the state the tick found, before either send.
        let wt_due = path_heartbeat_due(&peer.paths.webtransport, now_ms);
        let edge_due = path_heartbeat_due(&peer.paths.edge, now_ms);
        if wt_due {
            // Direct-WT heartbeats ride the CTRL DATAGRAM lane, like the
            // datagram half of the PONG echo in handle_heartbeat_ping.
            // Persistent reliable channels are stream-isolated, but the datagram
            // still avoids reliable retransmission and application-queue delay.
            // A dropped 16-byte ping is covered by the next one — deliberately
            // NOT the reliable twin a browser on a lossy path asks for, because
            // losing this one costs the daemon a sample, while losing that one
            // costs the browser a carrier. (The earlier rationale for using the stream
            // lane — iOS Safari datagram shallowness — does not apply to a tiny
            // periodic probe; display deltas already ride datagrams.)
            peer.paths.webtransport.heartbeat_probe_requested = false;
            if let Some(wire) = peer.seal_control_wire(CHANNEL_CTRL, &ping) {
                transport_send_datagram(
                    PeerTransport::WebTransport,
                    &wire,
                    peer.direct_session.as_ref(),
                    None,
                );
                peer.paths.webtransport.last_heartbeat_sent_ms = now_ms;
                peer.paths.webtransport.note_unanswered_send(now_ms);
            }
        }
        if edge_due {
            peer.paths.edge.heartbeat_probe_requested = false;
            if let Some(wire) = peer.seal_control_wire(CHANNEL_CTRL, &ping) {
                transport_send_datagram(
                    PeerTransport::Edge,
                    &wire,
                    peer.direct_session.as_ref(),
                    peer.edge_tunnel.as_ref(),
                );
                peer.paths.edge.last_heartbeat_sent_ms = now_ms;
                peer.paths.edge.note_unanswered_send(now_ms);
            }
        }
    }

    // Liveness sweep: a path quiet past its derived dead threshold
    // (suspect point + full probe budget at probe spacing) is marked
    // unavailable. Peers with all paths down are PARKED, not dropped —
    // their display cache and sequence state remain available for a bounded
    // fresh-auth reconnect window.
    let path_dead = |path: &crate::connection::PathHealth| -> bool {
        let rto = SessionPolicy::rto_ms(path.rtt_ewma_ms, path.jitter_ewma_ms);
        path.available
            && path.last_ack_at_ms > 0.0
            && (now_ms - path.last_ack_at_ms)
                > SessionPolicy::path_dead_after_ms(rto, now_ms, path.oldest_unanswered_send_ms)
    };
    let mut timed_out_peers: Vec<Arc<str>> = Vec::new();
    for (peer_id, peer) in peers.iter_mut() {
        if !peer.authenticated {
            continue;
        }
        // A peer holding its edge tunnel for a returning browser has both paths
        // unavailable by construction, which is exactly the predicate below.
        // Without this guard the very next tick would park it and destroy the
        // rebind lineage — silently turning every fast reconnect back into a
        // full one. The window's own deadline is this peer's liveness clock
        // while it is armed.
        if let Some(window) = peer.edge_rebind {
            if now_ms >= window.deadline_ms {
                warn!("rebind window elapsed, parking for resume: {peer_id}");
                timed_out_peers.push(Arc::clone(peer_id));
            }
            continue;
        }
        if path_dead(&peer.paths.webtransport) {
            warn!(
                "path dead: peer={} transport=WebTransport last_ack_age_ms={:.1}",
                peer_id,
                now_ms - peer.paths.webtransport.last_ack_at_ms
            );
            peer.paths.webtransport.available = false;
        }
        if path_dead(&peer.paths.edge) {
            warn!(
                "path dead: peer={} transport=Edge last_ack_age_ms={:.1}",
                peer_id,
                now_ms - peer.paths.edge.last_ack_at_ms
            );
            peer.paths.edge.available = false;
        }
        let network = network_state.read().await;
        let signaling = network.edge_signaling.get(peer_id.as_ref());
        let relay_paused = signaling.is_some_and(|tunnel| tunnel.relay_data_is_paused());
        // The final flight retires the predecessor data paths before the
        // successor's HELLO. Until that rendezvous completes, signaling owns
        // the attachment. Its registry retirement is the failure signal; the
        // predecessor's detached pairing can still be visible during promotion.
        peer.data_rendezvous_pending &= signaling.is_some();
        let rendezvous_pending = peer.data_rendezvous_pending;
        drop(network);
        if rendezvous_pending {
            continue;
        }
        if !peer.paths.webtransport.available && !peer.paths.edge.available && !relay_paused {
            // Both paths quiet is not the end of the session. A peer whose
            // browser is still out there and whose lineage is still valid is
            // precisely the case a carrier gap exists for — and parking it here
            // runs `clear_rebind_material`, destroying the chaining secret and
            // the Noise session SECONDS BEFORE quinn's idle timer would have
            // closed the tunnel and triggered the redial that repairs it.
            //
            // Nothing else arms the window on this path. `handle_edge_lane_closed`
            // needs a tunnel that has actually closed, and `reconcile_rebind_windows`
            // needs the edge to report `CounterpartDetached` — neither happens
            // when the daemon's own leg is silently blackholed. So this sweep was
            // the one place the lineage died and the one place that never asked
            // whether it was worth keeping.
            if hold_for_rebind(peer, now_ms) {
                warn!("peer all paths down, holding carrier gap for rebind: {peer_id}");
            } else {
                warn!("peer all paths down, parking for resume: {peer_id}");
                timed_out_peers.push(Arc::clone(peer_id));
            }
        }
    }
    // A lane that sealed its last counter can send nothing more under these
    // keys (`NoiseTransport::exhausted`). Its session ends as a dead carrier's
    // does: parked for resume, so the browser's next carrier runs fresh key
    // agreement and every counter starts again at zero.
    let exhausted_peers: Vec<Arc<str>> = peers
        .iter()
        .filter(|(peer_id, peer)| {
            peer.noise.as_ref().is_some_and(|noise| noise.exhausted())
                && !timed_out_peers.contains(*peer_id)
        })
        .map(|(peer_id, _)| Arc::clone(peer_id))
        .collect();
    let mut evicted_peer_ids: Vec<Arc<str>> = Vec::new();
    for (peer_id, reason) in timed_out_peers
        .into_iter()
        .map(|peer_id| (peer_id, "heartbeat timeout"))
        .chain(
            exhausted_peers
                .into_iter()
                .map(|peer_id| (peer_id, "noise counter exhausted")),
        )
    {
        if let Some(state) = peers.remove(&peer_id) {
            park_disconnected_peer(parked, state, now_ms);
        }
        crate::network::remove_edge_connections(network_state, &peer_id).await;
        send_json_event(
            event_tx,
            EVT_PEER_DISCONNECTED,
            &PeerDisconnectedEvt {
                peer_node_id: peer_id.to_string(),
                reason: reason.to_string(),
            },
        );
        evicted_peer_ids.push(peer_id);
    }

    // Auth timeout check
    let timed_out: Vec<Arc<str>> = peers
        .iter()
        .filter(|(_, p)| {
            if let Some(timeout) = p.auth_timeout_at_ms {
                p.noise.is_none() && now_ms > timeout
            } else {
                false
            }
        })
        .map(|(id, _)| Arc::clone(id))
        .collect();
    for peer_id in timed_out {
        warn!("auth timeout for peer: {peer_id}");
        if let Some(mut peer) = peers.remove(&peer_id) {
            if let Some(tunnel) = peer.edge_tunnel.take() {
                tunnel.close();
            }
            if let Some(tunnel) = peer.edge_tunnel_bulk.take() {
                tunnel.close();
            }
        }
        crate::network::remove_edge_connections(network_state, &peer_id).await;
        evicted_peer_ids.push(peer_id);
    }

    // The screen check otherwise goes out only with a flush. A quiet, fully
    // acknowledged peer leaves both display-scheduling predicates false, so the
    // owner loop parks its flush timer, and the divergence backstop would be
    // unreachable in exactly the state it exists to protect. Riding the tick
    // that is already running gives it a wake path without another timer.
    //
    // This runs last: the sweeps above have already removed every peer that was
    // parked or timed out this tick, so no check is sealed for a peer the same
    // tick decided to retire. A settled session, whose every row is confirmed,
    // sends nothing at all.
    let peer_ids: Vec<Arc<str>> = peers.keys().cloned().collect();
    for peer_id in peer_ids {
        send_screen_check_if_due(peers, &peer_id, now_ms);
    }

    evicted_peer_ids
}

#[cfg(test)]
pub(crate) fn reconcile_rebind_windows_for_test(peers: &mut PeerMap, now_ms: f64) {
    reconcile_rebind_windows(peers, now_ms);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::{PathHealth, SentRow};
    use crate::display::policy::DisplayPolicy;
    use std::time::Duration;

    #[tokio::test(flavor = "current_thread")]
    async fn resume_repair_marker_retries_seal_and_carrier_refusal_then_sends_exact_membership() {
        const PEER_ID: &str = "repair-browser";
        const REPAIR_SEQ: u32 = 0xffff_fffe;
        let mut peer = PeerDisplayState::new(PEER_ID.into(), PeerTransport::Edge);
        peer.authenticated = true;
        peer.needs_snapshot = false;
        peer.display_cache.resize(1, 1);
        peer.display_cache.initialized = true;
        const REPAIR_ID: u32 = 19;
        assert!(peer.display_cache.begin_resume_repair(REPAIR_ID, &[0]));
        let row = SentRow {
            graphics: None,
            row: 0,
            hash: 0xfeed,
            cells: crate::pty::terminal::RowCells::from(vec![merkur_codec::CellRepr::BLANK]),
            complete: false,
        };
        peer.display_cache.record_sent_rows(
            REPAIR_SEQ,
            std::slice::from_ref(&row),
            0.0,
            DisplayPolicy::ROW_RESEND_TEST_INTERVAL_MS,
        );
        let mut peers = PeerMap::from([(PEER_ID.into(), peer)]);

        // No Noise transport yet: sealing fails, and completion must remain
        // armed rather than being consumed before the bytes exist.
        send_resume_repair_end_if_complete(&mut peers, PEER_ID, 1.0).await;
        assert_eq!(
            peers[PEER_ID].display_cache.completed_resume_repair(),
            Some((
                REPAIR_ID,
                &[crate::connection::ResumeRepairMember {
                    row: 0,
                    minimum_seq: REPAIR_SEQ,
                }][..]
            ))
        );

        let psk = [0x11u8; 32];
        let prologue = crate::e2e::derive_prologue("repair-marker-test", PEER_ID, &[0x42; 64]);
        let (browser_static, _) = crate::e2e::generate_static_keypair().expect("browser key");
        let (daemon_static, _) = crate::e2e::generate_static_keypair().expect("daemon key");
        let mut initiator =
            crate::e2e::NoiseHandshake::new_initiator(&browser_static, &psk, &prologue)
                .expect("initiator");
        let mut responder =
            crate::e2e::NoiseHandshake::new_responder(&daemon_static, &psk, &prologue)
                .expect("responder");
        responder
            .read_message(&initiator.write_message(b"").expect("message 1"))
            .expect("read message 1");
        initiator
            .read_message(&responder.write_message(b"").expect("message 2"))
            .expect("read message 2");
        responder
            .read_message(&initiator.write_message(b"").expect("message 3"))
            .expect("read message 3");
        let mut browser = initiator.into_transport().expect("browser transport");
        peers.get_mut(PEER_ID).expect("peer").noise =
            Some(responder.into_transport().expect("daemon transport"));

        // Sealing now succeeds, but neither carrier admits the record. The
        // exact same completion remains pending for a later healthy carrier.
        send_resume_repair_end_if_complete(&mut peers, PEER_ID, 2.0).await;
        assert_eq!(
            peers[PEER_ID].display_cache.completed_resume_repair(),
            Some((
                REPAIR_ID,
                &[crate::connection::ResumeRepairMember {
                    row: 0,
                    minimum_seq: REPAIR_SEQ,
                }][..]
            ))
        );

        let (capture_tx, mut capture_rx) = tokio::sync::mpsc::unbounded_channel();
        let peer = peers.get_mut(PEER_ID).expect("peer");
        peer.edge_tunnel = Some(Arc::new(crate::edge_tunnel::EdgeTunnel::new_capture(
            capture_tx,
        )));
        peer.paths.edge = PathHealth::fresh_available(3.0);
        send_resume_repair_end_if_complete(&mut peers, PEER_ID, 3.0).await;
        assert!(
            peers[PEER_ID]
                .display_cache
                .completed_resume_repair()
                .is_none(),
            "only reliable carrier admission may retire marker ownership"
        );

        let (channel, sealed) = capture_rx.recv().await.expect("captured repair marker");
        assert_eq!(channel, CHANNEL_CTRL);
        let lane = crate::e2e::lane_for_channel(CHANNEL_CTRL).expect("ctrl lane");
        let plain = browser
            .open_stream(lane, &sealed)
            .expect("open repair marker");
        assert_eq!(plain[0], MSG_TYPE_DISPLAY_REPAIR_END);
        assert_eq!(&plain[1..4], &[0, 0, 16]);
        assert_eq!(u32::from_be_bytes(plain[4..8].try_into().unwrap()), 1);
        assert_eq!(
            u32::from_be_bytes(plain[8..12].try_into().unwrap()),
            REPAIR_ID
        );
        assert_eq!(u16::from_be_bytes(plain[12..14].try_into().unwrap()), 1);
        assert_eq!(u16::from_be_bytes(plain[14..16].try_into().unwrap()), 0);
        assert_eq!(
            u32::from_be_bytes(plain[16..20].try_into().unwrap()),
            REPAIR_SEQ
        );
    }

    /// A quiet, fully acknowledged peer is still sent a screen check.
    ///
    /// Sent only with a flush, the check would be unreachable in the one state
    /// it exists to protect. Once a screen is quiet
    /// and every row is exactly acknowledged, `peer_has_runnable_display_work`
    /// goes false and `compute_next_flush_delay_ms` returns `None` (pinned by
    /// `an_unacked_row_stays_schedulable_and_becomes_runnable_at_its_deadline`),
    /// so the owner loop parks its flush timer and no flush ever runs again.
    ///
    /// This test drives the production `heartbeat_tick` rather than
    /// `send_screen_check_if_due`, so deleting the call the tick makes fails it.
    /// The peer here has NO unacknowledged rows and no terminal damage: nothing
    /// but the tick can produce this frame.
    #[tokio::test(flavor = "current_thread")]
    async fn a_quiet_acknowledged_peer_is_sent_a_check_by_the_heartbeat_tick() {
        const PEER_ID: &str = "quiet-browser";
        const ROW_HASH: u64 = 0xFEED_FACE_CAFE_BEEF;
        // The tick reads the clock as `now_ms_since(start_instant)`, so backdating
        // the epoch is how the row settles past CHECK_ROW_SETTLE_MS without a
        // sleep. Everything below is expressed against this same origin.
        let now_ms = 5_000.0;
        assert!(
            now_ms > DisplayPolicy::CHECK_ROW_SETTLE_MS,
            "the row must be able to settle, or this test proves nothing"
        );
        let start_instant = Instant::now() - Duration::from_millis(now_ms as u64);

        let psk = [0x11u8; 32];
        let prologue = crate::e2e::derive_prologue("liveness-test", PEER_ID, &[0x42; 64]);
        let (browser_static, _) = crate::e2e::generate_static_keypair().expect("browser key");
        let (daemon_static, _) = crate::e2e::generate_static_keypair().expect("daemon key");
        let mut initiator =
            crate::e2e::NoiseHandshake::new_initiator(&browser_static, &psk, &prologue)
                .expect("initiator");
        let mut responder =
            crate::e2e::NoiseHandshake::new_responder(&daemon_static, &psk, &prologue)
                .expect("responder");
        responder
            .read_message(&initiator.write_message(b"").expect("message 1"))
            .expect("read message 1");
        initiator
            .read_message(&responder.write_message(b"").expect("message 2"))
            .expect("read message 2");
        responder
            .read_message(&initiator.write_message(b"").expect("message 3"))
            .expect("read message 3");
        let mut browser = initiator.into_transport().expect("browser transport");

        let (capture_tx, mut capture_rx) = tokio::sync::mpsc::unbounded_channel();
        let mut peer = PeerDisplayState::new(PEER_ID.into(), PeerTransport::Edge);
        peer.authenticated = true;
        peer.noise = Some(responder.into_transport().expect("daemon transport"));
        peer.needs_snapshot = false;
        peer.edge_tunnel = Some(Arc::new(crate::edge_tunnel::EdgeTunnel::new_capture(
            capture_tx,
        )));
        // A live carrier that is neither due for a ping nor stale enough to be
        // swept: the only frame this tick may produce is the check.
        peer.paths.edge = PathHealth::fresh_available(now_ms);
        peer.paths.edge.last_heartbeat_sent_ms = now_ms;
        peer.paths.edge.note_unanswered_send(now_ms);

        peer.display_cache.resize(1, 1);
        peer.display_cache.initialized = true;
        // The steady state after a settled flush: sent, acknowledged exactly,
        // and first sent long enough ago to be coverable.
        peer.display_cache.sent_row_hashes[0] = ROW_HASH;
        peer.display_cache.acked_row_hashes[0] = ROW_HASH;
        peer.display_cache.acked_row_exact[0] = true;
        peer.display_cache.sent_row_confirmed[0] = true;
        peer.display_cache.sent_row_first_sent_at_ms[0] = 0.0;
        assert!(
            !peer.display_cache.has_unacked_rows(),
            "a peer with an unconfirmed row is still scheduled, so it would be \
             woken by its re-send deadline and this test would not be about the \
             parked state at all"
        );

        let mut peers = PeerMap::from([(PEER_ID.into(), peer)]);
        let mut wt_upgrade_pending = HashMap::new();
        let mut parked = ParkedPeers::new();
        let network_state = Arc::new(RwLock::new(NetworkState::new()));
        let (event_tx, _event_output) = crate::ipc::events::test_event_sink();
        let mut rebind_telemetry =
            crate::session::rebind_flow::RebindTelemetry::new(event_tx.clone());

        let evicted = heartbeat_tick(
            &mut peers,
            &mut wt_upgrade_pending,
            &mut parked,
            &None,
            &network_state,
            &event_tx,
            &mut rebind_telemetry,
            start_instant,
        )
        .await;
        assert!(
            evicted.is_empty(),
            "the tick retired the peer instead of serving it"
        );

        // Open what actually reached the carrier. Anything the tick emits is
        // CHANNEL_CTRL, so identifying the check means decrypting it: the
        // stream lane opens the check and rejects a datagram-sealed ping.
        let lane = crate::e2e::lane_for_channel(CHANNEL_CTRL).expect("ctrl lane");
        let mut checks = 0usize;
        while let Ok((channel_id, bytes)) = capture_rx.try_recv() {
            if channel_id != CHANNEL_CTRL {
                continue;
            }
            if let Ok(plain) = browser.open_stream(lane, &bytes)
                && plain
                    .first()
                    .is_some_and(|kind| *kind == MSG_TYPE_DISPLAY_SCREEN_CHECK)
            {
                checks += 1;
            }
        }
        assert_eq!(
            checks, 1,
            "the heartbeat tick sent no screen check to a quiet acknowledged peer, \
             so the divergence backstop is unreachable in exactly the state it \
             exists to protect"
        );
    }

    /// A reliable PING is answered on BOTH lanes of the arriving path, a datagram
    /// one with a datagram, and neither on anything else.
    ///
    /// The datagram echo is the RTT sample: nothing retransmits it and no
    /// application queue sits ahead of it, so it measures the network. The
    /// reliable CTRL twin is the liveness proof — the browser arms a one-RTO
    /// pong deadline it cannot distinguish from a dead uplink, so where a path
    /// loses datagrams it pings on the stream and must hear back there. Deleting
    /// either send fails this test.
    ///
    /// The later phases pin the other half of the contract: the echo is
    /// path-scoped, never a fanout and never a fallback. The browser seals its
    /// own ping once per provider so each path is measured by its own round
    /// trip; answering a ping on a carrier that never delivered it would consume
    /// that ping's per-path dedup slot with another path's latency, and the
    /// sample primary-path selection compares would name the wrong carrier. A
    /// refused reliable queue therefore costs the twin and nothing more.
    #[tokio::test(flavor = "current_thread")]
    async fn a_ping_is_answered_on_the_lanes_it_asks_for_and_on_no_other_path() {
        const PEER_ID: &str = "pinging-browser";
        let now_ms = 5_000.0;

        let psk = [0x11u8; 32];
        let prologue = crate::e2e::derive_prologue("ping-echo-test", PEER_ID, &[0x42; 64]);
        let (browser_static, _) = crate::e2e::generate_static_keypair().expect("browser key");
        let (daemon_static, _) = crate::e2e::generate_static_keypair().expect("daemon key");
        let mut initiator =
            crate::e2e::NoiseHandshake::new_initiator(&browser_static, &psk, &prologue)
                .expect("initiator");
        let mut responder =
            crate::e2e::NoiseHandshake::new_responder(&daemon_static, &psk, &prologue)
                .expect("responder");
        responder
            .read_message(&initiator.write_message(b"").expect("message 1"))
            .expect("read message 1");
        initiator
            .read_message(&responder.write_message(b"").expect("message 2"))
            .expect("read message 2");
        responder
            .read_message(&initiator.write_message(b"").expect("message 3"))
            .expect("read message 3");
        let mut browser = initiator.into_transport().expect("browser transport");

        let (edge_tx, mut edge_rx) = tokio::sync::mpsc::unbounded_channel();
        let (wt_datagram_tx, mut wt_datagram_rx) = tokio::sync::mpsc::unbounded_channel();
        let (wt_reliable_tx, mut wt_reliable_rx) = tokio::sync::mpsc::unbounded_channel();
        // BOTH carriers are live AND observable, so a fanout — or a reliable
        // record re-offered to the other path — has somewhere to land that this
        // test can see. Without the direct-WT captures, "nothing on the other
        // path" would be true of a fallback that simply had nowhere to go.
        let mut peer = PeerDisplayState::new(PEER_ID.into(), PeerTransport::Edge);
        peer.authenticated = true;
        peer.noise = Some(responder.into_transport().expect("daemon transport"));
        peer.direct_session = Some(direct_capture(PEER_ID, wt_datagram_tx, wt_reliable_tx));
        peer.edge_tunnel = Some(Arc::new(crate::edge_tunnel::EdgeTunnel::new_capture(
            edge_tx,
        )));
        peer.paths.edge = PathHealth::fresh_available(now_ms);
        peer.paths.webtransport = PathHealth::fresh_available(now_ms);
        let mut peers = PeerMap::from([(PEER_ID.into(), peer)]);

        let body = PING_TOKEN.to_be_bytes();
        handle_heartbeat_ping(
            &ping_message(PEER_ID, PeerTransport::Edge),
            &body,
            &mut peers,
            now_ms,
        );

        let (datagram_pongs, stream_pongs) = count_pongs(&mut browser, drain_edge(&mut edge_rx));
        assert_eq!(
            datagram_pongs, 1,
            "the datagram echo is the RTT sample — exactly one, on the arriving path"
        );
        assert_eq!(
            stream_pongs, 1,
            "no reliable CTRL twin: a dropped datagram pong is once again \
             indistinguishable from a dead uplink, and one loss evicts the carrier"
        );
        assert_eq!(
            count_pongs(
                &mut browser,
                drain_direct(&mut wt_datagram_rx, &mut wt_reliable_rx)
            ),
            (0, 0),
            "an edge-delivered ping was also answered on the direct path"
        );

        let datagram = PeerMessage {
            delivery: DeliveryMode::Datagram,
            ..ping_message(PEER_ID, PeerTransport::Edge)
        };
        handle_heartbeat_ping(&datagram, &body, &mut peers, now_ms);
        assert_eq!(
            count_pongs(&mut browser, drain_edge(&mut edge_rx)),
            (1, 0),
            "a ping that came as a datagram asks for no reliable answer"
        );

        // The mirror image: a ping that arrived on direct WT is answered there,
        // and the edge — equally live — stays silent.
        handle_heartbeat_ping(
            &ping_message(PEER_ID, PeerTransport::WebTransport),
            &body,
            &mut peers,
            now_ms,
        );

        assert_eq!(
            count_pongs(
                &mut browser,
                drain_direct(&mut wt_datagram_rx, &mut wt_reliable_rx)
            ),
            (1, 1),
            "a direct-WT ping must get both echoes on the direct path"
        );
        assert_eq!(
            count_pongs(&mut browser, drain_edge(&mut edge_rx)),
            (0, 0),
            "the edge carrier answered a ping that arrived on the direct WT path"
        );

        // The arriving carrier's reliable queue refuses. That costs the twin and
        // nothing else: the datagram echo is unaffected, and the refused record
        // is NOT re-offered to the live direct path, whose captures would show it.
        let (refusing_tx, mut refusing_rx) = tokio::sync::mpsc::unbounded_channel();
        let peer = peers.get_mut(PEER_ID).expect("peer");
        peer.edge_tunnel = Some(Arc::new(
            crate::edge_tunnel::EdgeTunnel::new_capture_with_reliable_limit(refusing_tx, 0),
        ));
        peer.paths.edge = PathHealth::fresh_available(now_ms);
        peer.paths.webtransport = PathHealth::fresh_available(now_ms);
        handle_heartbeat_ping(
            &ping_message(PEER_ID, PeerTransport::Edge),
            &body,
            &mut peers,
            now_ms,
        );

        let (datagram_pongs, stream_pongs) =
            count_pongs(&mut browser, drain_edge(&mut refusing_rx));
        assert_eq!(
            datagram_pongs, 1,
            "a refused reliable queue must not cost the datagram RTT sample"
        );
        assert_eq!(
            stream_pongs, 0,
            "the refused twin came back on the same carrier that just refused it"
        );
        assert_eq!(
            count_pongs(
                &mut browser,
                drain_direct(&mut wt_datagram_rx, &mut wt_reliable_rx)
            ),
            (0, 0),
            "the refused twin was re-offered to the other path, which would spend \
             this timestamp's per-path dedup slot on the wrong path's latency"
        );
        assert_eq!(
            count_pongs(&mut browser, drain_edge(&mut edge_rx)),
            (0, 0),
            "the refused twin reached the peer's previous carrier"
        );
    }

    /// A peer on the relay, captured, for the input-probe cases.
    struct ProbingPeer {
        browser: crate::e2e::NoiseTransport,
        peers: PeerMap,
        edge_rx: tokio::sync::mpsc::UnboundedReceiver<(u8, Vec<u8>)>,
    }

    fn probing_peer() -> ProbingPeer {
        const PEER_ID: &str = "probing-browser";
        let psk = [0x22u8; 32];
        let prologue = crate::e2e::derive_prologue("input-probe-test", PEER_ID, &[0x42; 64]);
        let (browser_static, _) = crate::e2e::generate_static_keypair().expect("browser key");
        let (daemon_static, _) = crate::e2e::generate_static_keypair().expect("daemon key");
        let mut initiator =
            crate::e2e::NoiseHandshake::new_initiator(&browser_static, &psk, &prologue)
                .expect("initiator");
        let mut responder =
            crate::e2e::NoiseHandshake::new_responder(&daemon_static, &psk, &prologue)
                .expect("responder");
        responder
            .read_message(&initiator.write_message(b"").expect("message 1"))
            .expect("read message 1");
        initiator
            .read_message(&responder.write_message(b"").expect("message 2"))
            .expect("read message 2");
        responder
            .read_message(&initiator.write_message(b"").expect("message 3"))
            .expect("read message 3");
        let browser = initiator.into_transport().expect("browser transport");
        let (edge_tx, edge_rx) = tokio::sync::mpsc::unbounded_channel();
        let now_ms = 5_000.0;
        let mut peer = PeerDisplayState::new(PEER_ID.into(), PeerTransport::Edge);
        peer.authenticated = true;
        peer.noise = Some(responder.into_transport().expect("daemon transport"));
        peer.edge_tunnel = Some(Arc::new(crate::edge_tunnel::EdgeTunnel::new_capture(
            edge_tx,
        )));
        peer.paths.edge = PathHealth::fresh_available(now_ms);
        ProbingPeer {
            browser,
            peers: PeerMap::from([(PEER_ID.into(), peer)]),
            edge_rx,
        }
    }

    fn input_message(via: PeerTransport, delivery: DeliveryMode) -> PeerMessage {
        PeerMessage {
            channel_id: CHANNEL_PTY,
            delivery,
            ..ping_message("probing-browser", via)
        }
    }

    /// A run that asks for a reliable answer gets its ACK reliably when one is
    /// coming, and otherwise a pong at once, on both lanes. The other copy of the
    /// run, and an older one, get nothing more.
    #[tokio::test(flavor = "current_thread")]
    async fn a_run_that_asks_is_answered_once_by_its_ack_or_by_a_pong() {
        let ProbingPeer {
            mut browser,
            mut peers,
            mut edge_rx,
            ..
        } = probing_peer();
        let datagram = input_message(PeerTransport::Edge, DeliveryMode::Datagram);
        let stream = input_message(PeerTransport::Edge, DeliveryMode::Stream);

        let first = |top_seq| InputProbe {
            top_seq,
            again: false,
        };
        answer_input_probe(&datagram, first(7), true, &mut peers);
        assert!(drain_edge(&mut edge_rx).is_empty(), "the ACK is the answer");
        assert_eq!(
            peers["probing-browser"].input_answers.reliable_owed,
            Some(7)
        );

        answer_input_probe(&stream, first(8), false, &mut peers);
        let sent = drain_edge(&mut edge_rx);
        assert_eq!(sent.len(), 2, "a datagram and a reliable copy");
        let mut plain = [0; 64];
        for (channel, sealed) in sent {
            assert_eq!(channel, CHANNEL_CTRL);
            let lane = crate::e2e::lane_for_channel(CHANNEL_CTRL).unwrap();
            let len = browser
                .open_into(lane, true, &sealed, &mut plain)
                .or_else(|_| browser.open_into(lane, false, &sealed, &mut plain))
                .expect("a pong opens");
            assert_eq!(plain[..len], [MSG_TYPE_HEARTBEAT_PONG, 0, 0, 0]);
        }
        answer_input_probe(&datagram, first(8), false, &mut peers);
        answer_input_probe(&datagram, first(7), false, &mut peers);
        assert!(drain_edge(&mut edge_rx).is_empty(), "answered already");
        let again = InputProbe {
            top_seq: 8,
            again: true,
        };
        answer_input_probe(&datagram, again, false, &mut peers);
        assert_eq!(
            drain_edge(&mut edge_rx).len(),
            2,
            "the browser asks once more"
        );
    }

    /// A refused PONG twin costs that one copy and never the carrier.
    ///
    /// The twin's admission outcome is deliberately not accounted against path
    /// health. A refused CTRL queue is ordinary local backpressure on a shared
    /// queue — the not-a-path-failure category
    /// `transport_try_send_maintenance_reliable_with_fallback` already
    /// documents — and the PING that triggered the echo has itself just proved
    /// the downlink, which is what `record_inbound_activity()` records. Charge
    /// the refusal instead and a CTRL queue that is merely full during bulk
    /// output marks a live carrier unavailable after
    /// `PATH_SEND_FAILURE_THRESHOLD` pings, evicting the exact carrier the twin
    /// exists to keep.
    ///
    /// Both directions are pinned here: refusals never accumulate, and a path
    /// already carrying real display-send failures is neither pushed over the
    /// threshold by a refused twin nor left counting once the ping proves the
    /// downlink.
    #[tokio::test(flavor = "current_thread")]
    async fn a_refused_pong_twin_never_reaches_the_send_failure_counter() {
        const PEER_ID: &str = "refusing-browser";
        let now_ms = 5_000.0;

        let psk = [0x22u8; 32];
        let prologue = crate::e2e::derive_prologue("ping-refuse-test", PEER_ID, &[0x43; 64]);
        let (browser_static, _) = crate::e2e::generate_static_keypair().expect("browser key");
        let (daemon_static, _) = crate::e2e::generate_static_keypair().expect("daemon key");
        let mut initiator =
            crate::e2e::NoiseHandshake::new_initiator(&browser_static, &psk, &prologue)
                .expect("initiator");
        let mut responder =
            crate::e2e::NoiseHandshake::new_responder(&daemon_static, &psk, &prologue)
                .expect("responder");
        responder
            .read_message(&initiator.write_message(b"").expect("message 1"))
            .expect("read message 1");
        initiator
            .read_message(&responder.write_message(b"").expect("message 2"))
            .expect("read message 2");
        responder
            .read_message(&initiator.write_message(b"").expect("message 3"))
            .expect("read message 3");
        let mut browser = initiator.into_transport().expect("browser transport");

        // Well past PATH_SEND_FAILURE_THRESHOLD (3), so an accounted refusal
        // could not stay under it by accident.
        let pings = SessionPolicy::PATH_SEND_FAILURE_THRESHOLD + 2;

        let (edge_tx, mut edge_rx) = tokio::sync::mpsc::unbounded_channel();
        let mut peer = PeerDisplayState::new(PEER_ID.into(), PeerTransport::Edge);
        peer.authenticated = true;
        peer.noise = Some(responder.into_transport().expect("daemon transport"));
        // Refuses every reliable record, admits every datagram.
        peer.edge_tunnel = Some(Arc::new(
            crate::edge_tunnel::EdgeTunnel::new_capture_with_reliable_limit(edge_tx, 0),
        ));
        peer.paths.edge = PathHealth::fresh_available(now_ms);
        let mut peers = PeerMap::from([(PEER_ID.into(), peer)]);

        let body = PING_TOKEN.to_be_bytes();
        for _ in 0..pings {
            handle_heartbeat_ping(
                &ping_message(PEER_ID, PeerTransport::Edge),
                &body,
                &mut peers,
                now_ms,
            );
        }

        let (datagram_pongs, stream_pongs) = count_pongs(&mut browser, drain_edge(&mut edge_rx));
        assert_eq!(
            datagram_pongs as u32, pings,
            "every ping must still get its datagram RTT sample while the \
             reliable queue refuses"
        );
        assert_eq!(stream_pongs, 0, "the refusing queue admitted a twin anyway");

        let paths = peers.get(PEER_ID).expect("peer").paths;
        assert_eq!(
            paths.edge.consecutive_send_failures, 0,
            "a refused twin is local backpressure on a shared CTRL queue, not a \
             path failure — the PING it answers has just proved the downlink"
        );
        assert!(
            paths.edge.available,
            "{pings} refused twins marked a carrier unavailable that is \
             delivering the browser's pings"
        );

        // The mirror image: real display sends have already left this path one
        // failure short of the threshold. A refused twin must not be the send
        // that tips it over. It cannot: the ping proves the downlink, so
        // `record_inbound_activity()` clears the count outright — which is why
        // the twin must not be charged in the other direction either, since
        // crediting it would make a probe that proves nothing about display
        // sends look like the recovery of one.
        let peer = peers.get_mut(PEER_ID).expect("peer");
        peer.paths.edge.consecutive_send_failures = SessionPolicy::PATH_SEND_FAILURE_THRESHOLD - 1;
        handle_heartbeat_ping(
            &ping_message(PEER_ID, PeerTransport::Edge),
            &body,
            &mut peers,
            now_ms,
        );

        let paths = peers.get(PEER_ID).expect("peer").paths;
        assert!(
            paths.edge.consecutive_send_failures < SessionPolicy::PATH_SEND_FAILURE_THRESHOLD,
            "a refused twin tipped a path that real display sends had left one \
             failure short of the threshold"
        );
        assert!(
            paths.edge.available,
            "the path was evicted by a refused twin on top of real send failures"
        );
    }

    /// A direct session that owns no socket and hands every send to a capture
    /// instead, so the direct path is observable beside the edge one.
    fn direct_capture(
        peer_id: &str,
        datagram_capture: tokio::sync::mpsc::UnboundedSender<(String, Vec<u8>)>,
        reliable_capture: tokio::sync::mpsc::UnboundedSender<(u8, String, Vec<u8>)>,
    ) -> crate::webtransport::DirectSession {
        crate::webtransport::DirectSession::new_capture(
            peer_id.into(),
            datagram_capture,
            Some(reliable_capture),
        )
    }

    /// Normalize an edge capture to `(channel, sealed)`. Both lanes land in one
    /// queue there, already stripped of the datagram's channel prefix.
    fn drain_edge(
        capture_rx: &mut tokio::sync::mpsc::UnboundedReceiver<(u8, Vec<u8>)>,
    ) -> Vec<(u8, Vec<u8>)> {
        let mut frames = Vec::new();
        while let Ok(frame) = capture_rx.try_recv() {
            frames.push(frame);
        }
        frames
    }

    /// Normalize the two direct-WT captures to the same `(channel, sealed)`
    /// shape. The datagram capture keeps its channel prefix inside the payload;
    /// the reliable one carries the channel beside it.
    fn drain_direct(
        datagram_rx: &mut tokio::sync::mpsc::UnboundedReceiver<(String, Vec<u8>)>,
        reliable_rx: &mut tokio::sync::mpsc::UnboundedReceiver<(u8, String, Vec<u8>)>,
    ) -> Vec<(u8, Vec<u8>)> {
        let mut frames = Vec::new();
        while let Ok((_, wire)) = datagram_rx.try_recv() {
            let (&channel_id, sealed) = wire.split_first().expect("framed direct datagram");
            frames.push((channel_id, sealed.to_vec()));
        }
        while let Ok((channel_id, _, sealed)) = reliable_rx.try_recv() {
            frames.push((channel_id, sealed));
        }
        frames
    }

    /// Count the pongs a carrier received, by the sub-lane that opens each one.
    /// Everything the ping handler emits is CHANNEL_CTRL, so the seal is what
    /// names the frame: opening a datagram-sealed pong with the stream lane
    /// fails authentication and vice versa. A failed open never disturbs lane
    /// state, so trying both is free.
    fn count_pongs(
        browser: &mut crate::e2e::NoiseTransport,
        frames: Vec<(u8, Vec<u8>)>,
    ) -> (usize, usize) {
        count_pongs_echoing(browser, frames, PING_TOKEN)
    }

    fn count_pongs_echoing(
        browser: &mut crate::e2e::NoiseTransport,
        frames: Vec<(u8, Vec<u8>)>,
        token: u32,
    ) -> (usize, usize) {
        let lane = crate::e2e::lane_for_channel(CHANNEL_CTRL).expect("ctrl lane");
        let mut datagram_pongs = 0usize;
        let mut stream_pongs = 0usize;
        for (channel_id, bytes) in frames {
            assert_eq!(channel_id, CHANNEL_CTRL, "the echo left the CTRL channel");
            if let Ok(plain) = browser.open_datagram(lane, &bytes) {
                assert_pong_echoes(&plain, token, HEARTBEAT_TIMED_PONG_BYTES);
                datagram_pongs += 1;
            } else if let Ok(plain) = browser.open_stream(lane, &bytes) {
                assert_pong_echoes(&plain, token, HEARTBEAT_TOKEN_BYTES);
                stream_pongs += 1;
            } else {
                panic!("an unopenable frame reached the carrier");
            }
        }
        (datagram_pongs, stream_pongs)
    }

    /// The opaque echo token the ping-echo test's browser stamps into its PING.
    const PING_TOKEN: u32 = 0x0506_0708;

    fn ping_message(peer_id: &str, via: PeerTransport) -> PeerMessage {
        PeerMessage {
            input_permit: None,
            peer_node_id: Arc::from(peer_id),
            channel_id: CHANNEL_CTRL,
            payload: bytes::Bytes::new(),
            via_transport: via,
            delivery: crate::network::peer::DeliveryMode::Stream,
            connection_id: 0,
            edge_ingress: None,
        }
    }

    /// The daemon's clock rides only in the datagram, the copy the browser times.
    fn assert_pong_echoes(plain: &[u8], token: u32, body_len: usize) {
        assert_eq!(plain.len(), PROTO_HEADER_BYTES + body_len);
        assert_eq!(plain[0], MSG_TYPE_HEARTBEAT_PONG);
        assert_eq!(plain[1..4], crate::connection::proto_body_len(body_len));
        assert_eq!(
            plain[4..8],
            token.to_be_bytes(),
            "the echo must carry the browser's exact ping token"
        );
    }

    /// A session whose lane sealed its last counter is retired by the next tick
    /// and parked for resume, so the browser's next carrier runs fresh key
    /// agreement; it is never left live and silent.
    #[tokio::test(flavor = "current_thread")]
    async fn a_session_at_its_last_counter_is_parked_for_fresh_keys() {
        const PEER_ID: &str = "exhausted-browser";
        let now_ms = 5_000.0;
        let start_instant = Instant::now() - Duration::from_millis(5_000);
        let psk = [0x11u8; 32];
        let prologue = crate::e2e::derive_prologue("liveness-test", PEER_ID, &[0x42; 64]);
        let (browser_static, _) = crate::e2e::generate_static_keypair().expect("browser key");
        let (daemon_static, _) = crate::e2e::generate_static_keypair().expect("daemon key");
        let mut initiator =
            crate::e2e::NoiseHandshake::new_initiator(&browser_static, &psk, &prologue)
                .expect("initiator");
        let mut responder =
            crate::e2e::NoiseHandshake::new_responder(&daemon_static, &psk, &prologue)
                .expect("responder");
        responder
            .read_message(&initiator.write_message(b"").expect("message 1"))
            .expect("read message 1");
        initiator
            .read_message(&responder.write_message(b"").expect("message 2"))
            .expect("read message 2");
        responder
            .read_message(&initiator.write_message(b"").expect("message 3"))
            .expect("read message 3");

        let (capture_tx, _capture_rx) = tokio::sync::mpsc::unbounded_channel();
        let mut peer = PeerDisplayState::new(PEER_ID.into(), PeerTransport::Edge);
        peer.authenticated = true;
        peer.display_cache.resize(1, 1);
        peer.display_cache.initialized = true;
        peer.edge_tunnel = Some(Arc::new(crate::edge_tunnel::EdgeTunnel::new_capture(
            capture_tx,
        )));
        peer.paths.edge = PathHealth::fresh_available(now_ms);
        peer.paths.edge.last_heartbeat_sent_ms = now_ms;
        peer.paths.edge.note_unanswered_send(now_ms);
        let mut noise = responder.into_transport().expect("daemon transport");
        let lane = crate::e2e::lane_for_channel(CHANNEL_DISPLAY_DATAGRAM).expect("display lane");
        noise.reach_last_datagram_counter_for_test(lane);
        peer.noise = Some(noise);
        assert!(
            peer.seal_display_wire(b"the last frame these keys may seal")
                .is_some(),
            "the last counter still seals"
        );
        assert!(peer.seal_display_wire(b"one past it").is_none());

        let mut peers = PeerMap::from([(PEER_ID.into(), peer)]);
        let mut parked = ParkedPeers::new();
        let network_state = Arc::new(RwLock::new(NetworkState::new()));
        let (event_tx, _event_output) = crate::ipc::events::test_event_sink();
        let mut rebind_telemetry =
            crate::session::rebind_flow::RebindTelemetry::new(event_tx.clone());
        let evicted = heartbeat_tick(
            &mut peers,
            &mut HashMap::new(),
            &mut parked,
            &None,
            &network_state,
            &event_tx,
            &mut rebind_telemetry,
            start_instant,
        )
        .await;
        assert_eq!(evicted, [Arc::<str>::from(PEER_ID)]);
        assert!(!peers.contains_key(PEER_ID));
        let resumed = parked.take(PEER_ID).expect("parked for resume");
        assert!(resumed.noise.is_none(), "a resume runs fresh key agreement");
    }

    /// A blackholed carrier HOLDS the rebind lineage instead of destroying it.
    ///
    /// The sweep's all-paths-down branch used to park unconditionally, and
    /// `park_disconnected_peer` runs `clear_rebind_material` — so the chaining
    /// secret and the Noise session died at this threshold, seconds before
    /// quinn's idle timer would have closed the tunnel and triggered the redial
    /// that repairs the gap. Every rebind the browser sent afterwards was
    /// refused as an unknown peer, which on the wire is silence.
    ///
    /// Nothing else arms the window on this path, which is why the existing
    /// guard above could not save it: `handle_edge_lane_closed` needs a tunnel
    /// that has actually closed, and `reconcile_rebind_windows` needs the edge
    /// to report `CounterpartDetached`. A silent blackhole produces neither —
    /// the tunnel is dead but not closed, and the edge still reports the
    /// counterpart attached, which is what `new_capture` models here.
    ///
    /// Drives the production `heartbeat_tick`, so deleting the classification
    /// fails this test rather than silently restoring the cascade.
    #[tokio::test(flavor = "current_thread")]
    async fn a_blackholed_carrier_holds_the_rebind_lineage_instead_of_parking() {
        const PEER_ID: &str = "rebindable-browser";
        let now_ms = 60_000.0;
        let start_instant = Instant::now() - Duration::from_millis(now_ms as u64);

        let (capture_tx, _capture_rx) = tokio::sync::mpsc::unbounded_channel();
        let mut peer = PeerDisplayState::new(PEER_ID.into(), PeerTransport::Edge);
        peer.authenticated = true;
        peer.display_cache.resize(1, 1);
        peer.display_cache.initialized = true;
        peer.edge_tunnel = Some(Arc::new(crate::edge_tunnel::EdgeTunnel::new_capture(
            capture_tx,
        )));
        // A live lineage: inside TEST_AUTHORIZATION_LIFETIME_MS and well inside the generation
        // budget, so `classify_counterpart_detach` has every reason to keep it.
        peer.rebind = Some(crate::connection::RebindState {
            secret: [0x5a; 64],
            counter: 0,
            lineage_digest: [0x5b; 64],
            genesis_at_ms: now_ms - 1_000.0,
            authorization: crate::session::authorization_epoch::AuthorizationEpoch::new(
                u64::MAX,
                [0; 64],
                0,
                now_ms,
            ),
            highest_attempt: 0,
            in_flight: None,
            pending_refusal: None,
        });
        // No direct path, and an edge path that answered once and has said
        // nothing since. That silence IS the blackhole.
        peer.paths.webtransport.available = false;
        peer.paths.edge = PathHealth::fresh_available(0.0);
        peer.paths.edge.last_ack_at_ms = 1.0;
        assert!(
            now_ms - peer.paths.edge.last_ack_at_ms
                > SessionPolicy::path_dead_after_ms(SessionPolicy::RTO_FLOOR_MS, now_ms, 0.0),
            "the edge path must actually be past its dead threshold, or the \
             sweep never reaches the branch under test"
        );
        assert!(
            peer.edge_rebind.is_none(),
            "the window must start unarmed, or the guard above short-circuits \
             the branch this test is about"
        );

        let mut peers = PeerMap::from([(PEER_ID.into(), peer)]);
        let mut wt_upgrade_pending = HashMap::new();
        let mut parked = ParkedPeers::new();
        let network_state = Arc::new(RwLock::new(NetworkState::new()));
        let (event_tx, _event_output) = crate::ipc::events::test_event_sink();
        let mut rebind_telemetry =
            crate::session::rebind_flow::RebindTelemetry::new(event_tx.clone());

        let evicted = heartbeat_tick(
            &mut peers,
            &mut wt_upgrade_pending,
            &mut parked,
            &None,
            &network_state,
            &event_tx,
            &mut rebind_telemetry,
            start_instant,
        )
        .await;

        assert!(
            evicted.is_empty(),
            "the tick evicted a peer whose lineage was still valid"
        );
        let peer = peers.get(PEER_ID).expect(
            "the peer was parked, which runs clear_rebind_material and destroys \
             the chaining secret the browser is about to prove possession of",
        );
        let window = peer
            .edge_rebind
            .expect("all paths went down and no carrier gap was armed");
        // Bounds, not an identity: the tick reads its own `now_ms_since`, which
        // is a fraction past the nominal origin this test set up. The invariant
        // is the one the window exists for — a full carrier gap that still
        // expires before the edge's own half-paired prune.
        let gap_ms = window.deadline_ms - now_ms;
        assert!(
            gap_ms >= SessionPolicy::carrier_gap_window_ms()
                && gap_ms < SessionPolicy::REBIND_WINDOW_MS as f64,
            "the gap window must be one carrier gap long and expire strictly \
             inside the edge's half-paired expiry; got {gap_ms} ms"
        );
        assert!(
            peer.rebind.is_some(),
            "the lineage was cleared, so the fast path is gone even though the \
             peer survived"
        );
    }

    /// The direct path closing last is the case the direct-close handler used
    /// to park: a session the browser held on its direct path lost its lineage
    /// whenever the edge path had gone quiet first. It now asks the same
    /// question the sweep does.
    #[test]
    fn only_the_live_lineage_of_the_named_session_is_held() {
        let mut peer = lineage_peer(1_000.0);
        peer.signal_session_id = "session-1".into();
        assert!(holds_lineage(&peer, "session-1"));
        assert!(!holds_lineage(&peer, "session-2"), "another session's");
        peer.rebind = None;
        assert!(!holds_lineage(&peer, "session-1"), "no chaining secret");
        let mut peer = lineage_peer(1_000.0);
        peer.signal_session_id = "session-1".into();
        peer.authenticated = false;
        assert!(!holds_lineage(&peer, "session-1"), "not authenticated");
    }

    #[test]
    fn a_lineage_whose_last_path_closed_is_held_for_one_carrier_gap() {
        let now_ms = 90_000.0;
        let mut peer = lineage_peer(now_ms);
        assert!(hold_for_rebind(&mut peer, now_ms));
        let window = peer.edge_rebind.expect("a carrier gap is armed");
        assert_eq!(
            window.deadline_ms,
            now_ms + SessionPolicy::carrier_gap_window_ms()
        );
        assert_eq!(window.rebinds_used, 3);
        assert!(peer.rebind.is_some(), "the chaining secret survives");
    }

    /// A window already armed owns the peer's liveness: holding again neither
    /// parks it nor extends the gap the policy bounds.
    #[test]
    fn an_armed_window_holds_without_moving_its_deadline() {
        let now_ms = 90_000.0;
        let mut peer = lineage_peer(now_ms);
        peer.edge_rebind = Some(crate::connection::EdgeRebindWindow {
            deadline_ms: now_ms + 5_000.0,
            rebinds_used: 3,
        });
        assert!(hold_for_rebind(&mut peer, now_ms + 1_000.0));
        assert_eq!(
            peer.edge_rebind.map(|window| window.deadline_ms),
            Some(now_ms + 5_000.0)
        );
    }

    fn captured_tunnel() -> Arc<crate::edge_tunnel::EdgeTunnel> {
        Arc::new(crate::edge_tunnel::EdgeTunnel::new_capture(
            tokio::sync::mpsc::unbounded_channel().0,
        ))
    }

    /// The hold keeps a tunnel whose edge answers, and closes one whose edge
    /// does not as soon as it begins.
    #[test]
    fn a_silence_costs_only_a_tunnel_whose_edge_is_silent_too() {
        let now_ms = 90_000.0;
        for edge_answers in [true, false] {
            let mut peer = lineage_peer(now_ms);
            let tunnel = captured_tunnel();
            tunnel.set_edge_answers_for_test(edge_answers);
            peer.edge_tunnel = Some(Arc::clone(&tunnel));
            assert!(hold_for_rebind(&mut peer, now_ms));
            assert!(peer.edge_rebind.is_some());
            assert_eq!(tunnel.has_reliable_counterpart(), edge_answers);
            assert!(peer.edge_tunnel.is_some(), "the close owns its accounting");
        }
    }

    /// An edge that dies after the hold began is found by the next tick, and
    /// the window waits on for the tunnel dialled in its place. Outside a
    /// window an unanswered probe closes nothing.
    #[test]
    fn a_kept_tunnel_is_closed_when_its_edge_dies_later() {
        let now_ms = 90_000.0;
        let mut peers = PeerMap::new();
        peers.insert(Arc::from("quiet-browser"), lineage_peer(now_ms));
        let tunnel = captured_tunnel();
        let peer = peers.get_mut("quiet-browser").expect("the peer");
        peer.edge_tunnel = Some(Arc::clone(&tunnel));

        tunnel.set_edge_answers_for_test(false);
        reconcile_rebind_windows(&mut peers, now_ms);
        assert!(tunnel.has_reliable_counterpart(), "no silence, no close");

        tunnel.set_edge_answers_for_test(true);
        let peer = peers.get_mut("quiet-browser").expect("the peer");
        assert!(hold_for_rebind(peer, now_ms));
        reconcile_rebind_windows(&mut peers, now_ms + 2_000.0);
        assert!(tunnel.has_reliable_counterpart(), "its edge answers");

        tunnel.set_edge_answers_for_test(false);
        reconcile_rebind_windows(&mut peers, now_ms + 4_000.0);
        assert!(!tunnel.has_reliable_counterpart());
        assert!(peers["quiet-browser"].edge_rebind.is_some());
    }

    /// An opened frame on the kept tunnel ends the gap and asks at once whether
    /// answers arrive. Without the tunnel it came over there is nothing to
    /// resume, and the window stays.
    #[test]
    fn a_frame_over_the_kept_tunnel_ends_the_silence() {
        let now_ms = 90_000.0;
        let mut peer = lineage_peer(now_ms);
        peer.paths.edge.oldest_unanswered_send_ms = 70_000.0;
        assert!(hold_for_rebind(&mut peer, now_ms));
        end_silence(&mut peer, now_ms + 5_000.0);
        assert!(peer.edge_rebind.is_some(), "no tunnel was kept");

        peer.edge_tunnel = Some(captured_tunnel());
        end_silence(&mut peer, now_ms + 6_000.0);
        assert!(peer.edge_rebind.is_none());
        assert!(peer.rebind.is_some(), "the lineage is untouched");
        let edge = peer.paths.edge;
        assert!(edge.available && edge.heartbeat_probe_requested);
        assert_eq!(edge.last_ack_at_ms, now_ms + 6_000.0);
        assert_eq!(edge.oldest_unanswered_send_ms, 0.0);
    }

    /// A ping that echoes the last pong completes its round trip, less the time
    /// the browser held it, and spares this end its own ping. One with nothing
    /// to echo after a pong went out says the pong was lost, so this end asks.
    #[test]
    fn an_echoed_pong_is_a_round_trip_and_a_missing_one_is_asked_for() {
        let ProbingPeer {
            mut peers, edge_rx, ..
        } = probing_peer();
        let _open = edge_rx;
        let ping = ping_message("probing-browser", PeerTransport::Edge);
        let edge = |peers: &PeerMap| peers["probing-browser"].paths.edge;

        let bare = PING_TOKEN.to_be_bytes();
        handle_heartbeat_ping(&ping, &bare, &mut peers, 7_000.0);
        assert_eq!(edge(&peers).last_ack_at_ms, 5_000.0, "no round trip yet");
        assert!(!edge(&peers).heartbeat_probe_requested, "nothing was lost");

        // The pong left 250 ms ago and the browser held it for 200.
        let clock_us =
            echoed_clock(merkur_graphics::animation::monotonic_us()).wrapping_sub(250_000);
        let mut echoing = bare.to_vec();
        echoing.extend_from_slice(&clock_us.to_be_bytes());
        echoing.extend_from_slice(&200u16.to_be_bytes());
        handle_heartbeat_ping(&ping, &echoing, &mut peers, 11_000.0);
        let path = edge(&peers);
        assert_eq!(path.last_ack_at_ms, 11_000.0);
        assert!(!path_heartbeat_due(&path, 11_000.0 + 4_000.0));
        assert!(path_heartbeat_due(&path, 11_000.0 + 5_000.0));

        handle_heartbeat_ping(&ping, &bare, &mut peers, 15_000.0);
        let path = edge(&peers);
        assert_eq!(path.last_ack_at_ms, 11_000.0, "the ping proves one way");
        assert!(path.heartbeat_probe_requested);
    }

    #[test]
    fn an_echo_is_timed_across_the_clocks_wrap_and_only_when_it_can_be_true() {
        let echo = |clock_us, held_ms| PongEcho { clock_us, held_ms };
        assert_eq!(echo_rtt_ms(echo(1_000, 20), 81_000), Some(60.0));
        let wrapped = (1u64 << 32) + 40_000;
        assert_eq!(echo_rtt_ms(echo(u32::MAX - 9_999, 10), wrapped), Some(40.0));
        // Whole milliseconds: a hold rounded up on a round trip of none.
        assert_eq!(echo_rtt_ms(echo(0, 5), 4_500), Some(1.0));
        assert_eq!(echo_rtt_ms(echo(0, 500), 100_000), None, "held for longer");
        assert_eq!(echo_rtt_ms(echo(2_000, 0), 1_000), None, "from the future");
    }

    /// Nothing to rebind is nothing to hold: the caller parks.
    #[test]
    fn a_peer_without_a_lineage_is_not_held() {
        let now_ms = 90_000.0;
        let mut peer = lineage_peer(now_ms);
        peer.rebind = None;
        assert!(!hold_for_rebind(&mut peer, now_ms));
        assert!(peer.edge_rebind.is_none());
    }
}
