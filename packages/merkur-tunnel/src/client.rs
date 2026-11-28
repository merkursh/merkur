//! A client's flows on its tunnel session to one daemon (`session-wire-spec.md` §13.6): which
//! flows wait, which run, which id a new one takes, how every authentication's `TUNNEL_READY`
//! reconciles them, and which the client releases.
//!
//! [`Flows`] owns no transport: the driver passes on each authentication's `TUNNEL_READY` with
//! the session's route, every carrier change, the session's loss, every flow segment a carrier
//! accepts, and sends the releases it hands back as `FLOW_RELEASE`.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use merkur_wire::tunnel::flow::{Flow, FlowState, ResetCode, SegmentId, Target};
use merkur_wire::tunnel::{MAX_FLOWS_PER_DELEGATION, TunnelReady};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, oneshot, watch};

use crate::daemon::ADMISSION_BOUND;
use crate::pump::{Budgets, Carrier, Inbound, Route, SegmentSource, run};
use crate::segment::read_header;

/// The application's end of a flow: a forwarded connection, or a command's standard streams.
pub trait Local: Send + 'static {
    /// The halves the flow reads from and writes to.
    fn halves(
        &mut self,
    ) -> (
        &mut (dyn AsyncRead + Unpin + Send),
        &mut (dyn AsyncWrite + Unpin + Send),
    );
    /// Closes it after the flow: cleanly when the flow completed, otherwise by aborting it, so
    /// the application never takes a reset for an end.
    fn close(self: Box<Self>, clean: bool);
}

/// A client's flows to one daemon.
pub struct Flows<C, S> {
    state: Arc<Mutex<State<C, S>>>,
    budgets: Budgets,
    releases: mpsc::UnboundedSender<u64>,
}

impl<C, S> Clone for Flows<C, S> {
    fn clone(&self) -> Self {
        Self {
            state: Arc::clone(&self.state),
            budgets: self.budgets.clone(),
            releases: self.releases.clone(),
        }
    }
}

struct State<C, S> {
    /// The current session's route, from its `TUNNEL_READY` until the session is lost.
    route: Option<Route<C>>,
    /// The keys of the last authentication whose `TUNNEL_READY` was taken: a copy of that one
    /// changes nothing, even after the session was lost.
    accepted: Option<merkur_e2e::FlowHandle>,
    /// This client's count of its tunnel authentications: the session of every segment the
    /// daemon sends under the current keys.
    session: u64,
    /// The next id a flow takes: above every id the daemon created and every id taken before;
    /// `None` once no id is left.
    next: Option<u64>,
    running: HashMap<u64, Running<C, S>>,
    /// Flows no segment ever carried, waiting for a session.
    waiting: VecDeque<Waiting>,
    /// Running flows whose OPEN the daemon has not acknowledged yet.
    unacknowledged: BTreeSet<u64>,
    superseded: bool,
}

struct Running<C, S> {
    inbound: mpsc::Sender<Inbound<S>>,
    route: watch::Sender<Option<Route<C>>>,
}

struct Waiting {
    /// The flow itself: new, or one that ran and never sent, with what its socket gave it.
    flow: Flow,
    local: Box<dyn Local>,
    done: oneshot::Sender<FlowState>,
}

