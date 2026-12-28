//! Presentation-bounded display delivery: the daemon's half of the grant loop.
//!
//! A peer's browser issues one display grant per animation frame it is shown,
//! and only while it has fewer grants outstanding than its measured delivery
//! loop covers. Output past its run's free window (below) is admitted as new
//! screen states (one capture of the peer-visible dirty rows and header,
//! however many datagrams it encodes to) only against an unconsumed grant.
//! Between grants the daemon keeps applying PTY output and the next admitted
//! state carries the screen as it is then, so a flood becomes at most one state
//! per presented frame instead of one per owner turn.
//!
//! Past the free window the browser's compositor is the clock, and the grant it
//! returns is the exact event the daemon waits on. Inside it there is no such
//! event: nothing the browser says can reflect a run it has not seen. Two waits
//! are therefore on the peer's measured presentation period, both of them one
//! deadline ([`DisplayCredit::state_due_ms`]) in the owner's flush schedule: a
//! free state past the run's opening, and a banked grant that is not the last.
//! What waits is never a finished state; it is captured when it leaves.
//!
//! Work that consumes no grant:
//!
//! * an output run until the browser has seen it: output that starts after at
//!   least one presentation period of silence, with no paced state of an
//!   earlier run still unacknowledged, is free for at least one presented frame
//!   and until the browser acknowledges a datagram its grants can follow: one
//!   sent with a grant banked, or one that says there is none. The run's first
//!   state does not say so, because most runs are that one state, and a grant
//!   posted for each would cost more than the state; the next one does. Before
//!   that acknowledgement no grant can reflect the run. Its opening, as many states
//!   as the browser's own grant window for the path holds, leaves as produced;
//!   from there it sends one state a presentation period, because the browser
//!   shows no more. A key starts the opening again, so an echo in several reads
//!   or the echoes of several keys are not held. Output held for its period when
//!   the window closes is still owed its one state without a grant. A burst that
//!   fits the opening, and any output slower than the display, is
//!   delivered as produced. A free state still spends a banked grant when one is
//!   there, so the browser's grant clock is already running when the window
//!   closes;
//! * input-caused urgent feedback (a lone cursor-row echo or a header-only
//!   advertisement) — typing latency is not a presentation question;
//! * a state with no rows: a header-only update is never the state a grant
//!   buys, and a lost one leaves no row to repair;
//! * the clipped remainder of an admitted state, restricted to rows that state
//!   has not carried — it is the same state, completed as carrier space
//!   returns;
//! * repair of a row whose newest admitted send is unconfirmed past its
//!   re-send deadline, measured or a spare's — that state was already paid for;
//! * snapshots, which begin a generation and with it a fresh grant sequence.
//!
//! Those frames carry the newest consumed serial rather than a new one, so they
//! never confuse the browser's window accounting.

/// Grants a browser may hold outstanding beyond the newest serial it has seen.
///
/// A resource bound every client's demand controller shares through
/// `merkur-wire`; its per-grant issue-time ring is one larger. A grant further
/// ahead of the consumed serial than this is malformed and is ignored rather
/// than banked.
pub(crate) use merkur_wire::protocol::DISPLAY_DEMAND_MAX_WINDOW;

/// The demand fields one datagram carries in its patch body header.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct DemandStamp {
    pub(crate) serial: u32,
    pub(crate) limited: bool,
    pub(crate) prompt: bool,
    /// The run is paced and nothing is banked: no newer state can follow
    /// without a grant. A prediction for the send instant, which
    /// [`DisplayCredit::awaits_grant`] settles at physical admission.
    pub(crate) awaits_grant: bool,
}

/// What a flush may put on the wire for one peer, decided before capture.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DisplayAdmission {
    /// A new screen state, admitted against a grant.
    State,
    /// Consumes no grant: input-caused urgent feedback or a flush with no rows.
    Exempt,
    /// A new screen state of a free output run with nothing banked.
    Free,
    /// The clipped remainder of the open state: only rows it has not carried.
    Continuation { state_first_seq: u32 },
    /// Only rows whose newest admitted send is unconfirmed past its deadline,
    /// plus the cursor row when it answers new input.
    Repair,
}

/// The terminal's current output run, as this peer has been shown it.
///
/// A run begins with output after at least one presentation period of silence,
/// once no paced state of the previous run is still unacknowledged: a flood
/// that pauses for a frame stays paced, while a redraw that was never paced
/// always opens a fresh run.
#[derive(Clone, Copy, Debug)]
struct OutputRun {
    started_at_ms: f64,
    last_output_ms: f64,
    /// A state followed the run's first, so the run may come to need grants. The first alone
    /// says nothing of having none: most output is one state, and would pay for a grant each.
    followed: bool,
    /// First datagram sequence this peer was sent in the run that let the browser's grants
    /// follow it: one with a grant banked, or one that said there is none.
    first_seq: Option<u32>,
    /// The browser has acknowledged a datagram at or past `first_seq`, so its
    /// grants can reflect the run.
    seen: bool,
    /// First datagram of the newest state admitted against a grant after the
    /// run's free window, until the browser acknowledges it.
    paced_seq: Option<u32>,
    /// States the run may send at once from its start, for the path as last measured.
    opening: u32,
    /// States sent since the run started or was last typed into, less one for every
    /// further key that came with the newest: below `opening`, the next leaves at once.
    sent: i64,
    /// When the run's newest state was captured, paid for or free.
    state_at_ms: f64,
    /// Output came after that state and before its presentation period was over: one
    /// more state is owed when the period ends, whether or not the window has closed.
    owed: bool,
    /// Rows went again since that state was captured: it has had its spare.
    spared: bool,
}

/// States a new output run may send at once: the browser's own grant window for
/// this path (`merkur_client::viewer::demand`), as if its bank were full. A
/// budget from the measured round trip and presentation period, no more than a
/// window can hold and no less than one redraw takes: what a program writes less
/// than a period apart. That is a fact about programs, so it does not move with
/// the path or the refresh rate. In the recordings (`next/redraws.py`) over 99.7%
/// of redraws take at most four owner turns; a longer one waits one period.
#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "a whole number clamped between four and the largest window"
)]
#[inline]
pub(crate) fn opening_states(network_rtt_ms: f64, period_ms: f64) -> u32 {
    const ONE_REDRAW: f64 = 4.0;
    ((network_rtt_ms / period_ms).ceil() + 1.0)
        .clamp(ONE_REDRAW, f64::from(DISPLAY_DEMAND_MAX_WINDOW)) as u32
}

