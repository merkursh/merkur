//! Whether a steady ping can be left out while other traffic proves the path: the real ladder and
//! the real floors, clocked by a recording's keys and output, with the path cut at every instant.
//! `experiments/small-updates/HEARTBEATS.md` holds the result.

use std::collections::{BTreeMap, VecDeque};

use super::super::path_selection::{FLOOR_WINDOW_MS, Selection};
use super::HEARTBEAT_INTERVAL_MS;
use crate::liveness::{Heartbeat, LivenessLink, PathKind, Verdict};

const ONE_WAY_MS: u64 = 37;
/// Between the instants at which the path is cut: prime, so it meets every phase of the tick.
const CUT_STEP_MS: usize = 7;

/// When a steady ping is left out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Rule {
    /// Never: the shipped heartbeat.
    Today,
    /// At a tick, when what left since the last tick was answered.
    SkipTick,
    /// The period restarts when what proved the path left the browser.
    RestartPeriod,
    /// At a tick, when input is out whose deadline is no later than the ping's own.
    InputOutstanding,
}

#[derive(Clone, Copy, Debug)]
enum Event {
    Key,
    /// An answer to input that left at the instant.
    InputAnswer(u64),
    /// The program wrote, and the daemon sends a frame.
    Output,
    /// A frame arrives, coded against what the browser acknowledged at the instant.
    Frame(Option<u64>),
    /// The browser's acknowledgement arrives, which left at the instant.
    Ack(u64),
    Pong(u64),
}

#[derive(Default)]
struct Link {
    pings: Vec<u64>,
    sent: u32,
    acked: u32,
}

impl LivenessLink for Link {
    fn control_open(&self) -> bool {
        true
    }
    fn send_ping(&mut self, token: u64) -> bool {
        self.pings.push(token);
        true
    }
    fn progress_seq(&self) -> u32 {
        self.acked
    }
    fn emit_top_seq(&self) -> u32 {
        self.sent
    }
}

#[derive(Default)]
struct Run {
    /// Steady ticks that sent a ping, and that sent none.
    pinged: usize,
    skipped: usize,
    /// When the ladder lapsed, and when its probe did, after the cut.
    escalated_ms: Option<u64>,
    failed_ms: Option<u64>,
    /// When each pong gave the floor a sample, and the floor after it.
    floors: Vec<(u64, u64)>,
}

struct Browser {
    rule: Rule,
    cut_ms: u64,
    /// The path's one way from the instant on, for a route that slows.
    slows: Option<(u64, u64)>,
    heartbeat: Heartbeat,
    link: Link,
    floors: Selection,
    due: BTreeMap<u64, VecDeque<Event>>,
    /// The newest instant something left the browser that an answer has since proved arrived.
    proven_ms: u64,
    last_tick_ms: u64,
    /// The newest acknowledgement the daemon has.
    daemon_acked_ms: Option<u64>,
    outstanding: VecDeque<u64>,
    run: Run,
}

impl Browser {
    fn one_way(&self, at_ms: u64) -> u64 {
        match self.slows {
            Some((from_ms, one_way_ms)) if at_ms >= from_ms => one_way_ms,
            _ => ONE_WAY_MS,
        }
    }

    /// What is still under way when the path is cut is lost with it.
    fn deliver(&mut self, at_ms: u64, event: Event) {
        if at_ms <= self.cut_ms {
            self.due.entry(at_ms).or_default().push_back(event);
        }
    }

    fn answered_pings(&mut self, now_ms: u64) {
        let answer_ms = now_ms + 2 * self.one_way(now_ms);
        for token in std::mem::take(&mut self.link.pings) {
            self.deliver(answer_ms, Event::Pong(token));
        }
    }

    fn verdicts(&mut self, now_ms: u64) {
        while let Some(verdict) = self.heartbeat.poll_verdict() {
            match verdict {
                Verdict::Escalated => {
                    assert!(now_ms > self.cut_ms, "a live path was doubted");
                    self.run.escalated_ms.get_or_insert(now_ms - self.cut_ms);
                }
                Verdict::Failed => {
                    self.run.failed_ms.get_or_insert(now_ms - self.cut_ms);
                }
                Verdict::Progress => {}
            }
        }
    }

