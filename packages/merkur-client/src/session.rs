//! One session to one machine, sans-IO.
//!
//! The driver starts it with [`Session::connect`], performs every [`Action`]
//! it returns from [`Session::poll_action`], feeds back every [`Event`] with
//! the monotonic time, and calls [`Session::handle_timeout`] at
//! [`Session::next_deadline`]. It also answers every
//! [`Session::take_signature_request`] with [`Session::signed`]: the delegate
//! key is the host's, and a hardware key signs for milliseconds the session
//! spends dialing. The session never blocks and never reads a clock.
//!
//! It covers issuance, the three edge attachments, the three authentication
//! flights, the data-attachment handshake, input, the liveness ladder,
//! handing opened terminal frames to the viewer and carrying its display ACKs
//! and snapshot requests back, then recovery: only proof
//! displaces a carrier. Evidence against the incumbent (a lapsed pong
//! deadline, or its close) starts one candidate signaling attachment that
//! rebinds with the chaining secret while the incumbent keeps serving.
//! Incumbent progress cancels the candidate until its final flight is sent;
//! after that only the daemon's authenticated commit acknowledgement decides,
//! and it publishes the candidate. A refusal, or an edge that no longer holds
//! the daemon, falls back to a fresh issuance. A candidate the edge does not
//! take asks the server, through a renewal, for the certificate hashes the edge
//! serves now; every renewal's answer replaces the pins. The direct path and
//! renewal build on it.

use std::collections::VecDeque;
use std::sync::Arc;

use merkur_authorization::encode;
use merkur_codec::link::LinkReceiver;
use merkur_codec::link::up::UpSender;
use merkur_e2e::{NoiseTransport, RebindKeeper};
use merkur_edge_protocol::{
    PREFACE_VERSION, Role, RoutingAttachment, RoutingPreface, SpliceControlEvent,
};
use merkur_wire::protocol::{
    CHANNEL_CTRL, CHANNEL_DATA_HELLO, CHANNEL_DISPLAY_ACK, CHANNEL_DISPLAY_COMMIT,
    CHANNEL_DISPLAY_DATAGRAM, CHANNEL_PTY, CHANNEL_SIGNALING, CarrierPrimary,
    DATA_HANDSHAKE_NONCE_BYTES, DataHandshakeKind, DisplayAckPayload, EdgeLane,
    HEARTBEAT_TIMED_PONG_BYTES, HEARTBEAT_TOKEN_BYTES, HeartbeatPing, MSG_TYPE_CARRIER_PRIMARY,
    MSG_TYPE_DISPLAY_ACK, MSG_TYPE_DISPLAY_LINK_TABLE, MSG_TYPE_DISPLAY_REPAIR_END,
    MSG_TYPE_DISPLAY_RESUME, MSG_TYPE_DISPLAY_RESYNC_ROWS, MSG_TYPE_DISPLAY_ROW_HASHES,
    MSG_TYPE_DISPLAY_SCREEN_CHECK, MSG_TYPE_DISPLAY_SNAPSHOT_REQUEST, MSG_TYPE_FLOW_RELEASE,
    MSG_TYPE_GEOMETRY_STATE, MSG_TYPE_GRAPHICS_UNAVAILABLE, MSG_TYPE_HEARTBEAT_PING,
    MSG_TYPE_HEARTBEAT_PONG, MSG_TYPE_INPUT_ACK, MSG_TYPE_OPEN_URL, MSG_TYPE_OPEN_URL_ACK,
    MSG_TYPE_PORTS, MSG_TYPE_RESIZE, MSG_TYPE_TUNNEL_READY, MSG_TYPE_TUNNEL_SUPERSEDED, OpenUrlId,
    PROTO_HEADER_BYTES, PongEcho, RunGeometry, decode_data_handshake_frame, decode_proto_frame,
    encode_data_handshake_frame, encode_probed_input_run_into, encode_proto_frame, parse_open_url,
};
use merkur_wire::signaling::{ClientSignal, DaemonSignal, DataClaim, DataLane, SessionRebindJoin};
use merkur_wire::{protocol::MSG_TYPE_TERMINAL_UI, terminal_ui::TerminalUi};
use zeroize::{Zeroize, Zeroizing};

pub use self::direct::DirectHint;
use self::display_ack::ReliableAcks;
use self::outbox::Outbox;
use self::recovery::{
    AttemptLane, AttemptStart, CancellationInitiator, LaneOutcome, Publication, RecoveryEndReason,
    RecoveryLedger, RecoveryOutcome, RecoveryPath, RecoveryPhase, RecoveryTrigger,
};
use crate::auth::{AuthError, BoundAuth, Delegation, PendingAuth, UnsignedAuth};
use crate::input_sequence::InputMapping;
use crate::issuance::{
    Issuance, IssuanceRequest, RenewalCapability, RenewalRequest, ResumeRequest, Resumed,
};
use crate::liveness::{Heartbeat, LivenessLink, PathKind, Verdict};
use crate::rebind::{Lineage, RebindFlight, Reconcile, Successor};
use crate::renewal::Renewal;
use crate::{Entropy, hex, uuid_v4};

/// One of the session's three edge connections.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ConnId(pub u64);

/// Heartbeat cadence, mirrored from `TRANSPORT_HEARTBEAT_INTERVAL_MS`.
pub const HEARTBEAT_INTERVAL_MS: u64 = 4_000;
/// Spacing between data-attachment HELLO retries, and how many are sent.
const HELLO_RETRY_MS: u64 = 250;
const HELLO_ATTEMPTS: u8 = 3;
/// A data lane is redialed this many times before the session recovers
/// instead, a failed dial after the delay; a pairing that held this long
/// earns its redials back. Mirrored from `DATA_REDIAL_MAX_ATTEMPTS`,
/// `DATA_REDIAL_DELAY_MS` and `DATA_CONFIRMED_STABLE_MS`.
const DATA_REDIAL_ATTEMPTS: u8 = 3;
const DATA_REDIAL_DELAY_MS: u64 = 2_000;
const DATA_CONFIRMED_STABLE_MS: u64 = 10_000;
/// A data attachment whose HELLO nothing acknowledged this long after the
/// first is dead. Mirrored from `DATA_ATTACHMENT_TIMEOUT_MS`.
const DATA_ATTACHMENT_TIMEOUT_MS: u64 = 35_000;
/// Entries one input-run datagram may carry, mirrored from `INPUT_RUN_MAX_ENTRIES`.
const INPUT_RUN_MAX_ENTRIES: usize = 255;
/// Plaintext budget of one input-run datagram, mirrored from
/// `INPUT_RUN_DATAGRAM_BUDGET_BYTES`: it must fit one datagram after sealing.
const INPUT_RUN_DATAGRAM_BUDGET_BYTES: usize = 1_100;
/// Bound on one candidate's request and answer, mirrored from
/// `AUTH_PHASE_WATCHDOG_MS`; above the daemon's own 8 s authentication timeout.
const AUTH_PHASE_WATCHDOG_MS: u64 = 10_000;
/// Recovery retry spacing, mirrored from `SIGNALING_RECONNECT_BASE_MS` and
/// `SIGNALING_RECONNECT_CEIL_MS`: exponential with full jitter, reset by
/// authenticated readiness.
const RECONNECT_BASE_MS: u64 = 500;
const RECONNECT_CEIL_MS: u64 = 5_000;
/// Refusals the daemon gives because the authorization epoch ran out: a
/// renewal lets the same lineage continue, once per candidate.
const RENEWABLE_REFUSALS: [&str; 2] = ["lineage_expired", "generation_budget_exhausted"];

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    /// `POST` the request to [`crate::issuance::ISSUANCE_PATH`] with the account
    /// access token and answer with [`Event::Issued`], [`Event::IssuanceFailed`],
    /// [`Event::AuthorizationDenied`], [`Event::DaemonUnlinked`], or
    /// [`Event::PlanRequired`].
    RequestIssuance(IssuanceRequest),
    /// `POST` the request to [`crate::issuance::RENEWAL_PATH`] with the account
    /// access token and answer with [`Event::Renewed`].
    RequestRenewal(RenewalRequest),
    /// `POST` the request to [`crate::issuance::RESUME_PATH`] with the account
    /// access token and answer with [`Event::Resumed`], or
    /// [`Event::AuthorizationDenied`].
    RequestResume(ResumeRequest),
    /// Open a WebTransport connection to `url`, pinned to `cert_hashes`, write
    /// `preface` on its first bidirectional stream, and report splice events
    /// read from that stream's reverse direction. A `candidate` then opens a
    /// second bidirectional stream for proof records ([`Action::SendProof`],
    /// [`Event::Proof`]). Without a `preface` the connection is held: the host
    /// completes its handshake and writes nothing, reporting nothing but its
    /// end, until [`Action::Preface`] names the preface it attaches with.
    Dial {
        conn: ConnId,
        lane: EdgeLane,
        url: String,
        cert_hashes: Vec<[u8; 32]>,
        preface: Option<Vec<u8>>,
        candidate: bool,
    },
    /// The routing preface a held [`Action::Dial`] attaches with, written as
    /// soon as its handshake completes; from here on it is any other dial.
    Preface {
        conn: ConnId,
        preface: Vec<u8>,
    },
    /// Open a WebTransport connection straight to the daemon at `addr`,
    /// pinned to `cert_hash`, with a bidirectional stream per channel that
    /// carries records both ways. Reported as a data attachment is.
    DialDirect {
        conn: ConnId,
        addr: std::net::SocketAddr,
        cert_hash: [u8; 32],
        /// Zero for browser-managed sockets; a native host's exact binding otherwise.
        binding: u64,
        /// The daemon's completed router preparation, or zero without one.
        admission: u64,
    },
    /// One record on the connection's persistent stream for `channel`.
    SendReliable {
        conn: ConnId,
        channel: u8,
        payload: Vec<u8>,
    },
    /// One handshake record in the clear: `[u32 BE len][record]` on a
    /// candidate's proof stream, or on the control stream of a direct
    /// connection, whose handshake runs there before it is adopted. It holds
    /// no Noise counter, so its writer is its connection's own and no sealed
    /// lane's.
    SendProof {
        conn: ConnId,
        payload: Vec<u8>,
    },
    /// One datagram, channel byte included.
    SendDatagram {
        conn: ConnId,
        payload: Vec<u8>,
    },
    /// A cumulative input run, timed only when the host admits it to a carrier.
    SendInputDatagram {
        conn: ConnId,
        payload: Vec<u8>,
        top_seq: u32,
    },
    Close {
        conn: ConnId,
    },
    /// An opened terminal frame for the viewer, with the input numbering it
    /// arrived under: a display header names inputs by wire sequence.
    Terminal {
        channel: u8,
        datagram: bool,
        payload: Vec<u8>,
        input: InputMapping,
    },
    /// An authenticated reliable program request. The host acknowledges only
    /// after retaining it; output itself never authorizes opening a browser.
    TerminalUi(TerminalUi),
    /// Read-only, authenticated performance evidence for the host recorder.
    Observation(Box<observation::Observation>),
    /// A tunnel session's box listeners, the whole set, each replacing the last (`PORTS`).
    Ports(merkur_wire::tunnel::Ports),
    OpenUrl {
        id: OpenUrlId,
        url: String,
    },
    /// A display lineage boundary for the viewer, ahead of any frame after it.
    DisplayFence(DisplayFence),
    /// Who owns the shared terminal's size, as the daemon last stated it.
    GeometryState(geometry::GeometryStatus),
    /// The daemon's animation clock, read within a round trip of `rtt_ms`
    /// that just ended.
    GraphicsClock {
        monotonic_us: u64,
        rtt_ms: u64,
    },
    /// A verified graphics asset of the scene of display lineage `epoch`.
    /// `job` names the job that fetched it when the host records that job:
    /// the host retires it once it has taken the asset.
    GraphicsAsset {
        epoch: u32,
        key: String,
        asset: graphics::GraphicsAsset,
        job: Option<u64>,
        bytes: Vec<u8>,
    },
    /// One transition of a graphics job, while the host records performance
    /// evidence. It is I/O, not host output, so the time the host reads it at
    /// never waits behind a display the host has yet to take. `bytes` is the
    /// object's size at `Fin`; `failed` marks a job retired without its asset.
    GraphicsJob {
        phase: graphics::GraphicsPhase,
        job: u64,
        bytes: u32,
        failed: bool,
    },
    Status(Status),
    /// A recovery attempt failed and the next one waits out its backoff.
    /// `failures` counts consecutive failed attempts since the session was
    /// last ready, from one. A host offers its own way out (Retry) once an
    /// attempt has failed, rather than guessing from elapsed time.
    RetryScheduled {
        failures: u32,
    },
    /// One attempt to make the session ready, as it stands after each phase
    /// it reaches (`ended` false) and once when it ends.
    Recovery {
        outcome: Box<RecoveryOutcome>,
        ended: bool,
    },
    /// Which path now carries the session's sealed frames.
    Path(PathKind),
    /// The direct endpoint a later page dials for this daemon
    /// ([`DirectHint::record`]), which it hands back to `connect`, or `None`
    /// once a dial to it fails its handshake or a manifest names another
    /// certificate.
    RememberDirect(Option<String>),
    /// Proven source address of the committed signaling carrier. It is I/O,
    /// queued ahead of the dials the new network sets off, so a host that
    /// admits dials per network learns of the move before it judges them.
    ObservedPath(std::net::IpAddr),
}

impl Action {
    /// Resident storage of a host output, including retained vector capacities.
    /// I/O actions do not spend host admission credit.
    pub fn host_resident_bytes(&self) -> usize {
        if !self.is_host_output() {
            return 0;
        }
        std::mem::size_of::<Self>()
            + match self {
                Self::Terminal { payload, .. } => payload.capacity(),
                Self::TerminalUi(effect) => match effect {
                    TerminalUi::Title(title) => title.capacity(),
                    TerminalUi::Notification { title, body } => title.capacity() + body.capacity(),
                    TerminalUi::Clipboard { text, .. } => text.capacity(),
                    TerminalUi::Bell => 0,
                },
                Self::OpenUrl { url, .. } => url.capacity(),
                Self::GraphicsAsset { key, bytes, .. } => key.capacity() + bytes.capacity(),
                Self::Observation(value) => value.resident_bytes(),
                Self::Recovery { outcome, .. } => {
                    std::mem::size_of::<RecoveryOutcome>()
                        + outcome.owner_id.capacity()
                        + outcome.issuance_id.capacity()
                        + outcome.session_id.capacity()
                }
                _ => 0,
            }
    }

    fn is_host_output(&self) -> bool {
        matches!(
            self,
            Self::Terminal { .. }
                | Self::TerminalUi(_)
                | Self::Observation(_)
                | Self::OpenUrl { .. }
                | Self::DisplayFence(_)
                | Self::GeometryState(_)
                | Self::GraphicsClock { .. }
                | Self::GraphicsAsset { .. }
                | Self::Status(_)
                | Self::RetryScheduled { .. }
                | Self::Recovery { .. }
                | Self::Path(_)
                | Self::Ports(_)
        )
    }
}

/// An authenticated session began: the first, or the successor a rebind
/// committed. Every frame after it belongs to `lineage`, a nonzero number of
/// this client's authentications, which the viewer's resume claim names as
/// its repair and the daemon echoes on the repair it sends back.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DisplayFence {
    pub lineage: u32,
}

/// The viewer's claim about its grid, answered by the daemon with a repair of
/// the rows that diverged or with a snapshot. `row_hashes` is present exactly
/// when the viewer kept its grid, one `merkur_codec::row_hash` per row; the
/// daemon keeps the MZ references it may send under the same condition.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DisplayResume {
    pub generation: u32,
    pub applied_seq: u32,
    pub repair_id: u32,
    pub cols: u16,
    pub rows: u16,
    pub row_hashes: Option<Vec<u64>>,
}

/// The row-hash block's version, mirrored from the daemon's
/// `DISPLAY_RESUME_HASHES_VERSION`.
const DISPLAY_RESUME_HASHES_VERSION: u8 = 2;

impl DisplayResume {
    /// `generation:u32 | last_seq:u32 | repair_id:u32 | cols:u16 | rows:u16`,
    /// then, for a kept grid, `version:u8 | 0 | rows:u16 | rows * hash:u64`.
    fn encode(&self) -> Vec<u8> {
        let hashes = self.row_hashes.as_deref().unwrap_or_default();
        debug_assert!(
            self.row_hashes.is_none() || hashes.len() == usize::from(self.rows),
            "a claim covers exactly its rows"
        );
        let mut body = Vec::with_capacity(20 + hashes.len() * 8);
        body.extend_from_slice(&self.generation.to_be_bytes());
        body.extend_from_slice(&self.applied_seq.to_be_bytes());
        body.extend_from_slice(&self.repair_id.to_be_bytes());
        body.extend_from_slice(&self.cols.to_be_bytes());
        body.extend_from_slice(&self.rows.to_be_bytes());
        if self.row_hashes.is_some() {
            body.extend_from_slice(&[DISPLAY_RESUME_HASHES_VERSION, 0]);
            body.extend_from_slice(&self.rows.to_be_bytes());
            for hash in hashes {
                body.extend_from_slice(&hash.to_be_bytes());
            }
        }
        encode_proto_frame(MSG_TYPE_DISPLAY_RESUME, &body)
    }
}

/// A resume nothing answers (no display frame, digest or repair end) falls
/// back to a snapshot request. Mirrored from `DISPLAY_RESUME_WATCHDOG_MS`.
const DISPLAY_RESUME_WATCHDOG_MS: u64 = 1_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Connecting,
    Authenticating,
    Ready,
    /// The incumbent failed to answer twice, or closed; a candidate or a
    /// fresh issuance is replacing it. Input is held, not dropped.
    Reconnecting,
    /// The edge paused relay data: the relay egress budget is spent. The
    /// data attachments wait for it to resume, then pair again (`Ready`).
    RelayPaused,
    Closed(CloseReason),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloseReason {
    InputOverflow,
    IssuanceFailed,
    DaemonUnlinked,
    /// The account has no trial or plan left: the server opens no session for it.
    PlanRequired,
    Auth(AuthError),
    AuthRejected,
    EdgeLost,
    /// A newer tunnel session of this delegation replaced this one (`TUNNEL_SUPERSEDED`): it
    /// ends here, recovers nothing, and its host ends its flows.
    Superseded,
}

pub enum Event<'a> {
    /// A successful response, or None when its shape or identity is invalid.
    Issued(Option<Box<Issuance>>),
    /// The account request failed without an authoritative refusal.
    IssuanceFailed,
    /// The account API authoritatively reports that the daemon was unlinked.
    DaemonUnlinked,
    /// The account API refused the session because the account has no trial
    /// or paid plan left (`402 plan_required`). Nothing is retried: the
    /// account must choose a plan first.
    PlanRequired,
    /// The authenticated account API refused authorization after token renewal.
    /// Carrier loss and network errors must never be converted to this event.
    AuthorizationDenied,
    Renewed(Option<RenewalCapability>),
    /// The answer to [`Action::RequestResume`], or None when it failed or its
    /// shape is invalid.
    Resumed(Option<Resumed>),
    Connected(ConnId),
    DialFailed(ConnId),
    Splice(ConnId, SpliceControlEvent),
    /// One record from a persistent stream. The edge names its source
    /// attachment once per stream; the driver passes it with every record.
    Reliable {
        conn: ConnId,
        source: u64,
        channel: u8,
        payload: &'a [u8],
    },
    Datagram {
        conn: ConnId,
        payload: &'a [u8],
    },
    InputDatagramSent {
        conn: ConnId,
        top_seq: u32,
    },
    /// One record from a candidate's proof stream, the edge's selection byte
    /// already stripped.
    Proof {
        conn: ConnId,
        payload: &'a [u8],
    },
    /// The attachment ended; `egress_budget` when the edge closed it because
    /// the relay egress budget is spent.
    Closed {
        conn: ConnId,
        egress_budget: bool,
    },
    /// One part of a finite stream: graphics content, one transfer per
    /// stream. `stream` is unique within its attachment.
    Finite {
        conn: ConnId,
        stream: u64,
        part: graphics::FinitePart<'a>,
    },
}

pub struct Config {
    pub browser_node_id: String,
    /// What every issuance of this session asks for: the browser and the terminal client
    /// drive the terminal, the local agent carries flows.
    pub purpose: merkur_wire::tunnel::SessionPurpose,
    /// Never race the daemon's direct path: every frame crosses the edge
    /// relay. Only the e2e harness sets it, so that its impairment proxy
    /// sees every frame, as the browser's `VITE_FORCE_EDGE` build does.
    pub relay_only: bool,
}

/// One proof the host's delegate key signs, under the session delegation
/// context, answered through [`Session::signed`] with the same `id`.
#[derive(Debug)]
pub struct SignatureRequest {
    pub id: u64,
    pub proof: Vec<u8>,
}

enum Phase {
    Idle,
    Issuing {
        pending: Box<PendingAuth>,
    },
    /// The lanes dial while the delegate signs; flight 1 leaves once both are
    /// done, on signaling or the remembered direct connection, whichever is
    /// up first (`carrier`), and flight 3 follows it there.
    Dialing {
        unsigned: Option<Unsigned>,
        bound: Option<Box<BoundAuth>>,
        flight: Option<Box<ClientSignal>>,
        carrier: Option<ConnId>,
    },
    Established(Box<Established>),
    Closed,
}

/// Flight 1 waiting on the host's signature for request `id`. A signer that
/// never answers (a wedged chip) ends the attempt at `deadline_ms`, as any
/// authentication phase that stops progressing does.
struct Unsigned {
    id: u64,
    deadline_ms: u64,
    auth: Box<UnsignedAuth>,
}

/// A sample in whole milliseconds.
#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "a sample is the difference of two whole clocks"
)]
fn whole_ms(sample: f64) -> u64 {
    sample as u64
}

struct Established {
    transport: NoiseTransport,
    /// The headers this transport's display datagrams carried, which later ones name.
    link: LinkReceiver,
    /// What the daemon opened of this transport's compact datagrams, and their form.
    uplink: UpSender,
    rebind: RebindKeeper,
    /// The direct path's upgrade key for the current generation.
    direct_upgrade_secret: Zeroizing<[u8; 32]>,
    /// The successor of a candidate that closed after its final flight: the
    /// daemon may have committed it, and only reconcile says which.
    uncertain: Option<Box<Successor>>,
}

