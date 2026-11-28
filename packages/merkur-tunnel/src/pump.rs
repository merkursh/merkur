//! One flow between a local socket and its segments.
//!
//! Four tasks share the flow's [`Flow`] under one lock and wake each other through one
//! [`Notify`]:
//! - `from_local` reads the local socket into the flow, within the flow's window and the end's
//!   [`Budgets`];
//! - `send` seals the flow's records into its current outbound segment, which follows the
//!   flow's [`Route`];
//! - `receive` takes the current inbound segment's opened records as they come, so a CREDIT
//!   never waits behind the local socket, and queues what they deliver;
//! - `to_local` writes what was delivered to the local socket and confirms it to the flow.
//!
//! Each inbound segment is read by a task of its own, so a newer segment preempts it between
//! any two bytes. Nothing waits on the local socket while it holds the lock or a reservation,
//! and the queue to the socket holds at most the window this end granted, which the end's
//! receive budget backs.

use std::convert::Infallible;
use std::future::{Future, pending};
use std::io;
use std::ops::Range;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use merkur_e2e::{FLOW_START_RECORD_BYTES, FLOW_TAG_BYTES, FlowHandle, FlowOpener, FlowSealer};
use merkur_wire::tunnel::flow::{
    DATA_MAX_BYTES, Delivery, Flow, FlowState, INITIAL_WINDOW, ITEM_HEADER_BYTES,
    RECORD_PLAINTEXT_MAX_BYTES, ResetCode, SegmentId, WINDOW_FLOOR,
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::JoinHandle;

use crate::segment::{RECORD_MAX_BYTES, encode_header, read_record};

/// The sending half of one outbound segment.
pub trait SegmentSink: AsyncWrite + Unpin + Send {
    /// Resolves once the receiver stopped the segment or its connection ended.
    fn stopped(&mut self) -> impl Future<Output = ()> + Send + '_;
    /// Abandons the segment, so it is never taken as complete.
    fn reset(&mut self);
}

/// The receiving half of one inbound segment. Dropping it refuses the rest of the segment.
pub trait SegmentSource: AsyncRead + Unpin + Send + 'static {
    /// Refuses the rest of the segment.
    fn stop(&mut self);
}

/// A connection a flow's outbound segments open on.
pub trait Carrier: Clone + Send + Sync {
    type Sink: SegmentSink;
    fn open(&self) -> impl Future<Output = io::Result<Self::Sink>> + Send;
    /// The window this end would grant a flow whose segments ride this carrier.
    fn window(&self) -> u32;
    /// Whether `other` is this same connection.
    fn same(&self, other: &Self) -> bool;
}

/// Where a flow's outbound segments go: the session whose keys seal them, and the carrier they
/// open on. A new route supersedes the current segment.
#[derive(Clone)]
pub struct Route<C> {
    pub flows: FlowHandle,
    pub carrier: C,
}

/// An admitted inbound segment: its opener, past record 0, and its start offset.
pub struct Inbound<S> {
    pub segment: SegmentId,
    /// At record 1, or at record 2 when `opened` carries record 1.
    pub opener: FlowOpener,
    pub offset: u64,
    pub source: S,
    /// Record 1's plaintext, when whoever admitted the segment already opened it.
    pub opened: Option<Vec<u8>>,
}

/// A resource bound shared by every flow of one end.
#[derive(Clone)]
pub struct Budget(Arc<BudgetState>);

struct BudgetState {
    bytes: u64,
    used: AtomicU64,
    freed: Notify,
}

/// The least a retained budget can be: one full local read, encoded. A budget is passed by at
/// most one read a running flow, since a read waits for room and is charged what it added.
pub const RETAINED_BUDGET_FLOOR: u64 = ((4 * DATA_MAX_BYTES) + 4 * ITEM_HEADER_BYTES) as u64;

impl Budget {
    /// A budget of `bytes`. A retained budget is at least [`RETAINED_BUDGET_FLOOR`] (see
    /// [`Budgets::new`]), or a flow could read bytes it can never queue.
    pub fn new(bytes: u64) -> Self {
        Self(Arc::new(BudgetState {
            bytes,
            used: AtomicU64::new(0),
            freed: Notify::new(),
        }))
    }