impl OutputRun {
    /// The run has shown the browser nothing yet.
    fn restart(&mut self) {
        self.followed = false;
        self.first_seq = None;
        self.seen = false;
        self.sent = 0;
        self.state_at_ms = f64::NEG_INFINITY;
        self.owed = false;
        self.spared = false;
        self.paced_seq = None;
    }

    #[inline]
    fn window_is_open(&self, now_ms: f64, period_ms: f64) -> bool {
        now_ms - self.started_at_ms < period_ms || !self.seen
    }

    /// Whether a frame says that nothing is banked, which has the browser post a grant.
    #[inline]
    fn asks(&self) -> bool {
        self.seen || self.followed || self.first_seq.is_some()
    }
}

/// Per-peer grant accounting for one display generation.
///
/// Serials never wrap: every admitted state spends at least one datagram
/// sequence, and datagram sequence rollover is itself a snapshot boundary
/// (`arm_display_seq_rollover_snapshots`), which opens a new generation.
#[derive(Clone, Debug)]
struct GrantLedger {
    generation: u32,
    /// Cumulative grants received for `generation`. Every generation opens
    /// with one implicit grant, so the first delta after a snapshot never
    /// waits for a round trip the snapshot itself has not completed.
    granted: u32,
    /// Screen states admitted against those grants.
    consumed: u32,
    /// A grant reached this peer while it was waiting for one with work
    /// pending and nothing banked: the next admission is a pure delivery-loop
    /// sample.
    prompt_pending: bool,
    /// The newest admitted state lost its suffix to carrier capacity and still
    /// owes its presentation END.
    open_clipped: bool,
    /// First datagram sequence of the newest admitted state.
    state_first_seq: u32,
}

impl GrantLedger {
    fn new(generation: u32) -> Self {
        Self {
            generation,
            granted: 1,
            consumed: 0,
            prompt_pending: false,
            open_clipped: false,
            state_first_seq: 0,
        }
    }

    #[inline]
    fn banked(&self) -> bool {
        serial_is_newer(self.granted, self.consumed)
    }

    /// A banked grant may be spent now. Grants that came together are spent one
    /// a presentation period; the last one, which in a steady flood is the one
    /// that just arrived, at once.
    #[inline]
    fn spends(&self, due: bool) -> bool {
        self.banked() && (due || self.granted.wrapping_sub(self.consumed) == 1)
    }
}

/// A preparation the worker is encoding: how it was admitted and its stamp.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PreparedDemand {
    pub(crate) admission: DisplayAdmission,
    pub(crate) stamp: DemandStamp,
}

/// Per-peer display credit.
#[derive(Clone, Debug)]
pub(crate) struct DisplayCredit {
    ledger: GrantLedger,
    run: OutputRun,
    /// The preparation the worker holds, settled by its completion or
    /// cancellation.
    preparing: Option<PreparedDemand>,
    /// The stamp for every datagram the owner loop prepares in this flush.
    current: DemandStamp,
    /// The newest input written to the PTY when output was last applied.
    input_seq: u32,
    /// Whether the newest paid state left after its run's free window.
    #[cfg(test)]
    pub(crate) newest_state_paced: bool,
    /// Grants stand in for unbounded demand, so no state waits for a period.
    #[cfg(test)]
    unpaced: bool,
}

impl DisplayCredit {
    pub(crate) fn new(generation: u32) -> Self {
        Self {
            ledger: GrantLedger::new(generation),
            run: OutputRun {
                started_at_ms: f64::NEG_INFINITY,
                last_output_ms: f64::NEG_INFINITY,
                followed: false,
                first_seq: None,
                seen: true,
                paced_seq: None,
                opening: opening_states(0.0, 1.0),
                sent: 0,
                state_at_ms: f64::NEG_INFINITY,
                owed: false,
                spared: false,
            },
            preparing: None,
            current: DemandStamp::default(),
            input_seq: 0,
            #[cfg(test)]
            newest_state_paced: false,
            #[cfg(test)]
            unpaced: false,
        }
    }

    /// Start a fresh grant sequence when the peer's generation moved. Every
    /// accessor calls this, so a generation assigned anywhere — a snapshot, a
    /// resume adopting the browser's generation — cannot leak old serials or
    /// the run's datagram sequences, which restart with the generation.
    #[inline]
    fn sync(&mut self, generation: u32) {
        if self.ledger.generation != generation {
            self.ledger = GrantLedger::new(generation);
            self.run.restart();
        }
    }

    /// A new generation's grant sequence; output timing carries over. Datagram
    /// sequences restart with the generation, so the run's are forgotten: its
    /// delivery stays free until the browser sees a state of the new generation.
    /// An old-generation ACK cannot refill the restarted grant pipeline.
    pub(crate) fn reset_generation(&mut self, generation: u32) {
        self.ledger = GrantLedger::new(generation);
        self.preparing = None;
        self.run.restart();
    }

    /// Terminal output was applied at `now_ms`. Output after at least one
    /// presentation period of silence starts a new run, unless a paced state
    /// of the current one is still unacknowledged. A run may send `opening`
    /// states at once ([`opening_states`]), again from every key among the
    /// input written to the PTY through `input_seq`, and one more for each
    /// further key: this output can hold their echoes.
    #[inline]
    pub(crate) fn note_output(
        &mut self,
        now_ms: f64,
        period_ms: f64,
        opening: u32,
        input_seq: u32,
    ) {
        if now_ms - self.run.last_output_ms >= period_ms && self.run.paced_seq.is_none() {
            self.run.started_at_ms = now_ms;
            self.run.restart();
        }
        self.run.opening = opening;
        if serial_is_newer(input_seq, self.input_seq) {
            // A session starts at zero, and a resumed one restarts there while its
            // keys keep their numbers: the first is one key, not all before it.
            let keys = if self.input_seq == 0 {
                1
            } else {
                i64::from(input_seq.wrapping_sub(self.input_seq))
            };
            self.run.sent = self.run.sent.min(0) - (keys - 1);
        }
        self.input_seq = input_seq;
        self.run.last_output_ms = now_ms;
        self.run.owed |=
            self.run.window_is_open(now_ms, period_ms) && now_ms < self.state_due_ms(period_ms);
    }

    /// The current output run needs no grant: it is younger than one presented
    /// frame, the browser has not yet acknowledged any of it, or it still owes
    /// the state its last period held back.
    #[inline]
    pub(crate) fn run_is_free(&self, now_ms: f64, period_ms: f64) -> bool {
        self.run.window_is_open(now_ms, period_ms) || self.run.owed
    }