impl<C, S> Flows<C, S>
where
    C: Carrier + 'static,
    C::Sink: 'static,
    S: SegmentSource,
{
    /// A client's flows to one daemon, and the releases it owes the daemon as they come.
    pub fn new(budgets: Budgets) -> (Self, mpsc::UnboundedReceiver<u64>) {
        let (releases, owed) = mpsc::unbounded_channel();
        let flows = Self {
            state: Arc::new(Mutex::new(State {
                route: None,
                accepted: None,
                session: 0,
                next: Some(1),
                running: HashMap::new(),
                waiting: VecDeque::new(),
                unacknowledged: BTreeSet::new(),
                superseded: false,
            })),
            budgets,
            releases,
        };
        (flows, owed)
    }

    fn lock(&self) -> MutexGuard<'_, State<C, S>> {
        // Nothing panics under this lock; poisoned state is still consistent.
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Opens a flow to `target` for `local`; the answer is how it ended on this end. A flow
    /// opened while no session is ready waits for one.
    pub fn open(&self, target: Target, local: Box<dyn Local>) -> oneshot::Receiver<FlowState> {
        let (done, ended) = oneshot::channel();
        let mut state = self.lock();
        let waiting = Waiting {
            flow: Flow::open(target),
            local,
            done,
        };
        if state.superseded || state.next.is_none() {
            refuse(waiting);
            return ended;
        }
        state.waiting.push_back(waiting);
        self.start_waiting(&mut state);
        ended
    }

    /// An authentication's first `TUNNEL_READY`, with the new session's route. A flow the
    /// daemon does not name, and that a segment ever carried, is reset here without being sent
    /// again; one the daemon names that this end does not hold is released; every other resumes
    /// on the new route. A `TUNNEL_READY` of the last authentication taken, or of a retired one,
    /// is a copy, and changes nothing: the driver retires a transport before it passes on its
    /// successor's.
    pub fn ready(&self, ready: &TunnelReady, route: Route<C>) {
        let mut state = self.lock();
        let copy = state
            .accepted
            .as_ref()
            .is_some_and(|accepted| accepted.is_same_session(&route.flows));
        if state.superseded || copy || !route.flows.is_live() {
            return;
        }
        state.accepted = Some(route.flows.clone());
        state.session += 1;
        let lost: Vec<u64> = state
            .running
            .keys()
            .copied()
            .filter(|flow| !ready.held.contains(*flow))
            .collect();
        for flow in lost {
            // Dropping its route ends its run where it stands: reset here, unless it never
            // sent, in which case it waits again for a fresh id.
            state.running.remove(&flow);
            state.unacknowledged.remove(&flow);
        }
        for flow in ready.held.flows() {
            if !state.running.contains_key(flow) {
                let _gone = self.releases.send(*flow);
            }
        }
        for running in state.running.values() {
            running.route.send_replace(Some(route.clone()));
        }
        if let Some(next) = state.next {
            state.next = ready.highest.checked_add(1).map(|above| next.max(above));
        }
        state.route = Some(route);
        self.start_waiting(&mut state);
    }

    /// The session's flows move to `carrier`, its keys unchanged.
    pub fn carrier(&self, carrier: C) {
        let mut state = self.lock();
        let Some(route) = state.route.as_mut() else {
            return;
        };
        route.carrier = carrier;
        let route = route.clone();
        for running in state.running.values() {
            running.route.send_replace(Some(route.clone()));
        }
    }

    /// The session's transport ended, its keys retired: flows opened from now on wait for the
    /// next authentication's `TUNNEL_READY`. Running flows keep their routes until that
    /// reconciles them. A carrier loss alone is no session loss.
    pub fn lost(&self) {
        self.lock().route = None;
    }

    /// A newer tunnel session of this delegation replaced this one: every flow ends here, and no
    /// new one opens.
    pub fn superseded(&self) {
        let mut state = self.lock();
        state.superseded = true;
        state.route = None;
        state.running.clear();
        state.unacknowledged.clear();
        for waiting in state.waiting.drain(..) {
            refuse(waiting);
        }
    }

    /// A flow segment a carrier accepted from the daemon, its prefix byte read.
    pub fn intake(&self, source: S) {
        let flows = self.clone();
        tokio::spawn(async move {
            // A stalled segment is dropped, which stops it; the daemon sends a successor.
            let _bounded = tokio::time::timeout(ADMISSION_BOUND, flows.admit(source)).await;
        });
    }

    async fn admit(self, mut source: S) {
        let Ok(header) = read_header(&mut source).await else {
            source.stop();
            return;
        };
        let session = {
            let state = self.lock();
            state
                .route
                .as_ref()
                .map(|route| (route.flows.clone(), state.session))
        };
        let Some((keys, session)) = session else {
            source.stop();
            return;
        };
        let Ok((opener, offset)) = keys.opener(header.flow, header.segment, &header.first) else {
            source.stop();
            return;
        };
        let inbound = {
            let mut state = self.lock();
            let inbound = state
                .running
                .get(&header.flow)
                .map(|running| running.inbound.clone());
            // Any daemon segment for a flow proves the daemon took its OPEN.
            if inbound.is_some() && state.unacknowledged.remove(&header.flow) {
                self.start_waiting(&mut state);
            }
            inbound
        };
        let Some(inbound) = inbound else {
            // A flow this end does not hold: refuse it, and release it.
            source.stop();
            let _gone = self.releases.send(header.flow);
            return;
        };
        let segment = Inbound {
            segment: SegmentId {
                session,
                number: header.segment,
            },
            opener,
            offset,
            source,
            opened: None,
        };
        let _ended = inbound.send(segment).await;
    }

    /// Starts every waiting flow a ready session and the id bound allow.
    fn start_waiting(&self, state: &mut State<C, S>) {
        let Some(route) = state.route.clone() else {
            return;
        };
        while !state.waiting.is_empty() {
            let Some(id) = state.next else {
                // No id is left: nothing waiting can ever start.
                for waiting in state.waiting.drain(..) {
                    refuse(waiting);
                }
                return;
            };
            // No id 1024 or more above the oldest genesis in flight, nor past the bound.
            let within = state
                .unacknowledged
                .first()
                .is_none_or(|oldest| id < oldest.saturating_add(MAX_FLOWS_PER_DELEGATION as u64));
            if !within || state.running.len() >= MAX_FLOWS_PER_DELEGATION {
                return;
            }
            let Some(waiting) = state.waiting.pop_front() else {
                return;
            };
            state.next = id.checked_add(1);
            state.unacknowledged.insert(id);
            let (inbound, segments) = mpsc::channel(8);
            let (routes, watching) = watch::channel(Some(route.clone()));
            state.running.insert(
                id,
                Running {
                    inbound,
                    route: routes,
                },
            );
            tokio::spawn(drive(
                self.clone(),
                id,
                waiting,
                segments,
                watching,
                self.budgets.clone(),
            ));
        }
    }

    /// A run ended on this end. A finished flow is released. One whose route went was reset
    /// here by a reconciliation or a supersession, and the daemon holds nothing to release;
    /// if no segment ever carried it, it waits again for a fresh id instead.
    fn ended(&self, id: u64, waiting: Waiting) -> Option<Waiting> {
        let flow = &waiting.flow;
        let mut state = self.lock();
        state.running.remove(&id);
        if state.unacknowledged.remove(&id) {
            self.start_waiting(&mut state);
        }
        if flow.state() != FlowState::Open {
            let _gone = self.releases.send(id);
            return Some(waiting);
        }
        // An aborted flow that never sent has nothing to tell the daemon: it ends here.
        if flow.has_sent() || flow.is_reset() || state.superseded || state.next.is_none() {
            return Some(waiting);
        }
        // Ahead of the flows opened after it, so they start in the order they were opened.
        state.waiting.push_front(waiting);
        self.start_waiting(&mut state);
        None
    }

    fn superseded_now(&self) -> bool {
        self.lock().superseded
    }
}