    /// Whether anything of the budget is left.
    fn has_room(&self) -> bool {
        self.0.used.load(Ordering::Acquire) < self.0.bytes
    }

    /// Takes up to `bytes` of the budget; returns how many.
    fn take_up_to(&self, bytes: u64) -> u64 {
        let mut taken = 0;
        let _settled = self
            .0
            .used
            .try_update(Ordering::AcqRel, Ordering::Acquire, |used| {
                taken = bytes.min(self.0.bytes.saturating_sub(used));
                Some(used + taken)
            });
        taken
    }

    /// Charges what a flow holds whatever the budget says: its OPEN and END items, and the
    /// initial window the protocol grants every flow.
    fn charge(&self, bytes: u64) {
        self.0.used.fetch_add(bytes, Ordering::AcqRel);
    }

    fn release(&self, bytes: u64) {
        if bytes > 0 {
            self.0.used.fetch_sub(bytes, Ordering::AcqRel);
            self.0.freed.notify_waiters();
        }
    }

    /// Moves a charge from `before` to `after`.
    fn settle(&self, before: u64, after: u64) {
        if after > before {
            self.charge(after - before);
        } else {
            self.release(before - after);
        }
    }

    /// What every flow of this end holds of it now.
    pub fn used(&self) -> u64 {
        self.0.used.load(Ordering::Acquire)
    }
}

/// An end's budgets, which every flow it runs shares: what all of them keep for resending,
/// and what all of them may be sent before their local sockets take it.
#[derive(Clone)]
pub struct Budgets {
    retained: Budget,
    received: Budget,
}

impl Budgets {
    /// An end's budgets; `retained` is raised to [`RETAINED_BUDGET_FLOOR`].
    pub fn new(retained: u64, received: u64) -> Self {
        Self {
            retained: Budget::new(retained.max(RETAINED_BUDGET_FLOOR)),
            received: Budget::new(received),
        }
    }

    /// What every flow of the end keeps for resending.
    pub fn retained(&self) -> &Budget {
        &self.retained
    }

    /// What every flow of the end may be sent before its local socket takes it.
    pub fn received(&self) -> &Budget {
        &self.received
    }
}

struct Held {
    flow: Flow,
    /// What the flow holds of the retained budget: exactly its unacknowledged bytes.
    charged: u64,
    /// What the flow holds of the received budget: the widest window it granted.
    granted: u64,
}

struct Core {
    held: Mutex<Held>,
    changed: Notify,
    budgets: Budgets,
}

impl Drop for Core {
    /// However the run ends, even dropped from outside, the flow's shares go back.
    fn drop(&mut self) {
        let held = self.lock();
        self.budgets.retained.release(held.charged);
        self.budgets.received.release(held.granted);
    }
}

impl Core {
    fn lock(&self) -> MutexGuard<'_, Held> {
        // Nothing panics under this lock; a poisoned flow is still consistent.
        self.held.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Applies `change`, settles the flow's charge to what it keeps now (an acknowledgment or
    /// a reset frees some), and wakes the other tasks.
    fn update<T>(&self, change: impl FnOnce(&mut Flow) -> T) -> T {
        let (value, before, after) = {
            let mut held = self.lock();
            let value = change(&mut held.flow);
            let before = held.charged;
            held.charged = held.flow.unacknowledged();
            (value, before, held.charged)
        };
        self.budgets.retained.settle(before, after);
        self.changed.notify_waiters();
        value
    }

    /// Queues local `bytes` under `reserved` budget bytes taken for them: the reservation
    /// becomes the flow's charge for what they added, and the rest returns.
    fn push(&self, bytes: &[u8], reserved: u64) {
        let (before, after) = {
            let mut held = self.lock();
            held.flow.push_data(bytes);
            let before = held.charged;
            held.charged = held.flow.unacknowledged();
            (before, held.charged)
        };
        self.budgets.retained.settle(before + reserved, after);
        self.changed.notify_waiters();
    }

