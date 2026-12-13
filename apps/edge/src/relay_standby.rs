//! Daemon standbys ([`RoutingAttachment::Standby`]): a daemon connection the
//! edge admitted before it serves any session, so a session start pays no
//! QUIC or WebTransport handshake on the daemon's side.
//!
//! A standby is ticketed exactly as a tunnel is and holds a place in the
//! tenant-shared session-task pool, never a splice slot. It ends when its
//! newest ticket expires, so a daemon that stops renewing its control lease
//! stops holding anything here within one ticket lifetime. Its claim is the
//! tunnel preface a fresh connection would have sent, verified the same way.
//!
//! A daemon tunnel is held to its tickets the same way once spliced
//! ([`hold_tunnel`]): the daemon restates its preface under each lease's
//! ticket, and the edge ends the tunnel when the newest one expires. Without
//! that a daemon that ignored its revocation and its lease would relay for as
//! long as its connection lived.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use merkur_edge_protocol::{
    Role, RoutingAttachment, RoutingPreface, STANDBY_EXPIRED_CLOSE_CODE,
    STANDBY_EXPIRED_CLOSE_REASON, TICKET_EXPIRED_CLOSE_CODE, TICKET_EXPIRED_CLOSE_REASON,
};
use tracing::warn;
use wtransport::VarInt;

use super::{CLOSE_CODE, read_preface_record, unix_now_secs};
use crate::attach_ticket::{AttachTicketKey, Tenant, daemon_ticket_valid_until};
use crate::metrics;

/// Standbys one daemon may hold at once. A resource bound: one per lane for
/// the dataplane process serving it, and as many again for its successor
/// while a release hands the terminal over.
const STANDBYS_PER_DAEMON: usize = 6;

/// How many standbys each daemon holds.
#[derive(Clone, Default)]
pub(super) struct StandbyPlaces(Arc<Mutex<HashMap<Box<str>, usize>>>);

/// One daemon's standby, counted until it is claimed or ends.
pub(super) struct StandbyPlace {
    places: StandbyPlaces,
    daemon_id: Box<str>,
}

