//! Fair admission to the edge's bounded pools.
//!
//! A [`FairPool`] holds a fixed number of places and shares them between
//! owners: no owner can keep another below an equal share, however many places
//! it asks for. The edge runs two:
//!
//! - **Pending connections**, owned by source [`Network`]. Until a routing
//!   preface's ticket verifies, all the edge knows of a peer is the address its
//!   packets come from, and the handshake, the WebTransport request and the
//!   preface are work it does for anyone. This pool holds that work apart from
//!   the sessions tickets admit, so a flood can only exhaust the pool. While it
//!   has room every attempt enters, and no dial pays a round trip. Full, an
//!   attempt from an unproven address is answered with a QUIC Retry. That is
//!   stateless: a spoofed source never holds a place, and a real one comes
//!   back proven one round trip later.
//! - **Candidate proof bridges**, owned by the ticket's tenant.
//!
//! Full, a proven request displaces the oldest unproven place, which may be
//! spoofed. With none left, a pool with a tenure displaces its oldest place
//! held longer than that tenure: long enough for any real dial to have finished,
//! so only a stalled one is taken. With none of those, it displaces the oldest
//! place of the owner holding the most, provided its own owner still holds
//! fewer afterwards; otherwise it is refused.
//!
//! Tenure is what keeps a flood from many networks out. Each holds one place,
//! so no owner holds more than another, and the stalled places would otherwise
//! hold the pool until their deadline while every real dial is turned away.
//! Taken once stale, they cost the flood a fresh place per tenure instead of per
//! deadline, and a real dial always gets the tenure to finish in.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::convert::Infallible;
use std::hash::Hash;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use tokio::sync::oneshot;
use tokio::time::Instant;

/// Connections between their first packet and a verified ticket. A browser
/// session dials three lanes at once; this is room for hundreds of sessions
/// starting within one handshake.
pub(crate) const PENDING_CAPACITY: usize = 1024;

/// How long a pending place is safe from a newcomer from a network holding no
/// more places than its own. From first packet to ticket a dial takes three
/// round trips (the QUIC handshake, the WebTransport request, the preface): this
/// is three on a one-second path, or one lost packet's retransmission on a
/// slower half second.
pub(crate) const PENDING_TENURE: Duration = Duration::from_secs(3);

/// The owner of a pending connection: an IPv4 /24 or an IPv6 /48, the largest
/// block one site is commonly assigned, so one site's addresses count as one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Network {
    V4([u8; 3]),
    V6([u8; 6]),
}

impl Network {
    pub(crate) fn of(address: IpAddr) -> Self {
        // A dual-stack listener reports an IPv4 peer in its IPv4-mapped form.
        match address.to_canonical() {
            IpAddr::V4(address) => {
                let octets = address.octets();
                Self::V4([octets[0], octets[1], octets[2]])
            }
            IpAddr::V6(address) => {
                let mut prefix = [0; 6];
                prefix.copy_from_slice(&address.octets()[..6]);
                Self::V6(prefix)
            }
        }
    }
}

pub(crate) enum Admission<K: Copy + Eq + Hash> {
    /// Admitted, into room or into the place `displaced` names.
    Admitted(Place<K>, Option<Displaced>),
    /// Answer with a QUIC Retry: the pool is full and the request unproven.
    Retry,
    /// The pool is full and the owner holds its share.
    Refused,
}

/// Which place a full pool gave a newcomer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Displaced {
    /// The oldest place no proof stood behind.
    Unproven,
    /// The oldest place held past the pool's tenure.
    Stale,
    /// The oldest place of the owner holding the most.
    Share,
}

impl Displaced {
    pub(crate) fn as_metric_label(self) -> &'static str {
        match self {
            Displaced::Unproven => "displaced_unproven",
            Displaced::Stale => "displaced_stale",
            Displaced::Share => "displaced_share",
        }
    }
}

pub(crate) struct FairPool<K> {
    capacity: usize,
    tenure: Option<Duration>,
    state: Arc<Mutex<PoolState<K>>>,
}

impl<K> Clone for FairPool<K> {
    fn clone(&self) -> Self {
        Self {
            capacity: self.capacity,
            tenure: self.tenure,
            state: Arc::clone(&self.state),
        }
    }
}