    /// The window to grant on a new segment: what the carrier would carry, as far as the receive
    /// budget backs it, never below what the flow already granted or the floor.
    fn grant(&self, wanted: u32) -> u32 {
        let mut held = self.lock();
        let wanted = u64::from(wanted.max(WINDOW_FLOOR));
        if wanted > held.granted {
            let more = self.budgets.received.take_up_to(wanted - held.granted);
            held.granted += more;
        }
        u32::try_from(held.granted).unwrap_or(u32::MAX)
    }

    /// Waits until `ready` gives a value, re-checking after every change of the flow and of
    /// the retained budget.
    async fn until<T>(&self, mut ready: impl FnMut(&Flow) -> Option<T>) -> T {
        loop {
            let changed = self.changed.notified();
            let freed = self.budgets.retained.0.freed.notified();
            tokio::pin!(changed, freed);
            changed.as_mut().enable();
            freed.as_mut().enable();
            if let Some(value) = ready(&self.lock().flow) {
                return value;
            }
            tokio::select! {
                () = changed => {}
                () = freed => {}
            }
        }
    }

    /// Whether the flow is over on this end and nothing is left to send.
    fn finished(&self) -> bool {
        let held = self.lock();
        held.flow.state() != FlowState::Open && !held.flow.has_output()
    }
}

/// Runs flow `id` between `local` and its segments until it is complete or reset on this end
/// and nothing is left to send, and hands the flow back. Segments the peer opens arrive on
/// `inbound`; outbound segments follow `route`, and a route whose sender is gone ends the run
/// where the flow stands. The flow holds its shares of `budgets` while it runs. The caller keeps
/// the local socket: after the run it closes it cleanly when [`Flow::ends_exchanged`], and
/// aborts it otherwise, so a reset is never taken for a clean end.
///
/// A daemon keeps a finished flow until the client releases it, and runs it again, with
/// nothing local, when a successor segment arrives: a run that starts finished owes the peer
/// one segment when [`Flow::owes_successor`], which resends its RESET or its last CREDIT. A new
/// session or carrier for a running flow is a new [`Route`] on its watch. A run that returns an
/// open flow, its route's sender gone, has queued every byte its socket gave it: a client runs a
/// flow that never sent again, on the same socket, under a fresh id.
pub async fn run<C, S>(
    id: u64,
    flow: Flow,
    local: (
        &mut (impl AsyncRead + Unpin + Send),
        &mut (impl AsyncWrite + Unpin + Send),
        &mut (impl Future<Output = ()> + Unpin + Send),
    ),
    inbound: &mut mpsc::Receiver<Inbound<S>>,
    route: &mut watch::Receiver<Option<Route<C>>>,
    budgets: &Budgets,
) -> Flow
where
    C: Carrier,
    S: SegmentSource,
{
    let charged = flow.unacknowledged();
    budgets.retained.charge(charged);
    // The protocol lets every flow be sent its initial window before any CREDIT.
    budgets.received.charge(INITIAL_WINDOW);
    let core = Core {
        held: Mutex::new(Held {
            flow,
            charged,
            granted: INITIAL_WINDOW,
        }),
        changed: Notify::new(),
        budgets: budgets.clone(),
    };
    let (read, write, hangup) = local;
    let (writes, written) = mpsc::unbounded_channel();
    tokio::select! {
        biased;
        () = send(id, &core, route) => {}
        never = from_local(&core, read, hangup) => match never {},
        never = receive(&core, inbound, &writes) => match never {},
        never = to_local(&core, written, write) => match never {},
    }
    // The shares go back when `core` drops, after this lock's guard (a tail expression's
    // temporaries drop first in edition 2024); the flow itself goes back to the caller.
    std::mem::replace(&mut core.lock().flow, Flow::accept())
}

/// Reads the local socket into the flow until it ends, then waits for its application to hang
/// up: one that goes before the peer's END reached it cuts the flow short.
async fn from_local(
    core: &Core,
    read: impl AsyncRead + Unpin,
    hangup: &mut (impl Future<Output = ()> + Unpin),
) -> Infallible {
    tokio::select! {
        biased;
        () = &mut *hangup => {}
        () = read_local(core, read) => (&mut *hangup).await,
    }
    core.update(|flow| {
        if !flow.peer_end_delivered() {
            flow.reset(ResetCode::Aborted);
        }
    });
    pending().await
}

