//! The recovery ledger: one outcome per attempt to make the session ready, a
//! rebind on a candidate or a fresh issuance, in the closed vocabulary of
//! `@merkur/shared/recovery-outcome`. Each phase an attempt reaches is
//! published as progress, so a host that loses the session mid-attempt can
//! still close the attempt with what it last knew; the end is published once.
//!
//! An attempt's end reason starts pessimistic and improves with its phase, so
//! an attempt that stops without a stated cause names the step it never left.

use serde::Serialize;

use super::ConnId;

/// What started the recovery an attempt belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RecoveryTrigger {
    /// The session's first connect.
    Initial,
    /// The incumbent's signaling attachment closed.
    EdgeClosed,
    /// The edge closed signaling because the relay's monthly egress budget
    /// is spent.
    EdgeEgressBudget,
    /// The operating system reported a network change.
    ConnectivityHint,
    /// The page came back from the background.
    PageResumed,
    /// The heartbeat ladder lost confidence in the incumbent.
    PongDeadlineLapsed,
    /// A lane sealed its last counter under the session's keys.
    KeysExhausted,
    /// The direct path that carried the session alone, with no edge
    /// attachment joined, closed.
    DirectClosed,
}

/// Which way an attempt tries to make the session ready.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryPath {
    /// A candidate rebinds the lineage with the chaining secret.
    Rebind,
    /// A fresh server issuance and the full handshake.
    Issuance,
}

/// How far an attempt got, in order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryPhase {
    IssuanceRequested,
    Issued,
    /// The signaling dial is open and its routing preface written: a host
    /// writes the preface as it opens the dial.
    PrefaceSent,
    BindingDone,
    AuthQueued,
    AuthWritten,
    SessionReady,
    NoiseEstablished,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryEndReason {
    Authenticated,
    IncumbentProgress,
    OwnerCancelled,
    IssuanceFailed,
    CarrierFailed,
    AuthorizationRejected,
    BindingFailed,
    AuthRejected,
    AuthTimeout,
    SessionReadyFailed,
    RebindRefused,
    CounterpartAbsent,
    RebindFailed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CancellationInitiator {
    None,
    Owner,
    Attempt,
    Incumbent,
}

/// One of an attempt's three edge attachments, as the attempt last saw it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LaneOutcome {
    NotStarted,
    Pending,
    Ready,
    Rejected,
    Closed,
}

/// The attempt's three lanes, in `RecoveryOutcome` order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AttemptLane {
    Signaling,
    Interactive,
    Bulk,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryOutcome {
    pub owner_id: String,
    pub attempt_id: u32,
    pub carrier_id: u64,
    pub issuance_id: String,
    pub session_id: String,
    pub trigger: RecoveryTrigger,
    pub path: RecoveryPath,
    pub phase: RecoveryPhase,
    pub end_reason: RecoveryEndReason,
    pub cancellation_initiator: CancellationInitiator,
    pub duration_ms: u64,
    pub capability_remaining_ms: u64,
    pub retry_index: u32,
    pub backoff_delay_ms: u64,
    pub handshake_admission_ms: u64,
    pub signaling_outcome: LaneOutcome,
    pub interactive_outcome: LaneOutcome,
    pub bulk_outcome: LaneOutcome,
}

/// What an attempt starts from: everything the session knows at that instant.
pub(super) struct AttemptStart<'a> {
    pub path: RecoveryPath,
    pub owner_id: &'a str,
    pub issuance_id: &'a str,
    pub session_id: &'a str,
    pub retry_index: u32,
    pub backoff_delay_ms: u64,
    pub capability_remaining_ms: u64,
}

struct Attempt {
    started_ms: u64,
    lanes: [Option<ConnId>; 3],
    outcome: RecoveryOutcome,
}

/// One publication: the attempt as it stands, and whether it ended.
pub(super) type Publication = (RecoveryOutcome, bool);

pub(super) struct RecoveryLedger {
    trigger: RecoveryTrigger,
    next_attempt: u32,
    open: Option<Attempt>,
}

impl Default for RecoveryLedger {
    fn default() -> Self {
        Self {
            trigger: RecoveryTrigger::Initial,
            next_attempt: 1,
            open: None,
        }
    }
}

impl RecoveryLedger {
    /// What the next attempt is recovering from. An attempt already open
    /// keeps the trigger it started under.
    pub fn trigger(&mut self, trigger: RecoveryTrigger) {
        self.trigger = trigger;
    }

    pub fn is_open(&self, path: RecoveryPath) -> bool {
        self.open
            .as_ref()
            .is_some_and(|attempt| attempt.outcome.path == path)
    }