    /// When the next state may leave, unless it spends the last banked grant: at
    /// once inside the run's opening, then one presentation period after the
    /// newest.
    #[inline]
    pub(crate) fn state_due_ms(&self, period_ms: f64) -> f64 {
        #[cfg(test)]
        if self.unpaced {
            return f64::NEG_INFINITY;
        }
        if self.run.sent < i64::from(self.run.opening) {
            return f64::NEG_INFINITY;
        }
        self.run.state_at_ms + period_ms
    }

    /// What leaves now may be the only datagram to carry a state that came after
    /// its run's opening and so had to wait for its period: a burst's last one has
    /// nothing behind it. Sent unprotected, it goes once more a period later unless
    /// it was acknowledged or replaced. So does the first state to answer input
    /// (`answers`), wherever in its run. The spare itself, and any other repair,
    /// earns none: it may carry newer rows, and a peer waiting for a grant would be
    /// sent a state every period.
    #[inline]
    pub(crate) fn owes_a_spare(&self, answers: bool) -> bool {
        (answers || self.run.sent > i64::from(self.run.opening)) && !self.run.spared
    }

    /// Rows whose re-send deadline passed are about to go again.
    #[inline]
    pub(crate) fn note_repair(&mut self) {
        self.run.spared = true;
    }

    /// When rows this peer holds back can leave with no grant yet to come, if
    /// they can: the period of its newest state ends and the run is free or has
    /// grants left to spend.
    #[inline]
    pub(crate) fn held_state_due_ms(&self, now_ms: f64, period_ms: f64) -> Option<f64> {
        (self.run_is_free(now_ms, period_ms) || self.ledger.banked())
            .then(|| self.state_due_ms(period_ms))
    }

    /// Datagrams starting at `first_seq` are about to carry this peer's next
    /// state; the run's window ends with the acknowledgement of the first that
    /// lets the browser's grants follow it.
    #[inline]
    pub(crate) fn note_state_seq(&mut self, first_seq: u32) {
        if self.run.first_seq.is_none() && (self.ledger.banked() || self.run.asks()) {
            self.run.first_seq = Some(first_seq);
        }
    }

    /// The browser acknowledged datagrams through `largest_seq` of
    /// `generation`.
    pub(crate) fn note_acknowledged(&mut self, generation: u32, largest_seq: u32) {
        if self.ledger.generation != generation {
            return;
        }
        if let Some(first) = self.run.first_seq
            && !serial_is_newer(first, largest_seq)
        {
            self.run.seen = true;
        }
        if let Some(paced) = self.run.paced_seq
            && !serial_is_newer(paced, largest_seq)
        {
            self.run.paced_seq = None;
        }
    }

    /// An unconsumed grant is banked.
    #[cfg(test)]
    pub(crate) fn available(&mut self, generation: u32) -> bool {
        self.sync(generation);
        self.ledger.banked()
    }

    /// Decide what this flush may admit. `exempt` is input-caused urgent
    /// feedback or a flush with no rows; `free` is a free output run, which spends
    /// a banked grant when there is one; `due` says [`Self::state_due_ms`] has
    /// passed; `end_owed` is the peer's presentation END obligation, the exact
    /// signal that a clipped state is still open.
    pub(crate) fn admission(
        &mut self,
        generation: u32,
        exempt: bool,
        free: bool,
        due: bool,
        end_owed: bool,
    ) -> DisplayAdmission {
        self.sync(generation);
        if self.ledger.open_clipped {
            if end_owed {
                return DisplayAdmission::Continuation {
                    state_first_seq: self.ledger.state_first_seq,
                };
            }
            // Its END reached the browser some other way (FEC parity replay):
            // the state is complete.
            self.ledger.open_clipped = false;
        }
        if exempt {
            DisplayAdmission::Exempt
        } else if self.ledger.spends(due) {
            DisplayAdmission::State
        } else if free && due {
            DisplayAdmission::Free
        } else {
            DisplayAdmission::Repair
        }
    }

    /// The scheduler's reading, on a shared borrow: only grant-exempt work can
    /// leave this peer. A generation this record has not synced to yet opens
    /// with its implicit grant, so it never blocks.
    #[inline]
    pub(crate) fn is_blocked(
        &self,
        generation: u32,
        free: bool,
        due: bool,
        end_owed: bool,
    ) -> bool {
        !(self.ledger.generation != generation
            || (free && due)
            || self.ledger.spends(due)
            || (self.ledger.open_clipped && end_owed))
    }

    /// Whether `grant` would raise the banked credit. Lets the ACK path skip
    /// its pending-work census for the common repeated grant.
    #[inline]
    pub(crate) fn grant_is_new(&mut self, generation: u32, grant: u32) -> bool {
        self.sync(generation);
        serial_is_newer(grant, self.ledger.granted)
    }

    /// Fold one ACK's cumulative grant in. Returns whether new credit arrived.
    ///
    /// `waiting` says the peer had display work pending when the grant arrived;
    /// with nothing banked and no open state to complete, the grant was the
    /// exact event that work waited on, unless the state it buys still has to
    /// wait for its period (`due`, as in [`Self::admission`]).
    pub(crate) fn observe_grant(
        &mut self,
        generation: u32,
        grant: u32,
        waiting: bool,
        due: bool,
    ) -> bool {
        self.sync(generation);
        let ledger = &mut self.ledger;
        if !serial_is_newer(grant, ledger.granted)
            || grant.wrapping_sub(ledger.consumed) > DISPLAY_DEMAND_MAX_WINDOW
        {
            return false;
        }
        let waited = waiting && !ledger.banked() && !ledger.open_clipped;
        ledger.granted = grant;
        ledger.prompt_pending = ledger.spends(due) && (waited || ledger.prompt_pending);
        true
    }

    /// Consume one grant for a new screen state whose first datagram will be
    /// `first_seq`. `paced` says the run's free window has closed, so the run
    /// stays open until the browser acknowledges this state. Refundable with
    /// [`Self::refund`] until a carrier admits it.
    pub(crate) fn admit_state(
        &mut self,
        generation: u32,
        first_seq: u32,
        paced: bool,
    ) -> DemandStamp {
        self.sync(generation);
        #[cfg(test)]
        {
            self.newest_state_paced = paced;
        }
        if paced {
            self.run.paced_seq = Some(first_seq);
        }
        let ledger = &mut self.ledger;
        debug_assert!(ledger.banked());
        ledger.consumed = ledger.consumed.wrapping_add(1);
        ledger.state_first_seq = first_seq;
        ledger.open_clipped = false;
        let limited = !ledger.banked() && self.run.asks();
        DemandStamp {
            serial: ledger.consumed,
            limited,
            prompt: std::mem::take(&mut ledger.prompt_pending),
            awaits_grant: paced && limited,
        }
    }

