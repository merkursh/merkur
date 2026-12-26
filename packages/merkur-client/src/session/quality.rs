//! Diagnostic measurements only; no sample below authorizes recovery.
use crate::liveness::PathKind;
use serde::Serialize;
use std::collections::VecDeque;

#[derive(Default)]
pub(super) struct Quality {
    path: Option<PathKind>,
    samples: VecDeque<(u64, f64)>,
    latest_rtt: Option<f64>,
    rtt_revision: u32,
    /// The heartbeat's steady tick fired and no round trip has arrived since.
    ticked: bool,
    steady_seq: u32,
    ack_local: u32,
    ack_at: u64,
    sent_local: u32,
    sent_at: u64,
    input_ack: Option<f64>,
    input_sample_seq: u32,
    resync_at: Option<u64>,
    resync_count: u32,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub rtt_ms: Option<f64>,
    pub network_rtt_ms: Option<f64>,
    pub input_ack_rtt_ms: Option<f64>,
    pub input_ack_ms: Option<f64>,
    pub input_ack_seq: u32,
    pub resync_count: u32,
    pub degraded: bool,
    /// Counts the first round trip after each steady heartbeat tick. Answered
    /// input is a round trip too, so they arrive at the pace of typing;
    /// this advances at the heartbeat's, and what a host sends elsewhere per
    /// sample (the link report) follows it instead.
    pub steady_seq: u32,
}
impl Quality {
    pub(super) fn path(&mut self, path: PathKind) {
        if self.path != Some(path) {
            self.path = Some(path);
            self.samples.clear();
        }
    }
    /// A round trip to show, which no floor is taken from: a host times input when its write
    /// settles, so a sample can read low, and a minimum would keep it.
    pub(super) fn read_out(&mut self, path: PathKind, sample: f64) {
        self.path(path);
        self.latest_rtt = Some(sample);
        self.rtt_revision = self.rtt_revision.wrapping_add(1);
        if std::mem::take(&mut self.ticked) {
            self.steady_seq = self.steady_seq.wrapping_add(1);
        }
    }
    pub(super) fn rtt(&mut self, now: u64, path: PathKind, sample: f64) {
        self.read_out(path, sample);
        while self
            .samples
            .front()
            .is_some_and(|(at, _)| *at < now.saturating_sub(8_000))
        {
            self.samples.pop_front();
        }
        self.samples.push_back((now, sample));
    }
    pub(super) fn floor(&self, path: PathKind) -> Option<f64> {
        (self.path == Some(path))
            .then(|| self.samples.iter().map(|(_, rtt)| *rtt).reduce(f64::min))
            .flatten()
    }
    /// The heartbeat's steady tick: the next round trip is the steady one.
    pub(super) fn tick(&mut self) {
        self.ticked = true;
    }
    pub(super) fn rtt_revision(&self) -> u32 {
        self.rtt_revision
    }
    pub(super) fn acknowledged(&mut self, now: u64, local: u32) {
        self.ack_local = local;
        self.ack_at = now;
    }
    pub(super) fn sent(&mut self, now: u64, local: u32) {
        self.sent_local = local;
        self.sent_at = now;
    }
    pub(super) fn ack_projection(&self) -> (u32, u64) {
        (self.ack_local, self.ack_at)
    }
    pub(super) fn sent_projection(&self) -> (u32, u64) {
        (self.sent_local, self.sent_at)
    }
    pub(super) fn input_ack(&mut self, sample: f64) {
        self.input_ack = Some(sample);
        self.input_sample_seq = self.input_sample_seq.wrapping_add(1);
    }
    pub(super) fn resync(&mut self, now: u64) {
        self.resync_at = Some(now);
        self.resync_count = self.resync_count.saturating_add(1);
    }
    pub(super) fn snapshot(&self, now: u64, input_ack_rtt_ms: Option<f64>) -> Snapshot {
        Snapshot {
            rtt_ms: self.latest_rtt,
            network_rtt_ms: self
                .samples
                .iter()
                .map(|(_, sample)| *sample)
                .reduce(f64::min),
            input_ack_rtt_ms,
            input_ack_ms: self.input_ack,
            input_ack_seq: self.input_sample_seq,
            resync_count: self.resync_count,
            degraded: self
                .resync_at
                .is_some_and(|at| now.saturating_sub(at) < 5_000),
            steady_seq: self.steady_seq,
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn path_changes_clear_floor_and_raw_sample_remains_distinct() {
        let mut quality = Quality::default();
        quality.rtt(0, PathKind::Relay, 20.0);
        quality.rtt(2_000, PathKind::Relay, 100.0);
        quality.read_out(PathKind::Relay, 5.0);
        assert_eq!(quality.snapshot(2_000, None).rtt_ms, Some(5.0));
        quality.rtt(2_000, PathKind::Relay, 100.0);
        let snapshot = quality.snapshot(2_000, None);
        assert_eq!(snapshot.rtt_ms, Some(100.0));
        assert_eq!(snapshot.network_rtt_ms, Some(20.0));
        quality.rtt(9_000, PathKind::Relay, 50.0);
        assert_eq!(quality.snapshot(9_000, None).network_rtt_ms, Some(50.0));
        quality.path(PathKind::Direct);
        assert_eq!(quality.snapshot(9_000, None).network_rtt_ms, None);
    }
    #[test]
    fn every_round_trip_is_a_revision_and_only_the_first_after_a_tick_is_steady() {
        let mut quality = Quality::default();
        let steady = |quality: &Quality| quality.snapshot(0, None).steady_seq;
        // Before any tick, and between ticks, pings armed by typing answer:
        // each is told, none is steady.
        for at in [0, 40, 90, 300] {
            quality.rtt(at, PathKind::Relay, 30.0);
        }
        assert_eq!(quality.rtt_revision(), 4);
        assert_eq!(steady(&quality), 0);
        // The tick alone marks nothing: the round trip after it does, once.
        quality.tick();
        assert_eq!(steady(&quality), 0);
        quality.rtt(2_030, PathKind::Relay, 30.0);
        quality.rtt(2_080, PathKind::Relay, 30.0);
        assert_eq!(quality.rtt_revision(), 6);
        assert_eq!(steady(&quality), 1);
        // Two ticks with nothing measured between them are one steady sample.
        quality.tick();
        quality.tick();
        quality.rtt(6_020, PathKind::Relay, 20.0);
        assert_eq!(steady(&quality), 2);
    }
    #[test]
    fn input_samples_and_display_recovery_have_exact_observation_counters() {
        let mut quality = Quality::default();
        quality.input_ack(30.0);
        quality.input_ack(40.0);
        quality.resync(100);
        let snapshot = quality.snapshot(101, Some(32.0));
        assert_eq!(snapshot.input_ack_seq, 2);
        assert_eq!(snapshot.input_ack_ms, Some(40.0));
        assert_eq!(snapshot.input_ack_rtt_ms, Some(32.0));
        assert_eq!(snapshot.resync_count, 1);
        assert!(snapshot.degraded);
        assert!(!quality.snapshot(5_100, None).degraded);
    }
}