struct PoolState<K> {
    next_id: u64,
    len: usize,
    /// Places no proof stands behind, oldest first.
    unproven: BTreeMap<u64, K>,
    /// Every place, oldest first, with when it was admitted.
    admitted: BTreeMap<u64, (K, Instant)>,
    /// Each owner's places, oldest first.
    owners: HashMap<K, VecDeque<Entry>>,
}

struct Entry {
    id: u64,
    /// Dropped on displacement, which completes the holder's receiver.
    _displace: oneshot::Sender<Infallible>,
}

/// One holder's place in a pool, released on drop.
pub(crate) struct Place<K: Copy + Eq + Hash> {
    id: u64,
    owner: K,
    state: Arc<Mutex<PoolState<K>>>,
    displaced: oneshot::Receiver<Infallible>,
}

impl<K: Copy + Eq + Hash> Place<K> {
    /// Completes once a later request took this place.
    pub(crate) async fn displaced(&mut self) {
        match (&mut self.displaced).await {
            Ok(never) => match never {},
            Err(_dropped) => {}
        }
    }
}

impl<K: Copy + Eq + Hash> Drop for Place<K> {
    fn drop(&mut self) {
        self.state.lock().remove(self.owner, self.id);
    }
}

impl<K: Copy + Eq + Hash> FairPool<K> {
    /// A pool whose places are taken only for proof and for share.
    pub(crate) fn with_capacity(capacity: usize) -> Self {
        Self::new(capacity, None)
    }

    /// A pool whose places held past `tenure` are also taken, before any
    /// owner's share is.
    pub(crate) fn with_tenure(capacity: usize, tenure: Duration) -> Self {
        Self::new(capacity, Some(tenure))
    }

    fn new(capacity: usize, tenure: Option<Duration>) -> Self {
        assert!(capacity > 0, "an empty pool admits nothing");
        Self {
            capacity,
            tenure,
            state: Arc::new(Mutex::new(PoolState {
                next_id: 0,
                len: 0,
                unproven: BTreeMap::new(),
                admitted: BTreeMap::new(),
                owners: HashMap::new(),
            })),
        }
    }

    /// Admit a request of `owner` arriving at `now`. An unproven request,
    /// which may be forged, enters only while the pool has room.
    pub(crate) fn admit(&self, owner: K, proven: bool, now: Instant) -> Admission<K> {
        let mut state = self.state.lock();
        let mut displaced = None;
        if state.len >= self.capacity {
            if !proven {
                return Admission::Retry;
            }
            displaced = if state.displace_oldest_unproven() {
                Some(Displaced::Unproven)
            } else if self
                .tenure
                .is_some_and(|tenure| state.displace_oldest_held_past(tenure, now))
            {
                Some(Displaced::Stale)
            } else if state.displace_for(owner) {
                Some(Displaced::Share)
            } else {
                return Admission::Refused;
            };
        }
        let id = state.next_id;
        state.next_id += 1;
        let (displace, receiver) = oneshot::channel();
        state.owners.entry(owner).or_default().push_back(Entry {
            id,
            _displace: displace,
        });
        if !proven {
            state.unproven.insert(id, owner);
        }
        state.admitted.insert(id, (owner, now));
        state.len += 1;
        Admission::Admitted(
            Place {
                id,
                owner,
                state: Arc::clone(&self.state),
                displaced: receiver,
            },
            displaced,
        )
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.state.lock().len
    }

    /// Places no holder occupies.
    #[cfg(test)]
    pub(crate) fn available(&self) -> usize {
        self.capacity - self.len()
    }
}

impl<K: Copy + Eq + Hash> PoolState<K> {
    fn remove(&mut self, owner: K, id: u64) {
        let Some(entries) = self.owners.get_mut(&owner) else {
            return;
        };
        let Some(index) = entries.iter().position(|entry| entry.id == id) else {
            return;
        };
        entries.remove(index);
        if entries.is_empty() {
            self.owners.remove(&owner);
        }
        self.unproven.remove(&id);
        self.admitted.remove(&id);
        self.len -= 1;
    }

    fn displace_oldest_unproven(&mut self) -> bool {
        let Some((id, owner)) = self.unproven.pop_first() else {
            return false;
        };
        self.remove(owner, id);
        true
    }