    /// The stamp for work that consumes no grant, in a run that is `paced`.
    pub(crate) fn exempt_stamp(&mut self, generation: u32, paced: bool) -> DemandStamp {
        self.sync(generation);
        let limited = !self.ledger.banked() && self.run.asks();
        DemandStamp {
            serial: self.ledger.consumed,
            limited,
            prompt: false,
            awaits_grant: paced && limited,
        }
    }

    /// Whether a frame sent now may say no newer screen state follows it
    /// without a grant (`PATCH_FLAG_DEMAND_AWAITS_GRANT`): the run's free
    /// window has closed, so its next state must be admitted against a grant,
    /// and none is banked. Read on a shared borrow at the send instant; a
    /// generation this record has not synced to opens with its implicit grant,
    /// so it never awaits one.
    #[inline]
    pub(crate) fn awaits_grant(&self, generation: u32, now_ms: f64, period_ms: f64) -> bool {
        self.ledger.generation == generation
            && !self.run_is_free(now_ms, period_ms)
            && !self.ledger.banked()
    }

    /// A state, paid for or free, was captured at `now_ms`, with every row changed
    /// until then: its first datagram will be `first_seq`.
    pub(crate) fn note_state(&mut self, now_ms: f64, first_seq: u32) {
        self.run.owed = false;
        self.run.spared = false;
        self.run.followed |= self.run.state_at_ms > f64::NEG_INFINITY;
        self.run.state_at_ms = now_ms;
        self.run.sent += 1;
        self.ledger.state_first_seq = first_seq;
    }

    /// Undo an admission no carrier took. The state is due again at once: a paid
    /// one gets its grant and loop sample back, a free one is owed.
    pub(crate) fn refund(
        &mut self,
        generation: u32,
        admission: DisplayAdmission,
        stamp: DemandStamp,
    ) {
        if self.ledger.generation != generation {
            return;
        }
        match admission {
            DisplayAdmission::State => {}
            DisplayAdmission::Free => self.run.owed = true,
            DisplayAdmission::Exempt
            | DisplayAdmission::Continuation { .. }
            | DisplayAdmission::Repair => return,
        }
        self.run.state_at_ms = f64::NEG_INFINITY;
        self.run.sent -= 1;
        if admission == DisplayAdmission::Free {
            return;
        }
        let ledger = &mut self.ledger;
        if ledger.consumed == stamp.serial && stamp.serial != 0 {
            ledger.consumed = stamp.serial.wrapping_sub(1);
            ledger.prompt_pending |= stamp.prompt;
        }
    }

    /// Stamp every datagram this flush prepares on the owner loop.
    #[inline]
    pub(crate) fn set_current(&mut self, stamp: DemandStamp) {
        self.current = stamp;
    }

    #[inline]
    pub(crate) fn current(&self) -> DemandStamp {
        self.current
    }

    /// The worker is encoding this admission.
    pub(crate) fn hold_for_prepare(&mut self, prepared: PreparedDemand) {
        self.preparing = Some(prepared);
    }

    /// The worker's preparation came back, or was cancelled.
    pub(crate) fn take_prepare(&mut self) -> Option<PreparedDemand> {
        self.preparing.take()
    }

    /// A flush that could have admitted a state found nothing to send: the
    /// peer is idle, and a later admission must not claim the earlier grant's
    /// arrival as prompt.
    pub(crate) fn note_idle(&mut self) {
        self.ledger.prompt_pending = false;
    }

    /// Record whether the newest state is still open after a burst. Only a new
    /// state or its continuation can open one; any burst can observe that its
    /// END obligation is gone.
    pub(crate) fn note_open_state(
        &mut self,
        generation: u32,
        admission: DisplayAdmission,
        clipped: bool,
        end_owed: bool,
    ) {
        self.sync(generation);
        match admission {
            DisplayAdmission::State
            | DisplayAdmission::Free
            | DisplayAdmission::Continuation { .. } => {
                self.ledger.open_clipped = clipped && end_owed;
            }
            DisplayAdmission::Exempt | DisplayAdmission::Repair => {
                self.ledger.open_clipped &= end_owed;
            }
        }
    }

    /// One grant beyond the newest admitted state, after a boundary that may
    /// have destroyed states in flight (a carrier replaced, a Noise session
    /// re-established, rows disowned by a resync). The browser counts those
    /// states' grants as outstanding and stops granting once its window looks
    /// full; rows the boundary re-queued are no longer repairs, so without this
    /// neither side would move. The browser adopts the higher serial when it
    /// arrives.
    pub(crate) fn bootstrap(&mut self, generation: u32) {
        self.sync(generation);
        let next = self.ledger.consumed.wrapping_add(1);
        if serial_is_newer(next, self.ledger.granted) {
            self.ledger.granted = next;
        }
        self.ledger.open_clipped = false;
        // The old flight cannot refill the new delivery pipeline. Let the
        // browser observe this boundary before pacing its replacement flight.
        self.run.restart();
    }

    #[cfg(test)]
    pub(crate) fn granted(&self) -> u32 {
        self.ledger.granted
    }

    #[cfg(test)]
    pub(crate) fn consumed(&self) -> u32 {
        self.ledger.consumed
    }

    /// Grant enough for `states` further admissions: a test standing in for a
    /// browser whose window never closes.
    #[cfg(test)]
    pub(crate) fn grant_for_test(&mut self, generation: u32, states: u32) {
        self.sync(generation);
        self.ledger.granted = self.ledger.consumed.wrapping_add(states);
        self.unpaced = true;
    }

    /// Grants come from a modelled browser from here on.
    #[cfg(test)]
    pub(crate) fn pace_for_test(&mut self) {
        self.unpaced = false;
    }
}

/// Wrapping serial order within half the range.
#[inline]
fn serial_is_newer(candidate: u32, reference: u32) -> bool {
    candidate != reference && candidate.wrapping_sub(reference) < 0x8000_0000
}

#[cfg(test)]
mod tests {
    use super::*;

    const PERIOD_MS: f64 = 1_000.0 / 60.0;
    const OPENING: u32 = 2;