/// An open that can never start: a superseded session's, or one with no id left.
fn refuse(waiting: Waiting) {
    waiting.local.close(false);
    let _unheard = waiting.done.send(FlowState::Reset(ResetCode::Aborted));
}

async fn drive<C, S>(
    flows: Flows<C, S>,
    id: u64,
    mut waiting: Waiting,
    mut segments: mpsc::Receiver<Inbound<S>>,
    mut route: watch::Receiver<Option<Route<C>>>,
    budgets: Budgets,
) where
    C: Carrier + 'static,
    C::Sink: 'static,
    S: SegmentSource,
{
    let flow = std::mem::replace(&mut waiting.flow, Flow::accept());
    waiting.flow = {
        let (mut read, mut write) = waiting.local.halves();
        run(
            id,
            flow,
            (&mut read, &mut write),
            &mut segments,
            &mut route,
            &budgets,
        )
        .await
    };
    let Some(waiting) = flows.ended(id, waiting) else {
        // Never sent: it waits again, socket and all.
        return;
    };
    let state = waiting.flow.state();
    // Only a completed flow ended cleanly: one the daemon lost may have ended its direction
    // here with nothing delivered there.
    waiting.local.close(state == FlowState::Complete);
    let verdict = match state {
        FlowState::Open if flows.superseded_now() => FlowState::Reset(ResetCode::Aborted),
        // Its route went: the daemon lost it.
        FlowState::Open => FlowState::Reset(ResetCode::UnknownFlow),
        ended @ (FlowState::Complete | FlowState::Reset(_)) => ended,
    };
    let _unheard = waiting.done.send(verdict);
}