/// One authenticated candidate signaling attachment racing the incumbent.
struct Candidate {
    conn: ConnId,
    /// The routing nonce the edge forwards to the daemon; the rebind request
    /// MAC covers it.
    nonce: [u8; 32],
    stage: CandidateStage,
    /// Its proof stream is open: a renewal routed through it can leave.
    connected: bool,
    /// Once `rebind_final` left, incumbent progress can no longer retire the
    /// candidate: the daemon may already have committed it.
    final_sent: bool,
    /// When the attempt is abandoned if nothing decided it.
    deadline_ms: Option<u64>,
    /// When the outstanding reconcile is sent again.
    retransmit_ms: Option<u64>,
    /// A renewable refusal renews the epoch once per candidate.
    renewed: bool,
    /// The edge's relay-data pause as this attachment last heard it; the
    /// lanes it publishes start in it.
    relay_paused: bool,
    /// The address the edge observed this attachment at, which becomes the
    /// carrier's once it is published.
    observed_address: Option<std::net::IpAddr>,
    /// Direct-path manifests and punch outcomes the daemon answered on the
    /// proof stream, for the successor lineage they belong to.
    direct: Vec<DaemonSignal>,
    /// The carrier this attempt's flights ride: whichever of the edge
    /// attachment and the direct connection connected first.
    flight: Option<ConnId>,
    /// The daemon's remembered direct endpoint, dialled beside the edge.
    direct_dial: Option<direct::DirectDial>,
    /// The edge attachment ended while the direct connection still carried
    /// the attempt: it goes on there alone, and ends with it.
    edge_down: bool,
}

enum CandidateStage {
    Dialing,
    /// Resolving an earlier attempt's uncertain commit before rebinding.
    Reconciling(Reconcile),
    Rebinding(Box<RebindFlight>),
    /// Refused for its epoch; the renewal decides whether it rebinds again.
    Renewing,
    /// The final flight left; the reconcile asks for the commit acknowledgement.
    Committing {
        reconcile: Reconcile,
        successor: Box<Successor>,
    },
}

/// The edge a session for this daemon attaches to: the newest issuance's, or
/// what the host remembers of it before the first. It only decides where
/// connections are opened ahead of their preface; the issuance that names the
/// edge decides whether one is used.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EdgeHint {
    pub url: String,
    pub cert_hashes: Vec<[u8; 32]>,
}

impl EdgeHint {
    /// The edge an earlier issuance named, as the host kept its `edgeWtUrl`
    /// and `edgeCertHashes`; none without a URL or a hash to pin.
    pub fn remembered(url: &str, cert_hashes: &[String]) -> Option<Self> {
        let cert_hashes = crate::issuance::decode_cert_hashes(cert_hashes);
        (!url.is_empty() && !cert_hashes.is_empty()).then(|| Self {
            url: url.to_owned(),
            cert_hashes,
        })
    }

    fn of(issuance: &Issuance) -> Self {
        Self {
            url: issuance.edge_wt_url.clone(),
            cert_hashes: issuance.cert_hashes(),
        }
    }
}

/// Connections opened to `edge` before the preface they attach with is
/// known, one slot per lane (signaling, interactive, bulk), for the next
/// issuance's lanes or a candidate's successor data lanes. Writing a routing
/// preface changes the edge's state, so a held connection writes nothing
/// until [`Session::attach`] takes it for the primary attachment it was
/// opened for, to exactly that edge.
struct HeldDials {
    edge: EdgeHint,
    conns: [Option<ConnId>; 3],
}

fn lane_slot(lane: EdgeLane) -> usize {
    attempt_lane(lane) as usize
}

fn attempt_lane(lane: EdgeLane) -> AttemptLane {
    match lane {
        EdgeLane::Signaling => AttemptLane::Signaling,
        EdgeLane::Interactive => AttemptLane::Interactive,
        EdgeLane::Bulk => AttemptLane::Bulk,
    }
}

struct Lanes {
    signaling: ConnId,
    interactive: ConnId,
    bulk: ConnId,
    signaling_up: bool,
    data: [DataAttachment; 2],
    /// The edge paused relay data: no data attachment is dialed until it
    /// resumes.
    relay_paused: bool,
    /// Signaling is an edge candidate whose generation another carrier
    /// committed: it carries nothing until its join is answered.
    joining: Option<Join>,
    /// Signaling closed. A data attachment that connects after it is
    /// retired; one that connects before signaling first came up waits for
    /// it to carry its claim.
    signaling_ended: bool,
    /// While the direct path carries the session and the edge took no join,
    /// when a fresh edge candidate is dialled to join it, and how many
    /// joining candidates failed in a row.
    join_redial_ms: Option<u64>,
    join_failures: u32,
}

struct Join {
    /// The candidate's routing nonce, which the join's MAC covers.
    nonce: [u8; 32],
    /// The join request as sent, which the answer's MAC covers.
    request: Option<Vec<u8>>,
}

/// One data attachment, owned apart from the signaling attachment as the
/// browser's `manageDataEdgeConnection` owns it: it is redialed on its own,
/// and the session recovers only once its redials are spent.
#[derive(Default)]
struct DataAttachment {
    up: bool,
    nonce: [u8; DATA_HANDSHAKE_NONCE_BYTES],
    /// HELLOs sent on the current attachment.
    attempts: u8,
    next_hello_ms: Option<u64>,
    /// The daemon attachment this lane is paired with, once its ACK arrived.
    counterpart: Option<u64>,
    /// Attachments dialed for this lane in this issuance.
    dials: u32,
    /// Redials since the lane last held a stable pairing.
    redials: u8,
    /// A redial waiting out its delay.
    redial_at_ms: Option<u64>,
    /// When the current attachment's HELLO was first acknowledged.
    confirmed_ms: Option<u64>,
    /// Unacknowledged past this, the current attachment is dead.
    deadline_ms: Option<u64>,
}

impl DataAttachment {
    /// The current attachment ended: nothing it paired or proved carries over.
    fn end_attachment(&mut self) {
        self.up = false;
        self.attempts = 0;
        self.next_hello_ms = None;
        self.counterpart = None;
        self.confirmed_ms = None;
        self.deadline_ms = None;
    }
}

pub struct Session {
    config: Config,
    perf_epoch: Option<u32>,
    input_retry: input_retry::Retry,
    /// Something this session's daemon or browser sent went missing. From then on input that no
    /// datagram but its own carries goes on the reliable stream at once too, and so do the relay's
    /// pings: until then the copy protects against what the path has not done.
    has_lost: bool,
    /// What the next ping on each path echoes.
    pongs: [Option<TimedPong>; 2],
    /// The carrier that took the newest input datagram.
    input_conn: Option<ConnId>,
    quality: quality::Quality,
    delegation: Arc<Delegation>,
    daemon_id: String,
    issued: Option<Box<Issuance>>,
    edge_hint: Option<EdgeHint>,
    held: Option<HeldDials>,
    phase: Phase,
    lanes: Option<Lanes>,
    next_conn: u64,
    outbox: Outbox,
    /// The plaintext input-run frame, reused for every send and wiped after it.
    input_frame: Zeroizing<Vec<u8>>,
    heartbeat: Heartbeat,
    candidate: Option<Box<Candidate>>,
    /// A fresh issuance's dial to the remembered direct endpoint, which
    /// upgrades once the session is authenticated.
    issuance_dial: Option<direct::DirectDial>,
    /// The incumbent closed or failed to answer twice.
    incumbent_lost: bool,
    /// An authenticated refusal ended rebinding this lineage.
    rebind_refused: bool,
    /// Whether a fresh issuance is recovery (retried) rather than the first
    /// connect (a failure closes the session).
    recovering: bool,
    /// Consecutive failed recovery attempts, and when the next one starts.
    failures: u32,
    retry_at_ms: Option<u64>,
    issuance_id: Option<String>,
    recovery: RecoveryLedger,
    /// The wait the last failed attempt's backoff drew; 0 once ready.
    backoff_delay_ms: u64,
    /// When the authorization epoch's capability expires, from its stated
    /// lifetime on the session's clock.
    capability_expires_ms: Option<u64>,
    renewal: Option<Box<RenewalState>>,
    /// The fresh bootstrap a returning page's resume request carries, for an
    /// answer that the daemon no longer holds its lineage.
    resume: Option<Box<PendingResume>>,
    /// When the epoch is renewed ahead of its expiry, at half the lifetime
    /// the server stated. It schedules work; only the daemon's proof grants.
    maintenance_ms: Option<u64>,
    /// The first generation of the current authorization epoch.
    generation_base: u64,
    display_acks: ReliableAcks,
    /// Viewer control frames sent before the carrier could take them.
    display_owed: Vec<Vec<u8>>,
    /// The newest authentication's display lineage; 0 before the first.
    display_lineage: u32,
    direct: direct::Direct,
    paths: path_selection::Selection,
    primary_path: Option<PathKind>,
    primary_revision: u32,
    /// The choice and floors last announced to the daemon in this Noise session.
    carrier_announced: Option<CarrierPrimary>,
    /// Whether this Noise session's `TUNNEL_READY` was taken: the daemon sends it on every
    /// interactive link, and only the first counts.
    tunnel_ready_taken: bool,
    /// The generation of the newest `PORTS` this Noise session took: copies on different carriers
    /// arrive in any order, and an older one is dropped.
    ports_generation: u64,
    /// That `TUNNEL_READY`, with the keys it was opened under, until its driver takes it: a
    /// tunnel session's flows reconcile with it whatever the host's output is doing.
    tunnel_ready: Option<(merkur_wire::tunnel::TunnelReady, merkur_e2e::FlowHandle)>,
    reliable_blocked: Vec<(ConnId, u8)>,
    display_ack_owed: Option<(DisplayAckPayload, bool)>,
    pong_owed: Vec<(ConnId, [u8; 16])>,
    host_observation_owed: [Option<Vec<u8>>; 4],
    resync_rows_owed: Option<(u32, Box<[u64; 1024]>)>,
    unjudged_owed: Option<u32>,
    graphics: graphics::Graphics,
    geometry: geometry::Geometry,
    /// When a resume the daemon has not answered falls back to a snapshot.
    resume_watchdog_ms: Option<u64>,
    buffers: Buffers,
    actions: VecDeque<Action>,
    signature_requests: VecDeque<SignatureRequest>,
    /// Request ids are never reused, so a late answer cannot sign a newer proof.
    next_signature: u64,
}

/// A resume request in flight: the issuance it holds ready.
struct PendingResume {
    pending: Box<PendingAuth>,
    issuance_id: String,
    /// The candidate found no daemon at the edge; the answer still decides.
    absent: bool,
}

/// The one renewal in flight.
struct RenewalState {
    renewal: Renewal,
    /// The signature request its proof waits on.
    signature: Option<u64>,
    /// Sent on a candidate refused for its epoch, else on signaling.
    via_candidate: bool,
    started_ms: u64,
    retransmit_ms: Option<u64>,
}

/// Byte buffers between frames. Opening a received frame and sealing one to
/// send each take a buffer here. It comes back when the session consumed the
/// frame itself, or when the host returns the payload of an action it has
/// finished with ([`Session::recycle`]); a host that keeps a payload costs the
/// allocation that payload always cost.
#[derive(Default)]
struct Buffers(Vec<Vec<u8>>);

impl Buffers {
    /// A host drains its actions as it feeds events, so a few buffers
    /// circulate; the rest cover a burst handled before the host polls.
    const KEPT: usize = 16;

    /// A zeroed buffer of exactly `len` bytes.
    fn take(&mut self, len: usize) -> Vec<u8> {
        let mut buffer = self.0.pop().unwrap_or_default();
        buffer.clear();
        buffer.resize(len, 0);
        buffer
    }

    fn put(&mut self, buffer: Vec<u8>) {
        if self.0.len() < Self::KEPT {
            self.0.push(buffer);
        }
    }
}

/// The incumbent carrier as the liveness ladder sees it: sealed CTRL pings on
/// the path that carries the session (the direct path once adopted, else the
/// interactive connection), and the input watermarks.
struct IncumbentLink<'a> {
    phase: &'a mut Phase,
    lanes: Option<&'a Lanes>,
    direct: Option<ConnId>,
    /// Which pings the direct path carried, so its silence can be judged.
    probe: &'a mut direct::DirectProbe,
    outbox: &'a Outbox,
    buffers: &'a mut Buffers,
    actions: &'a mut VecDeque<Action>,
    blocked: &'a [(ConnId, u8)],
    has_lost: bool,
    pongs: &'a mut [Option<TimedPong>; 2],
}

/// The newest timed pong of one connection, until a ping echoes it.
#[derive(Clone, Copy)]
struct TimedPong {
    conn: ConnId,
    clock_us: u32,
    at_ms: u64,
}

impl IncumbentLink<'_> {
    /// One provider's copy of a ping, sealed on its own: copied ciphertext would be replayed on
    /// the second path and could not yield its RTT sample.
    fn ping_on(&mut self, conn: ConnId, now_ms: u64, token: [u8; 4], reliable: bool) -> bool {
        let Phase::Established(established) = &mut *self.phase else {
            return false;
        };
        let echo = self
            .pongs
            .iter_mut()
            .find(|pong| pong.is_some_and(|pong| pong.conn == conn))
            .and_then(Option::take)
            .and_then(|pong| {
                Some(PongEcho {
                    clock_us: pong.clock_us,
                    held_ms: u16::try_from(now_ms.checked_sub(pong.at_ms)?).ok()?,
                })
            });
        let frame = HeartbeatPing { token, echo }.encode();
        if reliable {
            return seal_reliable(
                established,
                self.buffers,
                conn,
                CHANNEL_CTRL,
                &frame,
                self.actions,
            );
        }
        let Some(payload) = seal_datagram(established, self.buffers, CHANNEL_CTRL, &frame) else {
            return false;
        };
        self.actions
            .push_back(Action::SendDatagram { conn, payload });
        true
    }
}

impl LivenessLink for IncumbentLink<'_> {
    fn control_open(&self) -> bool {
        matches!(self.phase, Phase::Established(_))
            && (self.direct.is_some()
                || self
                    .lanes
                    .is_some_and(|lanes| lanes.data[0].counterpart.is_some()))
    }

    /// The relay's ping is one datagram, which the daemon answers with one. Once the session has
    /// lost something, or one loss would cost the deadline, it goes on the stream, and the daemon
    /// answers there too. The adopted path's always does: an answer missing there while the relay's
    /// came retires that path, and one lost datagram is no reason to.
    fn send_ping(&mut self, now_ms: u64, token: u64, reliable: bool) -> bool {
        let [.., b0, b1, b2, b3] = token.to_be_bytes();
        let ping = [b0, b1, b2, b3];
        let Some(lanes) = self.lanes else {
            return false;
        };
        if writer_lane_blocked(self.blocked, lanes.interactive, CHANNEL_CTRL) {
            return false;
        }
        let mut sent = lanes.data[0].counterpart.is_some()
            && !self.blocked.contains(&(lanes.interactive, CHANNEL_CTRL))
            && self.ping_on(lanes.interactive, now_ms, ping, reliable || self.has_lost);
        if let Some(direct) = self
            .direct
            .filter(|conn| !self.blocked.contains(&(*conn, CHANNEL_CTRL)))
            && self.ping_on(direct, now_ms, ping, true)
        {
            sent = true;
            self.probe.sent(token);
        }
        sent
    }

    fn progress_seq(&self) -> u32 {
        self.outbox.acked()
    }

    fn emit_top_seq(&self) -> u32 {
        self.outbox.top()
    }
}

impl Session {
    pub fn new(config: Config, delegation: impl Into<Arc<Delegation>>) -> Self {
        Self {
            config,
            perf_epoch: None,
            input_retry: input_retry::Retry::default(),
            has_lost: false,
            pongs: [None; 2],
            input_conn: None,
            quality: quality::Quality::default(),
            delegation: delegation.into(),
            daemon_id: String::new(),
            issued: None,
            edge_hint: None,
            held: None,
            phase: Phase::Idle,
            lanes: None,
            next_conn: 1,
            outbox: Outbox::new(),
            input_frame: Zeroizing::new(Vec::new()),
            heartbeat: Heartbeat::new(HEARTBEAT_INTERVAL_MS),
            candidate: None,
            issuance_dial: None,
            incumbent_lost: false,
            rebind_refused: false,
            recovering: false,
            failures: 0,
            retry_at_ms: None,
            issuance_id: None,
            recovery: RecoveryLedger::default(),
            backoff_delay_ms: 0,
            capability_expires_ms: None,
            renewal: None,
            resume: None,
            maintenance_ms: None,
            generation_base: 0,
            display_acks: ReliableAcks::default(),
            display_owed: Vec::new(),
            display_lineage: 0,
            direct: direct::Direct::default(),
            paths: path_selection::Selection::default(),
            primary_path: None,
            primary_revision: 0,
            carrier_announced: None,
            tunnel_ready_taken: false,
            ports_generation: 0,
            tunnel_ready: None,
            reliable_blocked: Vec::new(),
            display_ack_owed: None,
            pong_owed: Vec::new(),
            host_observation_owed: std::array::from_fn(|_| None),
            resync_rows_owed: None,
            unjudged_owed: None,
            graphics: graphics::Graphics::default(),
            geometry: geometry::Geometry::default(),
            resume_watchdog_ms: None,
            buffers: Buffers::default(),
            actions: VecDeque::new(),
            signature_requests: VecDeque::new(),
            next_signature: 1,
        }
    }

    pub fn poll_action(&mut self) -> Option<Action> {
        self.actions.pop_front()
    }

    /// Return the payload of an action the host has finished with, so the next
    /// frame the session opens or seals reuses its storage. Optional: a host
    /// whose payloads leave its thread simply keeps them.
    pub fn recycle(&mut self, payload: Vec<u8>) {
        self.buffers.put(payload);
    }

    /// The next proof the host's delegate key must sign.
    pub fn take_signature_request(&mut self) -> Option<SignatureRequest> {
        self.signature_requests.pop_front()
    }

    fn request_signature(&mut self, proof: Vec<u8>) -> u64 {
        let id = self.next_signature;
        self.next_signature += 1;
        self.signature_requests
            .push_back(SignatureRequest { id, proof });
        id
    }

    /// The host's answer to request `id`; `None` when its signer failed. An
    /// answer to a request no attempt still waits on is dropped; one that does
    /// not verify under the delegation fails what waited on it.
    pub fn signed(
        &mut self,
        now_ms: u64,
        id: u64,
        signature: Option<&[u8; merkur_authorization::SIGNATURE_BYTES]>,
        entropy: &mut impl Entropy,
    ) {
        if let Phase::Dialing { unsigned, .. } = &mut self.phase
            && unsigned.as_ref().is_some_and(|waiting| waiting.id == id)
        {
            let pending = unsigned.take().expect("checked above").auth;
            let signed = signature
                .ok_or(AuthError::InvalidRequest)
                .and_then(|signature| pending.sign(&self.delegation, signature));
            let (bound, flight) = match signed {
                Ok(signed) => signed,
                Err(error) => return self.fail(now_ms, CloseReason::Auth(error)),
            };
            let bound_phase = self.recovery.phase(now_ms, RecoveryPhase::BindingDone);
            self.publish_recovery(bound_phase);
            let flight_phase = self.recovery.phase(
                now_ms,
                if self.flight_carrier().is_some() {
                    RecoveryPhase::AuthWritten
                } else {
                    RecoveryPhase::AuthQueued
                },
            );
            self.publish_recovery(flight_phase);
            self.phase = Phase::Dialing {
                unsigned: None,
                bound: Some(Box::new(bound)),
                flight: Some(Box::new(flight)),
                carrier: None,
            };
            self.send_flight_one();
            return;
        }
        let Some(state) = self.renewal.as_mut() else {
            return;
        };
        if state.signature != Some(id) {
            return;
        }
        state.signature = None;
        if signature.is_some_and(|signature| state.renewal.signed(&self.delegation, signature)) {
            self.send_renewal(now_ms, entropy);
        } else {
            self.settle_renewal(now_ms, None, entropy);
        }
    }

    /// The oldest host output, without transferring its ownership. An adapter
    /// reserves its destination's memory before removing this action.
    pub fn peek_host_action(&self) -> Option<&Action> {
        self.actions.iter().find(|action| action.is_host_output())
    }

    /// Host outputs preserve their own FIFO, including every display fence.
    pub fn poll_host_action(&mut self) -> Option<Action> {
        let index = self.actions.iter().position(Action::is_host_output)?;
        self.actions.remove(index)
    }

    /// I/O must continue while the host's receive queue is backpressured.
    /// This preserves I/O order and leaves the host-output FIFO untouched.
    pub fn poll_io_action(&mut self) -> Option<Action> {
        let index = self
            .actions
            .iter()
            .position(|action| !action.is_host_output())?;
        self.actions.remove(index)
    }

    /// The first I/O action whose own writer has not refused admission.
    /// Datagram retries and other writers bypass an independently stalled lane.
    pub fn poll_available_io_action(&mut self) -> Option<Action> {
        let mut preceding_lanes = 0u8;
        let index = self.actions.iter().position(|action| {
            if action.is_host_output() {
                return false;
            }
            match action {
                Action::SendReliable { conn, channel, .. } => {
                    let lane = merkur_e2e::lane_for_channel(*channel);
                    let earlier = lane.is_some_and(|lane| preceding_lanes & (1 << lane) != 0);
                    if let Some(lane) = lane {
                        preceding_lanes |= 1 << lane;
                    }
                    !earlier && !writer_lane_blocked(&self.reliable_blocked, *conn, *channel)
                }
                Action::SendProof { conn, .. } => {
                    !self.reliable_blocked.contains(&(*conn, CHANNEL_SIGNALING))
                }
                _ => true,
            }
        })?;
        self.actions.remove(index)
    }

    /// Exact write custody: encrypted lane counters stay pinned until the owning
    /// writer completes or its carrier retires. Datagram counters are independent.
    pub fn set_reliable_blocked(&mut self, now_ms: u64, conn: ConnId, channel: u8, blocked: bool) {
        if self.is_closed() {
            return;
        }
        let owned =
            self.lanes.as_ref().is_some_and(|lanes| {
                [lanes.signaling, lanes.interactive, lanes.bulk].contains(&conn)
            }) || self.direct.owns(conn)
                || self.is_direct_dial(conn)
                || self
                    .candidate
                    .as_ref()
                    .is_some_and(|candidate| candidate.conn == conn);
        if !owned {
            self.reliable_blocked.retain(|writer| writer.0 != conn);
            self.pong_owed.retain(|(owner, _)| *owner != conn);
            return;
        }
        if blocked {
            if !self.reliable_blocked.contains(&(conn, channel)) {
                self.reliable_blocked.push((conn, channel));
            }
        } else {
            self.reliable_blocked
                .retain(|writer| *writer != (conn, channel));
            self.flush_reliable_owed(now_ms, channel);
        }
    }

    fn flush_reliable_owed(&mut self, now_ms: u64, channel: u8) {
        if channel == CHANNEL_PTY && self.stream_owes_input() {
            self.flush_input(now_ms, true);
        }
        if channel == CHANNEL_CTRL && self.has_reliable_capacity(CHANNEL_CTRL) {
            self.announce_carrier();
            for (owner, pong) in std::mem::take(&mut self.pong_owed) {
                if let Phase::Established(established) = &mut self.phase {
                    seal_reliable(
                        established,
                        &mut self.buffers,
                        owner,
                        CHANNEL_CTRL,
                        &encode_proto_frame(MSG_TYPE_HEARTBEAT_PONG, &pong),
                        &mut self.actions,
                    );
                }
            }
        }

        if channel == CHANNEL_CTRL && self.has_reliable_capacity(CHANNEL_CTRL) {
            if let Some(generation) = self.unjudged_owed.take() {
                self.send_display_row_hashes(generation, &[]);
            }
            if let Some((generation, bitmap)) = self.resync_rows_owed.take() {
                let rows: Vec<u16> = bitmap
                    .iter()
                    .enumerate()
                    .flat_map(|(word, bits)| {
                        (0..64).filter_map(move |bit| {
                            (bits & (1u64 << bit) != 0).then_some((word * 64 + bit) as u16)
                        })
                    })
                    .collect();
                for rows in rows.chunks(u16::MAX as usize) {
                    self.send_display_resync_rows(generation, rows);
                }
            }
            for frame in std::mem::replace(
                &mut self.host_observation_owed,
                std::array::from_fn(|_| None),
            )
            .into_iter()
            .flatten()
            {
                self.send_sealed_reliable(CHANNEL_CTRL, &frame);
            }
            for frame in std::mem::take(&mut self.display_owed) {
                self.send_sealed_reliable(CHANNEL_CTRL, &frame);
            }
            if let Some((ack, durable)) = self.display_ack_owed.take() {
                self.send_display_ack(now_ms, &ack, durable);
            }
        }
    }