    #[test]
    fn a_generation_opens_with_one_implicit_grant() {
        let mut credit = DisplayCredit::new(3);
        assert_eq!(
            credit.admission(3, false, false, true, false),
            DisplayAdmission::State
        );
        let stamp = credit.admit_state(3, 10, false);
        assert_eq!(
            stamp,
            DemandStamp {
                serial: 1,
                limited: true,
                prompt: false,
                awaits_grant: false,
            }
        );
        assert_eq!(
            credit.admission(3, false, false, true, false),
            DisplayAdmission::Repair
        );
        assert!(credit.is_blocked(3, false, true, false));
    }

    #[test]
    fn exempt_work_never_spends_a_banked_grant() {
        let mut credit = DisplayCredit::new(1);
        // Urgent feedback and row-less flushes take the exempt path even with
        // credit banked, so a keystroke never drains the bank.
        assert_eq!(
            credit.admission(1, true, false, true, false),
            DisplayAdmission::Exempt
        );
        assert_eq!(credit.exempt_stamp(1, false).serial, 0);
        assert!(credit.available(1));
    }

    /// Most runs are one state. It asks the browser for no grant, so nothing of the run ends its
    /// window; the next one asks, and the window ends with that one's acknowledgement.
    #[test]
    fn a_runs_first_state_asks_for_no_grant_and_the_next_one_does() {
        let mut credit = DisplayCredit::new(1);
        let send = |credit: &mut DisplayCredit, now_ms: f64, seq: u32| {
            credit.note_output(now_ms, PERIOD_MS, OPENING, 0);
            let admission = credit.admission(1, false, true, true, false);
            credit.note_state(now_ms, seq);
            let stamp = if admission == DisplayAdmission::State {
                credit.admit_state(1, seq, false)
            } else {
                credit.exempt_stamp(1, false)
            };
            credit.note_state_seq(seq);
            stamp.limited
        };
        assert!(!send(&mut credit, 1_000.0, 1));
        // Not a repair of it either.
        assert!(!credit.exempt_stamp(1, false).limited);
        credit.note_acknowledged(1, 1);
        assert!(credit.run_is_free(1_100.0, PERIOD_MS));
        // Output that showed nothing kept the run going past its first frame.
        for tick in 1..10 {
            credit.note_output(1_000.0 + f64::from(tick) * 10.0, PERIOD_MS, OPENING, 0);
        }
        assert!(send(&mut credit, 1_100.0, 2));
        assert!(credit.exempt_stamp(1, false).limited);
        assert!(credit.run_is_free(1_200.0, PERIOD_MS));
        credit.note_acknowledged(1, 2);
        assert!(!credit.run_is_free(1_200.0, PERIOD_MS));
        // Apart, each is a run.
        for tick in 0..5 {
            assert!(!send(&mut credit, 2_000.0 + f64::from(tick) * 80.0, 3 + tick));
        }
    }

    #[test]
    fn a_run_is_free_for_one_frame_and_until_the_browser_has_seen_it() {
        let mut credit = DisplayCredit::new(1);
        credit.note_output(1_000.0, PERIOD_MS, OPENING, 0);
        assert!(credit.run_is_free(1_000.0, PERIOD_MS));
        credit.note_state_seq(40);
        credit.note_state_seq(41);
        // A frame has passed, but nothing of the run has been acknowledged.
        let mut now = 1_000.0;
        while now < 1_100.0 {
            now += 1.0;
            credit.note_output(now, PERIOD_MS, OPENING, 0);
        }
        assert!(credit.run_is_free(now, PERIOD_MS));
        // An acknowledgement short of the run's first datagram is not it.
        credit.note_acknowledged(1, 39);
        assert!(credit.run_is_free(now, PERIOD_MS));
        credit.note_acknowledged(1, 45);
        assert!(!credit.run_is_free(now, PERIOD_MS));
        // Acknowledged inside the first frame: still free for that frame.
        credit.note_output(now + PERIOD_MS, PERIOD_MS, OPENING, 0);
        credit.note_state_seq(50);
        credit.note_acknowledged(1, 50);
        assert!(credit.run_is_free(now + PERIOD_MS + 1.0, PERIOD_MS));
        assert!(!credit.run_is_free(now + 2.0 * PERIOD_MS + 1.0, PERIOD_MS));
        // Output slower than the display opens a fresh run every time.
        let mut slow = 2_000.0;
        for _ in 0..10 {
            slow += PERIOD_MS * 1.5;
            credit.note_output(slow, PERIOD_MS, OPENING, 0);
            assert!(credit.run_is_free(slow, PERIOD_MS));
        }
    }

    #[test]
    fn an_opening_is_one_redraw_or_the_browsers_grant_window() {
        assert_eq!(opening_states(0.0, PERIOD_MS), 4);
        assert_eq!(opening_states(10.0, PERIOD_MS), 4);
        assert_eq!(opening_states(74.0, PERIOD_MS), 6);
        assert_eq!(opening_states(74.0, PERIOD_MS / 2.0), 10);
        assert_eq!(opening_states(1.0e9, PERIOD_MS), DISPLAY_DEMAND_MAX_WINDOW);
    }

    /// Admits this turn's output, if anything may leave, as a flush does.
    fn turn(credit: &mut DisplayCredit, now_ms: f64, seq: u32) -> DisplayAdmission {
        let free = credit.run_is_free(now_ms, PERIOD_MS);
        let due = now_ms >= credit.state_due_ms(PERIOD_MS);
        let admission = credit.admission(1, false, free, due, false);
        assert_eq!(
            credit.is_blocked(1, free, due, false),
            admission == DisplayAdmission::Repair
        );
        if matches!(admission, DisplayAdmission::State | DisplayAdmission::Free) {
            credit.note_state_seq(seq);
            credit.note_state(now_ms, seq);
        }
        if admission == DisplayAdmission::State {
            credit.admit_state(1, seq, !free);
        }
        admission
    }

    #[test]
    fn only_a_state_past_its_opening_or_a_keys_answer_owes_one_spare() {
        let mut credit = DisplayCredit::new(1);
        credit.note_output(0.0, PERIOD_MS, 4, 0);
        for state in 1..=4u32 {
            credit.note_state(f64::from(state), state);
            assert!(
                !credit.owes_a_spare(false),
                "state {state} left as produced"
            );
        }
        credit.note_state(20.0, 5);
        assert!(credit.owes_a_spare(false));
        credit.note_repair();
        assert!(!credit.owes_a_spare(false), "a spare earns no spare");
        credit.note_state(40.0, 6);
        assert!(credit.owes_a_spare(false));
        // A key starts the opening again, and its states leave as produced.
        credit.note_output(41.0, PERIOD_MS, 4, 1);
        credit.note_state(41.0, 7);
        assert!(!credit.owes_a_spare(false));
        // Unless the echo is the first to state a key, which saved a datagram.
        assert!(credit.owes_a_spare(true));
        credit.note_repair();
        assert!(!credit.owes_a_spare(true), "a spare earns no spare");
    }