async fn read_local(core: &Core, mut read: impl AsyncRead + Unpin) {
    let mut buffer = vec![0; 4 * DATA_MAX_BYTES];
    loop {
        let room = core
            .until(|flow| {
                let room = flow.room();
                (room > 0 || flow.state() != FlowState::Open).then_some(room)
            })
            .await;
        let Some(chunk) = buffer.get_mut(..room.min(4 * DATA_MAX_BYTES)) else {
            return;
        };
        if chunk.is_empty() {
            return;
        }
        // A read waits for room in the budget but takes none: an idle socket holds nothing. A
        // completed read is queued and charged what it added in the same step, so a byte read is
        // never dropped, and the budget is passed by at most one read a running flow.
        room_in_budget(core).await;
        match read.read(chunk).await {
            Ok(0) => {
                core.update(Flow::push_end);
                return;
            }
            Ok(read) => core.push(chunk.get(..read).unwrap_or_default(), 0),
            Err(_closed) => {
                core.update(|flow| flow.reset(ResetCode::Aborted));
                return;
            }
        }
    }
}

enum Opened {
    Record(SegmentId, Vec<u8>),
    Ended(SegmentId),
}

/// Waits for room in the retained budget. A flow its own end's budget stops tells the peer once
/// a stall (BLOCKED), so the peer credits what it delivered even below an eighth of its window.
///
/// No other flow need be asked: a flow comes here after each read, before it waits on its socket
/// again, so the flow whose read took the budget past full is the next to find it full, and it
/// holds the bytes that did it. Every flow waiting on its socket read while there was room, so
/// once that flow is credited the budget has room again. The two holders that never come here
/// are credited by other rules: a flow its window stopped, at an eighth of the receiver's window,
/// and a flow past its END, when the receiver delivers that END.
async fn room_in_budget(core: &Core) {
    loop {
        let changed = core.changed.notified();
        let freed = core.budgets.retained.0.freed.notified();
        tokio::pin!(changed, freed);
        changed.as_mut().enable();
        freed.as_mut().enable();
        if core.budgets.retained.has_room() {
            return;
        }
        if core.lock().flow.blocked() {
            core.changed.notify_waiters();
        }
        tokio::select! {
            () = changed => {}
            () = freed => {}
        }
    }
}

/// The task reading one inbound segment; dropping it ends the read and refuses the rest.
struct Reader(JoinHandle<()>);