    pub fn has_reliable_capacity(&self, channel: u8) -> bool {
        self.reliable_conn(channel).is_some()
    }

    fn reliable_conn(&self, channel: u8) -> Option<ConnId> {
        self.primary_conn()
            .filter(|conn| !writer_lane_blocked(&self.reliable_blocked, *conn, channel))
    }

    /// Whether the host hands over a control record that arrived on `conn`
    /// now. A record waits for the writer its answer leaves by. A sealed
    /// record is answered under the session's keys on the primary. A direct
    /// connection not yet adopted carries a handshake in the clear (genesis,
    /// a rebind, its own upgrade), answered on that connection: the
    /// incumbent's writer, which a rebind is there to replace, says nothing
    /// about it. Waiting for that connection's own handshake write also
    /// keeps the upgrade's acknowledgement, and the sealed records adoption
    /// starts, behind the proof it acknowledges on the one stream.
    pub fn admits_control(&self, conn: ConnId) -> bool {
        if self.unadopted_direct(conn) {
            !self.reliable_blocked.contains(&(conn, CHANNEL_SIGNALING))
        } else {
            self.has_reliable_capacity(CHANNEL_CTRL)
        }
    }

    /// Repeating a still-queued idempotent proof/signaling request cannot grow
    /// state while its writer is stalled. These records carry no Noise counter.
    fn coalesce_io_retries(&mut self) {
        let mut index = 0;
        while index < self.actions.len() {
            let retry = matches!(
                &self.actions[index],
                Action::SendProof { .. }
                    | Action::SendReliable {
                        channel: CHANNEL_SIGNALING,
                        ..
                    }
            );
            if retry
                && self
                    .actions
                    .iter()
                    .take(index)
                    .any(|action| action == &self.actions[index])
            {
                self.actions.remove(index);
            } else {
                index += 1;
            }
        }
    }

    /// Carrier retirement must not wait behind a backpressured writer.
    pub fn poll_close_action(&mut self, now_ms: u64) -> Option<Action> {
        let index = self
            .actions
            .iter()
            .position(|action| matches!(action, Action::Close { .. }))?;
        let action = self.actions.remove(index)?;
        if let Action::Close { conn } = &action {
            self.graphics.retire_carrier(conn.0, self.is_ready());
            self.drain_graphics();
            self.reliable_blocked.retain(|writer| writer.0 != *conn);
            self.pong_owed.retain(|(owner, _)| *owner != *conn);
            // A dial still queued behind its close is one the host never
            // opened: it goes with the close, not after it.
            self.actions.retain(|action| {
                !matches!(action,
                Action::SendReliable { conn: owner, .. }
                | Action::SendProof { conn: owner, .. }
                | Action::Preface { conn: owner, .. }
                | Action::Dial { conn: owner, .. }
                | Action::DialDirect { conn: owner, .. }
                if owner == conn)
            });
            self.flush_reliable_owed(now_ms, CHANNEL_CTRL);
            self.flush_reliable_owed(now_ms, CHANNEL_PTY);
        }
        Some(action)
    }

    /// How many ordered host actions still own session resident state.
    pub fn host_actions_len(&self) -> usize {
        self.actions
            .iter()
            .filter(|action| action.is_host_output())
            .count()
    }

    /// Bytes owned by queued host outputs, excluding independent I/O actions.
    pub fn host_actions_bytes(&self) -> usize {
        self.actions.iter().map(Action::host_resident_bytes).sum()
    }

    /// Producer credits exclude the one bounded, coalesced clock projection.
    pub fn host_bearing_actions_len(&self) -> usize {
        self.actions
            .iter()
            .filter(|action| {
                action.is_host_output() && !matches!(action, Action::GraphicsClock { .. })
            })
            .count()
    }
    pub fn host_bearing_actions_bytes(&self) -> usize {
        self.actions
            .iter()
            .filter(|action| !matches!(action, Action::GraphicsClock { .. }))
            .map(Action::host_resident_bytes)
            .sum()
    }

    pub fn is_closed(&self) -> bool {
        matches!(self.phase, Phase::Closed)
    }

    pub fn is_ready(&self) -> bool {
        matches!(self.phase, Phase::Established(_))
            && (self.direct.path().is_some()
                || self
                    .lanes
                    .as_ref()
                    .is_some_and(|lanes| lanes.data[0].counterpart.is_some()))
    }

    /// Current authentication boundary, including one not yet drained by its host.
    pub fn display_lineage(&self) -> u32 {
        self.display_lineage
    }

    /// Host telemetry reads the one authenticated heartbeat estimator.
    pub fn rtt_ms(&self) -> Option<f64> {
        self.primary_path.and_then(|path| self.paths.rtt_ms(path))
    }

    pub fn quality(&self, now_ms: u64) -> quality::Snapshot {
        let mut snapshot = self.quality.snapshot(now_ms, self.input_retry.srtt());
        snapshot.network_rtt_ms = self.network_rtt_ms();
        snapshot
    }
    pub fn network_rtt_ms(&self) -> Option<f64> {
        self.primary_path.and_then(|path| self.quality.floor(path))
    }
    /// The primary is ranked from authenticated per-provider datagram RTTs.
    pub fn primary_path(&self) -> Option<PathKind> {
        self.primary_path
    }

    fn primary_conn(&self) -> Option<ConnId> {
        match self.primary_path {
            Some(PathKind::Direct) => self.direct.path(),
            Some(PathKind::Relay) => self
                .lanes
                .as_ref()
                .filter(|lanes| lanes.data[0].counterpart.is_some())
                .map(|lanes| lanes.interactive),
            None => None,
        }
    }

    fn refresh_primary(&mut self) {
        let selected = self.paths.primary();
        if self.primary_path != selected {
            self.primary_path = selected;
            self.primary_revision = self.primary_revision.wrapping_add(1);
            if let Some(path) = selected {
                self.quality.path(path);
                // Provider choice is latest state within this authentication fence.
                if let Some(action) = self
                    .actions
                    .iter_mut()
                    .rev()
                    .take_while(|action| !matches!(action, Action::DisplayFence(_)))
                    .find(|action| matches!(action, Action::Path(_)))
                {
                    *action = Action::Path(path);
                } else {
                    self.actions.push_back(Action::Path(path));
                }
            }
        }
        self.announce_carrier();
    }

    /// Tell the daemon the choice and both floors whenever either changed, so the one
    /// selection carries the daemon's sends too. A blocked CTRL writer owes it; its release
    /// asks again.
    fn announce_carrier(&mut self) {
        let Some(primary) = self.primary_path else {
            return;
        };
        // A sub-millisecond LAN floor reads 0 ms; 0 µs on the wire means unmeasured.
        let floor_us = |path| {
            self.paths.floor_ms(path).map_or(0, |ms| {
                u32::try_from(ms.saturating_mul(1_000))
                    .unwrap_or(u32::MAX)
                    .max(1)
            })
        };
        let next = CarrierPrimary {
            announcement: self
                .carrier_announced
                .map_or(1, |sent| sent.announcement + 1),
            direct: primary == PathKind::Direct,
            direct_floor_us: floor_us(PathKind::Direct),
            relay_floor_us: floor_us(PathKind::Relay),
        };
        if self.carrier_announced.is_some_and(|sent| {
            CarrierPrimary {
                announcement: next.announcement,
                ..sent
            } == next
        }) {
            return;
        }
        let Some(conn) = self.primary_conn() else {
            return;
        };
        if writer_lane_blocked(&self.reliable_blocked, conn, CHANNEL_CTRL) {
            return;
        }
        let Phase::Established(established) = &mut self.phase else {
            return;
        };
        if seal_reliable(
            established,
            &mut self.buffers,
            conn,
            CHANNEL_CTRL,
            &encode_proto_frame(MSG_TYPE_CARRIER_PRIMARY, &next.encode()),
            &mut self.actions,
        ) {
            self.carrier_announced = Some(next);
        }
    }

    /// This Noise session's `TUNNEL_READY`, the first it took, with the keys it was opened
    /// under, once; a tunnel session's driver takes it whenever it comes.
    pub fn take_tunnel_ready(
        &mut self,
    ) -> Option<(merkur_wire::tunnel::TunnelReady, merkur_e2e::FlowHandle)> {
        self.tunnel_ready.take()
    }

    /// The interactive edge lane, which a tunnel session's flow segments ride.
    pub fn interactive_lane(&self) -> Option<ConnId> {
        self.lanes.as_ref().map(|lanes| lanes.interactive)
    }

    /// The current Noise session's flow keys, for a tunnel session's flows.
    pub fn flows(&self) -> Option<merkur_e2e::FlowHandle> {
        if self.config.purpose != merkur_wire::tunnel::SessionPurpose::Tunnel {
            return None;
        }
        let Phase::Established(established) = &self.phase else {
            return None;
        };
        Some(established.transport.flows())
    }

    /// Tells the daemon this client no longer holds `released` (`FLOW_RELEASE`); `false` when
    /// it could not leave now, and the caller sends it again.
    pub fn release_flows(&mut self, released: &merkur_wire::tunnel::FlowSet) -> bool {
        if self.config.purpose != merkur_wire::tunnel::SessionPurpose::Tunnel {
            return false;
        }
        let Some(conn) = self.primary_conn() else {
            return false;
        };
        if writer_lane_blocked(&self.reliable_blocked, conn, CHANNEL_CTRL) {
            return false;
        }
        let Phase::Established(established) = &mut self.phase else {
            return false;
        };
        seal_reliable(
            established,
            &mut self.buffers,
            conn,
            CHANNEL_CTRL,
            &encode_proto_frame(MSG_TYPE_FLOW_RELEASE, &released.encode()),
            &mut self.actions,
        )
    }

    pub fn quality_revision(&self) -> u32 {
        self.quality
            .rtt_revision()
            .wrapping_add(self.primary_revision)
    }
    pub fn input_ack_projection(&self) -> (u32, u64) {
        self.quality.ack_projection()
    }
    pub fn input_sent_projection(&self) -> (u32, u64) {
        self.quality.sent_projection()
    }

    /// The current server-issued routing identity, for host telemetry only.
    pub fn session_id(&self) -> Option<&str> {
        self.issued
            .as_ref()
            .map(|issued| issued.session_id.as_str())
    }

    /// The host stopped its driver. Unacknowledged input remains for a later
    /// connect, but no queued output, attempt, key or timer crosses the stop.
    pub fn suspend(&mut self, now_ms: u64) {
        self.input_retry.restart();
        self.close_lanes();
        self.cancel_candidate();
        self.reset_direct(false);
        self.heartbeat.stop();
        self.phase = Phase::Idle;
        self.issued = None;
        // The host retires every carrier it holds, held ones too.
        self.held = None;
        self.renewal = None;
        self.resume = None;
        self.retry_at_ms = None;
        self.maintenance_ms = None;
        self.resume_watchdog_ms = None;
        self.display_acks.reset();
        self.display_owed.clear();
        self.display_ack_owed = None;
        self.resync_rows_owed = None;
        self.unjudged_owed = None;
        self.pong_owed.clear();
        self.host_observation_owed = std::array::from_fn(|_| None);
        self.outbox.revoke_provenance();
        self.graphics.restart();
        self.geometry.reset();
        self.actions.clear();
        // The stop ends an attempt the host itself cancelled; the account of it
        // is the one output that crosses.
        let ended = self.recovery.reset(now_ms, CancellationInitiator::Owner);
        self.publish_recovery(ended);
    }

    /// Start a fresh issuance for `daemon_id`. `edge` is the edge the host
    /// last saw an issuance for that daemon name: its lanes open while the
    /// server answers, and attach only if the answer names the same edge.
    pub fn connect(
        &mut self,
        now_ms: u64,
        daemon_id: &str,
        edge: Option<EdgeHint>,
        direct: Option<DirectHint>,
        entropy: &mut impl Entropy,
    ) {
        let ended = self.recovery.reset(now_ms, CancellationInitiator::Owner);
        self.publish_recovery(ended);
        self.perf_epoch = None;
        self.input_retry.cancel();
        self.quality = quality::Quality::default();
        self.daemon_id = daemon_id.to_string();
        self.edge_hint = edge;
        self.direct.remember(direct);
        self.recovering = false;
        self.failures = 0;
        self.backoff_delay_ms = 0;
        self.capability_expires_ms = None;
        self.issue(now_ms, entropy);
    }

    /// A fresh issuance for the current daemon. It supersedes the last one, and
    /// unacknowledged input carries over.
    fn issue(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        let pending = PendingAuth::new(entropy);
        let issuance_id = uuid_v4(entropy);
        self.begin_issuance(now_ms, pending, issuance_id, true);
    }

    /// Everything the session being replaced held ends, and `pending` waits
    /// for its issuance: one this asks for (`request`), or a resume's that the
    /// server answered with already.
    fn begin_issuance(
        &mut self,
        now_ms: u64,
        pending: PendingAuth,
        issuance_id: String,
        request: bool,
    ) {
        // A new session: its daemon may be another process, on another
        // network for all this one knows.
        self.reset_direct(false);
        self.close_lanes();
        self.cancel_candidate();
        // The remembered endpoint dials beside the edge from the start; it
        // upgrades as soon as the session is authenticated.
        self.issuance_dial = self.dial_direct_hint();
        self.heartbeat.stop();
        self.geometry.reset();
        // Every authentication rotates the viewer's model: what it painted
        // for a held record belongs to the lineage that is ending.
        self.input_retry.restart();
        self.outbox.revoke_provenance();
        self.retry_at_ms = None;
        self.incumbent_lost = false;
        self.rebind_refused = false;
        self.renewal = None;
        self.resume = None;
        self.maintenance_ms = None;
        self.resume_watchdog_ms = None;
        self.generation_base = 0;
        let supersedes_issuance_id = self.issuance_id.replace(issuance_id.clone());
        self.begin_attempt(now_ms, RecoveryPath::Issuance);
        self.actions.push_back(Action::Status(if self.recovering {
            Status::Reconnecting
        } else {
            Status::Connecting
        }));
        self.release_held();
        if request {
            let (client_nonce, encapsulation_key) = pending.request_fields();
            self.actions
                .push_back(Action::RequestIssuance(IssuanceRequest {
                    purpose: self.config.purpose,
                    delegation_id: self.delegation.certificate.delegation_id.clone(),
                    daemon_id: self.daemon_id.clone(),
                    browser_node_id: self.config.browser_node_id.clone(),
                    issuance_id,
                    supersedes_issuance_id,
                    client_nonce,
                    encapsulation_key,
                }));
            // The server anchors a daemon's sessions on one edge: its three
            // lanes complete their handshakes while it answers.
            if let Some(edge) = self.edge_hint.clone() {
                for lane in [EdgeLane::Signaling, EdgeLane::Interactive, EdgeLane::Bulk] {
                    let conn = self.hold(&edge, lane);
                    self.recovery.dialed(conn, attempt_lane(lane));
                }
            }
        }
        self.phase = Phase::Issuing {
            pending: Box::new(pending),
        };
    }

    /// A carrier took a datagram with input up to `top_seq`.
    fn on_input_datagram_sent(&mut self, now_ms: u64, conn: ConnId, top_seq: u32) {
        let current = self.direct.path() == Some(conn)
            || self
                .lanes
                .as_ref()
                .is_some_and(|lanes| lanes.interactive == conn);
        if !self.is_ready() || !current || top_seq == 0 {
            return;
        }
        let Some(local) = self.outbox.mapping().local_for_wire(top_seq) else {
            return;
        };
        if self
            .input_retry
            .emitted(now_ms, top_seq, !self.outbox.is_empty())
        {
            self.input_conn = Some(conn);
            self.quality.sent(now_ms, local);
        }
    }

    pub fn handle(&mut self, now_ms: u64, event: Event<'_>, entropy: &mut impl Entropy) {
        if self.is_closed() {
            return;
        }
        let retired = if let Event::Closed { conn, .. } | Event::DialFailed(conn) = &event {
            Some(*conn)
        } else {
            None
        };
        if let Event::Closed { conn, .. } | Event::DialFailed(conn) = &event {
            self.reliable_blocked.retain(|writer| writer.0 != *conn);
            self.pong_owed.retain(|(owner, _)| *owner != *conn);
            self.actions.retain(|action| {
                !matches!(action,
                Action::SendReliable { conn: owner, .. }
                | Action::SendProof { conn: owner, .. }
                | Action::Preface { conn: owner, .. }
                if owner == conn)
            });
        }
        match event {
            Event::AuthorizationDenied => self.fail(now_ms, CloseReason::AuthRejected),
            Event::DaemonUnlinked => self.fail(now_ms, CloseReason::DaemonUnlinked),
            Event::PlanRequired => self.fail(now_ms, CloseReason::PlanRequired),
            Event::IssuanceFailed => {
                if matches!(self.phase, Phase::Issuing { .. }) {
                    self.attempt_failed(now_ms, entropy);
                }
            }
            Event::Issued(issuance) => self.on_issued(now_ms, issuance, entropy),
            Event::Renewed(capability) => self.on_renewed(now_ms, capability, entropy),
            Event::Resumed(answer) => self.on_resumed(now_ms, answer, entropy),
            Event::Connected(conn) if self.direct.owns(conn) => {
                self.on_direct_connected(now_ms, conn)
            }
            Event::DialFailed(conn) | Event::Closed { conn, .. } if self.direct.owns(conn) => {
                self.on_direct_closed(now_ms, conn);
                self.relayless_path_check(now_ms, entropy);
            }
            Event::Reliable {
                conn,
                channel: CHANNEL_CTRL,
                payload,
                ..
            } if self.unadopted_direct(conn) => self.on_unadopted(now_ms, conn, payload, entropy),
            Event::Connected(conn) => self.on_connected(now_ms, conn, entropy),
            Event::DialFailed(conn) => self.on_closed(now_ms, conn, false, false, entropy),
            Event::Closed {
                conn,
                egress_budget,
            } => self.on_closed(now_ms, conn, true, egress_budget, entropy),
            Event::Splice(conn, event) => self.on_splice(now_ms, conn, event, entropy),
            Event::Reliable {
                conn,
                source,
                channel,
                payload,
            } => self.on_reliable(now_ms, conn, source, channel, payload, entropy),
            Event::Datagram { conn, payload } => self.on_datagram(now_ms, conn, payload),
            Event::InputDatagramSent { conn, top_seq } => {
                self.on_input_datagram_sent(now_ms, conn, top_seq);
            }
            Event::Proof { conn, payload } => self.on_proof(now_ms, conn, payload, entropy),
            Event::Finite { conn, stream, part } => {
                let ready = self.is_ready();
                if let Phase::Established(established) = &mut self.phase {
                    self.graphics.on_finite(
                        &mut established.transport,
                        conn.0,
                        stream,
                        part,
                        ready,
                    );
                }
                self.drain_graphics();
            }
        }
        if let Some(conn) = retired {
            self.graphics.retire_carrier(conn.0, self.is_ready());
            self.drain_graphics();
            self.flush_reliable_owed(now_ms, CHANNEL_CTRL);
            self.flush_reliable_owed(now_ms, CHANNEL_PTY);
        }
        self.drain_verdicts(now_ms, entropy);
        self.coalesce_io_retries();
    }

    pub fn next_deadline(&self) -> Option<u64> {
        if self.is_closed() {
            return None;
        }
        let hello = self
            .lanes
            .iter()
            .flat_map(|lanes| lanes.data.iter())
            .flat_map(|lane| [lane.next_hello_ms, lane.redial_at_ms, lane.deadline_ms])
            .flatten();
        let candidate = self
            .candidate
            .iter()
            .flat_map(|candidate| [candidate.deadline_ms, candidate.retransmit_ms])
            .flatten();
        let renewal = self
            .renewal
            .as_ref()
            .and_then(|renewal| renewal.retransmit_ms);
        let join = self.lanes.as_ref().and_then(|lanes| lanes.join_redial_ms);
        let signing = match &self.phase {
            Phase::Dialing {
                unsigned: Some(waiting),
                ..
            } => Some(waiting.deadline_ms),
            _ => None,
        };
        hello
            .chain(candidate)
            .chain(signing)
            .chain(self.heartbeat.next_deadline())
            .chain(self.input_retry.deadline())
            .chain(self.retry_at_ms)
            .chain(self.maintenance_ms)
            .chain(renewal)
            .chain(join)
            .chain(self.resume_watchdog_ms)
            .chain(self.direct.next_deadline())
            .min()
    }

    /// The newest input went unanswered for its retry time: send it again, on both paths, and ask
    /// whether the daemon is there.
    fn on_input_unanswered(&mut self, now_ms: u64) {
        let before = self.actions.len();
        self.has_lost = true;
        self.flush_input(now_ms, true);
        self.copy_input_to_other_path(before);
        let (heartbeat, mut link) = self.liveness();
        heartbeat.answer_overdue(now_ms, &mut link);
    }