    #[test]
    fn a_free_run_sends_its_opening_at_once_and_then_one_state_a_period() {
        let mut credit = DisplayCredit::new(1);
        let mut sent = Vec::new();
        for ms in 0..60u32 {
            let now_ms = f64::from(ms);
            credit.note_output(now_ms, PERIOD_MS, 4, 0);
            if turn(&mut credit, now_ms, ms + 1) != DisplayAdmission::Repair {
                sent.push(ms);
            }
        }
        assert_eq!(sent, [0, 1, 2, 3, 20, 37, 54]);
        // Output after a period of silence is a new run, sent at once.
        credit.note_output(59.0 + PERIOD_MS, PERIOD_MS, 4, 0);
        assert_eq!(
            turn(&mut credit, 59.0 + PERIOD_MS, 100),
            DisplayAdmission::Free
        );
    }

    #[test]
    fn a_state_held_for_its_period_is_owed_after_the_window_closes() {
        let mut credit = DisplayCredit::new(1);
        for (ms, seq) in [(0.0, 1), (1.0, 2), (2.0, 3)] {
            credit.note_output(ms, PERIOD_MS, 2, 0);
            turn(&mut credit, ms, seq);
        }
        assert_eq!(
            credit.held_state_due_ms(2.0, PERIOD_MS),
            Some(1.0 + PERIOD_MS)
        );
        credit.note_acknowledged(1, 2);
        // The window has closed and nothing is banked, yet the last screen leaves.
        let due_ms = 1.0 + PERIOD_MS;
        assert!(!credit.awaits_grant(1, due_ms, PERIOD_MS));
        assert_eq!(turn(&mut credit, due_ms, 4), DisplayAdmission::Free);
        // Exactly one: the run is paced from here.
        assert!(credit.awaits_grant(1, due_ms, PERIOD_MS));
        assert_eq!(credit.held_state_due_ms(due_ms, PERIOD_MS), None);
        assert_eq!(
            turn(&mut credit, due_ms + PERIOD_MS, 5),
            DisplayAdmission::Repair
        );
    }

    #[test]
    fn grants_that_came_together_are_spent_one_a_period() {
        let mut credit = DisplayCredit::new(1);
        credit.note_output(0.0, PERIOD_MS, 1, 0);
        assert_eq!(turn(&mut credit, 0.0, 1), DisplayAdmission::State);
        // Output never falls silent, so it stays the same run.
        for ms in 1..17 {
            credit.note_output(f64::from(ms), PERIOD_MS, 1, 0);
        }
        credit.note_acknowledged(1, 1);
        credit.observe_grant(1, 4, true, true);
        let mut sent = Vec::new();
        for ms in 17..80u32 {
            let now_ms = f64::from(ms);
            credit.note_output(now_ms, PERIOD_MS, 1, 0);
            if turn(&mut credit, now_ms, ms) != DisplayAdmission::Repair {
                sent.push(ms);
            }
        }
        // The last of them is not held: a steady flood spends each grant as it comes.
        assert_eq!(sent, [17, 34, 35]);
        credit.observe_grant(1, 5, true, true);
        assert_eq!(turn(&mut credit, 80.0, 90), DisplayAdmission::State);
    }

    #[test]
    fn a_free_state_no_carrier_took_is_due_at_once() {
        let mut credit = DisplayCredit::new(1);
        for (ms, seq) in [(0.0, 1), (1.0, 2)] {
            credit.note_output(ms, PERIOD_MS, 2, 0);
            turn(&mut credit, ms, seq);
        }
        credit.note_acknowledged(1, 1);
        let stamp = credit.exempt_stamp(1, false);
        credit.refund(1, DisplayAdmission::Free, stamp);
        assert_eq!(credit.consumed(), 1, "no grant paid for it");
        assert_eq!(turn(&mut credit, 2.0, 3), DisplayAdmission::Free);
    }

    #[test]
    fn a_paced_state_holds_its_run_open_until_acknowledged() {
        let mut credit = DisplayCredit::new(1);
        credit.observe_grant(1, 4, false, true);
        let mut now = 0.0;
        credit.note_output(now, PERIOD_MS, OPENING, 0);
        credit.note_state_seq(1);
        credit.note_acknowledged(1, 1);
        while now < 2.0 * PERIOD_MS {
            now += 1.0;
            credit.note_output(now, PERIOD_MS, OPENING, 0);
        }
        assert!(!credit.run_is_free(now, PERIOD_MS));
        credit.admit_state(1, 9, true);
        // A frame of silence while the paced state is in flight: the flood
        // paused, it did not end.
        now += 2.0 * PERIOD_MS;
        credit.note_output(now, PERIOD_MS, OPENING, 0);
        assert!(!credit.run_is_free(now, PERIOD_MS));
        credit.note_acknowledged(1, 9);
        now += 2.0 * PERIOD_MS;
        credit.note_output(now, PERIOD_MS, OPENING, 0);
        assert!(credit.run_is_free(now, PERIOD_MS));
        // A state admitted inside the free window never holds a run open.
        credit.admit_state(1, 12, false);
        now += 2.0 * PERIOD_MS;
        credit.note_output(now, PERIOD_MS, OPENING, 0);
        assert!(credit.run_is_free(now, PERIOD_MS));
    }

    #[test]
    fn a_free_run_spends_a_banked_grant_before_going_exempt() {
        let mut credit = DisplayCredit::new(1);
        credit.observe_grant(1, 2, false, true);
        assert_eq!(
            credit.admission(1, false, true, true, false),
            DisplayAdmission::State
        );
        credit.admit_state(1, 1, false);
        assert_eq!(
            credit.admission(1, false, true, true, false),
            DisplayAdmission::State
        );
        let stamp = credit.admit_state(1, 2, false);
        assert!(stamp.limited, "the bank is spent: the browser's clock runs");
        assert_eq!(
            credit.admission(1, false, true, true, false),
            DisplayAdmission::Free
        );
        assert!(credit.exempt_stamp(1, false).limited);
        // Outside the free window the same peer waits.
        assert_eq!(
            credit.admission(1, false, false, true, false),
            DisplayAdmission::Repair
        );
    }