impl Drop for Reader {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn read_segment<S: SegmentSource>(
    segment: SegmentId,
    mut opener: FlowOpener,
    mut source: S,
    records: mpsc::Sender<Opened>,
) {
    let mut record = Vec::with_capacity(RECORD_MAX_BYTES);
    // A FIN, a reset or a record that does not open ends only the segment: the flow waits for
    // its successor.
    while let Ok(true) = read_record(&mut source, &mut record).await {
        let mut plaintext = vec![0; record.len()];
        let Ok(length) = opener.open_into(&record, &mut plaintext) else {
            source.stop();
            break;
        };
        plaintext.truncate(length);
        if records
            .send(Opened::Record(segment, plaintext))
            .await
            .is_err()
        {
            return;
        }
    }
    // A pump that has gone needs no word of the end.
    if records.send(Opened::Ended(segment)).await.is_err() {}
}

/// What one record delivered, for the local socket: byte ranges of its plaintext.
struct Write {
    plaintext: Vec<u8>,
    pieces: Vec<Piece>,
}

enum Piece {
    /// Nothing to write: the OPEN its admitter acted on.
    Mark(u64),
    Data(Range<usize>, u64),
    End(u64),
}

async fn receive<S: SegmentSource>(
    core: &Core,
    inbound: &mut mpsc::Receiver<Inbound<S>>,
    writes: &mpsc::UnboundedSender<Write>,
) -> Infallible {
    let (records, mut opened) = mpsc::channel(4);
    let mut reading: Option<(SegmentId, Reader)> = None;
    loop {
        tokio::select! {
            biased;
            next = inbound.recv() => {
                let Some(mut next) = next else {
                    break;
                };
                // The newer segment is the flow's current one (§13.4).
                if core.lock().flow.begin_segment(next.segment, next.offset).is_err() {
                    next.source.stop();
                    continue;
                }
                let first = next.opened.take();
                let task = tokio::spawn(read_segment(
                    next.segment,
                    next.opener,
                    next.source,
                    records.clone(),
                ));
                // The superseded segment's reader goes, and its stream with it.
                reading = Some((next.segment, Reader(task)));
                if let Some(first) = first {
                    deliver(core, next.segment, first, writes);
                }
            }
            Some(record) = opened.recv() => match record {
                Opened::Record(segment, plaintext) => deliver(core, segment, plaintext, writes),
                Opened::Ended(segment) => {
                    if reading.as_ref().is_some_and(|(current, _)| *current == segment) {
                        reading = None;
                    }
                }
            },
        }
    }
    pending().await
}

/// Hands one record's items to the flow at once, and what they deliver to the local socket.
fn deliver(
    core: &Core,
    segment: SegmentId,
    plaintext: Vec<u8>,
    writes: &mpsc::UnboundedSender<Write>,
) {
    let mut pieces = Vec::new();
    let received = core.update(|flow| {
        flow.receive(segment, &plaintext, &mut |delivery| {
            pieces.push(match delivery {
                Delivery::Open { end, .. } => Piece::Mark(end),
                Delivery::Data { bytes, end } => Piece::Data(within(&plaintext, bytes), end),
                Delivery::End { end } => Piece::End(end),
                Delivery::Reset(_) => return,
            });
        })
    });
    if received.is_err() {
        core.update(|flow| flow.reset(ResetCode::Violation));
    }
    // The local writer outlives this task in the pump.
    if !pieces.is_empty() && writes.send(Write { plaintext, pieces }).is_err() {}
}

/// Where `inner`, a slice of `outer`, lies in it.
fn within(outer: &[u8], inner: &[u8]) -> Range<usize> {
    let start = (inner.as_ptr() as usize).saturating_sub(outer.as_ptr() as usize);
    start..start + inner.len()
}

async fn to_local(
    core: &Core,
    mut written: mpsc::UnboundedReceiver<Write>,
    mut write: impl AsyncWrite + Unpin,
) -> Infallible {
    'writes: while let Some(Write { plaintext, pieces }) = written.recv().await {
        for piece in pieces {
            let end = match piece {
                Piece::Mark(end) => end,
                Piece::Data(range, end) => {
                    let bytes = plaintext.get(range).unwrap_or_default();
                    if write.write_all(bytes).await.is_err() {
                        core.update(|flow| flow.reset(ResetCode::Aborted));
                        break 'writes;
                    }
                    end
                }
                Piece::End(end) => {
                    if write.shutdown().await.is_err() {
                        core.update(|flow| flow.reset(ResetCode::Aborted));
                        break 'writes;
                    }
                    end
                }
            };
            core.update(|flow| flow.delivered(end));
        }
    }
    pending().await
}

enum SegmentEnd {
    Finished,
    /// The receiver stopped it or a write failed: a successor opens on the same route.
    Stopped,
    /// A new route supersedes it.
    Rerouted,
    /// The route's sender is gone.
    Abandoned,
}