impl StandbyPlaces {
    /// A place for one more standby of `daemon_id`, or none at its bound.
    pub(super) fn take(&self, daemon_id: &str) -> Option<StandbyPlace> {
        let mut held = self.lock();
        let count = held.entry(daemon_id.into()).or_insert(0);
        if *count >= STANDBYS_PER_DAEMON {
            return None;
        }
        *count += 1;
        Some(StandbyPlace {
            places: self.clone(),
            daemon_id: daemon_id.into(),
        })
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<Box<str>, usize>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Drop for StandbyPlace {
    fn drop(&mut self) {
        let mut held = self.places.lock();
        if let Some(count) = held.get_mut(&self.daemon_id) {
            *count -= 1;
            if *count == 0 {
                held.remove(&self.daemon_id);
            }
        }
    }
}

/// Holds the verified `standby` until the daemon claims it: the tunnel preface
/// it then writes on `recv`, of the same daemon and incarnation, with a ticket
/// that verifies now for the same tenant. A standby preface in between renews
/// the ticket the standby holds. `None` once the standby ended, its connection
/// closed.
pub(super) async fn hold(
    connection: &wtransport::Connection,
    tickets: &AttachTicketKey,
    standby: &RoutingPreface,
    tenant: Tenant,
    recv: &mut wtransport::RecvStream,
) -> Option<RoutingPreface> {
    let RoutingAttachment::Standby { incarnation } = &standby.attachment else {
        return None;
    };
    let mut valid_until = daemon_ticket_valid_until(&standby.ticket)?;
    loop {
        let remaining = Duration::from_secs(valid_until.saturating_sub(unix_now_secs()));
        let record = tokio::select! {
            record = read_preface_record(recv) => record,
            () = tokio::time::sleep(remaining) => {
                connection.close(
                    VarInt::from_u32(STANDBY_EXPIRED_CLOSE_CODE),
                    STANDBY_EXPIRED_CLOSE_REASON,
                );
                return None;
            }
        };
        let next = match record {
            Ok(next) => next,
            // The daemon's process or network went: an ordinary end.
            Err(_) if connection.quic_connection().close_reason().is_some() => return None,
            Err(error) => {
                metrics::record_handshake_failure("standby");
                warn!("edge: standby ended: {error}");
                connection.close(VarInt::from_u32(CLOSE_CODE), b"bad-standby");
                return None;
            }
        };
        let same_process = next.role == Role::Daemon
            && next.daemon_id == standby.daemon_id
            && matches!(
                &next.attachment,
                RoutingAttachment::Standby { incarnation: named }
                    | RoutingAttachment::Tunnel { incarnation: named } if named == incarnation
            );
        if !same_process {
            metrics::record_handshake_failure("standby");
            connection.close(VarInt::from_u32(CLOSE_CODE), b"bad-standby");
            return None;
        }
        let verified = tickets.verify(
            next.role.into(),
            &next.daemon_id,
            &next.session_id,
            &next.ticket,
            unix_now_secs(),
        );
        if verified != Ok(tenant) {
            metrics::record_handshake_failure("ticket");
            connection.close(VarInt::from_u32(CLOSE_CODE), b"bad-ticket");
            return None;
        }
        if !matches!(next.attachment, RoutingAttachment::Standby { .. }) {
            return Some(next);
        }
        // A renewal moves the expiry later, or it is no renewal: a daemon
        // restates its standby once per lease, never the same ticket again,
        // so the edge's verification work follows the lease cadence.
        let renewed = daemon_ticket_valid_until(&next.ticket)?;
        if renewed <= valid_until {
            metrics::record_handshake_failure("standby");
            connection.close(VarInt::from_u32(CLOSE_CODE), b"bad-standby");
            return None;
        }
        valid_until = renewed;
    }
}

/// Holds a spliced daemon `tunnel` to its tickets: each later record on its
/// preface stream must be the same preface (daemon, incarnation and session)
/// under a ticket that verifies now for the same tenant and expires later.
/// Returns once the tunnel's newest ticket expired, a record broke that rule,
/// or the connection closed, having closed it in the first two cases.
pub(super) async fn hold_tunnel(
    connection: &wtransport::Connection,
    tickets: &AttachTicketKey,
    tunnel: &RoutingPreface,
    tenant: Tenant,
    recv: &mut wtransport::RecvStream,
) {
    let Some(mut valid_until) = daemon_ticket_valid_until(&tunnel.ticket) else {
        connection.close(VarInt::from_u32(CLOSE_CODE), b"bad-ticket");
        return;
    };
    loop {
        let remaining = Duration::from_secs(valid_until.saturating_sub(unix_now_secs()));
        let record = tokio::select! {
            record = read_preface_record(recv) => record,
            () = tokio::time::sleep(remaining) => {
                metrics::record_handshake_failure("ticket_expired");
                connection.close(
                    VarInt::from_u32(TICKET_EXPIRED_CLOSE_CODE),
                    TICKET_EXPIRED_CLOSE_REASON,
                );
                return;
            }
        };
        let next = match record {
            Ok(next) => next,
            Err(_) if connection.quic_connection().close_reason().is_some() => return,
            Err(error) => {
                metrics::record_handshake_failure("tunnel_renewal");
                warn!("edge: tunnel renewal ended: {error}");
                connection.close(VarInt::from_u32(CLOSE_CODE), b"bad-tunnel");
                return;
            }
        };
        if next.role != Role::Daemon
            || next.daemon_id != tunnel.daemon_id
            || next.session_id != tunnel.session_id
            || next.attachment != tunnel.attachment
        {
            metrics::record_handshake_failure("tunnel_renewal");
            connection.close(VarInt::from_u32(CLOSE_CODE), b"bad-tunnel");
            return;
        }
        let verified = tickets.verify(
            next.role.into(),
            &next.daemon_id,
            &next.session_id,
            &next.ticket,
            unix_now_secs(),
        );
        if verified != Ok(tenant) {
            metrics::record_handshake_failure("ticket");
            connection.close(VarInt::from_u32(CLOSE_CODE), b"bad-ticket");
            return;
        }
        // As a standby's: only a later expiry is a renewal, so the edge's
        // verification work follows the lease cadence.
        match daemon_ticket_valid_until(&next.ticket) {
            Some(renewed) if renewed > valid_until => valid_until = renewed,
            _ => {
                metrics::record_handshake_failure("tunnel_renewal");
                connection.close(VarInt::from_u32(CLOSE_CODE), b"bad-tunnel");
                return;
            }
        }
    }
}