    #[test]
    fn a_new_generation_forgets_the_runs_datagrams() {
        let mut credit = DisplayCredit::new(1);
        credit.observe_grant(1, 3, false, true);
        credit.note_output(0.0, PERIOD_MS, OPENING, 0);
        credit.note_state_seq(700);
        credit.note_acknowledged(1, 700);
        credit.admit_state(1, 800, true);
        credit.reset_generation(2);
        // Sequences restarted: a low acknowledgement of the new generation is
        // not the old run's first datagram, and no old paced state holds the
        // run open.
        credit.note_acknowledged(2, 5);
        assert!(credit.run_is_free(10.0 * PERIOD_MS, PERIOD_MS));
        credit.note_output(20.0 * PERIOD_MS, PERIOD_MS, OPENING, 0);
        assert!(credit.run_is_free(20.0 * PERIOD_MS, PERIOD_MS));
    }

    #[test]
    fn a_carrier_boundary_waits_for_new_flight_evidence_before_pacing() {
        let mut credit = DisplayCredit::new(1);
        credit.note_output(0.0, PERIOD_MS, OPENING, 0);
        credit.note_state_seq(40);
        credit.note_acknowledged(1, 40);
        assert!(!credit.run_is_free(100.0, PERIOD_MS));
        credit.admit_state(1, 41, true);
        credit.bootstrap(1);
        credit.note_state_seq(42);
        credit.note_acknowledged(1, 41);
        assert!(credit.run_is_free(100.0, PERIOD_MS));
        credit.note_acknowledged(1, 42);
        assert!(!credit.run_is_free(100.0, PERIOD_MS));
    }

    #[test]
    fn a_new_generation_forgets_every_old_serial_but_not_output_timing() {
        let mut credit = DisplayCredit::new(1);
        credit.note_output(10.0, PERIOD_MS, OPENING, 0);
        credit.observe_grant(1, 9, false, true);
        credit.admit_state(1, 1, false);
        credit.admit_state(1, 2, false);
        assert_eq!(
            credit.admission(2, false, false, true, false),
            DisplayAdmission::State
        );
        assert_eq!((credit.granted(), credit.consumed()), (1, 0));
        assert!(credit.run_is_free(12.0, PERIOD_MS));
        // A late ACK of the old generation carries a serial the new one has
        // not issued; it is folded into the new sequence only if plausible.
        assert!(!credit.observe_grant(2, 400, false, true));
    }

    #[test]
    fn grants_are_cumulative_and_duplicates_mint_nothing() {
        let mut credit = DisplayCredit::new(1);
        assert!(credit.observe_grant(1, 4, false, true));
        assert!(!credit.observe_grant(1, 4, false, true));
        assert!(!credit.observe_grant(1, 3, false, true));
        for expected in 1..=4 {
            let stamp = credit.admit_state(1, expected, false);
            assert_eq!(stamp.serial, expected);
            assert_eq!(stamp.limited, expected == 4);
        }
        assert!(!credit.available(1));
    }

    #[test]
    fn a_grant_beyond_the_window_is_malformed() {
        let mut credit = DisplayCredit::new(1);
        assert!(!credit.observe_grant(1, DISPLAY_DEMAND_MAX_WINDOW + 1, false, true));
        assert!(credit.observe_grant(1, DISPLAY_DEMAND_MAX_WINDOW, false, true));
    }

    #[test]
    fn only_a_grant_that_found_the_peer_waiting_is_prompt() {
        let mut credit = DisplayCredit::new(1);
        credit.admit_state(1, 1, false);
        // Waiting with nothing banked: the next state measures the loop.
        credit.observe_grant(1, 2, true, true);
        assert!(credit.admit_state(1, 2, false).prompt);
        // Banked credit when the grant lands: the state that later consumes
        // the older banked grant must not claim this arrival.
        credit.observe_grant(1, 4, false, true);
        credit.observe_grant(1, 5, true, true);
        assert!(!credit.admit_state(1, 3, false).prompt);
        // An idle flush clears a pending sample.
        credit.admit_state(1, 4, false);
        credit.admit_state(1, 5, false);
        credit.observe_grant(1, 6, true, true);
        credit.note_idle();
        assert!(!credit.admit_state(1, 6, false).prompt);
        // A peer completing an open clipped state was not waiting on a grant.
        credit.note_open_state(1, DisplayAdmission::State, true, true);
        credit.observe_grant(1, 7, true, true);
        assert_eq!(
            credit.admission(1, false, false, true, false),
            DisplayAdmission::State,
            "a closed END clears the open state"
        );
        assert!(!credit.admit_state(1, 7, false).prompt);
    }

    #[test]
    fn a_refused_state_returns_its_grant_and_its_sample_once() {
        let mut credit = DisplayCredit::new(1);
        credit.admit_state(1, 1, false);
        credit.observe_grant(1, 2, true, true);
        let stamp = credit.admit_state(1, 2, false);
        assert!(stamp.prompt);
        credit.refund(1, DisplayAdmission::State, stamp);
        assert!(credit.available(1));
        credit.refund(1, DisplayAdmission::State, stamp);
        assert_eq!(credit.consumed(), 1);
        assert!(credit.admit_state(1, 2, false).prompt, "the sample survives the refund");
        // A refund from a fenced generation is ignored.
        credit.observe_grant(1, 3, false, true);
        let stamp = credit.admit_state(1, 3, false);
        credit.refund(2, DisplayAdmission::State, stamp);
        assert_eq!(credit.consumed(), 3);
    }

    #[test]
    fn a_clipped_state_continues_without_a_grant_until_its_end() {
        let mut credit = DisplayCredit::new(1);
        credit.admit_state(1, 40, false);
        credit.note_open_state(1, DisplayAdmission::State, true, true);
        assert_eq!(
            credit.admission(1, false, false, true, true),
            DisplayAdmission::Continuation {
                state_first_seq: 40
            }
        );
        assert!(!credit.is_blocked(1, false, true, true));
        credit.note_open_state(
            1,
            DisplayAdmission::Continuation {
                state_first_seq: 40,
            },
            false,
            false,
        );
        assert_eq!(
            credit.admission(1, false, false, true, false),
            DisplayAdmission::Repair
        );
    }

    #[test]
    fn an_end_recovered_elsewhere_closes_the_open_state() {
        let mut credit = DisplayCredit::new(1);
        credit.admit_state(1, 40, false);
        credit.note_open_state(1, DisplayAdmission::State, true, true);
        // The END obligation cleared without an END burst of this peer's own.
        assert_eq!(
            credit.admission(1, false, false, true, false),
            DisplayAdmission::Repair
        );
        assert!(credit.is_blocked(1, false, true, false));
    }

