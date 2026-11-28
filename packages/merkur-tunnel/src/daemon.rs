//! The daemon's flows (`session-wire-spec.md` §13.6): which tunnel session a delegation's flows
//! belong to, which segment opens a flow, which reaches a held one, and which is answered with a
//! RESET. The daemon holds every flow it accepted until the client releases it.
//!
//! [`Hub`] owns no transport: the dataplane registers each tunnel session's keys as it
//! authenticates, hands it every flow segment a carrier accepts, and passes on every release.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use merkur_e2e::{FLOW_START_RECORD_BYTES, FLOW_TAG_BYTES, FlowHandle};
use merkur_wire::tunnel::flow::{
    Flow, ResetCode, SegmentId, Target, genesis_target, reset_record, starts_with_reset,
};
use merkur_wire::tunnel::{CreatedFlows, FlowSet, MAX_FLOWS_PER_DELEGATION, TunnelReady};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, watch};

use crate::pump::{Budgets, Carrier, Inbound, Route, SegmentSource, run};
use crate::segment::{encode_header, read_header, read_record};

/// What a flow reaches on the daemon's machine.
pub trait Connector: Clone + Send + Sync + 'static {
    type Read: AsyncRead + Unpin + Send + 'static;
    type Write: AsyncWrite + Unpin + Send + 'static;
    /// Reaches `target`, or says why it was refused: `Refused` when it could not be reached,
    /// `Limit` at a bound of the connector's own.
    fn connect(
        &self,
        target: Target,
    ) -> impl Future<Output = Result<(Self::Read, Self::Write), ResetCode>> + Send;
    /// Closes a flow's target: cleanly when the flow ended cleanly, otherwise by aborting it,
    /// so the application never takes a reset for an end.
    fn close(&self, local: (Self::Read, Self::Write), clean: bool);
}

/// Resource bound on how long a segment that started may take to be admitted or answered, and a
/// target to be reached: as long as any of the dataplane's inbound streams may stall.
pub(crate) const ADMISSION_BOUND: std::time::Duration = std::time::Duration::from_secs(30);

/// The daemon's flows, shared by everything that hands it segments.
pub struct Hub<C, S, K> {
    state: Arc<Mutex<State<C, S>>>,
    budgets: Budgets,
    connector: K,
}

impl<C, S, K: Clone> Clone for Hub<C, S, K> {
    fn clone(&self) -> Self {
        Self {
            state: Arc::clone(&self.state),
            budgets: self.budgets.clone(),
            connector: self.connector.clone(),
        }
    }
}

struct State<C, S> {
    /// The tunnel sessions whose keys admit segments, by node.
    peers: HashMap<Arc<str>, Peer>,
    delegations: HashMap<Arc<str>, Delegation<C, S>>,
}

struct Peer {
    delegation: Arc<str>,
    keys: FlowHandle,
    /// This daemon's count of the delegation's tunnel authentications when this one happened.
    session: u64,
}

struct Delegation<C, S> {
    created: CreatedFlows,
    flows: HashMap<u64, Held<C, S>>,
    sessions: u64,
    /// The delegation's tunnel session, the only one whose segments create flows.
    current: Option<Arc<str>>,
}

struct Held<C, S> {
    inbound: mpsc::Sender<Inbound<S>>,
    route: watch::Sender<Option<Route<C>>>,
    /// The newest segment handed on, and the session and carrier its route names.
    newest: SegmentId,
    carrier: C,
}

/// A tunnel session's authentication, as the hub took it.
pub struct Authenticated {
    /// The delegation's earlier tunnel sessions, which the daemon tells `TUNNEL_SUPERSEDED` and
    /// retires.
    pub superseded: Vec<Arc<str>>,
    /// The session's first CTRL message.
    pub ready: TunnelReady,
}

enum Dispatch<S> {
    Held(mpsc::Sender<Inbound<S>>),
    Unknown,
}

enum Created<S> {
    Flow(mpsc::Sender<Inbound<S>>),
    /// The delegation is at its flow bound.
    Limit,
    /// No genesis: an id the window refuses, or a session that is no longer the delegation's.
    Refused,
}