    pub fn handle_timeout(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        if self.is_closed() {
            return;
        }
        if let Phase::Dialing {
            unsigned: Some(waiting),
            ..
        } = &self.phase
            && waiting.deadline_ms <= now_ms
        {
            // The host's signer never answered; its late answer is dropped.
            let ended = self.recovery.end(
                now_ms,
                Some(RecoveryEndReason::AuthTimeout),
                CancellationInitiator::Attempt,
            );
            self.publish_recovery(ended);
            self.attempt_failed(now_ms, entropy);
        }
        if self.input_retry.fire(now_ms) {
            self.on_input_unanswered(now_ms);
        }
        if self.retry_at_ms.is_some_and(|at| at <= now_ms) {
            self.retry_at_ms = None;
            self.recover(now_ms, entropy);
        }
        if self.resume_watchdog_ms.is_some_and(|at| at <= now_ms) {
            self.resume_watchdog_ms = None;
            self.request_display_snapshot(now_ms);
        }
        self.handle_direct_path_timeouts(now_ms, entropy);
        if self.maintenance_ms.is_some_and(|at| at <= now_ms) {
            self.maintenance_ms = None;
            self.start_renewal(now_ms, false, entropy);
        }
        if self
            .renewal
            .as_ref()
            .and_then(|renewal| renewal.retransmit_ms)
            .is_some_and(|at| at <= now_ms)
        {
            self.send_renewal(now_ms, entropy);
        }
        if let Some(candidate) = self.candidate.as_mut() {
            if candidate.deadline_ms.is_some_and(|at| at <= now_ms) {
                // Nothing decided the attempt in time: it ends, and a later one
                // reconciles whatever it left uncertain.
                self.candidate_ended(now_ms, entropy);
            } else if candidate.retransmit_ms.is_some_and(|at| at <= now_ms) {
                let flight = match &candidate.stage {
                    CandidateStage::Reconciling(reconcile)
                    | CandidateStage::Committing { reconcile, .. } => {
                        Some(reconcile.flight.to_json())
                    }
                    _ => None,
                };
                candidate.retransmit_ms = Some(now_ms + self.heartbeat.rto_ms().ceil() as u64);
                if let Some(flight) = flight {
                    self.actions
                        .push_back(Self::flight_action(candidate, flight.into_bytes()));
                }
            }
        }
        if let Some(lanes) = self.lanes.as_mut() {
            let conns = [lanes.interactive, lanes.bulk];
            for (index, lane) in lanes.data.iter_mut().enumerate() {
                if lane.next_hello_ms.is_some_and(|at| at <= now_ms) {
                    lane.next_hello_ms = None;
                    if lane.counterpart.is_none() && lane.attempts < HELLO_ATTEMPTS {
                        Self::push_hello(
                            &mut self.actions,
                            lanes.signaling,
                            conns[index],
                            index,
                            lane,
                            now_ms,
                        );
                    }
                }
            }
        }
        for index in 0..2 {
            let Some(lanes) = self.lanes.as_mut() else {
                break;
            };
            let conn = if index == 0 {
                lanes.interactive
            } else {
                lanes.bulk
            };
            let lane = &mut lanes.data[index];
            if lane.redial_at_ms.is_some_and(|at| at <= now_ms) {
                self.redial_data_attachment(index, entropy);
            } else if lane.deadline_ms.is_some_and(|at| at <= now_ms) {
                // Nothing acknowledged its HELLO: the attachment is dead.
                self.actions.push_back(Action::Close { conn });
                self.data_attachment_ended(now_ms, index, true, false, entropy);
            }
        }
        let (heartbeat, mut link) = self.liveness();
        if heartbeat.handle_timeout(now_ms, &mut link) {
            self.quality.tick();
        }
        self.drain_verdicts(now_ms, entropy);
        self.coalesce_io_retries();
    }

    /// The operating system reports a network path change.
    pub fn connectivity_hint(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        self.wake_recovery(now_ms, RecoveryTrigger::ConnectivityHint, entropy);
    }

    /// The page came back from the background. Its carriers may be zombies,
    /// its authorization epoch may have lapsed while nothing ran, and its
    /// lineage may have outlived the daemon's hold, so one probe, one
    /// candidate and one resume request start together. The daemon answers
    /// the request: while it holds the lineage, with a renewal that rides the
    /// candidate ahead of its rebind request; otherwise with a fresh issuance.
    /// The incumbent still wins if it answers first.
    pub fn resumed(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        self.wake_recovery(now_ms, RecoveryTrigger::PageResumed, entropy);
        if self.candidate.is_some() {
            self.start_resume(now_ms, entropy);
        }
        self.coalesce_io_retries();
    }

    /// A hint, not proof: on an established session it adds one probe
    /// without restarting the ladder and starts one candidate beside the
    /// incumbent; during a backoff it wakes the wait without resetting its
    /// exponent. It never interrupts an attempt.
    fn wake_recovery(&mut self, now_ms: u64, trigger: RecoveryTrigger, entropy: &mut impl Entropy) {
        if self.retry_at_ms.is_some() {
            self.recovery.trigger(trigger);
            self.retry_at_ms = Some(now_ms);
        } else if matches!(self.phase, Phase::Established(_)) {
            self.recovery.trigger(trigger);
            let (heartbeat, mut link) = self.liveness();
            heartbeat.probe_without_resetting(now_ms, &mut link);
            self.start_candidate(now_ms, entropy);
        }
        self.handle_timeout(now_ms, entropy);
    }

    /// Queue one input record and send the cumulative run. The host numbers
    /// records contiguously from its own counter, `local_seq`; `modelled`
    /// says the viewer's speculative model painted this record's effect.
    pub fn send_input(&mut self, now_ms: u64, local_seq: u32, mut record: Vec<u8>, modelled: bool) {
        if self.is_closed() {
            use zeroize::Zeroize;
            record.zeroize();
            return;
        }
        if self.outbox.admit(local_seq, record, modelled) {
            self.flush_input(now_ms, false);
        } else {
            self.fail(now_ms, CloseReason::InputOverflow);
        }
    }

    pub fn input_released_local(&self) -> u32 {
        self.outbox.released_local()
    }

    /// One display ACK from the viewer, on the ACK datagram lane and, when it
    /// carries what a lost datagram would strand, on the reliable control
    /// lane too. Without a carrier it is dropped: the next ACK restates it.
    pub fn send_display_ack(&mut self, now_ms: u64, ack: &DisplayAckPayload, durable: bool) {
        if !self.is_ready() {
            return;
        }
        self.has_lost |=
            display_ack::names_a_loss(ack) || ack.recovered.iter().any(|&word| word != 0);
        self.send_display_ack_datagram(ack);
        let body = ack.encode();
        if !self.has_reliable_capacity(CHANNEL_CTRL) {
            self.display_ack_owed = Some((*ack, durable));
        } else if self.display_acks.admit(now_ms, ack, durable) {
            self.send_sealed_reliable(
                CHANNEL_CTRL,
                &encode_proto_frame(MSG_TYPE_DISPLAY_ACK, &body),
            );
        }
    }

    /// Name rows of `generation` the grid cannot vouch for; the daemon disowns and re-sends
    /// them.
    pub fn send_display_resync_rows(&mut self, generation: u32, rows: &[u16]) {
        if !self.is_ready() || rows.is_empty() {
            return;
        }
        if !self.has_reliable_capacity(CHANNEL_CTRL) {
            if self
                .resync_rows_owed
                .as_ref()
                .is_none_or(|(owed_generation, _)| *owed_generation != generation)
            {
                self.resync_rows_owed = Some((generation, Box::new([0u64; 1024])));
            }
            if let Some((_, bitmap)) = &mut self.resync_rows_owed {
                for &row in rows {
                    bitmap[usize::from(row) / 64] |= 1u64 << (usize::from(row) % 64);
                }
            }
            return;
        }
        let Ok(count) = u16::try_from(rows.len()) else {
            return;
        };
        let mut body = Vec::with_capacity(6 + rows.len() * 2);
        body.extend_from_slice(&generation.to_be_bytes());
        body.extend_from_slice(&count.to_be_bytes());
        for row in rows {
            body.extend_from_slice(&row.to_be_bytes());
        }
        self.send_sealed_reliable(
            CHANNEL_CTRL,
            &encode_proto_frame(MSG_TYPE_DISPLAY_RESYNC_ROWS, &body),
        );
    }

    /// The rows a screen check covered, as the viewer has them, or none when it could not be
    /// judged. The daemon takes a check it hears nothing of for confirmed, so one there is no
    /// room to answer is owed the answer that it could not be judged, and comes again.
    pub fn send_display_row_hashes(&mut self, generation: u32, rows: &[(u16, u64)]) {
        if !self.is_ready() {
            return;
        }
        if !self.has_reliable_capacity(CHANNEL_CTRL) {
            self.unjudged_owed = Some(generation);
            return;
        }
        let mut body = Vec::with_capacity(4 + rows.len() * 10);
        body.extend_from_slice(&generation.to_be_bytes());
        for (row, hash) in rows {
            body.extend_from_slice(&row.to_be_bytes());
            body.extend_from_slice(&hash.to_be_bytes());
        }
        self.send_sealed_reliable(
            CHANNEL_CTRL,
            &encode_proto_frame(MSG_TYPE_DISPLAY_ROW_HASHES, &body),
        );
    }

    /// Ask the daemon for a complete snapshot.
    pub fn request_display_snapshot(&mut self, now_ms: u64) {
        self.quality.resync(now_ms);
        self.send_display_control(encode_proto_frame(MSG_TYPE_DISPLAY_SNAPSHOT_REQUEST, &[]));
    }

    /// Cold host measurement/policy controls. Authority-bearing viewer and
    /// input messages have typed methods and can never enter through this path.
    pub fn send_host_observation(&mut self, frame: &[u8]) -> bool {
        let Some((kind, _)) = decode_proto_frame(frame) else {
            return false;
        };
        let Some((_, body)) = decode_proto_frame(frame) else {
            return false;
        };
        let slot = match kind {
            merkur_wire::protocol::MSG_TYPE_TRANSPORT_HINT if body.len() == 11 => 0,
            merkur_wire::protocol::MSG_TYPE_DISPLAY_RECEIVER_PROFILE
                if body.len() >= 13
                    && body[12] <= 48
                    && body.len() == 13 + usize::from(body[12]) * 20
                    && u32::from_be_bytes(body[..4].try_into().expect("profile revision")) != 0
                    && u32::from_be_bytes(body[4..8].try_into().expect("profile age"))
                        <= 30 * 24 * 60 * 60 * 1_000 =>
            {
                1
            }
            merkur_wire::protocol::MSG_TYPE_PERF_ENABLE
                if merkur_wire::protocol::parse_perf_timing_config(body).is_some() =>
            {
                2
            }
            merkur_wire::protocol::MSG_TYPE_PERF_GRID_CONVERGENCE_REQUEST
                if merkur_wire::protocol::parse_perf_grid_convergence_request(body).is_some() =>
            {
                3
            }
            _ => return false,
        };
        if !self.is_ready() {
            return false;
        }
        if kind == merkur_wire::protocol::MSG_TYPE_PERF_ENABLE {
            let Some((_, body)) = decode_proto_frame(frame) else {
                return false;
            };
            let Some(config) = merkur_wire::protocol::parse_perf_timing_config(body) else {
                return false;
            };
            self.perf_epoch = config.enabled.then_some(config.observation_epoch);
            self.graphics.observe(config.enabled);
        }
        if self.has_reliable_capacity(CHANNEL_CTRL) {
            self.send_sealed_reliable(CHANNEL_CTRL, frame);
        } else {
            self.host_observation_owed[slot] = Some(frame.to_vec());
        }
        true
    }

    /// The host retained a program request. The daemon can stop re-offering it.
    pub fn acknowledge_open_url(&mut self, id: OpenUrlId) {
        self.send_display_control(encode_proto_frame(MSG_TYPE_OPEN_URL_ACK, &id.encode()));
    }

    /// The viewer's claim about its grid, for the lineage its fence opened.
    /// Unanswered once it has left, it falls back to a snapshot request.
    pub fn send_display_resume(&mut self, now_ms: u64, resume: &DisplayResume) {
        if self.is_ready() {
            self.resume_watchdog_ms = Some(now_ms + DISPLAY_RESUME_WATCHDOG_MS);
        }
        self.send_display_control(resume.encode());
    }

    /// The graphics assets the viewer's scene of display lineage `epoch`
    /// needs, largest first. A scene of another lineage is the viewer's last
    /// session's and is dropped.
    pub fn graphics_demand(&mut self, epoch: u32, demands: Vec<graphics::GraphicsDemand>) {
        if !matches!(self.phase, Phase::Established(_)) || epoch != self.display_lineage {
            return;
        }
        let ready = self.is_ready();
        self.graphics.replace(epoch, demands, ready);
        self.drain_graphics();
    }

    fn drain_graphics(&mut self) {
        if let Some(intent) = self.geometry.take_intent() {
            self.outbox.fence(intent.frame, intent.epoch);
        }
        for frame in self.geometry.take_out() {
            self.send_display_control(frame);
        }
        for out in self.graphics.take_out() {
            match out {
                graphics::Out::Control(frame) => self.send_display_control(frame),
                graphics::Out::Asset {
                    epoch,
                    key,
                    asset,
                    job,
                    bytes,
                } => self.actions.push_back(Action::GraphicsAsset {
                    epoch,
                    key,
                    asset,
                    job,
                    bytes,
                }),
                graphics::Out::Phase {
                    phase,
                    job,
                    bytes,
                    failed,
                } => self.actions.push_back(Action::GraphicsJob {
                    phase,
                    job,
                    bytes,
                    failed,
                }),
            }
        }
    }

    /// A carrier came: graphics refusals it may have caused are asked again,
    /// and the geometry's state is learned again.
    fn graphics_admit(&mut self) {
        let ready = self.is_ready();
        self.graphics.readmit(ready);
        self.geometry.refresh(ready);
        self.drain_graphics();
    }

    /// A carrier went: whatever graphics exchange it may have carried is
    /// asked again, and so is the geometry's state.
    fn graphics_interrupt(&mut self) {
        let ready = self.is_ready();
        self.graphics.interrupt(ready);
        self.geometry.refresh(ready);
        self.drain_graphics();
    }

    /// The host's viewport: cells, and one cell in logical pixels when the
    /// host knows them. Sent when this client owns the shared geometry, or
    /// claimed with while focused.
    pub fn set_viewport(&mut self, cols: u16, rows: u16, cell: Option<(f64, f64)>) {
        let fixed = |pixels: f64| (pixels * 65_536.0).round() as u32;
        let (cell_width, cell_height) =
            cell.map_or((0, 0), |(width, height)| (fixed(width), fixed(height)));
        let viewport = geometry::Viewport {
            cols,
            rows,
            cell_width,
            cell_height,
        };
        let ready = self.is_ready();
        self.geometry.set_viewport(viewport, ready);
        self.drain_graphics();
    }

    /// Whether the host's window is the focused one, which claims the shared
    /// geometry for its viewport.
    pub fn set_focused(&mut self, focused: bool) {
        let ready = self.is_ready();
        self.geometry.set_focused(focused, ready);
        self.drain_graphics();
    }

    /// The user asked for the shared geometry.
    pub fn take_geometry(&mut self) {
        let ready = self.is_ready();
        self.geometry.take_control(ready);
        self.drain_graphics();
    }

    /// One viewer control frame on the reliable control lane, held in order
    /// until the carrier can take it. A new session drops what the last one
    /// owed.
    fn send_display_control(&mut self, frame: Vec<u8>) {
        if self.is_ready() && self.has_reliable_capacity(CHANNEL_CTRL) {
            self.send_sealed_reliable(CHANNEL_CTRL, &frame);
        } else if frame.first() == Some(&MSG_TYPE_RESIZE)
            && let Some(owed) = self
                .display_owed
                .iter_mut()
                .find(|owed| owed.first() == Some(&MSG_TYPE_RESIZE))
        {
            // The newest viewport supersedes an owed one under the same grant.
            *owed = frame;
        } else if !self.display_owed.contains(&frame) {
            self.display_owed.push(frame);
        }
    }

    /// The ladder and the incumbent it probes, borrowed apart.
    fn liveness(&mut self) -> (&mut Heartbeat, IncumbentLink<'_>) {
        (
            &mut self.heartbeat,
            IncumbentLink {
                phase: &mut self.phase,
                lanes: self.lanes.as_ref(),
                direct: self.direct.path(),
                probe: self.direct.probe_mut(),
                outbox: &self.outbox,
                buffers: &mut self.buffers,
                actions: &mut self.actions,
                blocked: &self.reliable_blocked,
                has_lost: self.has_lost,
                pongs: &mut self.pongs,
            },
        )
    }

    /// Keep a pong for the next ping on its connection, in place of that connection's last one, or
    /// of the older when it is new.
    fn keep_pong(&mut self, pong: TimedPong) {
        let at = self
            .pongs
            .iter()
            .position(|kept| kept.is_some_and(|kept| kept.conn == pong.conn))
            .unwrap_or_else(|| {
                let [first, second] = self.pongs.map(|kept| kept.map(|kept| kept.at_ms));
                usize::from(second < first)
            });
        self.pongs[at] = Some(pong);
    }

    /// Incumbent progress cannot settle a final that may have committed remotely.
    fn final_unresolved(&self) -> bool {
        self.candidate.as_ref().is_some_and(|c| c.final_sent)
            || matches!(&self.phase, Phase::Established(e) if e.uncertain.is_some())
    }

    /// Recovery reads the ladder's conclusions after every event and timeout.
    fn drain_verdicts(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        while let Some(verdict) = self.heartbeat.poll_verdict() {
            match verdict {
                // Weak evidence: start paying for a candidate, evict nothing.
                Verdict::Escalated => {
                    self.has_lost = true;
                    self.recovery.trigger(RecoveryTrigger::PongDeadlineLapsed);
                    self.start_candidate(now_ms, entropy)
                }
                Verdict::Failed => {
                    self.recovery.trigger(RecoveryTrigger::PongDeadlineLapsed);
                    if !self.incumbent_lost {
                        self.incumbent_lost = true;
                        self.actions.push_back(Action::Status(Status::Reconnecting));
                    }
                    self.recover(now_ms, entropy);
                }
                // A round trip ended the suspicion that bought the candidate.
                Verdict::Progress => {
                    // Data progress can settle a suspicion, but cannot restore
                    // a signaling attachment whose close was already observed.
                    let signaling_up = self.lanes.as_ref().is_some_and(|lanes| lanes.signaling_up);
                    // Progress cannot restore keys that can seal nothing more.
                    let keys_live = !self.keys_exhausted();
                    if signaling_up
                        && keys_live
                        && self
                            .candidate
                            .as_ref()
                            .is_some_and(|candidate| !candidate.final_sent)
                    {
                        let ended = self.recovery.end(
                            now_ms,
                            Some(RecoveryEndReason::IncumbentProgress),
                            CancellationInitiator::Incumbent,
                        );
                        self.publish_recovery(ended);
                        self.cancel_candidate();
                    }
                    if signaling_up
                        && keys_live
                        && !self.final_unresolved()
                        && self.incumbent_lost
                        && self.is_ready()
                    {
                        self.incumbent_lost = false;
                        self.actions.push_back(Action::Status(Status::Ready));
                        self.graphics_admit();
                    }
                }
            }
        }
        // Keys that can seal nothing more end the incumbent as a failed
        // heartbeat does. The rebind or issuance that follows agrees fresh
        // keys, whose counters start at zero.
        if self.keys_exhausted() {
            self.recovery.trigger(RecoveryTrigger::KeysExhausted);
            if !self.incumbent_lost {
                self.incumbent_lost = true;
                self.actions.push_back(Action::Status(Status::Reconnecting));
            }
            self.recover(now_ms, entropy);
        }
    }

    /// The established session's transport, for a test that reaches a
    /// counter state sealing cannot reach in a test's lifetime.
    #[cfg(test)]
    pub(crate) fn established_transport_for_test(&mut self) -> &mut merkur_e2e::NoiseTransport {
        let Phase::Established(established) = &mut self.phase else {
            panic!("the session is established");
        };
        &mut established.transport
    }

    /// Whether the established session's keys can seal nothing more: one of
    /// its lanes sealed its last counter (`NoiseTransport::exhausted`).
    fn keys_exhausted(&self) -> bool {
        matches!(&self.phase, Phase::Established(established) if established.transport.exhausted())
    }

    fn next_conn_id(&mut self) -> ConnId {
        let conn = ConnId(self.next_conn);
        self.next_conn += 1;
        conn
    }

    /// The routing preface of `lane`'s `attachment` for the current issuance.
    fn routing_preface(&self, lane: EdgeLane, attachment: RoutingAttachment) -> Vec<u8> {
        let issuance = self.issued.as_ref().expect("an issuance names the edge");
        RoutingPreface {
            session_id: lane.routing_id(&issuance.session_id),
            role: Role::Browser,
            version: PREFACE_VERSION,
            attachment,
            daemon_id: issuance.daemon_id.clone(),
            ticket: issuance.edge_attach_ticket.clone(),
        }
        .encode()
    }

    /// One edge attachment for the current issuance.
    fn dial(&mut self, lane: EdgeLane, attachment: RoutingAttachment) -> ConnId {
        let candidate = matches!(attachment, RoutingAttachment::Candidate { .. });
        let preface = self.routing_preface(lane, attachment);
        let edge = EdgeHint::of(self.issued.as_ref().expect("an issuance names the edge"));
        let conn = self.next_conn_id();
        self.actions.push_back(Action::Dial {
            conn,
            lane,
            url: edge.url,
            cert_hashes: edge.cert_hashes,
            preface: Some(preface),
            candidate,
        });
        conn
    }

    /// The primary attachment of `lane` for a new issuance or a published
    /// successor: the connection held open for it when that connection went
    /// to the edge the issuance names, pinned to the same certificates, else a
    /// fresh dial.
    fn attach(&mut self, lane: EdgeLane) -> ConnId {
        let edge = EdgeHint::of(self.issued.as_ref().expect("an issuance names the edge"));
        let Some(conn) = self
            .held
            .as_mut()
            .filter(|held| held.edge == edge)
            .and_then(|held| held.conns[lane_slot(lane)].take())
        else {
            return self.dial(lane, RoutingAttachment::Primary);
        };
        let preface = self.routing_preface(lane, RoutingAttachment::Primary);
        self.actions.push_back(Action::Preface { conn, preface });
        conn
    }

    /// A connection to `edge` for `lane`, opened before its preface is known.
    fn hold(&mut self, edge: &EdgeHint, lane: EdgeLane) -> ConnId {
        let conn = self.next_conn_id();
        let held = self.held.get_or_insert_with(|| HeldDials {
            edge: edge.clone(),
            conns: [None; 3],
        });
        debug_assert!(held.edge == *edge, "one edge holds connections at a time");
        held.conns[lane_slot(lane)] = Some(conn);
        self.actions.push_back(Action::Dial {
            conn,
            lane,
            url: edge.url.clone(),
            cert_hashes: edge.cert_hashes.clone(),
            preface: None,
            candidate: false,
        });
        conn
    }

    /// Closes every held connection no attachment took.
    fn release_held(&mut self) {
        let Some(held) = self.held.take() else {
            return;
        };
        for conn in held.conns.into_iter().flatten() {
            self.actions.push_back(Action::Close { conn });
        }
    }

    /// A held connection ended before any attachment took it. Its lane dials
    /// afresh when it is needed.
    fn held_ended(&mut self, conn: ConnId) -> bool {
        let Some(slot) = self
            .held
            .as_mut()
            .and_then(|held| held.conns.iter_mut().find(|slot| **slot == Some(conn)))
        else {
            return false;
        };
        *slot = None;
        true
    }