    /// Open an attempt. One still open is ended first, by the attempt
    /// replacing it.
    pub fn begin(&mut self, now_ms: u64, start: AttemptStart<'_>) -> Vec<Publication> {
        let mut published = Vec::with_capacity(2);
        published.extend(self.end(now_ms, None, CancellationInitiator::Attempt));
        let phase = match start.path {
            RecoveryPath::Issuance => RecoveryPhase::IssuanceRequested,
            // A rebind holds its authorization already: it starts where an
            // issuance stands once the server has answered.
            RecoveryPath::Rebind => RecoveryPhase::Issued,
        };
        let outcome = RecoveryOutcome {
            owner_id: start.owner_id.to_owned(),
            attempt_id: self.next_attempt,
            carrier_id: 0,
            issuance_id: start.issuance_id.to_owned(),
            session_id: start.session_id.to_owned(),
            trigger: self.trigger,
            path: start.path,
            phase,
            end_reason: default_end_reason(phase),
            cancellation_initiator: CancellationInitiator::None,
            duration_ms: 0,
            capability_remaining_ms: start.capability_remaining_ms,
            retry_index: start.retry_index,
            backoff_delay_ms: start.backoff_delay_ms,
            handshake_admission_ms: 0,
            signaling_outcome: LaneOutcome::NotStarted,
            interactive_outcome: LaneOutcome::NotStarted,
            bulk_outcome: LaneOutcome::NotStarted,
        };
        self.next_attempt = self.next_attempt.wrapping_add(1).max(1);
        self.open = Some(Attempt {
            started_ms: now_ms,
            lanes: [None; 3],
            outcome: outcome.clone(),
        });
        published.push((outcome, false));
        published
    }

    /// The server answered the open issuance.
    pub fn issued(
        &mut self,
        now_ms: u64,
        issuance_id: &str,
        session_id: &str,
    ) -> Option<Publication> {
        let attempt = self.open.as_mut()?;
        attempt.outcome.issuance_id = issuance_id.to_owned();
        attempt.outcome.session_id = session_id.to_owned();
        self.phase(now_ms, RecoveryPhase::Issued)
    }

    /// The attempt reached `phase`. A phase never moves backwards.
    pub fn phase(&mut self, now_ms: u64, phase: RecoveryPhase) -> Option<Publication> {
        let attempt = self.open.as_mut()?;
        if phase <= attempt.outcome.phase {
            return None;
        }
        attempt.outcome.phase = phase;
        attempt.outcome.end_reason = default_end_reason(phase);
        attempt.outcome.duration_ms = now_ms.saturating_sub(attempt.started_ms);
        Some((attempt.outcome.clone(), false))
    }

    /// The attempt dialed `conn` for `lane`. Its signaling dial names the
    /// carrier the outcome's lane states and admission wait belong to.
    pub fn dialed(&mut self, conn: ConnId, lane: AttemptLane) {
        let Some(attempt) = self.open.as_mut() else {
            return;
        };
        attempt.lanes[lane as usize] = Some(conn);
        if lane == AttemptLane::Signaling {
            attempt.outcome.carrier_id = conn.0;
        }
        *lane_outcome(&mut attempt.outcome, lane) = LaneOutcome::Pending;
    }

    /// One of the attempt's attachments changed: `conn` is matched against
    /// the lanes it dialed and anything else is not this attempt's.
    pub fn lane(&mut self, conn: ConnId, outcome: LaneOutcome) {
        let Some(attempt) = self.open.as_mut() else {
            return;
        };
        for lane in [
            AttemptLane::Signaling,
            AttemptLane::Interactive,
            AttemptLane::Bulk,
        ] {
            if attempt.lanes[lane as usize] == Some(conn) {
                *lane_outcome(&mut attempt.outcome, lane) = outcome;
            }
        }
    }

    /// How long the host's handshake admission held the attempt's signaling dial.
    pub fn admitted(&mut self, conn: ConnId, waited_ms: u64) {
        if let Some(attempt) = self
            .open
            .as_mut()
            .filter(|attempt| attempt.lanes[AttemptLane::Signaling as usize] == Some(conn))
        {
            attempt.outcome.handshake_admission_ms = waited_ms;
        }
    }

    /// Close the open attempt. `reason` overrides what its phase implies.
    pub fn end(
        &mut self,
        now_ms: u64,
        reason: Option<RecoveryEndReason>,
        initiator: CancellationInitiator,
    ) -> Option<Publication> {
        let mut attempt = self.open.take()?;
        if let Some(reason) = reason {
            attempt.outcome.end_reason = reason;
        }
        if attempt.outcome.end_reason != RecoveryEndReason::Authenticated {
            attempt.outcome.cancellation_initiator = initiator;
        }
        attempt.outcome.duration_ms = now_ms.saturating_sub(attempt.started_ms);
        Some((attempt.outcome, true))
    }

    /// The open attempt reached its last phase: the session is authenticated.
    pub fn authenticated(&mut self, now_ms: u64) -> Vec<Publication> {
        let mut published = Vec::with_capacity(2);
        published.extend(self.phase(now_ms, RecoveryPhase::NoiseEstablished));
        published.extend(self.end(
            now_ms,
            Some(RecoveryEndReason::Authenticated),
            CancellationInitiator::None,
        ));
        published
    }

    /// A fresh connect or a stop: nothing open survives it.
    pub fn reset(&mut self, now_ms: u64, initiator: CancellationInitiator) -> Option<Publication> {
        self.trigger = RecoveryTrigger::Initial;
        self.end(now_ms, Some(RecoveryEndReason::OwnerCancelled), initiator)
    }
}

