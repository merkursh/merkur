//! One flow's bytes between a local socket and its segments (`session-wire-spec.md` §13), the
//! one implementation both ends of a tunnel session run: the dataplane for the flows a client
//! opens, and the native client for the flows it opens.
//!
//! [`segment`] frames a segment stream. [`run`] drives one flow: it reads the local socket into
//! the flow's items, seals them into the current outbound segment, which follows the flow's
//! [`Route`], and writes what the current inbound segment delivers back to the socket. Who
//! opens a flow, which carrier it follows and which segments reach it are each end's own.

mod carrier;
pub mod client;
pub mod daemon;
pub mod exec;
mod local;
mod pump;
pub mod segment;

pub use carrier::{WINDOW_CEILING, WINDOW_FLOOR};
pub use local::TcpLocal;
pub use pump::{
    Budget, Budgets, Carrier, Inbound, RETAINED_BUDGET_FLOOR, Route, SegmentSink, SegmentSource,
    run,
};

// The flow layer packs records the segment crypto seals: both must mean the same record.
const _: () = assert!(
    merkur_wire::tunnel::flow::RECORD_PLAINTEXT_MAX_BYTES
        == merkur_e2e::FLOW_RECORD_PLAINTEXT_MAX_BYTES
);

#[cfg(test)]
mod tests;