    fn on_issued(
        &mut self,
        now_ms: u64,
        issuance: Option<Box<Issuance>>,
        entropy: &mut impl Entropy,
    ) {
        let Phase::Issuing { .. } = self.phase else {
            return;
        };
        let Phase::Issuing { pending, .. } = std::mem::replace(&mut self.phase, Phase::Idle) else {
            unreachable!()
        };
        let Some(issuance) = issuance.filter(|issued| issued.daemon_id == self.daemon_id) else {
            return self.fail(now_ms, CloseReason::IssuanceFailed);
        };
        let unsigned = match pending.bind(&issuance, &self.delegation, &self.config.browser_node_id)
        {
            Ok(unsigned) => unsigned,
            Err(error) => return self.fail(now_ms, CloseReason::Auth(error)),
        };
        let issued = self.recovery.issued(
            now_ms,
            self.issuance_id.as_deref().unwrap_or_default(),
            &issuance.session_id,
        );
        self.publish_recovery(issued);
        self.capability_expires_ms = Some(now_ms + issuance.session_token_expires_in_ms);
        let signature = self.request_signature(unsigned.proof().to_vec());
        self.edge_hint = Some(EdgeHint::of(&issuance));
        self.issued = Some(issuance);
        // All three dials start in the same turn as the signature request,
        // signaling first; authentication never waits for the data dials.
        // Connections held for this edge attach at once; any other edge's close.
        let signaling = self.attach(EdgeLane::Signaling);
        let interactive = self.attach(EdgeLane::Interactive);
        let bulk = self.attach(EdgeLane::Bulk);
        self.release_held();
        self.recovery.dialed(signaling, AttemptLane::Signaling);
        self.recovery.dialed(interactive, AttemptLane::Interactive);
        self.recovery.dialed(bulk, AttemptLane::Bulk);
        let mut data = [DataAttachment::default(), DataAttachment::default()];
        for lane in &mut data {
            lane.nonce = entropy.array();
            lane.dials = 1;
        }
        self.lanes = Some(Lanes {
            signaling,
            interactive,
            bulk,
            signaling_up: false,
            data,
            relay_paused: false,
            joining: None,
            signaling_ended: false,
            join_redial_ms: None,
            join_failures: 0,
        });
        self.phase = Phase::Dialing {
            unsigned: Some(Unsigned {
                id: signature,
                deadline_ms: now_ms + AUTH_PHASE_WATCHDOG_MS,
                auth: Box::new(unsigned),
            }),
            bound: None,
            flight: None,
            carrier: None,
        };
    }

    fn on_connected(&mut self, now_ms: u64, conn: ConnId, entropy: &mut impl Entropy) {
        if self
            .candidate
            .as_ref()
            .is_some_and(|candidate| candidate.conn == conn)
        {
            return self.on_candidate_connected(now_ms, entropy);
        }
        if self.is_direct_dial(conn) {
            return self.on_direct_dial_connected(now_ms, conn, entropy);
        }
        let Some(lanes) = self.lanes.as_mut() else {
            return;
        };
        self.recovery.lane(conn, LaneOutcome::Ready);
        if conn == lanes.signaling && lanes.joining.is_some() {
            return self.send_join();
        }
        if conn == lanes.signaling {
            lanes.signaling_up = true;
            // The host writes a dial's preface as it opens it.
            let carrier = self.recovery.phase(now_ms, RecoveryPhase::PrefaceSent);
            self.publish_recovery(carrier);
            if self.send_flight_one() {
                let written = self.recovery.phase(now_ms, RecoveryPhase::AuthWritten);
                self.publish_recovery(written);
            }
            // A genesis the direct connection carried authenticated before
            // signaling came up: the data claims ride it now.
            if let (Phase::Established(_), Some(lanes)) = (&self.phase, self.lanes.as_mut()) {
                let conns = [lanes.interactive, lanes.bulk];
                for (index, lane) in lanes.data.iter_mut().enumerate() {
                    if lane.up && lane.counterpart.is_none() && lane.next_hello_ms.is_none() {
                        Self::push_hello(
                            &mut self.actions,
                            lanes.signaling,
                            conns[index],
                            index,
                            lane,
                            now_ms,
                        );
                    }
                }
            }
            return;
        }
        let index = if conn == lanes.interactive {
            0
        } else if conn == lanes.bulk {
            1
        } else {
            return;
        };
        if matches!(self.phase, Phase::Established(_))
            && !lanes.signaling_up
            && lanes.signaling_ended
        {
            return;
        }
        lanes.data[index].up = true;
        // Its claim rides signaling; before signaling is up, it waits for it.
        if matches!(self.phase, Phase::Established(_)) && lanes.signaling_up {
            let data_conn = conn;
            Self::push_hello(
                &mut self.actions,
                lanes.signaling,
                data_conn,
                index,
                &mut lanes.data[index],
                now_ms,
            );
        }
    }

    fn on_reliable(
        &mut self,
        now_ms: u64,
        conn: ConnId,
        source: u64,
        channel: u8,
        payload: &[u8],
        entropy: &mut impl Entropy,
    ) {
        let Some(lanes) = self.lanes.as_ref() else {
            return;
        };
        if channel == CHANNEL_SIGNALING {
            if conn == lanes.signaling {
                self.on_signal(now_ms, payload, entropy);
            }
            return;
        }
        if channel == CHANNEL_DATA_HELLO {
            self.on_data_handshake(now_ms, conn, source, payload);
            return;
        }
        let Phase::Established(established) = &mut self.phase else {
            return;
        };
        let Some(lane) = merkur_e2e::lane_for_channel(channel) else {
            return;
        };
        let Some(plaintext) = open_pooled(established, &mut self.buffers, lane, false, payload)
        else {
            return;
        };
        self.on_terminal(now_ms, conn, channel, false, plaintext);
    }

    fn on_datagram(&mut self, now_ms: u64, conn: ConnId, payload: &[u8]) {
        let Some((&channel, sealed)) = payload.split_first() else {
            return;
        };
        if channel & merkur_e2e::SHORT_DATAGRAM != 0 {
            return self.on_short_datagram(now_ms, conn, payload);
        }
        let Phase::Established(established) = &mut self.phase else {
            return;
        };
        let Some(lane) = merkur_e2e::lane_for_channel(channel) else {
            return;
        };
        let Some(plaintext) = open_pooled(established, &mut self.buffers, lane, true, sealed)
        else {
            return;
        };
        if channel == CHANNEL_DISPLAY_DATAGRAM {
            let counter = NoiseTransport::whole_counter(sealed);
            established.link.note_full(counter, &plaintext);
            self.on_display_input(now_ms, &plaintext, None);
        }
        self.on_terminal(now_ms, conn, channel, true, plaintext);
    }

    /// A display datagram whose counter is short and whose header is told against one an
    /// earlier datagram carried. What leaves here is the whole frame. A check of the screen
    /// that rode with it goes to the viewer as the record it takes on its own, ahead of the
    /// frame it describes.
    ///
    /// A header that cannot be read makes the datagram a lost one: it is never acknowledged,
    /// and its rows come again.
    fn on_short_datagram(&mut self, now_ms: u64, conn: ConnId, framed: &[u8]) {
        let Phase::Established(established) = &mut self.phase else {
            return;
        };
        let Some((first, ciphertext)) = framed.split_first() else {
            return;
        };
        if framed.len() > merkur_e2e::MAX_TRANSPORT_FRAME_BYTES {
            return;
        }
        let Some(lane) = merkur_e2e::lane_for_channel(CHANNEL_DISPLAY_DATAGRAM) else {
            return;
        };
        let mut compact = self.buffers.take(ciphertext.len());
        let mut frame = self.buffers.take(0);
        let opened = established
            .transport
            .open_short_into(lane, *first, ciphertext, &mut compact)
            .ok()
            .and_then(|(counter, len)| {
                let compact = compact.get(..len)?;
                established.link.expand(counter, compact, &mut frame).ok()
            });
        self.buffers.put(compact);
        let Some(aside) = opened else {
            return self.buffers.put(frame);
        };
        established.uplink.note_opened(aside.uplink);
        if let Some(check) = aside.check
            && let Ok(read) = merkur_codec::wire::parse_wire(&frame)
        {
            let mut body = Vec::with_capacity(16 + merkur_codec::check::ROW_WORDS * 8);
            check.write_record(
                read.stream.generation,
                read.stream.seq,
                usize::from(read.header.rows),
                &mut body,
            );
            self.on_terminal(
                now_ms,
                conn,
                CHANNEL_CTRL,
                false,
                encode_proto_frame(MSG_TYPE_DISPLAY_SCREEN_CHECK, &body),
            );
        }
        self.on_display_input(now_ms, &frame, aside.hold_ms.map(|held_ms| (conn, held_ms)));
        self.on_terminal(now_ms, conn, CHANNEL_DISPLAY_DATAGRAM, true, frame);
    }

    /// A display frame states the input the daemon has taken, and the daemon sends no
    /// acknowledgement of its own for input a frame states. One that states nothing new proves
    /// nothing about the uplink. `held` is the carrier the frame came by, and how long the
    /// daemon had the input before it sealed the frame.
    fn on_display_input(&mut self, now_ms: u64, frame: &[u8], held: Option<(ConnId, u8)>) {
        let Ok(read) = merkur_codec::wire::parse_wire(frame) else {
            return;
        };
        if read.stream.input_seq > self.outbox.acked() {
            self.heartbeat.record_input_ack_proof(read.stream.input_seq);
            let sample = self.acknowledge_input(now_ms, read.stream.input_seq);
            if let (Some(sample), Some((conn, held_ms))) = (sample, held)
                && self.input_conn == Some(conn)
                && let Some(rtt_ms) = whole_ms(sample).checked_sub(held_ms.into())
            {
                self.on_input_rtt(conn, rtt_ms);
            }
        }
    }

    /// Input that went out once on `conn` came back answered on it. It times the path for the
    /// RTO and the readout, never for the choice between carriers, which compares pings sent on
    /// both at one instant.
    fn on_input_rtt(&mut self, conn: ConnId, rtt_ms: u64) {
        let path = if self.direct.path() == Some(conn) {
            PathKind::Direct
        } else {
            PathKind::Relay
        };
        self.heartbeat.observe_input_rtt(rtt_ms);
        self.paths.read_out(path, rtt_ms);
        if self.primary_path == Some(path) {
            self.quality.read_out(path, rtt_ms as f64);
        }
    }

    /// One opened frame: the viewer's, with its buffer, or the session's own,
    /// whose buffer then serves the next frame.
    fn on_terminal(
        &mut self,
        now_ms: u64,
        conn: ConnId,
        channel: u8,
        datagram: bool,
        mut plaintext: Vec<u8>,
    ) {
        if self.consume_terminal(now_ms, conn, channel, datagram, &mut plaintext) {
            return self.buffers.put(plaintext);
        }
        self.actions.push_back(Action::Terminal {
            channel,
            datagram,
            payload: plaintext,
            input: self.outbox.mapping(),
        });
    }

    /// Handle an opened frame that is the session's own, or that no lane may
    /// carry. False leaves it for the viewer.
    fn consume_terminal(
        &mut self,
        now_ms: u64,
        conn: ConnId,
        channel: u8,
        datagram: bool,
        plaintext: &mut Vec<u8>,
    ) -> bool {
        // The opcode owns sensitive clipboard bytes even when its frame is
        // malformed or arrives on a lane that cannot authorize UI effects.
        if plaintext.first() == Some(&MSG_TYPE_TERMINAL_UI) {
            if !datagram
                && channel == CHANNEL_CTRL
                && let Some((_, body)) = decode_proto_frame(plaintext)
                && let Some(effect) = TerminalUi::decode(body)
            {
                self.actions.push_back(Action::TerminalUi(effect));
            }
            plaintext.zeroize();
            return true;
        }
        if datagram && matches!(channel, CHANNEL_CTRL | CHANNEL_PTY) {
            // These lanes have only bounded liveness/input pulse datagrams.
            // Display and authority-bearing control use their own contracts.
            let Some((kind, body)) = decode_proto_frame(plaintext) else {
                return true;
            };
            let valid = match kind {
                MSG_TYPE_INPUT_ACK => body.len() == 4,
                MSG_TYPE_HEARTBEAT_PING => body.len() == 8,
                MSG_TYPE_HEARTBEAT_PONG => {
                    body.is_empty() || body.len() == HEARTBEAT_TIMED_PONG_BYTES
                }
                _ => false,
            };
            if !valid {
                return true;
            }
        }
        if plaintext.first().is_some_and(|kind| {
            matches!(
                *kind,
                merkur_wire::protocol::MSG_TYPE_PERF_TIMING
                    | merkur_wire::protocol::MSG_TYPE_PERF_EGRESS
                    | merkur_wire::protocol::MSG_TYPE_PERF_GRID_CONVERGENCE_RESPONSE
            )
        }) {
            if !datagram
                && channel == CHANNEL_CTRL
                && let Some(epoch) = self.perf_epoch
                && let Some((kind, body)) = decode_proto_frame(plaintext)
                && let Some(value) = observation::Observation::decode(kind, body, epoch)
            {
                self.actions.push_back(Action::Observation(Box::new(value)));
            }
            return true;
        }
        if (channel == CHANNEL_CTRL || channel == CHANNEL_PTY)
            && let Some((kind, body)) = decode_proto_frame(plaintext)
        {
            match kind {
                MSG_TYPE_DISPLAY_LINK_TABLE if datagram || channel != CHANNEL_CTRL => {
                    return true;
                }
                MSG_TYPE_TUNNEL_READY => {
                    if !datagram
                        && channel == CHANNEL_CTRL
                        && self.config.purpose == merkur_wire::tunnel::SessionPurpose::Tunnel
                        && !self.tunnel_ready_taken
                        && let Some(ready) = merkur_wire::tunnel::TunnelReady::parse(body)
                        && let Some(flows) = self.flows()
                    {
                        self.tunnel_ready_taken = true;
                        self.tunnel_ready = Some((ready, flows));
                    }
                    return true;
                }
                MSG_TYPE_PORTS => {
                    if !datagram
                        && channel == CHANNEL_CTRL
                        && self.config.purpose == merkur_wire::tunnel::SessionPurpose::Tunnel
                        && let Some(ports) = merkur_wire::tunnel::Ports::parse(body)
                        && ports.generation() > self.ports_generation
                    {
                        self.ports_generation = ports.generation();
                        self.actions.push_back(Action::Ports(ports));
                    }
                    return true;
                }
                MSG_TYPE_TUNNEL_SUPERSEDED => {
                    if !datagram
                        && channel == CHANNEL_CTRL
                        && self.config.purpose == merkur_wire::tunnel::SessionPurpose::Tunnel
                        && body.is_empty()
                    {
                        // Ended inside the session, so its own recovery cannot authenticate it
                        // again and supersede the session that replaced it.
                        self.fail(now_ms, CloseReason::Superseded);
                    }
                    return true;
                }
                MSG_TYPE_OPEN_URL => {
                    if !datagram
                        && channel == CHANNEL_CTRL
                        && let Some((id, url)) = parse_open_url(body)
                    {
                        self.actions.push_back(Action::OpenUrl {
                            id,
                            url: url.to_owned(),
                        });
                    }
                    return true;
                }
                MSG_TYPE_INPUT_ACK => {
                    if let Ok(seq) = <[u8; 4]>::try_from(body) {
                        let seq = u32::from_be_bytes(seq);
                        // Proof first: the ladder compares against the
                        // watermark this ACK is about to advance.
                        self.heartbeat.record_input_ack_proof(seq);
                        self.acknowledge_input(now_ms, seq);
                    }
                    return true;
                }
                // Answered on the carrier it came by, so the daemon's liveness
                // for that exact path advances. It proves only our downlink.
                MSG_TYPE_HEARTBEAT_PING => {
                    if let Ok(token) = <[u8; 8]>::try_from(body) {
                        let mut pong = [0u8; 16];
                        pong[..8].copy_from_slice(&token);
                        pong[8..].copy_from_slice(&now_ms.saturating_mul(1_000).to_be_bytes());
                        if writer_lane_blocked(&self.reliable_blocked, conn, CHANNEL_CTRL) {
                            if let Some((_, owed)) =
                                self.pong_owed.iter_mut().find(|(owner, _)| *owner == conn)
                            {
                                *owed = pong;
                            } else {
                                self.pong_owed.push((conn, pong));
                            }
                        } else if let Phase::Established(established) = &mut self.phase {
                            seal_reliable(
                                established,
                                &mut self.buffers,
                                conn,
                                CHANNEL_CTRL,
                                &encode_proto_frame(MSG_TYPE_HEARTBEAT_PONG, &pong),
                                &mut self.actions,
                            );
                        }
                    }
                    return true;
                }
                MSG_TYPE_GEOMETRY_STATE => {
                    let ready = self.is_ready();
                    if let Some(status) = self.geometry.accept_state(body, ready) {
                        self.actions.push_back(Action::GeometryState(status));
                    }
                    self.drain_graphics();
                    return true;
                }
                MSG_TYPE_GRAPHICS_UNAVAILABLE => {
                    if let Ok(request) = <[u8; 8]>::try_from(body) {
                        let ready = self.is_ready();
                        self.graphics
                            .unavailable(u64::from_be_bytes(request), ready);
                        self.drain_graphics();
                    }
                    return true;
                }
                // Both copies are proof; only the datagram copy is a time
                // sample, since the stream twin carries queueing and
                // retransmission. One that names no ping answers input the PTY
                // has not taken: proof.
                MSG_TYPE_HEARTBEAT_PONG => {
                    if body.is_empty() {
                        self.heartbeat.record_pong_proof();
                        return true;
                    }
                    let Some((low, clock)) = body.split_first_chunk::<HEARTBEAT_TOKEN_BYTES>()
                    else {
                        return true;
                    };
                    let clock = <[u8; 8]>::try_from(clock);
                    if clock.is_ok() != datagram || !(datagram || body.len() == low.len()) {
                        return true;
                    }
                    if let Ok([.., c0, c1, c2, c3]) = clock {
                        self.keep_pong(TimedPong {
                            conn,
                            clock_us: u32::from_be_bytes([c0, c1, c2, c3]),
                            at_ms: now_ms,
                        });
                    }
                    let token = self.heartbeat.echoed_token(u32::from_be_bytes(*low));
                    if let (Ok(clock), Some(token)) = (clock, token) {
                        let path = if self.direct.path() == Some(conn) {
                            PathKind::Direct
                        } else {
                            PathKind::Relay
                        };
                        // The daemon read its animation clock while answering,
                        // within this round trip.
                        if let Some(rtt_ms) = self.heartbeat.resolve_pong_rtt(token, path, now_ms) {
                            self.paths.observe(path, now_ms, rtt_ms);
                            self.refresh_primary();
                            if self.primary_path == Some(path) {
                                self.quality.rtt(now_ms, path, rtt_ms as f64);
                            }
                            let clock = Action::GraphicsClock {
                                monotonic_us: u64::from_be_bytes(clock),
                                rtt_ms,
                            };
                            // A pulse has exact latest-state semantics. A fence
                            // prevents a predecessor sample replacing its successor.
                            if let Some(pending) = self
                                .actions
                                .iter_mut()
                                .rev()
                                .take_while(|action| !matches!(action, Action::DisplayFence(_)))
                                .find(|action| matches!(action, Action::GraphicsClock { .. }))
                            {
                                *pending = clock;
                            } else {
                                self.actions.push_back(clock);
                            }
                        }
                    }
                    // Either copy says which providers still carry the session.
                    if let Some(token) = token {
                        self.on_direct_pong(now_ms, conn, token);
                    }
                    self.heartbeat.record_pong_proof();
                    return true;
                }
                _ => {}
            }
        }
        if !matches!(
            channel,
            CHANNEL_CTRL
                | CHANNEL_PTY
                | CHANNEL_DISPLAY_DATAGRAM
                | CHANNEL_DISPLAY_COMMIT
                | CHANNEL_DISPLAY_ACK
        ) {
            return true;
        }
        // Display, a screen check or a repair's end answers a resume.
        if matches!(channel, CHANNEL_DISPLAY_DATAGRAM | CHANNEL_DISPLAY_COMMIT)
            || (channel == CHANNEL_CTRL
                && matches!(
                    plaintext.first(),
                    Some(&(MSG_TYPE_DISPLAY_SCREEN_CHECK | MSG_TYPE_DISPLAY_REPAIR_END))
                ))
        {
            self.resume_watchdog_ms = None;
        }
        false
    }

    fn on_signal(&mut self, now_ms: u64, json: &[u8], entropy: &mut impl Entropy) {
        let Some(signal) = DaemonSignal::parse(json) else {
            return;
        };
        match signal {
            // The daemon's answer to flight 1, and unsigned, so anyone on the
            // path can send it: it ends this attempt, whose issuance is spent,
            // and recovery asks the server for another. Only an authenticated
            // source (the server's refusal, a verified daemon signal) ends the
            // session.
            DaemonSignal::AuthFailed { .. } if matches!(self.phase, Phase::Dialing { .. }) => {
                return self.attempt_failed(now_ms, entropy);
            }
            DaemonSignal::SessionRenewed { .. } => {
                return self.on_renewal_answer(now_ms, &signal, entropy);
            }
            DaemonSignal::WebtransportTraversalOffer(offer) => {
                return self.on_native_traversal_offer(now_ms, offer);
            }
            DaemonSignal::WebtransportManifest { .. } | DaemonSignal::WebtransportPunch { .. } => {
                return self.on_direct_signal(now_ms, signal);
            }
            _ => {}
        }
        if let (Phase::Dialing { bound, carrier, .. }, DaemonSignal::SessionReady { .. }) =
            (&mut self.phase, &signal)
        {
            let carrier = *carrier;
            // Verified before the attempt is consumed: an answer that is not
            // the daemon's for this request leaves it waiting for the real one.
            let Some(verified) = bound
                .as_deref()
                .and_then(|bound| bound.verify(&signal).ok())
            else {
                return;
            };
            let Some(bound) = bound.take() else { return };
            match bound.complete(verified) {
                Ok(done) => {
                    let lanes = self.lanes.as_mut().expect("dialing owns lanes");
                    // Flight 3 follows flight 1.
                    let payload = done.noise_final.to_json().into_bytes();
                    self.actions.push_back(match carrier {
                        Some(conn) if conn != lanes.signaling => {
                            Action::SendProof { conn, payload }
                        }
                        _ => Action::SendReliable {
                            conn: lanes.signaling,
                            channel: CHANNEL_SIGNALING,
                            payload,
                        },
                    });
                    // Unacknowledged input is rebased onto the new
                    // session's wire sequence, never dropped.
                    self.input_retry.restart();
                    (self.has_lost, self.pongs) = (false, [None; 2]);
                    self.outbox.rebase(done.next_expected_input_seq);
                    self.outbox.reliable_sent = 0;
                    // New keys: nothing asked under the last can be answered.
                    self.graphics.restart();
                    // No carrier yet: its readiness acquires, and its intent
                    // goes ahead of the held input.
                    self.outbox.clear_fence();
                    self.geometry.begin_epoch(false);
                    self.failures = 0;
                    // Renew at half the capability's stated lifetime.
                    self.maintenance_ms = self
                        .issued
                        .as_ref()
                        .map(|issued| now_ms + (issued.session_token_expires_in_ms / 2).max(1));
                    self.generation_base = 0;
                    self.backoff_delay_ms = 0;
                    let authenticated = self.recovery.authenticated(now_ms);
                    Self::push_recovery(&mut self.actions, authenticated);
                    self.phase = Phase::Established(Box::new(Established {
                        transport: done.transport,
                        link: LinkReceiver::default(),
                        uplink: UpSender::default(),
                        rebind: done.rebind,
                        direct_upgrade_secret: done.direct_upgrade_secret,
                        uncertain: None,
                    }));
                    self.display_acks.reset();
                    self.display_owed.clear();
                    self.display_ack_owed = None;
                    self.resync_rows_owed = None;
                    self.unjudged_owed = None;
                    self.pong_owed.clear();
                    self.carrier_announced = None;
                    self.tunnel_ready_taken = false;
                    self.ports_generation = 0;
                    self.host_observation_owed = std::array::from_fn(|_| None);
                    self.resume_watchdog_ms = None;
                    self.display_lineage = self.display_lineage.wrapping_add(1).max(1);
                    self.actions.push_back(Action::DisplayFence(DisplayFence {
                        lineage: self.display_lineage,
                    }));
                    let conns = [lanes.interactive, lanes.bulk];
                    for (index, lane) in lanes.data.iter_mut().enumerate() {
                        if lane.up {
                            Self::push_hello(
                                &mut self.actions,
                                lanes.signaling,
                                conns[index],
                                index,
                                lane,
                                now_ms,
                            );
                        }
                    }
                    self.upgrade_issuance_dial(now_ms);
                }
                Err(error) => self.fail(now_ms, CloseReason::Auth(error)),
            }
        }
    }