impl<C, S, K> Hub<C, S, K>
where
    C: Carrier + 'static,
    C::Sink: 'static,
    S: SegmentSource,
    K: Connector,
{
    pub fn new(budgets: Budgets, connector: K) -> Self {
        Self {
            state: Arc::new(Mutex::new(State {
                peers: HashMap::new(),
                delegations: HashMap::new(),
            })),
            budgets,
            connector,
        }
    }

    fn lock(&self) -> MutexGuard<'_, State<C, S>> {
        // Nothing panics under this lock; poisoned state is still consistent.
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// A tunnel session of `delegation` authenticated as `node` with `keys`. It supersedes the
    /// delegation's earlier tunnel sessions, and its `TUNNEL_READY` is taken in the same step:
    /// a segment admitted under an earlier session's keys creates no flow after this.
    pub fn authenticate(
        &self,
        node: Arc<str>,
        delegation: Arc<str>,
        keys: FlowHandle,
    ) -> Authenticated {
        let mut state = self.lock();
        // A session whose transport ended admits nothing more.
        state.peers.retain(|_, peer| peer.keys.is_live());
        let superseded: Vec<Arc<str>> = state
            .peers
            .iter()
            .filter(|(other, peer)| peer.delegation == delegation && **other != node)
            .map(|(other, _)| Arc::clone(other))
            .collect();
        for other in &superseded {
            state.peers.remove(other);
        }
        let held = state
            .delegations
            .entry(Arc::clone(&delegation))
            .or_insert_with(|| Delegation {
                created: CreatedFlows::default(),
                flows: HashMap::new(),
                sessions: 0,
                current: None,
            });
        held.sessions += 1;
        held.current = Some(Arc::clone(&node));
        let session = held.sessions;
        let ready = TunnelReady {
            highest: held.created.highest(),
            // At most the bound, so always a set.
            held: FlowSet::new(held.flows.keys().copied().collect()).unwrap_or_default(),
        };
        state.peers.insert(
            node,
            Peer {
                delegation,
                keys,
                session,
            },
        );
        Authenticated { superseded, ready }
    }

    /// The tunnel session `node` released `flows`: each is dropped, a running one where it
    /// stands, and a flow this daemon does not hold is ignored. A node the hub no longer takes,
    /// a superseded one, releases nothing.
    pub fn release(&self, node: &str, flows: &FlowSet) {
        let released: Vec<Held<C, S>> = {
            let mut state = self.lock();
            let Some(delegation) = state
                .peers
                .get(node)
                .map(|peer| Arc::clone(&peer.delegation))
            else {
                return;
            };
            let Some(held) = state.delegations.get_mut(&delegation) else {
                return;
            };
            flows
                .flows()
                .iter()
                .filter_map(|flow| held.flows.remove(flow))
                .collect()
        };
        // Dropping each flow's senders ends its run and its task, outside the lock.
        drop(released);
    }

    /// The flows held for `delegation`.
    pub fn held(&self, delegation: &str) -> FlowSet {
        let state = self.lock();
        state
            .delegations
            .get(delegation)
            .and_then(|held| FlowSet::new(held.flows.keys().copied().collect()))
            .unwrap_or_default()
    }

    /// A flow segment `carrier` accepted from `node`, its prefix byte read: admitted, handed to
    /// its flow, made a flow, or answered.
    pub fn intake(&self, node: Arc<str>, carrier: C, source: S) {
        let hub = self.clone();
        tokio::spawn(async move {
            // A stalled segment is dropped, which stops it; its client sends a successor.
            let _bounded =
                tokio::time::timeout(ADMISSION_BOUND, hub.admit(node, carrier, source)).await;
        });
    }

    async fn admit(self, node: Arc<str>, carrier: C, mut source: S) {
        let Ok(header) = read_header(&mut source).await else {
            source.stop();
            return;
        };
        let peer = {
            let state = self.lock();
            state.peers.get(&node).map(|peer| {
                (
                    peer.keys.clone(),
                    peer.session,
                    Arc::clone(&peer.delegation),
                )
            })
        };
        let Some((keys, session, delegation)) = peer else {
            source.stop();
            return;
        };
        let Ok((mut opener, offset)) = keys.opener(header.flow, header.segment, &header.first)
        else {
            source.stop();
            return;
        };
        let segment = SegmentId {
            session,
            number: header.segment,
        };
        let route = Route {
            flows: keys.clone(),
            carrier: carrier.clone(),
        };
        // A held flow first: one whose id fell below the window's floor still resumes.
        if let Dispatch::Held(inbound) = self.dispatch(&delegation, header.flow, segment, &route) {
            let handed = Inbound {
                segment,
                opener,
                offset,
                source,
                opened: None,
            };
            // A flow released meanwhile takes nothing.
            let _released = inbound.send(handed).await;
            return;
        }
        let mut record = Vec::new();
        let Ok(true) = read_record(&mut source, &mut record).await else {
            return;
        };
        let mut opened = vec![0; record.len()];
        let Ok(length) = opener.open_into(&record, &mut opened) else {
            source.stop();
            return;
        };
        opened.truncate(length);
        if starts_with_reset(&opened) {
            // A RESET is never answered.
            source.stop();
            return;
        }
        let target = genesis_target(&opened).filter(|_| offset == 0);
        let created = match target {
            Some(target) => self.create(&node, &delegation, header.flow, segment, route, target),
            None => Created::Refused,
        };
        match created {
            Created::Flow(inbound) => {
                let genesis = Inbound {
                    segment,
                    opener,
                    offset,
                    source,
                    opened: Some(opened),
                };
                let _released = inbound.send(genesis).await;
            }
            Created::Limit => {
                source.stop();
                answer(&carrier, &keys, header.flow, ResetCode::Limit).await;
            }
            Created::Refused => {
                source.stop();
                answer(&carrier, &keys, header.flow, ResetCode::UnknownFlow).await;
            }
        }
    }

    /// Hands a segment to the flow it belongs to, if the daemon holds it. A newer segment on a
    /// new carrier or under a new session moves the flow's route; one on the same route leaves
    /// the running segment be.
    fn dispatch(
        &self,
        delegation: &str,
        flow: u64,
        segment: SegmentId,
        route: &Route<C>,
    ) -> Dispatch<S> {
        let mut state = self.lock();
        let Some(held) = state
            .delegations
            .get_mut(delegation)
            .and_then(|held| held.flows.get_mut(&flow))
        else {
            return Dispatch::Unknown;
        };
        if segment > held.newest {
            let moved =
                segment.session != held.newest.session || !held.carrier.same(&route.carrier);
            held.newest = segment;
            if moved {
                held.carrier = route.carrier.clone();
                held.route.send_replace(Some(route.clone()));
            }
        }
        Dispatch::Held(held.inbound.clone())
    }

    /// Makes `flow` from its genesis, when `node` is still the delegation's tunnel session and
    /// the window takes the id.
    fn create(
        &self,
        node: &Arc<str>,
        delegation: &str,
        flow: u64,
        segment: SegmentId,
        route: Route<C>,
        target: Target,
    ) -> Created<S> {
        let mut state = self.lock();
        let Some(held) = state.delegations.get_mut(delegation) else {
            return Created::Refused;
        };
        if let Some(existing) = held.flows.get_mut(&flow) {
            // Another copy of the genesis made it first: this one is that flow's segment, and
            // moves its route as any newer segment does.
            if segment > existing.newest {
                let moved = segment.session != existing.newest.session
                    || !existing.carrier.same(&route.carrier);
                existing.newest = segment;
                if moved {
                    existing.carrier = route.carrier.clone();
                    existing.route.send_replace(Some(route));
                }
            }
            return Created::Flow(existing.inbound.clone());
        }
        // Only the delegation's current authentication creates flows: not a superseded node,
        // nor the same node's keys from before it authenticated again.
        if held.current.as_ref() != Some(node) || segment.session != held.sessions {
            return Created::Refused;
        }
        if !held.created.admit(flow) {
            return Created::Refused;
        }
        if held.flows.len() >= MAX_FLOWS_PER_DELEGATION {
            return Created::Limit;
        }
        let (inbound, segments) = mpsc::channel(8);
        let (routes, watching) = watch::channel(Some(route.clone()));
        held.flows.insert(
            flow,
            Held {
                inbound: inbound.clone(),
                route: routes,
                newest: segment,
                carrier: route.carrier,
            },
        );
        tokio::spawn(serve(
            flow,
            target,
            segments,
            watching,
            self.budgets.clone(),
            self.connector.clone(),
        ));
        Created::Flow(inbound)
    }
}