async fn send<C: Carrier>(id: u64, core: &Core, route: &mut watch::Receiver<Option<Route<C>>>) {
    let mut buffers = Buffers {
        plaintext: Vec::with_capacity(RECORD_PLAINTEXT_MAX_BYTES),
        framed: Vec::with_capacity(2 + RECORD_MAX_BYTES),
    };
    // A run that starts finished was started for a successor: it owes the peer one segment,
    // unless the peer reset the flow.
    let mut owed = core.finished() && core.lock().flow.owes_successor();
    loop {
        if !owed && core.finished() {
            return;
        }
        let current = route.borrow_and_update().clone();
        let Some(Route { flows, carrier }) = current else {
            if route.changed().await.is_err() {
                return;
            }
            continue;
        };
        // A new route preempts an open that cannot complete.
        let opened = tokio::select! {
            biased;
            changed = route.changed() => {
                if changed.is_err() {
                    return;
                }
                continue;
            }
            opened = carrier.open() => opened,
        };
        // The segment number is allocated only once its stream is there to carry it.
        let Ok(mut sink) = opened else {
            if route.changed().await.is_err() {
                return;
            }
            continue;
        };
        let Ok(mut sealer) = flows.sealer(id) else {
            sink.reset();
            if route.changed().await.is_err() {
                return;
            }
            continue;
        };
        let window = core.grant(carrier.window());
        let ended = segment(
            core,
            id,
            &mut sealer,
            &mut sink,
            window,
            route,
            &mut buffers,
        )
        .await;
        // A segment cut short may have taken a last RESET or CREDIT with it: the successor
        // resends it, so it is owed whatever `finished` now says.
        owed = !matches!(ended, SegmentEnd::Finished | SegmentEnd::Abandoned)
            && core.lock().flow.owes_successor();
        match ended {
            SegmentEnd::Finished | SegmentEnd::Abandoned => return,
            SegmentEnd::Stopped => {}
            SegmentEnd::Rerouted => sink.reset(),
        }
    }
}

struct Buffers {
    plaintext: Vec<u8>,
    framed: Vec<u8>,
}

/// Writes `bytes` to the segment unless a new route comes first.
async fn write<C: Carrier>(
    sink: &mut C::Sink,
    bytes: &[u8],
    route: &mut watch::Receiver<Option<Route<C>>>,
) -> Result<(), SegmentEnd> {
    tokio::select! {
        biased;
        changed = route.changed() => Err(match changed {
            Ok(()) => SegmentEnd::Rerouted,
            Err(_gone) => SegmentEnd::Abandoned,
        }),
        written = sink.write_all(bytes) => written.map_err(|_stopped| SegmentEnd::Stopped),
    }
}

async fn segment<C: Carrier>(
    core: &Core,
    id: u64,
    sealer: &mut FlowSealer,
    sink: &mut C::Sink,
    window: u32,
    route: &mut watch::Receiver<Option<Route<C>>>,
    buffers: &mut Buffers,
) -> SegmentEnd {
    let offset = core.update(|flow| {
        flow.set_window(window);
        flow.start_segment()
    });
    let mut first = [0; FLOW_START_RECORD_BYTES];
    if sealer.seal_start(offset, &mut first).is_err() {
        return SegmentEnd::Stopped;
    }
    if let Err(ended) = write::<C>(sink, &encode_header(id, sealer.segment(), &first), route).await
    {
        return ended;
    }
    loop {
        while core.update(|flow| flow.next_plaintext(&mut buffers.plaintext)) {
            let sealed = buffers.plaintext.len() + FLOW_TAG_BYTES;
            let Ok(length) = u16::try_from(sealed) else {
                return SegmentEnd::Stopped;
            };
            buffers.framed.clear();
            buffers.framed.extend_from_slice(&length.to_be_bytes());
            buffers.framed.resize(2 + sealed, 0);
            let Some(out) = buffers.framed.get_mut(2..) else {
                return SegmentEnd::Stopped;
            };
            if sealer.seal_into(&buffers.plaintext, out).is_err() {
                return SegmentEnd::Stopped;
            }
            if let Err(ended) = write::<C>(sink, &buffers.framed, route).await {
                return ended;
            }
        }
        if core.finished() {
            // A finish that cannot complete changes nothing: the flow is over on this end.
            let _unfinished = sink.shutdown().await;
            return SegmentEnd::Finished;
        }
        let notified = core.changed.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if core.lock().flow.has_output() {
            continue;
        }
        tokio::select! {
            biased;
            () = sink.stopped() => return SegmentEnd::Stopped,
            changed = route.changed() => {
                return match changed {
                    Ok(()) => SegmentEnd::Rerouted,
                    Err(_gone) => SegmentEnd::Abandoned,
                };
            }
            () = notified => {}
        }
    }
}