    /// Recovery's one entry: rebind on a candidate while the lineage can,
    /// otherwise a fresh issuance.
    fn recover(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        match self.phase {
            Phase::Established(_) if !self.rebind_refused => self.start_candidate(now_ms, entropy),
            Phase::Established(_) => {
                self.recovering = true;
                self.issue(now_ms, entropy);
            }
            Phase::Idle | Phase::Issuing { .. } | Phase::Dialing { .. } if self.recovering => {
                self.issue(now_ms, entropy)
            }
            _ => {}
        }
    }

    /// Start one candidate signaling attachment beside the incumbent. It
    /// displaces nothing until the daemon acknowledges its commit.
    fn start_candidate(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        if self.candidate.is_some()
            || self.rebind_refused
            || !matches!(self.phase, Phase::Established(_))
        {
            return;
        }
        self.begin_attempt(now_ms, RecoveryPath::Rebind);
        let nonce: [u8; 32] = entropy.array();
        let conn = self.dial(
            EdgeLane::Signaling,
            RoutingAttachment::Candidate {
                nonce: encode(&nonce),
            },
        );
        self.recovery.dialed(conn, AttemptLane::Signaling);
        // The successor's data lanes complete their handshakes beside it, and
        // attach only once its commit is verified (`publish`).
        self.release_held();
        if let Some(edge) = self.edge_hint.clone() {
            self.hold(&edge, EdgeLane::Interactive);
            self.hold(&edge, EdgeLane::Bulk);
        }
        let direct_dial = self.dial_direct_hint();
        self.candidate = Some(Box::new(Candidate {
            conn,
            nonce,
            stage: CandidateStage::Dialing,
            connected: false,
            final_sent: false,
            deadline_ms: Some(now_ms + AUTH_PHASE_WATCHDOG_MS),
            retransmit_ms: None,
            renewed: false,
            relay_paused: false,
            observed_address: None,
            direct: Vec::new(),
            flight: None,
            direct_dial,
            edge_down: false,
        }));
    }

    /// The candidate is attached: its flights leave on it unless the direct
    /// connection beside it was first.
    fn on_candidate_connected(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        let Some(candidate) = self.candidate.as_mut() else {
            return;
        };
        if candidate.connected {
            return;
        }
        candidate.connected = true;
        self.recovery.lane(candidate.conn, LaneOutcome::Ready);
        // The host writes a dial's preface as it opens it.
        let carrier = self.recovery.phase(now_ms, RecoveryPhase::PrefaceSent);
        self.publish_recovery(carrier);
        self.take_flights(now_ms, true, entropy);
    }

    /// A direct dial completed its handshake: an issuance's upgrades once
    /// authenticated, a rebind's may take the attempt's flights.
    fn on_direct_dial_connected(&mut self, now_ms: u64, conn: ConnId, entropy: &mut impl Entropy) {
        if let Some(dial) = self.issuance_dial.as_mut().filter(|dial| dial.conn == conn) {
            dial.connected = true;
            if self.send_flight_one() {
                let written = self.recovery.phase(now_ms, RecoveryPhase::AuthWritten);
                self.publish_recovery(written);
            }
            return self.upgrade_issuance_dial(now_ms);
        }
        if let Some(dial) = self
            .candidate
            .as_mut()
            .and_then(|candidate| candidate.direct_dial.as_mut())
        {
            dial.connected = true;
        }
        self.take_flights(now_ms, false, entropy);
    }

    /// The first carrier to connect takes the attempt's flights; the other
    /// waits. `edge` names which one just connected.
    fn take_flights(&mut self, now_ms: u64, edge: bool, entropy: &mut impl Entropy) {
        let Some(candidate) = self.candidate.as_mut() else {
            return;
        };
        if candidate.flight.is_some() || !matches!(candidate.stage, CandidateStage::Dialing) {
            return;
        }
        candidate.flight = if edge {
            Some(candidate.conn)
        } else {
            candidate.direct_dial.as_ref().map(|dial| dial.conn)
        };
        self.begin_flights(now_ms, entropy);
    }

    /// One record on the attempt's flight carrier: the edge attachment's
    /// proof stream, or the direct connection's control stream.
    fn flight_action(candidate: &Candidate, payload: Vec<u8>) -> Action {
        Action::SendProof {
            conn: candidate.flight.unwrap_or(candidate.conn),
            payload,
        }
    }

    /// The flight carrier is up: settle an earlier uncertain commit first,
    /// then rebind.
    fn begin_flights(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        // A renewal signed while the candidate dialed leaves first. The proof
        // stream is one FIFO and the daemon admits a renewal from the lineage's
        // holder on a candidate, so the rebind request behind it is judged
        // under the renewed epoch: a lapsed epoch costs no refusal round trip.
        if self
            .renewal
            .as_ref()
            .is_some_and(|state| state.via_candidate && state.renewal.is_prepared())
        {
            self.send_renewal(now_ms, entropy);
        }
        let rto_ms = self.heartbeat.rto_ms().ceil() as u64;
        let (Some(candidate), Phase::Established(established), Some(issued)) = (
            self.candidate.as_mut(),
            &mut self.phase,
            self.issued.as_ref(),
        ) else {
            return;
        };
        let lineage = Lineage {
            session_id: &issued.session_id,
            browser_node_id: &self.config.browser_node_id,
            daemon_id: &self.daemon_id,
        };
        if let Some(reconcile) = Reconcile::new(&established.rebind, lineage, entropy) {
            self.actions.push_back(Self::flight_action(
                candidate,
                reconcile.flight.to_json().into_bytes(),
            ));
            candidate.deadline_ms = Some(now_ms + AUTH_PHASE_WATCHDOG_MS);
            candidate.retransmit_ms = Some(now_ms + rto_ms);
            candidate.stage = CandidateStage::Reconciling(reconcile);
            return;
        }
        self.send_rebind(now_ms, entropy);
    }

    fn send_rebind(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        let request = {
            let (Some(candidate), Phase::Established(established), Some(issued)) = (
                self.candidate.as_mut(),
                &mut self.phase,
                self.issued.as_ref(),
            ) else {
                return;
            };
            let lineage = Lineage {
                session_id: &issued.session_id,
                browser_node_id: &self.config.browser_node_id,
                daemon_id: &self.daemon_id,
            };
            RebindFlight::new(&mut established.rebind, lineage, &candidate.nonce, entropy).map(
                |(flight, request)| {
                    candidate.stage = CandidateStage::Rebinding(Box::new(flight));
                    candidate.deadline_ms = Some(now_ms + AUTH_PHASE_WATCHDOG_MS);
                    candidate.retransmit_ms = None;
                    Self::flight_action(candidate, request.to_json().into_bytes())
                },
            )
        };
        match request {
            Ok(action) => {
                self.actions.push_back(action);
                let written = self.recovery.phase(now_ms, RecoveryPhase::AuthWritten);
                self.publish_recovery(written);
            }
            Err(_) => self.candidate_ended(now_ms, entropy),
        }
    }

    /// One record on the attempt's flight carrier, or the direct
    /// connection's upgrade challenge, which the daemon sends behind its
    /// rebind answer there.
    fn on_proof(&mut self, now_ms: u64, conn: ConnId, payload: &[u8], entropy: &mut impl Entropy) {
        if matches!(self.phase, Phase::Dialing { carrier: Some(carrier), .. } if carrier == conn) {
            return self.on_signal(now_ms, payload, entropy);
        }
        if self
            .lanes
            .as_ref()
            .is_some_and(|lanes| lanes.signaling == conn && lanes.joining.is_some())
        {
            return self.on_joined(payload, entropy);
        }
        let Some(candidate) = self.candidate.as_ref() else {
            return;
        };
        let direct = candidate
            .direct_dial
            .as_ref()
            .is_some_and(|dial| dial.conn == conn);
        if candidate.flight != Some(conn) && !direct {
            return;
        }
        // Anything else on the proof stream (a manifest, a punch outcome) is
        // for the direct path, which reads it once the candidate is published.
        let Some(signal) = DaemonSignal::parse(payload) else {
            return;
        };
        if let DaemonSignal::WebtransportUpgradeChallenge {
            nonce_hex,
            temp_peer_id,
        } = signal
        {
            if direct {
                self.on_direct_dial_challenge(nonce_hex, temp_peer_id);
            }
            return;
        }
        if candidate.flight != Some(conn) {
            return;
        }
        match signal {
            DaemonSignal::SessionRenewed { .. } => {
                return self.on_renewal_answer(now_ms, &signal, entropy);
            }
            DaemonSignal::WebtransportManifest { .. } | DaemonSignal::WebtransportPunch { .. } => {
                // The newest of each kind replaces an earlier one, so what
                // the proof stream can make the candidate hold is bounded.
                if let Some(candidate) = self.candidate.as_mut() {
                    let manifest = matches!(signal, DaemonSignal::WebtransportManifest { .. });
                    candidate.direct.retain(|held| {
                        matches!(held, DaemonSignal::WebtransportManifest { .. }) != manifest
                    });
                    candidate.direct.push(signal);
                }
                return;
            }
            _ => {}
        }
        let rto_ms = self.heartbeat.rto_ms().ceil() as u64;
        let (Some(candidate), Phase::Established(established), Some(issued)) = (
            self.candidate.as_mut(),
            &mut self.phase,
            self.issued.as_ref(),
        ) else {
            return;
        };
        let lineage = Lineage {
            session_id: &issued.session_id,
            browser_node_id: &self.config.browser_node_id,
            daemon_id: &self.daemon_id,
        };
        match std::mem::replace(&mut candidate.stage, CandidateStage::Dialing) {
            CandidateStage::Reconciling(reconcile) => {
                match reconcile.answer(&mut established.rebind, &signal) {
                    None => candidate.stage = CandidateStage::Reconciling(reconcile),
                    Some(promoted) => {
                        // The daemon holds exactly one of the two generations;
                        // the carrier keys follow it.
                        let uncertain = established.uncertain.take();
                        if promoted && let Some(successor) = uncertain {
                            established.transport = successor.transport;
                            established.link = LinkReceiver::default();
                            established.uplink = UpSender::default();
                            established.direct_upgrade_secret = successor.direct_upgrade_secret;
                            self.carrier_announced = None;
                            self.tunnel_ready_taken = false;
                            self.ports_generation = 0;
                        }
                        self.send_rebind(now_ms, entropy);
                    }
                }
            }
            CandidateStage::Rebinding(mut flight) => {
                if let Some(reason) = flight.refusal(&established.rebind, &signal) {
                    if RENEWABLE_REFUSALS.contains(&reason) && !candidate.renewed {
                        // The epoch ran out, not the lineage: renew it on this
                        // candidate, then rebind with a fresh key and the same
                        // routing nonce.
                        candidate.renewed = true;
                        candidate.stage = CandidateStage::Renewing;
                        candidate.deadline_ms = Some(now_ms + AUTH_PHASE_WATCHDOG_MS);
                        return self.start_renewal(now_ms, true, entropy);
                    }
                    // Any other authenticated refusal ends this lineage; a
                    // fresh issuance restores the session.
                    let ended = self.recovery.end(
                        now_ms,
                        Some(RecoveryEndReason::RebindRefused),
                        CancellationInitiator::Attempt,
                    );
                    self.publish_recovery(ended);
                    self.rebind_refused = true;
                    self.cancel_candidate();
                    return self.recover(now_ms, entropy);
                }
                match flight.complete(&mut established.rebind, &signal) {
                    Ok(None) => candidate.stage = CandidateStage::Rebinding(flight),
                    Ok(Some(successor)) => {
                        let answered = self.recovery.phase(now_ms, RecoveryPhase::SessionReady);
                        Self::push_recovery(&mut self.actions, answered);
                        self.actions.push_back(Self::flight_action(
                            candidate,
                            successor.final_flight.to_json().into_bytes(),
                        ));
                        candidate.final_sent = true;
                        let reconcile = Reconcile::new(&established.rebind, lineage, entropy)
                            .expect("a completed rebind leaves its successor pending");
                        self.actions.push_back(Self::flight_action(
                            candidate,
                            reconcile.flight.to_json().into_bytes(),
                        ));
                        candidate.deadline_ms = Some(now_ms + AUTH_PHASE_WATCHDOG_MS);
                        candidate.retransmit_ms = Some(now_ms + rto_ms);
                        candidate.stage = CandidateStage::Committing {
                            reconcile,
                            successor: Box::new(successor),
                        };
                        // A direct carrier's upgrade proof rides behind them.
                        self.prove_direct_dial();
                    }
                    Err(_) => {
                        established.rebind.abandon();
                        self.candidate_ended(now_ms, entropy);
                    }
                }
            }
            CandidateStage::Committing {
                reconcile,
                successor,
            } => match reconcile.answer(&mut established.rebind, &signal) {
                None => {
                    candidate.stage = CandidateStage::Committing {
                        reconcile,
                        successor,
                    }
                }
                Some(true) => self.publish(now_ms, *successor, entropy),
                // The daemon kept the predecessor; the keeper dropped the
                // successor with it.
                Some(false) => self.candidate_ended(now_ms, entropy),
            },
            stage @ (CandidateStage::Dialing | CandidateStage::Renewing) => candidate.stage = stage,
        }
    }

    /// Retire the candidate. A successor whose final flight left stays as the
    /// uncertain one the next candidate reconciles.
    fn cancel_candidate(&mut self) {
        let Some(candidate) = self.candidate.take() else {
            return;
        };
        // A renewal that rode the candidate continues on signaling.
        if let Some(renewal) = self.renewal.as_mut() {
            renewal.via_candidate = false;
        }
        self.actions.push_back(Action::Close {
            conn: candidate.conn,
        });
        if let Some(dial) = &candidate.direct_dial {
            self.actions.push_back(Action::Close { conn: dial.conn });
        }
        // The successor's held data lanes go with it.
        self.release_held();
        if let CandidateStage::Committing { successor, .. } = candidate.stage
            && let Phase::Established(established) = &mut self.phase
        {
            established.uncertain = Some(successor);
        }
    }

    /// A control record on a direct connection before its adoption: the
    /// upgrade's own, or a rebind's flight answer on the candidate's dial.
    fn on_unadopted(
        &mut self,
        now_ms: u64,
        conn: ConnId,
        payload: &[u8],
        entropy: &mut impl Entropy,
    ) {
        if self.direct.upgrading(conn) {
            self.on_direct_control(now_ms, conn, payload);
        } else {
            self.on_proof(now_ms, conn, payload, entropy);
        }
    }

    /// The carrier flight 1 can leave on now, and whether it is signaling:
    /// signaling, else the issuance's connected direct dial.
    fn flight_carrier(&self) -> Option<(ConnId, bool)> {
        if let Some(lanes) = self.lanes.as_ref().filter(|lanes| lanes.signaling_up) {
            return Some((lanes.signaling, true));
        }
        self.issuance_dial
            .as_ref()
            .filter(|dial| dial.connected)
            .map(|dial| (dial.conn, false))
    }

    /// Flight 1 leaves once, on the first carrier up; whether it left now.
    fn send_flight_one(&mut self) -> bool {
        let Some((conn, signaling)) = self.flight_carrier() else {
            return false;
        };
        let Phase::Dialing {
            flight: Some(flight),
            carrier: carrier @ None,
            ..
        } = &mut self.phase
        else {
            return false;
        };
        *carrier = Some(conn);
        let payload = flight.to_json().into_bytes();
        self.actions.push_back(if signaling {
            Action::SendReliable {
                conn,
                channel: CHANNEL_SIGNALING,
                payload,
            }
        } else {
            Action::SendProof { conn, payload }
        });
        self.actions
            .push_back(Action::Status(Status::Authenticating));
        true
    }

    /// A direct connection inside its upgrade, or a rebind's direct dial.
    fn unadopted_direct(&self, conn: ConnId) -> bool {
        self.direct.upgrading(conn) || self.is_direct_dial(conn)
    }

    fn is_direct_dial(&self, conn: ConnId) -> bool {
        self.issuance_dial
            .as_ref()
            .is_some_and(|dial| dial.conn == conn)
            || self
                .candidate
                .as_ref()
                .and_then(|candidate| candidate.direct_dial.as_ref())
                .is_some_and(|dial| dial.conn == conn)
    }

    /// The rebind's direct connection ended. Flights it carried move to the
    /// edge attachment: a final it carried leaves the successor uncertain,
    /// which the edge reconciles first, and anything earlier starts over.
    fn direct_dial_ended(&mut self, now_ms: u64, conn: ConnId, entropy: &mut impl Entropy) {
        if let Some(dial) = self.issuance_dial.take_if(|dial| dial.conn == conn) {
            if !dial.connected {
                self.forget_direct_hint();
            }
            // Flight 1 it carried goes to signaling instead.
            if let Phase::Dialing { carrier, .. } = &mut self.phase
                && *carrier == Some(conn)
            {
                *carrier = None;
                self.send_flight_one();
            }
            return;
        }
        let Some(candidate) = self.candidate.as_mut() else {
            return;
        };
        let Some(dial) = candidate.direct_dial.take() else {
            return;
        };
        if candidate.edge_down {
            // Its edge attachment is gone too: nothing carries the attempt.
            if !dial.connected {
                self.forget_direct_hint();
            }
            return self.candidate_ended(now_ms, entropy);
        }
        if !dial.connected {
            return self.forget_direct_hint();
        }
        if candidate.flight != Some(dial.conn) {
            return;
        }
        candidate.flight = None;
        candidate.retransmit_ms = None;
        if let CandidateStage::Committing { successor, .. } =
            std::mem::replace(&mut candidate.stage, CandidateStage::Dialing)
            && let Phase::Established(established) = &mut self.phase
        {
            established.uncertain = Some(successor);
        }
        if candidate.connected {
            candidate.flight = Some(candidate.conn);
            self.begin_flights(now_ms, entropy);
        }
    }

    /// The candidate closed, failed or ran out of time without a verdict.
    fn candidate_ended(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        if self.recovery.is_open(RecoveryPath::Rebind) {
            let ended = self.recovery.end(
                now_ms,
                Some(RecoveryEndReason::RebindFailed),
                CancellationInitiator::Attempt,
            );
            self.publish_recovery(ended);
        }
        self.cancel_candidate();
        // A final that left must be reconciled even when predecessor progress
        // settled the ladder. That progress cannot prove which keys the daemon
        // installed, and a failed reconciliation dial cannot abandon the owner.
        if self.incumbent_lost || self.final_unresolved() {
            self.schedule_retry(now_ms, entropy);
        }
    }

    /// The daemon acknowledged the commit and the edge selected the candidate:
    /// it becomes the signaling attachment, the incumbent's three close, and
    /// fresh data attachments replace them. Input keeps its sequence
    /// namespace and replays from the unacknowledged base.
    fn publish(&mut self, now_ms: u64, successor: Successor, entropy: &mut impl Entropy) {
        let Some(mut candidate) = self.candidate.take() else {
            return;
        };
        let Phase::Established(established) = &mut self.phase else {
            return;
        };
        established.transport = successor.transport;
        established.link = LinkReceiver::default();
        established.uplink = UpSender::default();
        established.direct_upgrade_secret = successor.direct_upgrade_secret;
        established.uncertain = None;
        self.carrier_announced = None;
        self.tunnel_ready_taken = false;
        self.ports_generation = 0;
        self.backoff_delay_ms = 0;
        let committed = self.recovery.authenticated(now_ms);
        self.publish_recovery(committed);
        // The direct path was keyed to the lineage that just ended; the
        // network it was dialled from carries over.
        self.reset_direct(true);
        // The rebind's direct connection becomes the successor's direct path
        // through its upgrade.
        let via_direct = candidate
            .direct_dial
            .as_ref()
            .is_some_and(|dial| candidate.flight == Some(dial.conn));
        if let Some(dial) = candidate.direct_dial.take() {
            self.adopt_direct_dial(now_ms, dial, via_direct);
        }
        self.close_lanes();
        self.heartbeat.stop();
        // A paused relay takes no data attachment until it resumes, and an
        // edge candidate that has yet to join none until it has.
        let paused = candidate.relay_paused;
        let (interactive, bulk) = if paused || via_direct {
            (self.next_conn_id(), self.next_conn_id())
        } else {
            (
                self.attach(EdgeLane::Interactive),
                self.attach(EdgeLane::Bulk),
            )
        };
        // A paused relay leaves the held connections unused.
        self.release_held();
        let mut data = [DataAttachment::default(), DataAttachment::default()];
        for lane in &mut data {
            lane.nonce = entropy.array();
            lane.dials = u32::from(!paused && !via_direct);
        }
        self.lanes = Some(Lanes {
            signaling: candidate.conn,
            interactive,
            bulk,
            signaling_up: !via_direct,
            data,
            relay_paused: paused,
            joining: via_direct.then_some(Join {
                nonce: candidate.nonce,
                request: None,
            }),
            signaling_ended: candidate.edge_down,
            join_redial_ms: None,
            join_failures: 0,
        });
        if via_direct && candidate.connected {
            self.send_join();
        }
        // The rebind committed over the LAN while the edge was down: the
        // session stands on its direct path, and an edge candidate joins it
        // once the edge answers.
        if candidate.edge_down {
            self.schedule_join(now_ms, entropy);
        }
        if paused {
            self.actions.push_back(Action::Status(Status::RelayPaused));
        }
        self.stream_retired();
        // The daemon's input numbering carries over a rebind; the viewer's
        // model does not, and nothing asked under the old keys is answered.
        self.input_retry.restart();
        self.outbox.revoke_provenance();
        self.graphics.restart();
        let ready = self.is_ready();
        self.outbox.clear_fence();
        self.geometry.begin_epoch(ready);
        self.drain_graphics();
        self.failures = 0;
        self.retry_at_ms = None;
        self.rebind_refused = false;
        self.display_acks.reset();
        // The successor is a new authenticated lineage to the same daemon,
        // which keeps its display for the viewer's resume claim and waits for
        // it before sending anything.
        self.resume_watchdog_ms = None;
        self.display_lineage = self.display_lineage.wrapping_add(1).max(1);
        self.actions.push_back(Action::DisplayFence(DisplayFence {
            lineage: self.display_lineage,
        }));
        // The address the edge saw the candidate at is the carrier's now, and
        // what the daemon offered it is the successor's direct path.
        if let Some(address) = candidate.observed_address {
            self.on_carrier_address(now_ms, address);
        }
        // Read under the successor's secret, which is the session's now.
        for signal in std::mem::take(&mut candidate.direct) {
            self.on_direct_signal(now_ms, signal);
        }
        // A renewal in flight follows the key cut onto the new signaling
        // attachment; otherwise an epoch near its generation budget is
        // renewed now, ahead of the rebind that would be refused.
        if let Some(renewal) = self.renewal.as_mut() {
            renewal.via_candidate = false;
            self.send_renewal(now_ms, entropy);
        } else if let Phase::Established(established) = &self.phase
            && established.rebind.counter() - self.generation_base
                >= crate::renewal::MAX_REBIND_GENERATIONS - 1
        {
            self.start_renewal(now_ms, false, entropy);
        }
    }