    #[test]
    fn exempt_and_repair_bursts_never_open_a_state() {
        let mut credit = DisplayCredit::new(1);
        credit.admit_state(1, 40, false);
        credit.note_open_state(1, DisplayAdmission::Repair, true, true);
        assert_eq!(
            credit.admission(1, false, false, true, true),
            DisplayAdmission::Repair
        );
        credit.note_open_state(1, DisplayAdmission::Exempt, true, true);
        assert_eq!(
            credit.admission(1, false, false, true, true),
            DisplayAdmission::Repair
        );
    }

    #[test]
    fn exempt_frames_repeat_the_newest_serial() {
        let mut credit = DisplayCredit::new(1);
        credit.observe_grant(1, 3, false, true);
        credit.admit_state(1, 1, false);
        assert_eq!(
            credit.exempt_stamp(1, false),
            DemandStamp {
                serial: 1,
                limited: false,
                prompt: false,
                awaits_grant: false,
            }
        );
        credit.admit_state(1, 2, false);
        credit.admit_state(1, 3, false);
        assert_eq!(credit.exempt_stamp(1, false).serial, 3);
        assert!(credit.exempt_stamp(1, false).limited);
    }

    #[test]
    fn bootstrap_grants_exactly_one_state_past_the_newest_admission() {
        let mut credit = DisplayCredit::new(1);
        credit.observe_grant(1, 2, false, true);
        credit.admit_state(1, 1, false);
        credit.admit_state(1, 2, false);
        credit.bootstrap(1);
        assert_eq!(credit.admit_state(1, 3, false).serial, 3);
        assert!(!credit.available(1));
        // Bootstrap never lowers credit the browser already granted.
        credit.observe_grant(1, 9, false, true);
        credit.bootstrap(1);
        assert_eq!(credit.granted(), 9);
    }

    #[test]
    fn only_a_paced_run_with_nothing_banked_awaits_a_grant() {
        let mut credit = DisplayCredit::new(1);
        credit.observe_grant(1, 3, false, true);
        let mut now = 0.0;
        credit.note_output(now, PERIOD_MS, OPENING, 0);
        credit.note_state_seq(1);
        // Free: the run is younger than a frame and nothing of it was seen.
        assert!(!credit.awaits_grant(1, now, PERIOD_MS));
        let free = credit.admit_state(1, 1, false);
        assert!(!free.awaits_grant, "a free state is followed as produced");
        credit.note_acknowledged(1, 1);
        while now < 2.0 * PERIOD_MS {
            now += 1.0;
            credit.note_output(now, PERIOD_MS, OPENING, 0);
        }
        assert!(!credit.run_is_free(now, PERIOD_MS));
        // Paced, but a grant is still banked: the next state may leave at once.
        assert!(!credit.awaits_grant(1, now, PERIOD_MS));
        let banked = credit.admit_state(1, 2, true);
        assert!(!banked.limited && !banked.awaits_grant);
        let last = credit.admit_state(1, 3, true);
        assert!(last.limited && last.awaits_grant);
        assert!(credit.awaits_grant(1, now, PERIOD_MS));
        // Grant-exempt work in the same run carries the same fact.
        assert!(credit.exempt_stamp(1, true).awaits_grant);
        assert!(!credit.exempt_stamp(1, false).awaits_grant);
        // A grant landing before the send settles it the other way.
        credit.observe_grant(1, 4, true, true);
        assert!(!credit.awaits_grant(1, now, PERIOD_MS));
        // A generation this record has not synced to opens with its implicit
        // grant, and a bootstrap banks one: neither awaits.
        assert!(!credit.awaits_grant(2, now, PERIOD_MS));
        credit.admit_state(1, 4, true);
        assert!(credit.awaits_grant(1, now, PERIOD_MS));
        credit.bootstrap(1);
        assert!(!credit.awaits_grant(1, now, PERIOD_MS));
    }

    #[test]
    fn every_key_gets_its_echo_out_at_once() {
        let mut credit = DisplayCredit::new(1);
        let mut left = 0;
        // Nine keys written together, their echoes read a millisecond apart.
        for ms in 0..12u32 {
            let input_seq = if ms < 3 { 1 } else { 10 };
            credit.note_output(f64::from(ms), PERIOD_MS, OPENING, input_seq);
            let admission = turn(&mut credit, f64::from(ms), ms + 1);
            assert_eq!(admission != DisplayAdmission::Repair, ms != 2, "{ms} ms");
            left += u32::from(admission != DisplayAdmission::Repair);
        }
        assert_eq!(left, 11);
        // Keys do not add up over runs, and with none the period holds again.
        credit.note_output(12.0, PERIOD_MS, OPENING, 10);
        assert_eq!(turn(&mut credit, 12.0, 20), DisplayAdmission::Free);
        credit.note_output(13.0, PERIOD_MS, OPENING, 10);
        assert_eq!(turn(&mut credit, 13.0, 21), DisplayAdmission::Repair);
    }

    #[test]
    fn a_grant_whose_state_waits_for_its_period_is_not_prompt() {
        let mut credit = DisplayCredit::new(1);
        credit.admit_state(1, 1, true);
        credit.observe_grant(1, 3, true, false);
        assert!(!credit.admit_state(1, 2, true).prompt);
        credit.admit_state(1, 3, true);
        // The last grant is spent at once, whatever the period.
        credit.observe_grant(1, 4, true, false);
        assert!(credit.admit_state(1, 4, true).prompt);
        // A second one that makes the state wait after all takes the sample back.
        credit.observe_grant(1, 5, true, false);
        credit.observe_grant(1, 6, true, false);
        assert!(!credit.admit_state(1, 5, true).prompt);
    }

    #[test]
    fn the_first_key_after_a_resume_is_one_key() {
        let mut credit = DisplayCredit::new(1);
        for (ms, input_seq) in [(0u32, 5_000), (1, 0), (2, 0)] {
            credit.note_output(f64::from(ms), PERIOD_MS, OPENING, input_seq);
            turn(&mut credit, f64::from(ms), ms + 1);
        }
        let mut sent = 0;
        for ms in 3..15u32 {
            credit.note_output(f64::from(ms), PERIOD_MS, OPENING, 5_001);
            sent += u32::from(turn(&mut credit, f64::from(ms), ms + 1) != DisplayAdmission::Repair);
        }
        assert_eq!(sent, OPENING);
    }
}
