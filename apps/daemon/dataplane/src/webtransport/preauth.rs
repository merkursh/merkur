//! The direct listener's budget for connections not yet authenticated. Any
//! source can open one, so they hold places of their own: a flood fills this
//! budget, never the authenticated sessions' slots, and one source network
//! fills only its share of it. A connection leaves the budget when its upgrade
//! proves it, or when it ends.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

/// Unauthenticated connections the listener holds at once. A resource bound:
/// as many again as the authenticated sessions (`MAX_CONCURRENT_SESSIONS`),
/// so a flood can occupy at most that many more supervisors.
pub(super) const MAX_PREAUTH_CONNECTIONS: usize = super::MAX_CONCURRENT_SESSIONS;

/// Unauthenticated connections one source network (an IPv4 /24, an IPv6 /48)
/// holds at once. A resource bound: two browsers behind one network racing at
/// once, each dialling every manifest candidate
/// (`MAX_WEBTRANSPORT_OFFER_CANDIDATES`) and its remembered endpoint.
pub(super) const MAX_PREAUTH_PER_NETWORK: usize =
    2 * (merkur_wire::signaling::MAX_WEBTRANSPORT_OFFER_CANDIDATES + 1);

/// A source network: the first three octets of an IPv4 address, or the first
/// six bytes of an IPv6 one. An IPv4-mapped address is its IPv4 network.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Network {
    V4([u8; 3]),
    V6([u8; 6]),
}

impl Network {
    fn of(ip: IpAddr) -> Self {
        match ip.to_canonical() {
            IpAddr::V4(v4) => {
                let [a, b, c, _] = v4.octets();
                Self::V4([a, b, c])
            }
            IpAddr::V6(v6) => {
                let o = v6.octets();
                Self::V6([o[0], o[1], o[2], o[3], o[4], o[5]])
            }
        }
    }
}

#[derive(Default)]
struct Held {
    total: usize,
    networks: HashMap<Network, usize>,
}

#[derive(Clone, Default)]
pub(super) struct PreauthBudget(Arc<Mutex<Held>>);

/// One unauthenticated connection's place, given back when dropped.
pub(super) struct PreauthPermit {
    budget: PreauthBudget,
    network: Network,
}

impl PreauthBudget {
    /// A place for a connection from `source`, or none while the listener or
    /// that source's network holds its bound.
    pub(super) fn admit(&self, source: IpAddr) -> Option<PreauthPermit> {
        let network = Network::of(source);
        let mut held = self.lock();
        let from_network = held.networks.get(&network).copied().unwrap_or(0);
        if held.total >= MAX_PREAUTH_CONNECTIONS || from_network >= MAX_PREAUTH_PER_NETWORK {
            return None;
        }
        held.total += 1;
        held.networks.insert(network, from_network + 1);
        Some(PreauthPermit {
            budget: self.clone(),
            network,
        })
    }

    fn lock(&self) -> MutexGuard<'_, Held> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Drop for PreauthPermit {
    fn drop(&mut self) {
        let mut held = self.budget.lock();
        held.total -= 1;
        if let Some(count) = held.networks.get_mut(&self.network) {
            *count -= 1;
            if *count == 0 {
                held.networks.remove(&self.network);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_network_fills_only_its_share_and_the_listener_its_total() {
        let budget = PreauthBudget::default();
        let flood: Vec<_> = (0..=u8::MAX)
            .take(MAX_PREAUTH_PER_NETWORK)
            .map(|host| {
                budget
                    .admit(IpAddr::from([203, 0, 113, host]))
                    .expect("within the network's share")
            })
            .collect();
        // The same /24, as an IPv4-mapped IPv6 address too, is full.
        assert!(budget.admit(IpAddr::from([203, 0, 113, 250])).is_none());
        assert!(
            budget
                .admit("::ffff:203.0.113.251".parse().unwrap())
                .is_none()
        );
        // Another network is admitted until the listener's total.
        let mut others = Vec::new();
        for network in 0.. {
            let Some(permit) = budget.admit(IpAddr::from([198, 51, network, 1])) else {
                break;
            };
            others.push(permit);
        }
        assert_eq!(flood.len() + others.len(), MAX_PREAUTH_CONNECTIONS);
        // A place given back is a place again, for its own network.
        drop(flood);
        assert!(budget.admit(IpAddr::from([203, 0, 113, 9])).is_some());
    }

    #[test]
    fn an_ipv6_network_is_its_48() {
        let budget = PreauthBudget::default();
        let held: Vec<_> = (0..MAX_PREAUTH_PER_NETWORK)
            .map(|host| {
                let address = format!("2001:db8:1:{host:x}::1");
                budget
                    .admit(address.parse().unwrap())
                    .expect("within share")
            })
            .collect();
        assert!(
            budget
                .admit("2001:db8:1:ffff::2".parse().unwrap())
                .is_none()
        );
        assert!(budget.admit("2001:db8:2::1".parse().unwrap()).is_some());
        drop(held);
    }
}