    /// Ask the daemon to select the joining edge candidate as the committed
    /// generation's signaling attachment, proven under that generation's
    /// secret over the candidate's routing nonce.
    fn send_join(&mut self) {
        let (Some(lanes), Phase::Established(established), Some(issued)) =
            (self.lanes.as_mut(), &self.phase, self.issued.as_ref())
        else {
            return;
        };
        let Some(join) = lanes.joining.as_mut() else {
            return;
        };
        let Ok((request, mac)) = established.rebind.join(
            &issued.session_id,
            &self.config.browser_node_id,
            &self.daemon_id,
            &join.nonce,
        ) else {
            return;
        };
        join.request = Some(request);
        let flight = ClientSignal::SessionRebindJoin(SessionRebindJoin {
            session_id: issued.session_id.clone(),
            browser_node_id: self.config.browser_node_id.clone(),
            rebind_counter: established.rebind.counter(),
            mac: encode(&mac),
        });
        self.actions.push_back(Action::SendProof {
            conn: lanes.signaling,
            payload: flight.to_json().into_bytes(),
        });
    }

    /// The next edge candidate to join a session the direct path carries, on
    /// the reconnect backoff: no event says the edge is back, so it is asked.
    fn schedule_join(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        let Some(lanes) = self.lanes.as_mut() else {
            return;
        };
        let exponent = lanes.join_failures.min(4);
        lanes.join_failures = lanes.join_failures.saturating_add(1);
        let ceiling = (RECONNECT_BASE_MS << exponent).min(RECONNECT_CEIL_MS);
        let jitter = u64::from(u32::from_be_bytes(entropy.array())) % (ceiling + 1);
        lanes.join_redial_ms = Some(now_ms + jitter);
    }

    /// Dial a fresh edge candidate as the signaling attachment that joins the
    /// generation the direct path carries.
    fn redial_join(&mut self, entropy: &mut impl Entropy) {
        let nonce: [u8; 32] = entropy.array();
        let conn = self.dial(
            EdgeLane::Signaling,
            RoutingAttachment::Candidate {
                nonce: encode(&nonce),
            },
        );
        if let Some(lanes) = self.lanes.as_mut() {
            lanes.join_redial_ms = None;
            lanes.signaling = conn;
            lanes.signaling_ended = false;
            lanes.joining = Some(Join {
                nonce,
                request: None,
            });
        }
    }

    /// The direct path's deadlines, and the edge candidate that is due to join
    /// a session the direct path carries alone.
    fn handle_direct_path_timeouts(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        self.handle_direct_timeout(now_ms);
        self.relayless_path_check(now_ms, entropy);
        if self
            .lanes
            .as_ref()
            .and_then(|lanes| lanes.join_redial_ms)
            .is_some_and(|at| at <= now_ms)
        {
            self.redial_join(entropy);
        }
    }

    /// A session with no relay, its joining edge gone, stands on its direct
    /// path alone: once that path is gone too, the incumbent ended.
    fn relayless_path_check(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        let relayless = self
            .lanes
            .as_ref()
            .is_some_and(|lanes| lanes.joining.is_some() && lanes.signaling_ended);
        if relayless && !self.direct.carries() && matches!(self.phase, Phase::Established(_)) {
            if let Some(lanes) = self.lanes.as_mut() {
                lanes.join_redial_ms = None;
            }
            self.incumbent_ended(now_ms, RecoveryTrigger::DirectClosed, entropy);
        }
    }

    /// The daemon proved the join: the edge selected the candidate, which is
    /// the signaling attachment now, and the data attachments follow it.
    fn on_joined(&mut self, payload: &[u8], entropy: &mut impl Entropy) {
        let Some(DaemonSignal::SessionRebindJoined {
            rebind_counter,
            mac,
        }) = DaemonSignal::parse(payload)
        else {
            return;
        };
        let (Some(lanes), Phase::Established(established)) = (self.lanes.as_mut(), &self.phase)
        else {
            return;
        };
        let proven = lanes
            .joining
            .as_ref()
            .and_then(|join| join.request.as_deref())
            .zip(merkur_authorization::decode_exact::<64>(&mac, "mac").ok())
            .is_some_and(|(request, mac)| {
                established
                    .rebind
                    .verify_joined(request, rebind_counter, &mac)
            });
        if !proven {
            return;
        }
        lanes.joining = None;
        lanes.signaling_up = true;
        let paused = lanes.relay_paused;
        // What the direct path held back for a live signaling attachment.
        self.finish_admission();
        if paused {
            return;
        }
        for index in 0..2 {
            if let Some(lanes) = self.lanes.as_mut() {
                lanes.data[index].redials = 0;
            }
            self.redial_data_attachment(index, entropy);
        }
    }

    /// One renewal at a time. A candidate that needs the one already in
    /// flight takes its route.
    fn start_renewal(&mut self, now_ms: u64, via_candidate: bool, entropy: &mut impl Entropy) {
        if let Some(renewal) = self.renewal.as_mut() {
            if via_candidate && !renewal.via_candidate {
                renewal.via_candidate = true;
                self.send_renewal(now_ms, entropy);
            }
            return;
        }
        if let Some(request) = self.renewal_started(now_ms, via_candidate, entropy) {
            self.actions.push_back(Action::RequestRenewal(request));
        }
    }

    /// A returning page's request: the renewal [`Self::start_renewal`] asks
    /// for, beside a fresh bootstrap the server issues instead when the daemon
    /// no longer holds the lineage.
    fn start_resume(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        let Some(resumes_issuance_id) = self
            .issuance_id
            .clone()
            .filter(|_| self.renewal.is_none() && self.resume.is_none())
        else {
            return self.start_renewal(now_ms, true, entropy);
        };
        let Some(renewal) = self.renewal_started(now_ms, true, entropy) else {
            return;
        };
        let pending = PendingAuth::new(entropy);
        let (client_nonce, encapsulation_key) = pending.request_fields();
        let issuance_id = uuid_v4(entropy);
        self.actions.push_back(Action::RequestResume(ResumeRequest {
            purpose: self.config.purpose,
            delegation_id: renewal.delegation_id,
            daemon_id: renewal.daemon_id,
            browser_node_id: renewal.browser_node_id,
            issuance_id: issuance_id.clone(),
            resumes_issuance_id,
            client_nonce,
            encapsulation_key,
            commitment: renewal.commitment,
            edge_wt_url: renewal.edge_wt_url,
        }));
        self.resume = Some(Box::new(PendingResume {
            pending: Box::new(pending),
            issuance_id,
            absent: false,
        }));
    }

    /// The daemon's verdict through the server. A held lineage renews and
    /// rebinds, unless its candidate found no daemon at the edge, which
    /// starts over; a lineage it no longer holds takes the issuance.
    fn on_resumed(&mut self, now_ms: u64, answer: Option<Resumed>, entropy: &mut impl Entropy) {
        let Some(resume) = self.resume.take() else {
            return;
        };
        match answer {
            Some(Resumed::Issued(issuance)) => {
                self.recovering = true;
                self.begin_issuance(now_ms, *resume.pending, resume.issuance_id, false);
                self.on_issued(now_ms, Some(issuance), entropy);
            }
            Some(Resumed::Held(_)) | None if resume.absent => {
                self.recovering = true;
                self.issue(now_ms, entropy);
            }
            Some(Resumed::Held(capability)) => self.on_renewed(now_ms, Some(capability), entropy),
            None => self.on_renewed(now_ms, None, entropy),
        }
    }

    /// The renewal of the current epoch, routed `via_candidate` or on
    /// signaling: its state, and the request for its capability.
    fn renewal_started(
        &mut self,
        now_ms: u64,
        via_candidate: bool,
        entropy: &mut impl Entropy,
    ) -> Option<RenewalRequest> {
        let started = {
            let (Phase::Established(established), Some(issued), Some(issuance_id)) = (
                &self.phase,
                self.issued.as_ref(),
                self.issuance_id.as_deref(),
            ) else {
                return None;
            };
            let lineage = Lineage {
                session_id: &issued.session_id,
                browser_node_id: &self.config.browser_node_id,
                daemon_id: &self.daemon_id,
            };
            Renewal::new(
                &established.rebind,
                lineage,
                issuance_id,
                &self.delegation.certificate.delegation_id,
                &issued.edge_wt_url,
                entropy,
            )
        };
        let Some((renewal, request)) = started else {
            self.settle_renewal(now_ms, None, entropy);
            return None;
        };
        self.renewal = Some(Box::new(RenewalState {
            renewal,
            signature: None,
            via_candidate,
            started_ms: now_ms,
            // Checks the attempt's bound even before the capability arrives.
            retransmit_ms: Some(now_ms + AUTH_PHASE_WATCHDOG_MS),
        }));
        Some(request)
    }

    fn on_renewed(
        &mut self,
        now_ms: u64,
        capability: Option<RenewalCapability>,
        entropy: &mut impl Entropy,
    ) {
        if self.renewal.is_none() {
            return;
        }
        // The server's newest statement of this session's edge certificates,
        // whatever the daemon says of the epoch: every later dial pins them.
        if let (Some(hashes), Some(issued)) = (
            capability
                .as_ref()
                .and_then(|capability| capability.edge_cert_hashes.clone()),
            self.issued.as_mut(),
        ) {
            // The backoff spaces repeats of one dial. A dial that fails on pins the
            // edge no longer serves is not repeated by one on the pins it does.
            if issued.edge_cert_hashes != hashes && self.retry_at_ms.is_some() {
                self.retry_at_ms = Some(now_ms);
            }
            issued.edge_cert_hashes = hashes;
            self.edge_hint = Some(EdgeHint::of(issued));
        }
        let Some(state) = self.renewal.as_mut() else {
            return;
        };
        let proof = capability
            .and_then(|capability| state.renewal.prepare(capability, &self.delegation))
            .map(<[u8]>::to_vec);
        match proof {
            Some(proof) => {
                let id = self.request_signature(proof);
                if let Some(state) = self.renewal.as_mut() {
                    state.signature = Some(id);
                }
            }
            None => self.settle_renewal(now_ms, None, entropy),
        }
    }

    /// Sends the renewal for the current generation on its route, again at
    /// every RTO, within the authentication bound.
    fn send_renewal(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        let rto_ms = self.heartbeat.rto_ms().ceil() as u64;
        let Some(state) = self.renewal.as_mut() else {
            return;
        };
        if now_ms.saturating_sub(state.started_ms) >= AUTH_PHASE_WATCHDOG_MS {
            return self.settle_renewal(now_ms, None, entropy);
        }
        let (Phase::Established(established), Some(issued)) = (&self.phase, self.issued.as_ref())
        else {
            return;
        };
        let lineage = Lineage {
            session_id: &issued.session_id,
            browser_node_id: &self.config.browser_node_id,
            daemon_id: &self.daemon_id,
        };
        let Some(flight) = state.renewal.flight(&established.rebind, lineage) else {
            return;
        };
        state.retransmit_ms = Some(now_ms + rto_ms);
        let payload = flight.to_json().into_bytes();
        match (
            state.via_candidate,
            self.candidate.as_ref(),
            self.lanes.as_ref(),
        ) {
            // A candidate still dialing has no carrier for flights yet; the
            // first to connect sends the flight.
            (true, Some(candidate), _) if candidate.flight.is_some() => self
                .actions
                .push_back(Self::flight_action(candidate, payload)),
            // Without a live signaling attachment the flight waits for the
            // retransmit, or for the candidate that publishes one.
            (false, _, Some(lanes)) if lanes.signaling_up => {
                self.actions.push_back(Action::SendReliable {
                    conn: lanes.signaling,
                    channel: CHANNEL_SIGNALING,
                    payload,
                })
            }
            _ => {}
        }
    }

    fn on_renewal_answer(
        &mut self,
        now_ms: u64,
        signal: &DaemonSignal,
        entropy: &mut impl Entropy,
    ) {
        let (Some(state), Phase::Established(established)) = (self.renewal.as_ref(), &self.phase)
        else {
            return;
        };
        if let Some(verdict) = state.renewal.answer(&established.rebind, signal) {
            self.settle_renewal(now_ms, Some(verdict), entropy);
        }
    }

    /// An accepted verdict opens the epoch and schedules the next renewal
    /// from the capability's remaining lifetime. A candidate refused for its
    /// epoch rebinds on the renewed one, or ends with the lineage.
    fn settle_renewal(
        &mut self,
        now_ms: u64,
        verdict: Option<crate::renewal::Verdict>,
        entropy: &mut impl Entropy,
    ) {
        let started_ms = self
            .renewal
            .take()
            .map_or(now_ms, |renewal| renewal.started_ms);
        // A resume whose renewal settled without the server's answer ends
        // with it; its late answer finds nothing. A candidate that met no
        // daemon at the edge waited only for that answer: it starts over.
        if self.resume.take().is_some_and(|resume| resume.absent) {
            self.recovering = true;
            return self.issue(now_ms, entropy);
        }
        let accepted = verdict.filter(|verdict| verdict.accepted);
        if let Some(verdict) = accepted {
            self.generation_base = verdict.generation_base;
            let remaining = verdict
                .lifetime_ms
                .saturating_sub(now_ms.saturating_sub(started_ms));
            self.maintenance_ms = Some(now_ms + (remaining / 2).max(1));
            self.capability_expires_ms = Some(now_ms + remaining);
        }
        if self
            .candidate
            .as_ref()
            .is_some_and(|candidate| matches!(candidate.stage, CandidateStage::Renewing))
        {
            if accepted.is_some() {
                self.send_rebind(now_ms, entropy);
            } else {
                let ended = self.recovery.end(
                    now_ms,
                    Some(RecoveryEndReason::RebindRefused),
                    CancellationInitiator::Attempt,
                );
                self.publish_recovery(ended);
                self.rebind_refused = true;
                self.cancel_candidate();
                self.recover(now_ms, entropy);
            }
        }
    }

    /// Open the attempt `path` makes now, from what the session knows of
    /// itself at this instant.
    fn begin_attempt(&mut self, now_ms: u64, path: RecoveryPath) {
        let session_id = match path {
            RecoveryPath::Rebind => self
                .issued
                .as_ref()
                .map_or("", |issued| issued.session_id.as_str()),
            // The server names the new session in its answer.
            RecoveryPath::Issuance => "",
        };
        let published = self.recovery.begin(
            now_ms,
            AttemptStart {
                path,
                owner_id: &self.config.browser_node_id,
                issuance_id: self.issuance_id.as_deref().unwrap_or_default(),
                session_id,
                retry_index: self.failures,
                backoff_delay_ms: self.backoff_delay_ms,
                capability_remaining_ms: self
                    .capability_expires_ms
                    .map_or(0, |expires| expires.saturating_sub(now_ms)),
            },
        );
        self.publish_recovery(published);
    }

    fn publish_recovery(&mut self, published: impl IntoIterator<Item = Publication>) {
        Self::push_recovery(&mut self.actions, published);
    }

    /// `publish_recovery` for a caller that holds another field.
    fn push_recovery(
        actions: &mut VecDeque<Action>,
        published: impl IntoIterator<Item = Publication>,
    ) {
        for (outcome, ended) in published {
            actions.push_back(Action::Recovery {
                outcome: Box::new(outcome),
                ended,
            });
        }
    }

    /// How long the host held `conn`'s handshake in its admission queue
    /// before the browser started it. Only the open attempt's signaling dial
    /// is recorded.
    pub fn dial_admitted(&mut self, conn: ConnId, waited_ms: u64) {
        self.recovery.admitted(conn, waited_ms);
    }

    /// Exponential backoff with full jitter.
    fn schedule_retry(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        if self.retry_at_ms.is_some() {
            return;
        }
        let exponent = self.failures.min(4);
        self.failures = self.failures.saturating_add(1);
        let ceiling = (RECONNECT_BASE_MS << exponent).min(RECONNECT_CEIL_MS);
        let jitter = u64::from(u32::from_be_bytes(entropy.array())) % (ceiling + 1);
        self.backoff_delay_ms = jitter;
        self.retry_at_ms = Some(now_ms + jitter);
        self.actions.push_back(Action::RetryScheduled {
            failures: self.failures,
        });
    }

    /// Initial and resumed connection attempts share one recovery owner.
    /// Validation and authority failures call `fail` directly.
    fn attempt_failed(&mut self, now_ms: u64, entropy: &mut impl Entropy) {
        let ended = self
            .recovery
            .end(now_ms, None, CancellationInitiator::Attempt);
        self.publish_recovery(ended);
        if !self.recovering {
            self.recovering = true;
            self.actions.push_back(Action::Status(Status::Reconnecting));
        }
        self.close_lanes();
        self.release_held();
        self.phase = Phase::Idle;
        self.schedule_retry(now_ms, entropy);
    }

    /// An attachment ended: `connected` when it had been up, `egress_budget`
    /// when the edge closed it because the relay egress budget is spent.
    fn on_closed(
        &mut self,
        now_ms: u64,
        conn: ConnId,
        connected: bool,
        egress_budget: bool,
        entropy: &mut impl Entropy,
    ) {
        if self.held_ended(conn) {
            return;
        }
        if self.is_direct_dial(conn) {
            return self.direct_dial_ended(now_ms, conn, entropy);
        }
        self.recovery.lane(
            conn,
            if connected {
                LaneOutcome::Closed
            } else {
                LaneOutcome::Rejected
            },
        );
        if self
            .candidate
            .as_ref()
            .is_some_and(|candidate| candidate.conn == conn)
        {
            // An attempt whose flights ride the direct connection, or have
            // yet to leave, goes on there: the edge is not needed to rebind
            // over the LAN.
            let carried_on = self.candidate.as_mut().is_some_and(|candidate| {
                let direct =
                    candidate.direct_dial.is_some() && candidate.flight != Some(candidate.conn);
                if direct {
                    candidate.edge_down = true;
                    candidate.connected = false;
                }
                direct
            });
            if !carried_on {
                self.candidate_ended(now_ms, entropy);
            }
            if !connected {
                // The edge did not take the dial. A browser cannot tell a
                // certificate it no longer pins from an unreachable edge, so
                // the server, which holds the edge's registration, is asked:
                // the renewal's answer carries the hashes the edge serves now,
                // and the next candidate pins them.
                self.start_renewal(now_ms, false, entropy);
            }
            return;
        }
        let Some(lanes) = self.lanes.as_mut() else {
            return;
        };
        if conn == lanes.interactive || conn == lanes.bulk {
            let index = usize::from(conn == lanes.bulk);
            return self.data_attachment_ended(now_ms, index, connected, egress_budget, entropy);
        }
        if conn == lanes.signaling && lanes.joining.is_some() && self.direct.carries() {
            // The edge took no join while the direct path carries the
            // session: nothing was lost, and a fresh candidate joins later.
            lanes.signaling_ended = true;
            return self.schedule_join(now_ms, entropy);
        }
        if conn == lanes.signaling {
            let retire_unconfirmed =
                matches!(self.phase, Phase::Established(_)) && lanes.signaling_up;
            lanes.signaling_up = false;
            lanes.signaling_ended = true;
            // A new data attachment needs its claim on signaling. Once that
            // carrier is gone, only recovery can provide one; spending dials
            // on the incumbent delays the candidate in browser admission.
            for (data_conn, lane) in [lanes.interactive, lanes.bulk]
                .into_iter()
                .zip(lanes.data.iter_mut())
            {
                lane.next_hello_ms = None;
                lane.redial_at_ms = None;
                lane.deadline_ms = None;
                if retire_unconfirmed && lane.counterpart.is_none() {
                    // An unpaired incumbent cannot finish its signaling claim.
                    // Remove unstarted dials before retirement is polled first.
                    self.actions.retain(|action| {
                        !matches!(action,
                            Action::Dial { conn: owner, .. } | Action::Preface { conn: owner, .. }
                            if *owner == data_conn)
                    });
                    lane.end_attachment();
                    self.actions.push_back(Action::Close { conn: data_conn });
                }
            }
            // The edge closing signaling for its monthly relay budget is a
            // different recovery from a carrier that died.
            let trigger = if egress_budget {
                RecoveryTrigger::EdgeEgressBudget
            } else {
                RecoveryTrigger::EdgeClosed
            };
            self.incumbent_ended(now_ms, trigger, entropy);
        }
    }

    /// The attachment the session stands on is gone.
    fn incumbent_ended(
        &mut self,
        now_ms: u64,
        trigger: RecoveryTrigger,
        entropy: &mut impl Entropy,
    ) {
        if matches!(self.phase, Phase::Established(_)) {
            self.recovery.trigger(trigger);
            // The carrier is gone, which no probe needs to establish; its
            // ladder has nothing left to measure.
            self.heartbeat.stop();
            if !self.incumbent_lost {
                self.incumbent_lost = true;
                self.actions.push_back(Action::Status(Status::Reconnecting));
            }
            return self.recover(now_ms, entropy);
        }
        self.attempt_failed(now_ms, entropy);
    }

    /// A data attachment ended. The lane is redialed on its own, at once
    /// when the attachment had been up or was the lane's first, else after
    /// the delay; once its redials are spent, the session recovers.
    fn data_attachment_ended(
        &mut self,
        now_ms: u64,
        index: usize,
        connected: bool,
        egress_budget: bool,
        entropy: &mut impl Entropy,
    ) {
        if egress_budget {
            return self.set_relay_paused(true, entropy);
        }
        let Some(lanes) = self.lanes.as_mut() else {
            return;
        };
        let lane = &mut lanes.data[index];
        if lane
            .confirmed_ms
            .is_some_and(|at| now_ms.saturating_sub(at) >= DATA_CONFIRMED_STABLE_MS)
        {
            lane.redials = 0;
        }
        lane.end_attachment();
        let paused = lanes.relay_paused;
        let signaling_lost = !lanes.signaling_up && matches!(self.phase, Phase::Established(_));
        if index == 0 {
            self.paths.retire(PathKind::Relay);
            self.refresh_primary();
            // What the interactive stream carried is gone with it: unacknowledged
            // input goes out again on the next one.
            self.stream_retired();
        }
        // Whatever graphics exchange it carried is asked again.
        self.graphics_interrupt();
        if paused || signaling_lost {
            return;
        }
        let Some(lanes) = self.lanes.as_mut() else {
            return;
        };
        let lane = &mut lanes.data[index];
        if lane.redials >= DATA_REDIAL_ATTEMPTS {
            return self.incumbent_ended(now_ms, RecoveryTrigger::EdgeClosed, entropy);
        }
        if connected || lane.dials == 1 {
            self.redial_data_attachment(index, entropy);
        } else {
            lane.redial_at_ms = Some(now_ms + DATA_REDIAL_DELAY_MS);
        }
    }