/// One flow, from its genesis until the client releases it.
async fn serve<C, S, K>(
    id: u64,
    target: Target,
    mut inbound: mpsc::Receiver<Inbound<S>>,
    mut route: watch::Receiver<Option<Route<C>>>,
    budgets: Budgets,
    connector: K,
) where
    C: Carrier,
    S: SegmentSource,
    K: Connector,
{
    // A new flow's first run opens a segment at once, its first record a CREDIT: a client that
    // released the flow before its genesis arrived meets that segment, finds the flow unknown,
    // and releases it again, which is how that race ends.
    let reached = tokio::time::timeout(ADMISSION_BOUND, connector.connect(target)).await;
    let mut flow = match reached {
        Ok(Ok((mut read, mut write))) => {
            let flow = run(
                id,
                Flow::accept(),
                (&mut read, &mut write, &mut std::future::pending()),
                &mut inbound,
                &mut route,
                &budgets,
            )
            .await;
            // A clean end closes the target cleanly; a reset or an abandoned flow aborts it.
            connector.close((read, write), flow.ends_exchanged());
            flow
        }
        unreached => {
            let code = match unreached {
                Ok(Err(code)) => code,
                Ok(Ok(_)) | Err(_) => ResetCode::Refused,
            };
            // The genesis is queued first: take its OPEN, then refuse the flow.
            let Some(genesis) = inbound.recv().await else {
                return;
            };
            let mut flow = Flow::accept();
            if flow.begin_segment(genesis.segment, genesis.offset).is_ok()
                && let Some(opened) = &genesis.opened
            {
                // A genesis that breaks the rules is refused all the same.
                let _violation = flow.receive(genesis.segment, opened, &mut |_| {});
            }
            flow.reset(code);
            let (mut read, mut write) = (tokio::io::empty(), tokio::io::sink());
            run(
                id,
                flow,
                (&mut read, &mut write, &mut std::future::pending()),
                &mut inbound,
                &mut route,
                &budgets,
            )
            .await
        }
    };
    // Held until released: each successor runs the finished flow once, which answers it.
    while let Some(next) = inbound.recv().await {
        let (once, mut successor) = mpsc::channel(1);
        if once.try_send(next).is_err() {
            continue;
        }
        drop(once);
        let (mut read, mut write) = (tokio::io::empty(), tokio::io::sink());
        flow = run(
            id,
            flow,
            (&mut read, &mut write, &mut std::future::pending()),
            &mut successor,
            &mut route,
            &budgets,
        )
        .await;
    }
}