/// What an attempt that stops in `phase` without a stated cause failed at.
fn default_end_reason(phase: RecoveryPhase) -> RecoveryEndReason {
    match phase {
        RecoveryPhase::IssuanceRequested => RecoveryEndReason::IssuanceFailed,
        RecoveryPhase::PrefaceSent => RecoveryEndReason::BindingFailed,
        RecoveryPhase::SessionReady => RecoveryEndReason::SessionReadyFailed,
        RecoveryPhase::NoiseEstablished => RecoveryEndReason::Authenticated,
        RecoveryPhase::Issued
        | RecoveryPhase::BindingDone
        | RecoveryPhase::AuthQueued
        | RecoveryPhase::AuthWritten => RecoveryEndReason::CarrierFailed,
    }
}

fn lane_outcome(outcome: &mut RecoveryOutcome, lane: AttemptLane) -> &mut LaneOutcome {
    match lane {
        AttemptLane::Signaling => &mut outcome.signaling_outcome,
        AttemptLane::Interactive => &mut outcome.interactive_outcome,
        AttemptLane::Bulk => &mut outcome.bulk_outcome,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn start(path: RecoveryPath) -> AttemptStart<'static> {
        AttemptStart {
            path,
            owner_id: "browser",
            issuance_id: "issuance",
            session_id: "session",
            retry_index: 1,
            backoff_delay_ms: 700,
            capability_remaining_ms: 0,
        }
    }

    #[test]
    fn a_rebind_attempt_names_its_trigger_path_and_phases_until_it_authenticates() {
        let mut ledger = RecoveryLedger::default();
        ledger.trigger(RecoveryTrigger::PageResumed);
        let opened = ledger.begin(1_000, start(RecoveryPath::Rebind));
        assert_eq!(opened.len(), 1);
        assert_eq!(opened[0].0.phase, RecoveryPhase::Issued);
        ledger.dialed(ConnId(7), AttemptLane::Signaling);
        ledger.admitted(ConnId(7), 12);
        ledger.lane(ConnId(7), LaneOutcome::Ready);
        assert!(ledger.phase(1_140, RecoveryPhase::PrefaceSent).is_some());
        assert!(
            ledger.phase(1_100, RecoveryPhase::Issued).is_none(),
            "never backwards"
        );
        let ended = ledger.authenticated(1_400);
        let (outcome, done) = ended.last().cloned().expect("an end");
        assert!(done);
        assert_eq!(outcome.trigger, RecoveryTrigger::PageResumed);
        assert_eq!(outcome.path, RecoveryPath::Rebind);
        assert_eq!(outcome.end_reason, RecoveryEndReason::Authenticated);
        assert_eq!(outcome.cancellation_initiator, CancellationInitiator::None);
        assert_eq!(
            (outcome.carrier_id, outcome.handshake_admission_ms),
            (7, 12)
        );
        assert_eq!(outcome.signaling_outcome, LaneOutcome::Ready);
        assert_eq!(outcome.duration_ms, 400);
        assert_eq!((outcome.retry_index, outcome.backoff_delay_ms), (1, 700));
        assert!(
            ledger
                .end(1_500, None, CancellationInitiator::Attempt)
                .is_none()
        );
    }

    #[test]
    fn an_attempt_that_stops_names_the_phase_it_never_left() {
        let mut ledger = RecoveryLedger::default();
        ledger.begin(0, start(RecoveryPath::Issuance));
        ledger.phase(10, RecoveryPhase::PrefaceSent);
        let (outcome, done) = ledger
            .end(30, None, CancellationInitiator::Attempt)
            .expect("an open attempt");
        assert!(done);
        assert_eq!(outcome.end_reason, RecoveryEndReason::BindingFailed);
        assert_eq!(
            outcome.cancellation_initiator,
            CancellationInitiator::Attempt
        );
    }

    #[test]
    fn a_new_attempt_ends_the_one_it_replaces_and_numbers_itself_next() {
        let mut ledger = RecoveryLedger::default();
        ledger.begin(0, start(RecoveryPath::Rebind));
        let published = ledger.begin(50, start(RecoveryPath::Issuance));
        assert_eq!(published.len(), 2);
        assert!(published[0].1 && published[0].0.attempt_id == 1);
        assert!(!published[1].1 && published[1].0.attempt_id == 2);
    }

    #[test]
    fn the_wire_vocabulary_is_the_shared_one() {
        let mut ledger = RecoveryLedger::default();
        ledger.trigger(RecoveryTrigger::PongDeadlineLapsed);
        let (outcome, _) = ledger.begin(0, start(RecoveryPath::Issuance)).remove(0);
        let json = serde_json::to_value(&outcome).expect("json");
        assert_eq!(json["trigger"], "pong-deadline-lapsed");
        assert_eq!(json["phase"], "issuance_requested");
        assert_eq!(json["endReason"], "issuance_failed");
        assert_eq!(json["cancellationInitiator"], "none");
        assert_eq!(json["signalingOutcome"], "not_started");
        assert_eq!(json["path"], "issuance");
    }
}