    /// Ids rise with admission, so the first place is the one held longest.
    fn displace_oldest_held_past(&mut self, tenure: Duration, now: Instant) -> bool {
        let Some((&id, &(owner, admitted))) = self.admitted.first_key_value() else {
            return false;
        };
        if now.saturating_duration_since(admitted) < tenure {
            return false;
        }
        self.remove(owner, id);
        true
    }

    /// Make room for `owner` from the owner holding the most, if that leaves
    /// `owner` still holding fewer.
    fn displace_for(&mut self, owner: K) -> bool {
        let own = self.owners.get(&owner).map_or(0, VecDeque::len);
        let Some((heaviest, held)) = self
            .owners
            .iter()
            .map(|(owner, entries)| (*owner, entries.len()))
            .max_by_key(|(_, held)| *held)
        else {
            return false;
        };
        if own + 1 >= held {
            return false;
        }
        let Some(oldest) = self
            .owners
            .get(&heaviest)
            .and_then(|entries| entries.front())
        else {
            return false;
        };
        let id = oldest.id;
        self.remove(heaviest, id);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    fn v4(a: u8, b: u8, c: u8, d: u8) -> Network {
        Network::of(IpAddr::V4(Ipv4Addr::new(a, b, c, d)))
    }

    fn admitted(admission: Admission<Network>) -> Place<Network> {
        match admission {
            Admission::Admitted(place, _) => place,
            Admission::Retry => panic!("expected admission, got a retry"),
            Admission::Refused => panic!("expected admission, got a refusal"),
        }
    }

    fn is_displaced(place: &mut Place<Network>) -> bool {
        place
            .displaced
            .try_recv()
            .is_err_and(|error| matches!(error, oneshot::error::TryRecvError::Closed))
    }

    #[test]
    fn a_pool_with_room_admits_unproven_requests_without_a_retry() {
        let pool = FairPool::with_capacity(2);
        let _first = admitted(pool.admit(v4(192, 0, 2, 1), false, Instant::now()));
        let _second = admitted(pool.admit(v4(192, 0, 2, 1), false, Instant::now()));
        assert_eq!(pool.len(), 2);
    }

    #[test]
    fn a_full_pool_answers_an_unproven_request_with_a_retry() {
        let pool = FairPool::with_capacity(1);
        let _held = admitted(pool.admit(v4(192, 0, 2, 1), false, Instant::now()));
        assert!(matches!(
            pool.admit(v4(198, 51, 100, 1), false, Instant::now()),
            Admission::Retry
        ));
        assert_eq!(pool.len(), 1);
    }

    #[test]
    fn a_proven_request_displaces_the_oldest_unproven_place() {
        let pool = FairPool::with_capacity(2);
        let mut oldest = admitted(pool.admit(v4(203, 0, 113, 1), false, Instant::now()));
        let mut newer = admitted(pool.admit(v4(203, 0, 113, 2), false, Instant::now()));
        let _proven = admitted(pool.admit(v4(198, 51, 100, 1), true, Instant::now()));
        assert!(is_displaced(&mut oldest));
        assert!(!is_displaced(&mut newer));
        assert_eq!(pool.len(), 2);
    }

    #[test]
    fn proven_places_are_shared_by_owner() {
        let pool = FairPool::with_capacity(3);
        let mut heavy_oldest = admitted(pool.admit(v4(203, 0, 113, 1), true, Instant::now()));
        let _heavy = admitted(pool.admit(v4(203, 0, 113, 2), true, Instant::now()));
        let _heavy_too = admitted(pool.admit(v4(203, 0, 113, 3), true, Instant::now()));
        // Another owner, holding nothing, takes the heaviest owner's oldest.
        let _light = admitted(pool.admit(v4(198, 51, 100, 1), true, Instant::now()));
        assert!(is_displaced(&mut heavy_oldest));
        // At two to one, another place would only swap which owner holds
        // more, and the heavier owner cannot grow at all.
        assert!(matches!(
            pool.admit(v4(198, 51, 100, 2), true, Instant::now()),
            Admission::Refused
        ));
        assert!(matches!(
            pool.admit(v4(203, 0, 113, 4), true, Instant::now()),
            Admission::Refused
        ));
        assert_eq!(pool.len(), 3);
    }

    #[test]
    fn an_ipv4_mapped_peer_shares_its_ipv4_network() {
        let mapped = IpAddr::V6(Ipv4Addr::new(203, 0, 113, 9).to_ipv6_mapped());
        assert_eq!(Network::of(mapped), v4(203, 0, 113, 1));
        let site = |last: u16| IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0x1, 0xff, 0, 0, 0, last));
        assert_eq!(Network::of(site(1)), Network::of(site(2)));
        assert_ne!(
            Network::of(site(1)),
            Network::of(IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0x2, 0, 0, 0, 0, 1)))
        );
    }

    #[test]
    fn releasing_a_place_frees_it() {
        let pool = FairPool::with_capacity(1);
        let held = admitted(pool.admit(v4(192, 0, 2, 1), false, Instant::now()));
        drop(held);
        assert_eq!(pool.len(), 0);
        let _next = admitted(pool.admit(v4(198, 51, 100, 1), false, Instant::now()));
        assert_eq!(pool.len(), 1);
    }

    fn displacement(admission: Admission<Network>) -> (Place<Network>, Option<Displaced>) {
        match admission {
            Admission::Admitted(place, displaced) => (place, displaced),
            Admission::Retry => panic!("expected admission, got a retry"),
            Admission::Refused => panic!("expected admission, got a refusal"),
        }
    }

    #[test]
    fn a_place_held_past_its_tenure_yields_to_a_proven_request() {
        let pool = FairPool::with_tenure(2, PENDING_TENURE);
        let start = Instant::now();
        // One place per network: no owner holds more than another.
        let mut oldest = admitted(pool.admit(v4(203, 0, 113, 1), true, start));
        let mut newer = admitted(pool.admit(v4(198, 51, 100, 1), true, start + PENDING_TENURE));
        let young = start + PENDING_TENURE - Duration::from_millis(1);
        assert!(matches!(
            pool.admit(v4(192, 0, 2, 1), true, young),
            Admission::Refused
        ));
        let (_newcomer, displaced) =
            displacement(pool.admit(v4(192, 0, 2, 1), true, start + PENDING_TENURE));
        assert_eq!(displaced, Some(Displaced::Stale));
        assert!(is_displaced(&mut oldest));
        assert!(
            !is_displaced(&mut newer),
            "only the place past its tenure yields"
        );
    }

    #[test]
    fn a_stale_place_yields_before_an_owner_share() {
        let pool = FairPool::with_tenure(3, PENDING_TENURE);
        let start = Instant::now();
        let mut stale = admitted(pool.admit(v4(198, 51, 100, 1), true, start));
        let later = start + PENDING_TENURE;
        let mut heavy = admitted(pool.admit(v4(203, 0, 113, 1), true, later));
        let mut heavy_too = admitted(pool.admit(v4(203, 0, 113, 2), true, later));
        // The heavy owner's places are young and may be a real dial still
        // finishing; the stale place has had its time.
        let (_newcomer, displaced) = displacement(pool.admit(v4(192, 0, 2, 1), true, later));
        assert_eq!(displaced, Some(Displaced::Stale));
        assert!(is_displaced(&mut stale));
        assert!(!is_displaced(&mut heavy));
        assert!(!is_displaced(&mut heavy_too));
    }

    #[test]
    fn an_unproven_place_yields_before_a_stale_one() {
        let pool = FairPool::with_tenure(2, PENDING_TENURE);
        let start = Instant::now();
        let mut stale = admitted(pool.admit(v4(198, 51, 100, 1), true, start));
        let later = start + PENDING_TENURE;
        let mut unproven = admitted(pool.admit(v4(203, 0, 113, 1), false, later));
        let (_newcomer, displaced) = displacement(pool.admit(v4(192, 0, 2, 1), true, later));
        assert_eq!(displaced, Some(Displaced::Unproven));
        assert!(is_displaced(&mut unproven));
        assert!(!is_displaced(&mut stale));
    }

    #[test]
    fn a_pool_without_a_tenure_never_takes_a_place_for_its_age() {
        let pool = FairPool::with_capacity(1);
        let start = Instant::now();
        let mut held = admitted(pool.admit(v4(198, 51, 100, 1), true, start));
        assert!(matches!(
            pool.admit(v4(192, 0, 2, 1), true, start + PENDING_TENURE * 100),
            Admission::Refused
        ));
        assert!(!is_displaced(&mut held));
    }
}