/// Answers a segment for a flow this daemon does not hold with a RESET of `code`, on a segment
/// of its own for that flow at offset 0.
async fn answer<C: Carrier>(carrier: &C, keys: &FlowHandle, flow: u64, code: ResetCode) {
    let Ok(mut sink) = carrier.open().await else {
        return;
    };
    let Ok(mut sealer) = keys.sealer(flow) else {
        return;
    };
    // Record 0 first: the start offset, 0.
    let mut first = [0; FLOW_START_RECORD_BYTES];
    if sealer.seal_start(0, &mut first).is_err() {
        return;
    }
    let mut plaintext = Vec::new();
    reset_record(code, &mut plaintext);
    let mut framed = vec![0; 2 + plaintext.len() + FLOW_TAG_BYTES];
    let sealed = framed
        .split_first_chunk_mut::<2>()
        .and_then(|(length, out)| {
            let written = sealer.seal_into(&plaintext, out).ok()?;
            length.copy_from_slice(&u16::try_from(written).ok()?.to_be_bytes());
            Some(())
        });
    if sealed.is_none() {
        return;
    }
    let header = encode_header(flow, sealer.segment(), &first);
    if sink.write_all(&header).await.is_ok() && sink.write_all(&framed).await.is_ok() {
        let _finished = sink.shutdown().await;
    }
}