    /// A fresh attachment for data lane `index`, with a fresh HELLO nonce.
    fn redial_data_attachment(&mut self, index: usize, entropy: &mut impl Entropy) {
        // Established data repair requires a live signaling claim owner.
        // Initial dials may precede signaling's connection/authentication.
        if matches!(self.phase, Phase::Established(_))
            && self.lanes.as_ref().is_none_or(|lanes| !lanes.signaling_up)
        {
            return;
        }
        let kind = if index == 0 {
            EdgeLane::Interactive
        } else {
            EdgeLane::Bulk
        };
        let conn = self.dial(kind, RoutingAttachment::Primary);
        let Some(lanes) = self.lanes.as_mut() else {
            return;
        };
        if index == 0 {
            lanes.interactive = conn;
        } else {
            lanes.bulk = conn;
        }
        let lane = &mut lanes.data[index];
        lane.end_attachment();
        lane.nonce = entropy.array();
        lane.dials += 1;
        lane.redials += 1;
        lane.redial_at_ms = None;
    }

    /// The edge paused relay data, or resumed it. A pause closes both data
    /// attachments and stops their redials; a resume redials both at once,
    /// their redials restored, and they pair again as at the start.
    fn set_relay_paused(&mut self, paused: bool, entropy: &mut impl Entropy) {
        let Some(lanes) = self.lanes.as_mut() else {
            return;
        };
        if lanes.relay_paused == paused {
            return;
        }
        lanes.relay_paused = paused;
        if !paused {
            for index in 0..2 {
                if let Some(lanes) = self.lanes.as_mut() {
                    lanes.data[index].redials = 0;
                }
                self.redial_data_attachment(index, entropy);
            }
            return;
        }
        for (conn, lane) in [lanes.interactive, lanes.bulk]
            .into_iter()
            .zip(lanes.data.iter_mut())
        {
            self.actions.push_back(Action::Close { conn });
            lane.end_attachment();
            lane.redial_at_ms = None;
        }
        self.stream_retired();
        self.graphics_interrupt();
        // Nothing answers a display resume through a paused relay.
        self.resume_watchdog_ms = None;
        self.actions.push_back(Action::Status(Status::RelayPaused));
    }

    fn on_splice(
        &mut self,
        now_ms: u64,
        conn: ConnId,
        event: SpliceControlEvent,
        entropy: &mut impl Entropy,
    ) {
        if let Some(candidate) = self
            .candidate
            .as_mut()
            .filter(|candidate| candidate.conn == conn)
        {
            match event {
                // A candidate's presence is final: no later daemon attachment
                // can reach it, so the daemon leg needs a new issuance.
                SpliceControlEvent::CounterpartPresent { present: false, .. } => {
                    let ended = self.recovery.end(
                        now_ms,
                        Some(RecoveryEndReason::CounterpartAbsent),
                        CancellationInitiator::Attempt,
                    );
                    self.publish_recovery(ended);
                    self.cancel_candidate();
                    // A resume in flight carries the daemon's own verdict.
                    if let Some(resume) = self.resume.as_mut() {
                        resume.absent = true;
                        return;
                    }
                    self.recovering = true;
                    self.issue(now_ms, entropy);
                }
                SpliceControlEvent::RelayDataPaused { paused } => candidate.relay_paused = paused,
                SpliceControlEvent::ObservedPath { address } => {
                    candidate.observed_address = Some(address);
                }
                _ => {}
            }
            return;
        }
        if matches!(event, SpliceControlEvent::CounterpartAttached { .. }) {
            return self.greet_new_counterpart(now_ms, conn);
        }
        if !self
            .lanes
            .as_ref()
            .is_some_and(|lanes| lanes.signaling == conn && lanes.signaling_up)
        {
            return;
        }
        match event {
            SpliceControlEvent::RelayDataPaused { paused } => {
                self.set_relay_paused(paused, entropy)
            }
            SpliceControlEvent::ObservedPath { address } => {
                self.on_carrier_address(now_ms, address);
            }
            _ => {}
        }
    }

    /// The daemon attached anew under data lane `conn`. HELLOs nothing acknowledged went to the
    /// attachment it replaced, which may have been dead: the new one gets its own.
    fn greet_new_counterpart(&mut self, now_ms: u64, conn: ConnId) {
        let Some(lanes) = self.lanes.as_mut().filter(|lanes| lanes.signaling_up) else {
            return;
        };
        let Some(index) = [lanes.interactive, lanes.bulk]
            .iter()
            .position(|data| *data == conn)
        else {
            return;
        };
        let lane = &mut lanes.data[index];
        if !lane.up || lane.attempts == 0 || lane.counterpart.is_some() {
            return;
        }
        lane.attempts = 0;
        Self::push_hello(
            &mut self.actions,
            lanes.signaling,
            conn,
            index,
            lane,
            now_ms,
        );
    }

    fn on_data_handshake(&mut self, now_ms: u64, conn: ConnId, source: u64, payload: &[u8]) {
        let final_unresolved = self.final_unresolved();
        let Some(lanes) = self.lanes.as_mut() else {
            return;
        };
        // A delayed incumbent ACK cannot complete its signaling claim after
        // that carrier closed, nor restart the stopped recovery heartbeat.
        if !lanes.signaling_up {
            return;
        }
        let index = if conn == lanes.interactive {
            0
        } else if conn == lanes.bulk {
            1
        } else {
            return;
        };
        let lane = &mut lanes.data[index];
        let Some((DataHandshakeKind::Ack, nonce)) = decode_data_handshake_frame(payload) else {
            return;
        };
        if nonce != lane.nonce || lane.attempts == 0 {
            return;
        }
        let genesis = lane.counterpart.is_none();
        lane.counterpart = Some(source);
        lane.next_hello_ms = None;
        lane.confirmed_ms.get_or_insert(now_ms);
        lane.deadline_ms = None;
        // Bulk display waits for proof that its downstream attachment delivers.
        if index == 1 {
            self.actions.push_back(Action::SendReliable {
                conn: lanes.signaling,
                channel: CHANNEL_SIGNALING,
                payload: ClientSignal::DataReceived(DataClaim {
                    lane: DataLane::Bulk,
                    nonce: hex(&lane.nonce),
                })
                .to_json()
                .into_bytes(),
            });
        }
        if genesis && index == 0 {
            self.paths.register(PathKind::Relay);
            self.refresh_primary();
            if !final_unresolved {
                self.incumbent_lost = false;
                self.actions.push_back(Action::Status(Status::Ready));
            }
            self.graphics_admit();
            let (heartbeat, mut link) = self.liveness();
            heartbeat.start(now_ms, &mut link);
            self.flush_input(now_ms, true);
            for frame in std::mem::take(&mut self.display_owed) {
                if frame.first() == Some(&MSG_TYPE_DISPLAY_RESUME) {
                    self.resume_watchdog_ms = Some(now_ms + DISPLAY_RESUME_WATCHDOG_MS);
                }
                self.send_sealed_reliable(CHANNEL_CTRL, &frame);
            }
        }
    }

    fn push_hello(
        actions: &mut VecDeque<Action>,
        signaling: ConnId,
        data_conn: ConnId,
        index: usize,
        lane: &mut DataAttachment,
        now_ms: u64,
    ) {
        if lane.counterpart.is_some() || lane.attempts >= HELLO_ATTEMPTS {
            return;
        }
        lane.attempts += 1;
        // Same-flight rendezvous: the claim and the HELLO leave together.
        actions.push_back(Action::SendReliable {
            conn: signaling,
            channel: CHANNEL_SIGNALING,
            payload: ClientSignal::DataAttach(DataClaim {
                lane: data_lane(index),
                nonce: hex(&lane.nonce),
            })
            .to_json()
            .into_bytes(),
        });
        actions.push_back(Action::SendReliable {
            conn: data_conn,
            channel: CHANNEL_DATA_HELLO,
            payload: encode_data_handshake_frame(DataHandshakeKind::Hello, &lane.nonce),
        });
        if lane.attempts < HELLO_ATTEMPTS {
            lane.next_hello_ms = Some(now_ms + HELLO_RETRY_MS);
        }
        if lane.confirmed_ms.is_none() {
            lane.deadline_ms
                .get_or_insert(now_ms + DATA_ATTACHMENT_TIMEOUT_MS);
        }
    }

    /// The time since the newest input left, if `seq` answers it and it left once.
    fn acknowledge_input(&mut self, now_ms: u64, seq: u32) -> Option<f64> {
        if let Some(local) = self.outbox.mapping().local_for_wire(seq) {
            self.quality.acknowledged(now_ms, local);
        }
        self.outbox.ack(seq);
        let sample = self.input_retry.ack(now_ms, seq, !self.outbox.is_empty());
        if let Some(sample) = sample {
            self.quality.input_ack(sample);
        }
        // Room for a key that was one too many for any packet so far: it goes now, not on a retry.
        if self.outbox.carried < self.outbox.len() && self.datagram_reach() > self.outbox.carried {
            self.flush_input(now_ms, false);
        }
        sample
    }

    fn flush_input(&mut self, now_ms: u64, retransmit: bool) {
        if !self.is_ready() || self.outbox.is_empty() {
            return;
        }
        self.input_retry.seed(self.heartbeat.srtt_ms());
        // The geometry intent the input after it waits for rides every run.
        let geometry = self.outbox.run_geometry();
        let geometry_bytes = geometry.as_ref().map_or(0, |geometry| geometry.wire_len());
        let probe = self.heartbeat.one_answer_only(self.input_retry.delay());
        let count = self.datagram_records(geometry_bytes);
        if count > 0 {
            let top_seq = self.outbox.wire(count - 1);
            self.send_input_run(0, count, (retransmit, probe), geometry, |session, frame| {
                session.send_input_datagram(frame, geometry_bytes, top_seq);
            });
        }
        // The reliable copy, from its own cursor.
        let from = self.outbox.reliable_sent;
        let reliable = self.stream_owes_input() && self.has_reliable_capacity(CHANNEL_PTY);
        if reliable {
            let count = (self.outbox.len() - from).min(u8::MAX as usize);
            self.send_input_run(
                from,
                count,
                (retransmit, probe),
                geometry,
                |session, frame| {
                    session.send_sealed_reliable(CHANNEL_PTY, frame);
                },
            );
            self.outbox.reliable_sent += count;
        }
        // Detection is clocked by what we send, not by the next steady ping.
        let (heartbeat, link) = self.liveness();
        if count > 0 || reliable {
            heartbeat.arm_on_emit(now_ms, &link);
        }
    }

    /// How many held records the cumulative datagram carries: everything unacknowledged that fits.
    fn datagram_records(&self, geometry_bytes: usize) -> usize {
        let mut budget = INPUT_RUN_DATAGRAM_BUDGET_BYTES - geometry_bytes;
        self.outbox
            .records()
            .take(INPUT_RUN_MAX_ENTRIES)
            .take_while(|record| {
                let cost = 2 + record.len();
                let fits = cost <= budget;
                budget = budget.saturating_sub(cost);
                fits
            })
            .count()
    }

    /// How many held records the next datagram carries.
    fn datagram_reach(&self) -> usize {
        let geometry = self.outbox.run_geometry();
        self.datagram_records(geometry.map_or(0, |geometry| geometry.wire_len()))
    }

    /// The carrier that held the reliable stream is gone, with whatever input was under way on it.
    fn stream_retired(&mut self) {
        self.outbox.reliable_sent = 0;
        self.has_lost |= !self.outbox.is_empty();
    }

    /// Whether held input is still to go on the reliable stream: all of it once the path has lost
    /// something, and before that what no datagram carries.
    fn stream_owes_input(&self) -> bool {
        let held = self.outbox.len();
        self.outbox.reliable_sent < held && (self.has_lost || self.datagram_reach() < held)
    }

    /// The input datagram sent after the first `before` actions goes out on the other live path
    /// too, as the same record. No answer came where the first copy went, and that path may be
    /// dead: finding that out takes a ping and an RTO, which the keystroke need not wait for.
    fn copy_input_to_other_path(&mut self, before: usize) {
        let Some(relay) = self
            .lanes
            .as_ref()
            .filter(|lanes| lanes.data[0].counterpart.is_some())
        else {
            return;
        };
        let paths = [Some(relay.interactive), self.direct.path()];
        let Some(Action::SendInputDatagram {
            conn,
            payload,
            top_seq,
        }) = self
            .actions
            .iter()
            .skip(before)
            .find(|action| matches!(action, Action::SendInputDatagram { .. }))
        else {
            return;
        };
        let (Some(&other), top_seq) = (paths.iter().flatten().find(|path| *path != conn), *top_seq)
        else {
            return;
        };
        let mut copy = self.buffers.take(0);
        copy.extend_from_slice(payload);
        self.push_datagram(other, copy, Some(top_seq));
    }

    /// Encode `count` held records from `from` into the reusable input frame,
    /// hand it to `send`, then wipe it, so no keystroke is left in plaintext.
    fn send_input_run(
        &mut self,
        from: usize,
        count: usize,
        (retransmit, probe): (bool, bool),
        geometry: Option<RunGeometry>,
        send: impl FnOnce(&mut Self, &[u8]),
    ) {
        let mut frame = std::mem::take(&mut self.input_frame);
        encode_probed_input_run_into(
            &mut frame,
            self.outbox.wire(from),
            retransmit,
            probe,
            geometry,
            self.outbox.run(from, count),
        );
        self.outbox.carried = self.outbox.carried.max(from + count);
        send(self, &frame);
        frame.as_mut_slice().zeroize();
        frame.clear();
        self.input_frame = frame;
    }

    /// An acknowledgement as a datagram, told against what the daemon opened of this lane, or
    /// whole when a short counter could not name this one.
    fn send_display_ack_datagram(&mut self, ack: &DisplayAckPayload) {
        let held = (*ack).into();
        if self.send_compact_datagram(None, |uplink, counter, out| {
            uplink.ack(counter, &held, out);
            true
        }) {
            return;
        }
        if let Phase::Established(established) = &mut self.phase
            && let Some(counter) = merkur_e2e::lane_for_channel(CHANNEL_DISPLAY_ACK)
                .and_then(|lane| established.transport.next_datagram_counter(lane))
        {
            established.uplink.note_full(counter, &held);
        }
        self.send_sealed_datagram(CHANNEL_DISPLAY_ACK, &ack.encode(), None);
    }

    /// An input run as a datagram, beside the acknowledgements and in the same form, or whole
    /// on the lane its reliable copy takes.
    fn send_input_datagram(&mut self, frame: &[u8], geometry_bytes: usize, top_seq: u32) {
        let body = &frame[PROTO_HEADER_BYTES..];
        if !self.send_compact_datagram(Some(top_seq), |uplink, counter, out| {
            uplink.run(counter, body, geometry_bytes, out)
        }) {
            self.send_sealed_datagram(CHANNEL_PTY, frame, Some(top_seq));
        }
    }

    /// Send what `write` puts in the compact datagram with the counter it is given. False if
    /// it took none.
    fn send_compact_datagram(
        &mut self,
        top_seq: Option<u32>,
        write: impl FnOnce(&mut UpSender, u64, &mut Vec<u8>) -> bool,
    ) -> bool {
        let primary = self.primary_conn();
        let (Phase::Established(established), Some(lanes)) = (&mut self.phase, self.lanes.as_ref())
        else {
            return false;
        };
        let Established {
            transport, uplink, ..
        } = &mut **established;
        let acknowledged = uplink.acknowledged();
        let Some((lane, counter)) = merkur_e2e::lane_for_channel(CHANNEL_DISPLAY_ACK)
            .and_then(|lane| Some((lane, transport.next_datagram_counter(lane)?)))
            .filter(|(_, counter)| NoiseTransport::short_datagram_holds(*counter, acknowledged))
        else {
            return false;
        };
        let mut payload = self.buffers.take(0);
        let mut compact = self.buffers.take(0);
        let sent = write(uplink, counter, &mut compact) && {
            payload.resize(compact.len() + merkur_e2e::SHORT_OVERHEAD, 0);
            transport
                .seal_short_into(lane, acknowledged, &compact, &mut payload)
                .is_ok()
        };
        if top_seq.is_some() {
            // No keystroke is left in plaintext.
            compact.zeroize();
            let (ranges, buffers) = uplink.passed_through();
            ranges.zeroize();
            buffers.into_iter().for_each(|buffer| buffer.zeroize());
        }
        self.buffers.put(compact);
        if !sent {
            self.buffers.put(payload);
            return false;
        }
        let conn = primary.unwrap_or(lanes.interactive);
        self.push_datagram(conn, payload, top_seq);
        true
    }

    fn push_datagram(&mut self, conn: ConnId, payload: Vec<u8>, top_seq: Option<u32>) {
        self.actions.push_back(match top_seq {
            Some(top_seq) => Action::SendInputDatagram {
                conn,
                payload,
                top_seq,
            },
            None => Action::SendDatagram { conn, payload },
        });
    }

    fn send_sealed_datagram(&mut self, channel: u8, plaintext: &[u8], top_seq: Option<u32>) {
        let primary = self.primary_conn();
        let (Phase::Established(established), Some(lanes)) = (&mut self.phase, self.lanes.as_ref())
        else {
            return;
        };
        let Some(payload) = seal_datagram(established, &mut self.buffers, channel, plaintext)
        else {
            return;
        };
        let conn = primary.unwrap_or(lanes.interactive);
        self.push_datagram(conn, payload, top_seq);
    }

    fn send_sealed_reliable(&mut self, channel: u8, plaintext: &[u8]) {
        let Some(primary) = self.reliable_conn(channel) else {
            return;
        };
        let Phase::Established(established) = &mut self.phase else {
            return;
        };
        seal_reliable(
            established,
            &mut self.buffers,
            primary,
            channel,
            plaintext,
            &mut self.actions,
        );
    }

    fn fail(&mut self, now_ms: u64, reason: CloseReason) {
        if self.is_closed() {
            return;
        }
        let ended = self.recovery.end(
            now_ms,
            Some(match reason {
                CloseReason::IssuanceFailed => RecoveryEndReason::IssuanceFailed,
                CloseReason::DaemonUnlinked
                | CloseReason::PlanRequired
                | CloseReason::AuthRejected => RecoveryEndReason::AuthorizationRejected,
                CloseReason::Auth(_) => RecoveryEndReason::AuthRejected,
                CloseReason::EdgeLost => RecoveryEndReason::CarrierFailed,
                CloseReason::InputOverflow | CloseReason::Superseded => {
                    RecoveryEndReason::OwnerCancelled
                }
            }),
            CancellationInitiator::Attempt,
        );
        self.publish_recovery(ended);
        self.reset_direct(false);
        self.cancel_candidate();
        self.close_lanes();
        self.release_held();
        self.phase = Phase::Closed;
        // Retirement is the only remaining I/O obligation. In particular, a
        // queued issuance must not mint authority after a terminal refusal.
        self.actions
            .retain(|action| action.is_host_output() || matches!(action, Action::Close { .. }));
        self.heartbeat.stop();
        self.input_retry.cancel();
        self.outbox.discard();
        self.actions
            .push_back(Action::Status(Status::Closed(reason)));
    }

    fn close_lanes(&mut self) {
        self.paths.retire(PathKind::Relay);
        self.refresh_primary();
        if let Some(lanes) = self.lanes.take() {
            for conn in [lanes.signaling, lanes.interactive, lanes.bulk] {
                self.actions.push_back(Action::Close { conn });
            }
        }
    }
}

/// A reliable Noise lane has one in-flight owner across all providers. Channel
/// aliases sharing the same cipher must share this custody; proof has no cipher.
fn writer_lane_blocked(blocked: &[(ConnId, u8)], conn: ConnId, channel: u8) -> bool {
    match merkur_e2e::lane_for_channel(channel) {
        Some(lane) => blocked
            .iter()
            .any(|(_, other)| merkur_e2e::lane_for_channel(*other) == Some(lane)),
        None => blocked.contains(&(conn, channel)),
    }
}

/// Seal `plaintext` on `channel`'s stream lane and queue it on `conn`; false
/// when the channel has no lane or the seal fails.
/// Seal a datagram behind its channel byte, in a buffer an earlier frame left.
fn seal_datagram(
    established: &mut Established,
    buffers: &mut Buffers,
    channel: u8,
    plaintext: &[u8],
) -> Option<Vec<u8>> {
    let lane = merkur_e2e::lane_for_channel(channel)?;
    let mut payload = buffers.take(1 + plaintext.len() + merkur_e2e::FRAME_OVERHEAD);
    payload[0] = channel;
    let Ok(sealed) = established
        .transport
        .seal_into(lane, true, plaintext, &mut payload[1..])
    else {
        buffers.put(payload);
        return None;
    };
    payload.truncate(1 + sealed);
    Some(payload)
}

fn seal_reliable(
    established: &mut Established,
    buffers: &mut Buffers,
    conn: ConnId,
    channel: u8,
    plaintext: &[u8],
    actions: &mut VecDeque<Action>,
) -> bool {
    let Some(lane) = merkur_e2e::lane_for_channel(channel) else {
        return false;
    };
    let mut payload = buffers.take(plaintext.len() + merkur_e2e::FRAME_OVERHEAD);
    let Ok(sealed) = established
        .transport
        .seal_into(lane, false, plaintext, &mut payload)
    else {
        buffers.put(payload);
        return false;
    };
    payload.truncate(sealed);
    actions.push_back(Action::SendReliable {
        conn,
        channel,
        payload,
    });
    true
}

/// Open one sealed frame into a buffer an earlier frame left. A frame no
/// transport frame can be takes no buffer, and a refused one returns its own.
fn open_pooled(
    established: &mut Established,
    buffers: &mut Buffers,
    lane: usize,
    datagram: bool,
    sealed: &[u8],
) -> Option<Vec<u8>> {
    if !(merkur_e2e::FRAME_OVERHEAD..=merkur_e2e::MAX_TRANSPORT_FRAME_BYTES).contains(&sealed.len())
    {
        return None;
    }
    // The opener needs room for everything behind the wire counter.
    let mut plaintext = buffers.take(sealed.len() - merkur_e2e::COUNTER_BYTES);
    match established
        .transport
        .open_into(lane, datagram, sealed, &mut plaintext)
    {
        Ok(len) => {
            plaintext.truncate(len);
            Some(plaintext)
        }
        Err(_) => {
            buffers.put(plaintext);
            None
        }
    }
}

fn data_lane(index: usize) -> DataLane {
    if index == 0 {
        DataLane::Interactive
    } else {
        DataLane::Bulk
    }
}

mod direct;
pub use direct::NativeTraversalSetup;
mod display_ack;
pub mod geometry;
pub mod graphics;
mod input_retry;
pub mod observation;
mod outbox;
mod path_selection;
pub mod quality;
pub mod recovery;
#[cfg(test)]
mod tests;