    fn on_event(&mut self, now_ms: u64, event: Event) {
        match event {
            Event::Key => {
                self.link.sent += 1;
                self.outstanding.push_back(now_ms);
                self.heartbeat.arm_on_emit(now_ms, &self.link);
                self.deliver(
                    now_ms + 2 * self.one_way(now_ms),
                    Event::InputAnswer(now_ms),
                );
            }
            Event::InputAnswer(sent_ms) => {
                self.outstanding.pop_front();
                self.heartbeat.record_input_ack_proof(self.link.acked + 1);
                self.link.acked += 1;
                self.heartbeat.observe_input_rtt(now_ms - sent_ms);
                self.prove(sent_ms);
            }
            Event::Output => {
                let acked = self.daemon_acked_ms;
                self.deliver(now_ms + self.one_way(now_ms), Event::Frame(acked));
            }
            Event::Frame(acked) => {
                self.deliver(now_ms + self.one_way(now_ms), Event::Ack(now_ms));
                if let Some(sent_ms) = acked {
                    self.prove(sent_ms);
                }
            }
            Event::Ack(sent_ms) => self.daemon_acked_ms = Some(sent_ms),
            Event::Pong(token) => {
                let sample = self
                    .heartbeat
                    .resolve_pong_rtt(token, PathKind::Relay, now_ms);
                if let Some(rtt_ms) = sample {
                    self.floors.observe(PathKind::Relay, now_ms, rtt_ms);
                    let floor_ms = self.floors.floor_ms(PathKind::Relay).expect("measured");
                    self.run.floors.push((now_ms, floor_ms));
                }
                self.heartbeat.record_pong_proof();
            }
        }
    }

    fn prove(&mut self, sent_ms: u64) {
        self.proven_ms = self.proven_ms.max(sent_ms);
        if self.rule == Rule::RestartPeriod {
            let next_ms = self.heartbeat.next_tick().expect("started");
            self.heartbeat
                .defer_tick(next_ms.max(self.proven_ms + HEARTBEAT_INTERVAL_MS));
        }
    }

    fn on_timeout(&mut self, now_ms: u64) {
        let ticks = self.heartbeat.next_tick() == Some(now_ms);
        if ticks {
            let skips = match self.rule {
                Rule::Today | Rule::RestartPeriod => false,
                Rule::SkipTick => self.proven_ms > self.last_tick_ms,
                Rule::InputOutstanding => !self.outstanding.is_empty(),
            };
            self.last_tick_ms = now_ms;
            if skips {
                self.run.skipped += 1;
                self.heartbeat.defer_tick(now_ms + HEARTBEAT_INTERVAL_MS);
                // The ladder may be due at the same instant.
                if self.heartbeat.next_deadline() != Some(now_ms) {
                    return;
                }
            } else {
                self.run.pinged += 1;
            }
        }
        self.heartbeat.handle_timeout(now_ms, &mut self.link);
    }
}

fn run(
    rule: Rule,
    events: &[(u64, Event)],
    cut_ms: u64,
    end_ms: u64,
    slows: Option<(u64, u64)>,
) -> Run {
    let mut browser = Browser {
        rule,
        cut_ms,
        slows,
        heartbeat: Heartbeat::new(HEARTBEAT_INTERVAL_MS),
        link: Link::default(),
        floors: Selection::default(),
        due: BTreeMap::new(),
        proven_ms: 0,
        last_tick_ms: 0,
        daemon_acked_ms: None,
        outstanding: VecDeque::new(),
        run: Run::default(),
    };
    browser.floors.register(PathKind::Relay);
    for &(at_ms, event) in events {
        // Keys go on being typed into a dead path; its output stays on the daemon.
        if matches!(event, Event::Key) || at_ms <= cut_ms {
            browser.due.entry(at_ms).or_default().push_back(event);
        }
    }
    browser.heartbeat.start(0, &mut browser.link);
    browser.answered_pings(0);
    loop {
        let event_ms = browser.due.keys().next().copied();
        let timer_ms = browser.heartbeat.next_deadline();
        let Some(now_ms) = event_ms.into_iter().chain(timer_ms).min() else {
            break;
        };
        if now_ms > end_ms || browser.run.failed_ms.is_some() {
            break;
        }
        // What arrives at an instant is read before a deadline of that instant.
        if event_ms == Some(now_ms) {
            for event in browser.due.remove(&now_ms).expect("the first instant") {
                browser.on_event(now_ms, event);
            }
        } else {
            browser.on_timeout(now_ms);
        }
        browser.answered_pings(now_ms);
        browser.verdicts(now_ms);
    }
    browser.run
}

