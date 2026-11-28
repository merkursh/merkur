//! Tunnel sessions: what a session is for.

use serde::{Deserialize, Serialize};

pub mod exec;
pub mod flow;

/// What a session is for, stated in the session request and carried to the daemon in the
/// server's authenticated control offer. A `Terminal` session drives the terminal: display,
/// input and geometry. A `Tunnel` session carries only flows (forwarded connections, exec,
/// SSH) and is never sent the display. Both grant the same delegation the same machine, so the
/// purpose authorizes nothing; it only decides which half of the daemon a peer reaches.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionPurpose {
    Terminal,
    Tunnel,
}

/// Resource bound on the flows a daemon holds for one delegation, live and finished; a genesis
/// past it is reset with `Limit`.
pub const MAX_FLOWS_PER_DELEGATION: usize = 1024;

/// The body of [`crate::protocol::MSG_TYPE_TUNNEL_READY`] and
/// [`crate::protocol::MSG_TYPE_FLOW_RELEASE`]: `u16be(count) || u64be(flow)…`, the flow ids
/// strictly ascending, so a set has one spelling, and at most [`MAX_FLOWS_PER_DELEGATION`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FlowSet(Vec<u64>);

impl FlowSet {
    /// The set of `flows`, or `None` past the bound.
    pub fn new(mut flows: Vec<u64>) -> Option<Self> {
        flows.sort_unstable();
        flows.dedup();
        (flows.len() <= MAX_FLOWS_PER_DELEGATION).then_some(Self(flows))
    }

    pub fn flows(&self) -> &[u64] {
        &self.0
    }

    pub fn contains(&self, flow: u64) -> bool {
        self.0.binary_search(&flow).is_ok()
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut body = Vec::with_capacity(2 + 8 * self.0.len());
        let count = u16::try_from(self.0.len()).unwrap_or(u16::MAX);
        body.extend_from_slice(&count.to_be_bytes());
        for flow in self.0.iter().take(usize::from(count)) {
            body.extend_from_slice(&flow.to_be_bytes());
        }
        body
    }

    pub fn parse(body: &[u8]) -> Option<Self> {
        let (count, mut rest) = body.split_first_chunk::<2>()?;
        let count = usize::from(u16::from_be_bytes(*count));
        if count > MAX_FLOWS_PER_DELEGATION || rest.len() != 8 * count {
            return None;
        }
        let mut flows = Vec::with_capacity(count);
        while let Some((flow, after)) = rest.split_first_chunk::<8>() {
            let flow = u64::from_be_bytes(*flow);
            if flows.last().is_some_and(|last| *last >= flow) {
                return None;
            }
            flows.push(flow);
            rest = after;
        }
        Some(Self(flows))
    }
}

/// The body of [`crate::protocol::MSG_TYPE_TUNNEL_READY`]: `u64be(highest) || flow_set`. The
/// daemon has created no flow above `highest` for the delegation, so a client allocates every new
/// flow id above it; `held` names every flow the daemon holds for it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TunnelReady {
    pub highest: u64,
    pub held: FlowSet,
}

impl TunnelReady {
    pub fn encode(&self) -> Vec<u8> {
        let mut body = self.highest.to_be_bytes().to_vec();
        body.extend_from_slice(&self.held.encode());
        body
    }

    pub fn parse(body: &[u8]) -> Option<Self> {
        let (highest, held) = body.split_first_chunk::<8>()?;
        let held = FlowSet::parse(held)?;
        let highest = u64::from_be_bytes(*highest);
        // The daemon holds only flows it created.
        held.flows()
            .last()
            .is_none_or(|last| *last <= highest)
            .then_some(Self { highest, held })
    }
}

/// The flow ids a daemon has created for one delegation, as an admission window: a genesis is
/// one only if its id is above the floor, `highest` less [`MAX_FLOWS_PER_DELEGATION`], and was
/// never created. Flows opened together arrive in any order, and a client keeps at most that many
/// unacknowledged geneses in flight, so every one of them lies inside the window.
#[derive(Clone, Debug, Default)]
pub struct CreatedFlows {
    highest: u64,
    /// Bit `i` of word `w` is id `highest - (64 * w + i)`.
    seen: [u64; MAX_FLOWS_PER_DELEGATION / 64],
}

impl CreatedFlows {
    /// The highest id created, which `TUNNEL_READY` carries.
    pub fn highest(&self) -> u64 {
        self.highest
    }

    /// Admits `flow` as a genesis once: `false` for an id at or below the floor, or one already
    /// created. A genesis the daemon refuses still counts, so a resend of it is not one.
    pub fn admit(&mut self, flow: u64) -> bool {
        if flow == 0 {
            return false;
        }
        if flow > self.highest {
            self.slide(flow - self.highest);
            self.highest = flow;
            self.mark(0);
            return true;
        }
        let behind = self.highest - flow;
        if behind >= MAX_FLOWS_PER_DELEGATION as u64 {
            return false;
        }
        let Ok(behind) = usize::try_from(behind) else {
            return false;
        };
        if self.marked(behind) {
            return false;
        }
        self.mark(behind);
        true
    }

    fn marked(&self, behind: usize) -> bool {
        self.seen
            .get(behind / 64)
            .is_some_and(|word| word & (1 << (behind % 64)) != 0)
    }

    fn mark(&mut self, behind: usize) {
        if let Some(word) = self.seen.get_mut(behind / 64) {
            *word |= 1 << (behind % 64);
        }
    }