/// A recording's instants, in whole milliseconds, one per `event` it holds.
fn instants(name: &str, event: Event) -> Vec<(u64, Event)> {
    let dir = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../experiments/small-updates/recordings/"
    );
    let data = std::fs::read(format!("{dir}{name}")).expect("a recording");
    let (mut at, mut out) = (10, Vec::new());
    while at < data.len() {
        let at_us = u64::from_le_bytes(data[at..at + 8].try_into().expect("eight bytes"));
        let len = u32::from_le_bytes(data[at + 8..at + 12].try_into().expect("four bytes"));
        out.push((at_us / 1_000 + 1, event));
        at += 12 + len as usize;
    }
    out
}

fn percentile(sorted: &[u64], part: f64) -> u64 {
    sorted[((sorted.len() - 1) as f64 * part).round() as usize]
}

#[test]
#[ignore = "an experiment over the recordings; prints its table"]
fn heartbeat_skip_experiment() {
    const RULES: [Rule; 4] = [
        Rule::Today,
        Rule::SkipTick,
        Rule::RestartPeriod,
        Rule::InputOutstanding,
    ];
    let scenarios = [
        ("typing", instants("bash-typing-120x40.keys", Event::Key)),
        (
            "output only",
            instants("spinner-120x40.mzpty", Event::Output),
        ),
        ("idle", Vec::new()),
    ];
    for (name, events) in &scenarios {
        let last_ms = events.last().map_or(40_000, |event| event.0);
        let detect = |rule, cut_ms| {
            let run = run(rule, events, cut_ms, cut_ms + 60_000, None);
            (
                run.escalated_ms.expect("the cut is noticed"),
                run.failed_ms.expect("the cut is proven"),
            )
        };
        let cuts = || (3_000..last_ms).step_by(CUT_STEP_MS);
        let today: Vec<_> = cuts().map(|cut_ms| detect(Rule::Today, cut_ms)).collect();
        for rule in RULES {
            let whole = run(rule, events, u64::MAX, last_ms, None);
            let found: Vec<_> = cuts().map(|cut_ms| detect(rule, cut_ms)).collect();
            let mut noticed: Vec<_> = found.iter().map(|found| found.0).collect();
            let mean = noticed.iter().sum::<u64>() as f64 / noticed.len() as f64;
            let late: Vec<_> = found
                .iter()
                .zip(&today)
                .filter_map(|(found, today)| found.0.checked_sub(today.0).filter(|by| *by > 0))
                .collect();
            let failed_max = found.iter().map(|found| found.1).max().expect("cuts");
            // How long the floor went without a sample, and the fewest samples in its window.
            let gap_ms = whole
                .floors
                .windows(2)
                .map(|pair| pair[1].0 - pair[0].0)
                .chain([last_ms - whole.floors.last().map_or(0, |floor| floor.0)])
                .max()
                .expect("a gap");
            let fewest = (FLOOR_WINDOW_MS..last_ms)
                .step_by(100)
                .map(|now_ms| {
                    let window = now_ms - FLOOR_WINDOW_MS..=now_ms;
                    whole
                        .floors
                        .iter()
                        .filter(|floor| window.contains(&floor.0))
                        .count()
                })
                .min()
                .expect("a window");
            // The route slows from 74 to 150 ms at a third of the run.
            let slow_ms = last_ms / 3;
            let slowed = run(rule, events, u64::MAX, last_ms, Some((slow_ms, 75)));
            let followed = slowed.floors.iter().find(|floor| floor.1 >= 150);
            noticed.sort_unstable();
            println!(
                "{name} | {rule:?} | pinged {} skipped {} | noticed mean {mean:.0} p50 {} p95 {} max {} | failed max {failed_max} | later than today {} of {} cuts, by at most {} | floor gap {gap_ms} fewest samples {fewest} | floor follows after {:?}",
                whole.pinged,
                whole.skipped,
                percentile(&noticed, 0.5),
                percentile(&noticed, 0.95),
                percentile(&noticed, 1.0),
                late.len(),
                found.len(),
                late.iter().max().unwrap_or(&0),
                followed.map(|floor| floor.0 - slow_ms),
            );
        }
    }
}