    /// Ages every mark by `by` ids.
    fn slide(&mut self, by: u64) {
        let Ok(by) = usize::try_from(by) else {
            self.seen = [0; MAX_FLOWS_PER_DELEGATION / 64];
            return;
        };
        if by >= MAX_FLOWS_PER_DELEGATION {
            self.seen = [0; MAX_FLOWS_PER_DELEGATION / 64];
            return;
        }
        let (words, bits) = (by / 64, by % 64);
        for index in (0..self.seen.len()).rev() {
            let from = index.checked_sub(words);
            let high = from
                .and_then(|from| self.seen.get(from))
                .copied()
                .unwrap_or(0);
            let low = from
                .and_then(|from| from.checked_sub(1))
                .and_then(|from| self.seen.get(from))
                .copied()
                .unwrap_or(0);
            let shifted = if bits == 0 {
                high
            } else {
                (high << bits) | (low >> (64 - bits))
            };
            if let Some(word) = self.seen.get_mut(index) {
                *word = shifted;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{CreatedFlows, FlowSet, MAX_FLOWS_PER_DELEGATION, SessionPurpose, TunnelReady};

    #[test]
    fn flows_opened_together_are_created_once_in_any_order() {
        let mut created = CreatedFlows::default();
        assert!(created.admit(52), "the later one arrives first");
        assert!(created.admit(51));
        assert!(!created.admit(51), "a resend of a created genesis");
        assert!(!created.admit(52));
        assert!(!created.admit(0));
        assert_eq!(created.highest(), 52);
        let window = MAX_FLOWS_PER_DELEGATION as u64;
        assert!(created.admit(52 + window - 1));
        assert!(created.admit(53), "still inside the window");
        assert!(
            !created.admit(51),
            "created, and remembered across the slide"
        );
        assert!(!created.admit(52 + window - 1 - window), "at the floor");
    }

    #[test]
    fn the_window_remembers_exactly_what_it_created_across_any_slide() {
        let mut created = CreatedFlows::default();
        let mut reference = std::collections::BTreeSet::new();
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        for _ in 0..200_000 {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let highest = created.highest();
            let flow = match state % 4 {
                0 => highest + 1 + state % 3000,
                _ => highest.saturating_sub(state % 1100).max(1),
            };
            let floor = highest.saturating_sub(MAX_FLOWS_PER_DELEGATION as u64);
            let expected = flow > floor && !reference.contains(&flow);
            assert_eq!(
                created.admit(flow),
                expected,
                "flow {flow} at highest {highest}"
            );
            if expected {
                reference.insert(flow);
            }
        }
    }

    #[test]
    fn tunnel_ready_names_the_highest_flow_and_holds_none_above_it() {
        let ready = TunnelReady {
            highest: 40,
            held: FlowSet::new(vec![7, 40]).unwrap(),
        };
        assert_eq!(TunnelReady::parse(&ready.encode()), Some(ready));
        let above = TunnelReady {
            highest: 39,
            held: FlowSet::new(vec![40]).unwrap(),
        };
        assert_eq!(TunnelReady::parse(&above.encode()), None);
        assert_eq!(TunnelReady::parse(&[0; 7]), None);
    }

    #[test]
    fn a_flow_set_has_one_spelling_and_a_bound() {
        let set = FlowSet::new(vec![9, 3, 3, u64::MAX]).unwrap();
        assert_eq!(set.flows(), [3, 9, u64::MAX]);
        let body = set.encode();
        assert_eq!(body.len(), 2 + 3 * 8);
        assert_eq!(FlowSet::parse(&body), Some(set));
        assert_eq!(FlowSet::parse(&[0, 0]), Some(FlowSet::default()));
        let mut descending = vec![0, 2];
        descending.extend_from_slice(&9_u64.to_be_bytes());
        descending.extend_from_slice(&3_u64.to_be_bytes());
        assert_eq!(FlowSet::parse(&descending), None, "out of order");
        let mut repeated = vec![0, 2];
        repeated.extend_from_slice(&3_u64.to_be_bytes());
        repeated.extend_from_slice(&3_u64.to_be_bytes());
        assert_eq!(FlowSet::parse(&repeated), None, "a repeat");
        assert_eq!(FlowSet::parse(&[0, 1, 0]), None, "short");
        assert_eq!(FlowSet::parse(&[]), None);
        let over = u16::try_from(MAX_FLOWS_PER_DELEGATION + 1).unwrap();
        let mut too_many = over.to_be_bytes().to_vec();
        too_many.resize(2 + 8 * usize::from(over), 0);
        assert_eq!(FlowSet::parse(&too_many), None, "past the bound");
        assert_eq!(
            FlowSet::new((0..=MAX_FLOWS_PER_DELEGATION as u64).collect()),
            None
        );
    }

    #[test]
    fn the_purpose_has_one_spelling_on_every_wire() {
        for (purpose, text) in [
            (SessionPurpose::Terminal, "\"terminal\""),
            (SessionPurpose::Tunnel, "\"tunnel\""),
        ] {
            assert_eq!(serde_json::to_string(&purpose).ok().as_deref(), Some(text));
            assert_eq!(
                serde_json::from_str::<SessionPurpose>(text).ok(),
                Some(purpose)
            );
        }
        assert!(serde_json::from_str::<SessionPurpose>("\"Terminal\"").is_err());
    }
}
