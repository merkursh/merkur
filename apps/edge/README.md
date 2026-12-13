# merkur-edge

The edge is Merkur's blind relay. It is a WebTransport server that joins a browser's
session to the matching daemon's session and forwards their frames without reading them.
This document covers what the edge can and cannot see, the routing preface and the lanes it
splices, the limits it enforces, its certificate and registration lifecycle, configuration,
telemetry, and how to build, run, and deploy it. The transport design around it is in
`docs/transport.md`.

## What the edge is

The application server is never on the terminal path. When a browser cannot reach a daemon
directly, both dial the same edge and the edge splices the two QUIC connections together.
Terminal channels are Noise ciphertext end to end, so the edge forwards bytes it cannot
decrypt.

```
browser ──native WebTransport──► edge ◄──HTTP/3 tunnel── daemon
          └── Noise end to end on terminal channels; plaintext handshake on channel 0x00 ──┘
```

Each peer opens one bidirectional control stream and sends a routing preface naming the
session and its role. When a `browser` and a `daemon` preface arrive for the same
`session_id`, the two connections are spliced. Every replica is an independent process with
its own in-memory splice registry and its own public URL; the server picks one exact replica
per session and tells both peers, so they always meet in the same registry. A live session
uses three routing labels: `<session_id>#signaling` for signaling, the bare session id
for interactive traffic, and `<session_id>#bulk` for bulk transfers. Budget admission uses
these labels without inspecting payloads.

### What the edge reads and what it cannot

The edge holds no Noise secret, no ML-KEM secret material, no daemon identity signing seed,
and no session-token signing key. It cannot decrypt a terminal channel, and it is not a
session authentication boundary: a peer that lies about a `session_id` reaches only a
counterpart that will fail the Noise handshake. It is an admission boundary. Every preface
carries a server-signed attach ticket, and a peer whose ticket does not verify is closed
before it reaches the splice registry, so the relay carries only sessions the server issued
for a linked machine.

The plaintext the edge parses is limited to two envelopes it owns:

| Envelope | Stream | Content |
| --- | --- | --- |
| Routing preface | The first bidirectional stream each peer opens | `session_id`, `role`, `version`, `attachment`, `daemon_id`, `ticket` |
| Delivery quote | A second bidirectional stream the daemon opens, prefaced `merkur-edge-quote-v1` | Advisory QUIC delivery state for the browser leg, written by the edge to the daemon |

On the control stream the edge writes splice control events back to the peer:
`CounterpartPresent` (first message to an arriving peer), `CounterpartAttached`,
`CounterpartProbing`, `CounterpartResponsive`, and `CounterpartDetached` with the remaining
rebind window. Signaling attachments also receive `RelayDataPaused` when the relay data
budget is exhausted or resumes. These describe edge state, never application payloads.

Everything else is opaque. The relay never parses, interprets, or branches on a data frame's
channel or body; on reliable lanes it copies the one-byte channel prefix without reading it
and inspects only each four-byte body length, for bounds and byte accounting. It can observe
sizes and timing, and the pre-Noise handshake on channel `0x00` (ML-KEM keys and ciphertexts,
ML-DSA signatures, Noise handshake messages) crosses it in plaintext. A packet capture at the
edge shows ciphertext on every terminal channel. `apps/edge/src/splice.rs` states this
invariant in its module documentation.

## Splice protocol

### Routing preface

Immediately after its WebTransport session is accepted, each peer opens one bidirectional
control stream and writes one length-delimited JSON preface before anything else (a daemon
standby writes more, below):

```
+--------------------------+--------------------------------------+
| u32 length (big-endian)  | JSON RoutingPreface (`length` bytes) |
+--------------------------+--------------------------------------+
```

```jsonc
{
  "session_id": "<opaque routing label shared by one browser and one daemon>",
  "role": "browser" | "daemon",
  "version": 8,
  "attachment": { "kind": "primary" } | { "kind": "candidate", "nonce": "<43 chars>" }
              | { "kind": "tunnel", "incarnation": "<22 chars>" }
              | { "kind": "announce", "incarnation": "<22 chars>" }
              | { "kind": "standby", "incarnation": "<22 chars>" },
  "daemon_id": "<the daemon this attachment serves>",
  "ticket": "<server-signed attach ticket, base64url>"
}
```

`session_id` is an opaque label: the browser gets it from `/api/sessions/request`, the daemon
gets the same id over its control link to the server, and the edge derives no trust from it.
`version` must equal `PREFACE_VERSION`, which is `8`; any other value, a missing field, or an
unknown field is rejected. A browser attaches as `primary`, or as a `candidate` on a
`#signaling` id. A daemon attaches as a `tunnel` naming its dataplane process's incarnation,
16 random base64url bytes drawn at start. An `announce` names the incarnation without a
session: its `session_id` is empty, and the edge closes it with `0x4d04`
(`incarnation-announced`) once processed. The edge keeps the newest incarnation per daemon id
only while that daemon has registry slots, including browser-only half-pairs. Removing its
final slot also removes the incarnation record; an announcement without slots retains nothing.
A tunnel or announcement naming another retires every slot the earlier process held, each
counterpart told `CounterpartDetached`. A crashed dataplane cannot close its connections, so
this is what spares its browsers the connections' 30 s idle timeout.

A `standby` is a daemon connection admitted before it serves a session, so a session start costs
the daemon no handshake (`src/relay_standby.rs`). Its `session_id` is empty and its ticket is
verified as a tunnel's is. It holds a session task, never a splice slot, and at most six exist
per daemon: one per lane for the serving process and as many again for its successor while a
release hands over. Each later record on its control stream is either another standby preface,
whose ticket the edge verifies for the same daemon, incarnation and tenant and then holds the
standby by, or the `tunnel` preface of that daemon and incarnation, which makes the connection
that session's tunnel with every check a fresh tunnel's preface gets, its ticket verified again.
A renewal must move the expiry later. A ticket that fails verification closes the standby with
`bad-ticket`; any other record, a renewal that moves nothing later included, closes it with
`bad-standby`. Once its newest ticket expires (60 s of skew included) the edge closes it with
`0x4d05` (`standby-expired`). The daemon restates every standby under each new lease ticket,
and keeps one only while its lease lists that edge, so only a daemon that stopped renewing its
lease sees that.

Once spliced, a daemon `tunnel` is held to its ticket as a standby is
(`relay_standby::hold_tunnel`): each later record on its preface stream must restate the same
preface (daemon, incarnation and session) under a ticket that verifies for the same tenant and
expires later, or the edge closes the tunnel with `bad-ticket` or `bad-tunnel`. Once its newest
ticket expires (60 s of skew included) the edge closes it with `0x4d06` (`ticket-expired`). The
daemon restates each tunnel under every lease's new ticket, so only a daemon whose lease stopped,
or whose account lost access and so was sent no relay, sees that. A browser's preface stream is
held unread.

The `ticket` is what admits the peer (`src/attach_ticket.rs`; the server issues it from
`apps/server/src/services/edge-attach-ticket.ts`). It is an HMAC-SHA256 tag, truncated to 16
bytes, under the deployment-wide `MERKUR_EDGE_ATTACH_TICKET_KEY`:

| Role | Binds | Lifetime | Issued |
| --- | --- | --- | --- |
| Daemon | tenant and `daemon_id` | 90 s, bounded at the edge to 5 minutes plus 60 s of skew | On control registration and every lease renewal, so an unlinked or disconnected daemon stops being admitted within one lifetime |
| Browser | tenant, `daemon_id` and the base session id | None: renewal and rebind are in-band, and the ticket is useless without a live daemon ticket for the same daemon | With the session, covering all three lanes and every redial |

The tenant is the account the attachment is charged to, carried in the ticket as the first 16
bytes of an HMAC of the account id under the same key, so the edge never learns account ids.
Layout: version, role, expiry, tenant, tag; 42 bytes, 56 base64url characters.

The tag is checked before the expiry, so a forged and an expired ticket take one path. A slot
records the daemon and tenant its first verified attachment named, and a counterpart naming
either differently is closed with `splice-daemon-mismatch`; a refused ticket closes with
`bad-ticket`. The length is capped at `MAX_PREFACE_LEN` (4096 bytes) so a hostile length prefix
cannot reserve memory. The edge keeps the send half of this stream for the control events
above.

### Sharing between accounts

The registry's 4096 labels and the 64 candidate proof bridges are shared by tenant. While
there is room, every attachment is admitted. When a new label finds the registry full, the
tenant holding the most labels gives one session up, provided the attaching tenant still holds
fewer once it has the new label. That session is the tenant's oldest half-paired one, or its
oldest paired one if none is half-paired, and all of its lanes end together. Its peers are
closed with the counterpart-detached code, so neither redials. Otherwise the attachment is
refused. A full candidate pool works the same way: a bridge of the tenant holding the most
ends at once, and a candidate that would only take an equal share is refused.

So do the 9216 ticketed session tasks. A ticketed connection holds one from preface admission
until it closes, whatever it attaches as. When the pool is full, a connection of a tenant that
would still hold fewer takes the oldest task of the tenant holding the most, which closes its
connection with `edge-share`; a connection that would only draw level is closed with
`edge-capacity`. A candidate whose session has no daemon to bridge to holds its task only until
the browser has acknowledged that answer, then the edge closes it.

The process-wide reliable and finite byte budgets are shared the same way
(`src/fair_bytes.rs`). A record or transfer reserves its whole declared length when its header
arrives and holds it until it lands. No transfer can then stall halfway, and no two
half-charged transfers can wait on each other. When a reservation does not fit and its tenant
would still hold less than the tenant holding the most, the edge closes that tenant's
connection with the largest reservation (`budget-reclaimed`). The reservation waits for those
bytes to come back. A tenant that would only draw level waits for bytes to land like any other
reservation. Reserving a length and never sending it therefore costs only the reserving
account.

Each account can therefore hold any other to no less than an equal share of every pool,
however many sessions it opens.

### Before the ticket

From its first packet until its ticket verifies, a connection holds only a place in the
pending pool (`apps/edge/src/admission.rs`), never a session task or a splice slot, and gives
it back after 10 seconds without a verified ticket. The pool holds 1024 connections and is
shared by source network, an IPv4 /24 or an IPv6 /48:

- With room, every attempt enters, so no dial pays an extra round trip.
- Full, an attempt from an address no QUIC Retry has proven gets a Retry. That keeps no state,
  so a spoofed source never holds a place, and a real client returns proven one round trip
  later.
- A proven attempt takes the place of the oldest unproven one. With none left, it takes the
  oldest place held for more than 3 seconds, by which a real dial (three round trips from
  first packet to ticket) has had its time. With none of those, it takes the oldest place of
  the network holding the most, provided its own network still holds fewer afterwards;
  otherwise it is ignored.

The 3-second rule is what admits a dial while stalled connections from many networks, or
from the dialer's own, hold every place: no network then holds more than another, and
without it a dial would wait for a 10-second release that its retransmissions, backing off,
reach only after its Retry token has expired. The 10-second release stays for a dial wedged
with both ends alive, which nothing else ends.

The Retry-token key derives from the endpoint secret, so a certificate reload or a restart
within a token's 15-second lifetime still accepts the tokens it issued.

A place bounds memory as well as count. Until its preface names a role, a connection has
64 KiB of stream credit over at most three bidirectional and 40 unidirectional streams, and a
64 KiB datagram buffer. The transport's stream reassembly holds a small multiple of the credit
the frames spent and no more: a short frame past a gap is copied behind the data it follows,
or to the offsets it covers when it follows none, so one sent twice, or a byte apart from the
next, costs what one contiguous frame of that extent would.

### Datagrams

Datagrams carry the latency-sensitive path: display deltas, input and their
acknowledgements. The edge reads every datagram a connection has already received in one
batch (`DatagramBatch`: up to eight, and after the first no more than one packet's bytes), so
the datagrams one QUIC packet carried stay together, and admits the batch to the
counterpart's mailbox using the received buffers, with no copy. Egress admits a batch of
several under one egress hold on the destination connection, so those datagrams leave in one
packet again; a lone datagram's own admission wakes the driver.
A full mailbox drops the whole batch, counted per datagram, and the end-to-end FEC and resync
layer recovers. Admission is non-dropping: a datagram that finds the destination's send queue
full is the one dropped and counted, never an older queued one. Routing takes only a
session-local lock, never the global registry lock.

### Persistent reliable lanes

A persistent unidirectional stream carries one logical reliable channel for a whole carrier
generation. Its wire is:

```text
[channel: u8, once][u32 body length, big-endian][opaque body]...
```

Each accepted source stream owns a lane actor that survives counterpart reconnects. It checks
each declared length against the 8 MiB record ceiling and forwards fragments as they arrive,
never holding a whole record. If the destination fails mid-record, the actor drains to the
next record boundary, opens a successor stream on the new destination, repeats the channel
byte, and resumes with the next complete record. Source reset, malformed input, or a stalled
record closes the source generation; a clean source FIN ends only that lane.

### Finite streams

A stream whose prefix byte has the high bit set (`FINITE_STREAM_FLAG`, `0x80`) is a finite
transfer: one sealed object with a known end, such as an image or a file. The remaining seven
bits are opaque. Finite streams draw on their own byte budget so a blocked
bulk transfer cannot starve the durable lanes, and each peer's QUIC receive window starts at
the bulk credit floor until its preface names a role.

### Flow segments

With the high bit clear, bit 6 (`FLOW_STREAM_FLAG`, `0x40`) marks a tunnel flow segment: one
direction of a forwarded connection, exec or SSH session for as long as one carrier carries it.
It has no length the edge could check, so it ends only on its FIN, a reset, the destination's
STOP_SENDING or a change of either attachment, and like a finite transfer it pins its
destination and never rotates. A segment waits for its destination's stream credit with no
clock and never closes that connection; one past the per-peer bound is refused alone. A
segment's stream window is what its destination drains in one round trip of its source
(`relay_flow::window`), 64 KiB to quinn's 1.25 MB, which every stream is granted before the edge
reads its class, so a peer's 51 segments hold at most 64 MiB unread at the edge. A durable lane's prefix is a six-bit channel
id with both flags clear.

### Limits

Every value is a constant in `apps/edge/src/splice.rs` or `apps/edge/src/relay.rs`. The byte
budgets are logical record credits, not a process RSS cap.

| Limit | Value |
| --- | --- |
| Routing preface length | 4096 bytes |
| Datagram mailbox depth per direction | 256 batches of up to 8 datagrams |
| Reliable record ceiling | 8 MiB |
| Persistent lanes per peer | 5 |
| Finite streams per peer | 32 |
| Finite stream size | 16 MiB |
| Flow segments per peer | 51 |
| Advertised unidirectional stream credit per peer | 91 (5 lanes + 32 finite + 51 flow + 3 HTTP/3 control) |
| Flow segment stream window | 64 KiB to 1.25 MB |
| Reliable bytes in flight, per session per direction | 16 MiB |
| Reliable bytes in flight, process-wide | 256 MiB, shared by tenant |
| Finite bytes in flight, per session per direction | 64 MiB |
| Finite bytes in flight, process-wide | 256 MiB, shared by tenant |
| Reliable operation deadline once a record is in progress | 30 s |
| QUIC keep-alive and idle timeout | 4 s and 30 s |
| Splice sessions in the registry | 4096 labels, shared by tenant |
| Candidate proof bridges | 64, shared by tenant |
| Connections awaiting a verified ticket | 1024, shared by source network |
| First packet to verified ticket | 10 s |
| Pending place safe from a newcomer of a network holding no more | 3 s |
| Ticketed session tasks | 9216 (two per splice session plus 1024), shared by tenant |

## Monthly egress budget

The edge samples the configured NIC's 64-bit transmit counter every second, including
QUIC retransmissions, handshakes, registration, and OTLP traffic. Linux reads the interface's
sysfs `statistics/tx_bytes`; macOS uses `sysctl NET_RT_IFLIST2` and `if_data64.ifi_obytes`.
A decreasing counter means the interface reset: the new reading is charged as the bytes
sent since the reset. No 32-bit counter or wrap inference is used.

The identity directory holds `egress-ledger`, a fixed JSON format containing version `1`,
the UTC `YYYY-MM`, and reserved bytes. Each reservation advances by 1 GiB only after writing
a temporary file, syncing it, renaming it over the ledger, and syncing the directory. The
first chunk is reserved before binding. Startup charges the previous reservation in full,
so unused reservations are forfeited across every restart. An exclusive file lock prevents
two processes from spending the same ledger. A missing ledger is initialized with the
warning event `egress_ledger_initialized` and a metric; a corrupt ledger refuses startup.
Keep the volume: deleting it discards accounting history.

At the first sample in a new UTC month, zero is durably written and accounting restarts.
The complete delta in a sample spanning the month boundary is charged to the new month;
the counter cannot identify which bytes fell on each side. A backward month, counter read
failure, or persistence failure is fatal, rather than continuing without accounting.

Below the data budget the state is `Open`. At that budget it becomes `SignalingOnly`:
existing interactive and bulk attachments are retired, and new primary data prefaces are
closed with application code `0x4d03`, reason exactly `egress-budget`, and handshake reason
`egress_budget`. Signaling and candidate
attachments remain available. At data budget plus signaling reserve it becomes `Stopped`:
all attachments close, including those still in admission, and new QUIC Initials are
silently ignored before TLS. This avoids response egress and leaves the endpoint able to
reopen next month. Registration and telemetry remain metered while stopped.

Every budget-caused close, including admission and `Stopped`, uses `0x4d03` with
`egress-budget`. Peers match both fields. This is distinct from `0x4d01` with
`counterpart-detached`, which retains the existing counterpart-loss recovery contract.

On each primary or candidate `#signaling` control stream, a paused edge writes
`{"type":"relay_data_paused","paused":true}` immediately after the initial presence event.
An `Open` attachment adds no event. The registry publishes budget changes before retiring
data attachments; every live signaling writer observes the newest value and writes `true`
on pause or `false` on reopening. `Stopped` only closes connections. The first new-month
sample publishes `Open`, so both peers immediately dial their paused data lanes with fresh
generations and attempt budgets, without a resume timer. Paused lanes never exhaust redials,
park the daemon peer, or trigger browser session rebind. Signaling and direct WebTransport
remain usable. Without a direct carrier, the existing browser link status says relay is
paused for the month.

Enforcement is sampled, not an exact packet quota. A reservation is persisted before its
in-memory extension is published, but the NIC observation reports bytes already sent;
traffic between samples, scheduler stalls, and non-relay traffic can exceed the recorded
reservation or monthly threshold. The HTB rate cap limits the sending rate, not that gap's
duration. A strict reserve-before-wire guarantee would require a kernel quota gate. The
configured replica has 2400 GiB for data and another 100 GiB for signaling; its 200 Mbit/s
cap is a rate backstop. Local runs use generous budgets on loopback, counting other loopback
traffic too.

## Certificate and registration

The edge serves a self-signed certificate. Peers pin its SHA-256 hash through
`serverCertificateHashes`, so no public CA is involved. The WebTransport specification caps
hash-pinned certificates at 14 days, so the edge always holds two, each issued for 13 days:
the one it serves and the one it will serve next (`src/cert.rs`). Both hashes reach peers out
of band: in the server's `/api/sessions/request` response and every renewal answer
(`edgeCertHashes`), and in the daemon's `registered` and `lease` control messages. On startup
it logs both pins:

```
edge self-signed certificates loaded; peers pin both hashes  cert_hash_b64=… next_cert_hash_b64=… valid_days=13
```

A rotation is due once the next certificate has been published for `ROTATION_PERIOD`
(6 days) or the served one is two periods old, so no certificate is pinned past its twelfth
day. The edge generates and persists a new next certificate, hot-reloads the endpoint onto the
one it already published, and publishes the new pair at once. Established connections stay
open, and a peer holding the pair from any time since the previous rotation still dials.
`SIGHUP` requests a rotation immediately. The identity directory holds both certificates and
keys plus `current` and `next` pointers, and each rotation deletes the generation it retired;
a restart reloads them, repairs a rotation cut between its two pointer writes, and catches up
on rotations that fell due while it was down.
Private key files are kept at mode `0600` on Unix.

Each replica publishes its public URL, region, and certificate hashes to the server at
`/api/edge/register`, then heartbeats every 30 seconds. The server drops a replica whose
heartbeat lapses for `EDGE_HEALTH_TTL_MS` (90 s) and refuses a URL already owned by another
live replica. Every POST carries `x-merkur-edge-id`, `x-merkur-edge-timestamp`, a fresh
32-byte `x-merkur-edge-nonce`, and an `x-merkur-edge-auth` HMAC-SHA-512 tag over the canonical
payload, edge id, method, and path, keyed by the replica's own 64-byte registration key. The
server rejects stale timestamps, fences nonce replay in Redis, and reads its copy of every key
from `EDGE_REGISTRATION_KEYS_JSON`, which `parseEdgeRegistrationKeys`
(`packages/config/src/server-config.ts`) fails closed on when malformed or duplicated.

## Configuration

| Env var | Default | Meaning |
| --- | --- | --- |
| `MERKUR_EDGE_PORT` | `4433` | UDP/QUIC listen port. |
| `MERKUR_EDGE_HOSTNAME` | `localhost` | Extra SAN on the certificate; advisory, the browser pins the hash. |
| `MERKUR_EDGE_REGISTER_URL` | required | Server `/api/edge/register` URL. Canonical HTTPS; loopback HTTP is accepted for development. |
| `MERKUR_EDGE_REGISTRATION_KEY` | required | Canonical base64url of this replica's distinct 64-byte HMAC-SHA-512 key. |
| `MERKUR_EDGE_EGRESS_RATE_MBIT` | required on a host | Aggregate egress ceiling in Mbit/s. `egress-cap.sh`, which `merkur-edge.service` runs as root before every start, installs it with `tc` (HTB, 10 ms burst, fq_codel beneath) on `MERKUR_EDGE_EGRESS_INTERFACE`, rebuilding the tree each time, and the relay does not start without it. Rendered per host from `egressRateMbit` in `deploy/service-hosts.json`: the host's line rate, so it shapes nothing honest traffic reaches. |
| `MERKUR_EDGE_EGRESS_INTERFACE` | required | Metered NIC, also shaped by the egress cap. Service hosts use `eth0`; local scripts use `lo0` on macOS and `lo` on Linux. Missing interfaces refuse startup. |
| `MERKUR_EDGE_DATA_BUDGET_GB` | required | Positive integer monthly data budget in GiB (2³⁰ bytes). |
| `MERKUR_EDGE_SIGNALING_RESERVE_GB` | required | Positive integer additional monthly signaling allowance in GiB. |
| `MERKUR_EDGE_ATTACH_TICKET_KEY` | required | Canonical base64url of the 64-byte deployment key every replica verifies attach tickets with; the same value as the server's `EDGE_ATTACH_TICKET_KEY`. The edge refuses to start without it. |
| `MERKUR_EDGE_ID` | required | Stable replica id, for example `nbg-1`; unique across the deployment. |
| `MERKUR_EDGE_REGION` | required | The host's location, for example `nbg`; a key of `ZONE_BY_EDGE_REGION` in `apps/server/src/services/ip-region.ts`. |
| `MERKUR_EDGE_PUBLIC_URL` | required | This replica's canonical root HTTPS WebTransport URL. |
| `MERKUR_EDGE_IDENTITY_DIR` | required | Durable directory for the certificate, private key, and exclusive egress ledger. |
| `RUST_LOG` | `info` | `tracing` env filter. |
| `MERKUR_EDGE_OTLP_ENDPOINT` | unset | OTLP base URL. Presence is the master switch for telemetry; unset, the edge only logs. |
| `MERKUR_EDGE_OTLP_TOKEN` | required with endpoint | Bearer token for the OTLP endpoint; in production the ingest-only `merkur-edge-ingest` (`bash scripts/tofu.sh output -raw axiom_edge_token`). |
| `MERKUR_EDGE_OTLP_DATASET` | required with endpoint | Dataset receiving traces and logs (`x-axiom-dataset`). |
| `MERKUR_EDGE_OTLP_METRICS_DATASET` | unset | Dataset receiving metrics (`x-axiom-metrics-dataset`). Unset disables metrics only. |
| `TELEMETRY_ENVIRONMENT` | `development` | `deployment.environment.name` resource attribute. |
| `MERKUR_VERSION` | edge crate version | `service.version` resource attribute; releases set it to the Merkur version. |

The public URL is the replica's identity, not its location: it may be a DNS name, since
`normalizeEdgeWebTransportUrl` (`packages/shared/src/edge-webtransport.ts`) accepts any HTTPS
host and nothing verifies a SAN. It must front exactly one process, or the browser lands in
one splice registry and the daemon in another.

## Telemetry

Spans are per session, never per frame: `edge.session.splice` covers a session's lifetime and
`edge.register.publish` each registration POST; the frame path touches counters and atomic
gauges only. Export runs on a dedicated thread off the Tokio runtime, so an unreachable
collector cannot stall the accept loop. Resources carry `service.name=merkur-edge`,
`service.version`, `deployment.environment.name`, `merkur.edge.id`, and `merkur.edge.region`.
Spans flush every 5 seconds and metrics every 60; a redeploy loses at most one interval.

With a metrics dataset configured the edge registers these instruments
(`apps/edge/src/metrics.rs`):

| Instrument | Kind | Meaning |
| --- | --- | --- |
| `merkur_edge_egress_month_bytes` | gauge | NIC bytes charged this UTC month, including forfeited reservations. |
| `merkur_edge_egress_reserved_bytes` | gauge | Durably reserved bytes this month. |
| `merkur_edge_egress_budget_state` | gauge | `0` Open, `1` SignalingOnly, `2` Stopped; no labels. |
| `merkur_edge_egress_ledger_initialized_total` | counter | Missing ledgers initialized; no labels. |
| `merkur_edge_sessions_active` | gauge | Registry slots with at least one peer attached. |
| `merkur_edge_sessions_paired` | gauge | Slots with both roles attached. |
| `merkur_edge_route_mailbox_drops_total` | counter | Datagrams dropped because the destination mailbox was full, by `role`. |
| `merkur_edge_session_attach_total` | counter | Attach attempts by `role` and `outcome`. |
| `merkur_edge_handshake_failures_total` | counter | Sessions rejected before splice admission. |
| `merkur_edge_pending_admissions_total` | counter | Pending-pool decisions other than plain admission, by `outcome`: `retry`, `refused`, or the place a full pool gave: `displaced_unproven`, `displaced_stale`, `displaced_share`. |
| `merkur_edge_session_task_admissions_total` | counter | Session-task pool decisions other than plain admission, by `outcome`: `refused`, or `displaced_share` when a full pool gave a newcomer another tenant's task. |
| `merkur_edge_datagram_egress_drops_total` | counter | Datagrams dropped at egress under backpressure. |
| `merkur_edge_datagrams_superseded_total` | counter | Unsent datagrams discarded when a browser leg blocked. |
| `merkur_edge_contained_stream_drop_panics_total` | counter | Panics contained while closing a QUIC stream; non-zero means a poisoned quinn mutex. |
| `merkur_edge_reliable_write_timeouts_total` | counter | Lane setup or record operations abandoned at their deadline. |
| `merkur_edge_pump_settle_timeouts_total` | counter | Session pumps aborted at the shutdown timeout. |
| `merkur_edge_unpaired_pruned_total` | counter | Half-paired slots retired by the expiry sweep. |
| `merkur_edge_cert_rotations_total` | counter | Certificate rotations by outcome. |
| `merkur_edge_registration_publish_total` | counter | Registration publish attempts by outcome. |
| `merkur_edge_quic_datagrams_total` | counter | QUIC DATAGRAM frames received and sent; the denominator for the drop counters. |
| `merkur_edge_quic_packets_sent_total` | counter | QUIC packets sent on a peer connection. |
| `merkur_edge_quic_packets_lost_total` | counter | QUIC packets declared lost. |
| `merkur_edge_quic_congestion_events_total` | counter | QUIC congestion events, as distinct from random loss. |
| `merkur_edge_quic_black_holes_total` | counter | QUIC black holes detected. |
| `merkur_edge_quic_udp_bytes_total` | counter | UDP payload bytes including retransmits (`By`). |
| `merkur_edge_session_rtt_ms` | histogram | Final QUIC path RTT at teardown (`ms`). |
| `merkur_edge_session_mtu_bytes` | histogram | Final QUIC path MTU at teardown (`By`). |
| `merkur_edge_session_duration_ms` | histogram | Peer attachment lifetime by role and exit reason (`ms`). |

## Build, run, and deploy

Build from the repository root so the workspace lockfile and the vendored QUIC and
WebTransport patches apply. Run against a server that accepts edge registration:

```bash
MERKUR_EDGE_REGISTER_URL=http://127.0.0.1:3100/api/edge/register \
MERKUR_EDGE_REGISTRATION_KEY=<canonical-base64url-64-byte-key> \
MERKUR_EDGE_ATTACH_TICKET_KEY=<the server's EDGE_ATTACH_TICKET_KEY> \
MERKUR_EDGE_ID=local-1 \
MERKUR_EDGE_REGION=local \
MERKUR_EDGE_PUBLIC_URL=https://127.0.0.1:4433 \
MERKUR_EDGE_IDENTITY_DIR=.local/edge-identity \
MERKUR_EDGE_EGRESS_INTERFACE=lo0 \
MERKUR_EDGE_DATA_BUDGET_GB=1000000 \
MERKUR_EDGE_SIGNALING_RESERVE_GB=100000 \
bazel run //apps/edge:merkur-edge
```

Use `lo` instead of `lo0` on Linux.

`bazel test //apps/edge/...` runs the in-memory and real-QUIC regressions. `probe` exercises a
running edge with one reliable echo lane plus datagrams; `hol_probe` floods a display lane
while pinging a control lane and fails on head-of-line inflation. The real-browser topology
test runs two replicas in Chromium through a coordinated certificate rotation:

```bash
MERKUR_EDGE_URL=https://localhost:4433 MERKUR_EDGE_CERT_HASH=<base64-sha256> \
MERKUR_EDGE_ATTACH_TICKET_KEY=<the edge's attach ticket key> \
bazel run //apps/edge:probe
bun run test:e2e:edge-topology
```

### Forwarding profiles

The ignored release test `authenticated_forwarding_profile` uses the real accept loop,
signed attach tickets, and QUIC endpoints from the liveness fixture. Endpoints verify every
opaque datagram and reliable body. Run it alone, with no builds or other workloads in flight:

```bash
EDGE_PROFILE_WORKLOAD=typing EDGE_PROFILE_WORKERS=default \
bazel run --config=release //apps/edge:bin_unit -- \
  authenticated_forwarding_profile --ignored --nocapture --test-threads=1
```

`EDGE_PROFILE_WORKLOAD` selects `typing` (57-byte closed-loop datagrams), `burst` (32-datagram
display bursts), `slow` (typing while a reliable receiver has exhausted stream credit), or
`concurrent` (eight sessions). The slow case waits for the actual QUIC stream-credit event,
then verifies backpressure and drains every reliable record. `EDGE_PROFILE_WORKERS` selects
Tokio's `default` worker count, `current` for a single-thread runtime, or a positive worker
count. It affects the entire fixture, including its endpoints; scheduler conclusions need
an isolated edge process and unchanged endpoint runtimes too.

The `@@edge-forward-profile` JSON reports delivered latency and receive-to-egress-admission
residence distributions, datagram-pump polls, waker invocations, poll-scoped allocations and
allocated bytes, and egress drops. Residence ends at QUIC queue admission, before network
delivery. Waker invocations are neither kernel wakeups nor context switches. Allocation
counts cover the two datagram pumps, including queue metadata; they exclude endpoint and
QUIC-driver allocations. Instrumentation is test-only. The ownership regressions separately
check that datagram payloads and reliable chunks keep their received storage at admission.

Use `hol_probe` against a separately running edge for persistent reliable-flood contention,
and the browser transport harness for server issuance, Noise authentication, PTY traffic and
presentation. Retain exact native artifacts and compare equal completed work, latency tails,
CPU and RSS as described in [the performance guide](../../docs/performance.md).

Production runs the release binary Bazel builds from the workspace's one lockfile
(`bazel run --config=release //tools/bazel/release:service_binaries`, Linux x86_64) on the
service hosts in `deploy/service-hosts.json`, under `merkur-edge.service`: a transient user
with no capabilities, its identity in the unit's state directory, and `egress-cap.sh` run as
root before every start. Each host lists its address, the SSH host key the release pins, the
edge's id, region, public URL, rate cap, data budget and signaling reserve, and the STUN
responder's addresses and ports. `scripts/service-hosts.ts` renders the non-secret
`/etc/merkur/edge.env` per release, and refuses a duplicate host, address, id or URL, a
non-canonical public URL, and a region missing from `ZONE_BY_EDGE_REGION`, which would leave
`selectEdge` unable to rank the edge.

```bash
bun run service-hosts list            # the hosts, and where
bun run service-hosts stun-servers    # the server's STUN_SERVERS for these hosts
bun run service-hosts render <host> <version> <server-origin> <dir>
```

Adding a host: give it a public IPv4 that routes to exactly that machine, a floating IPv4
assigned to it for the STUN responder's second observer, and its own IPv6 /64; generate a registration key and add it to the server's `EDGE_REGISTRATION_KEYS_JSON`;
write `/etc/merkur/edge.secrets.env` (`MERKUR_EDGE_ATTACH_TICKET_KEY`,
`MERKUR_EDGE_REGISTRATION_KEY`, and `MERKUR_EDGE_OTLP_TOKEN` from `bash scripts/tofu.sh output
-raw axiom_edge_token`) and `/etc/merkur/stun.secrets.env`
(`MERKUR_STUN_TICKET_KEY`), both mode 0600; add the deploy key to root's `authorized_keys`;
add the host to `deploy/service-hosts.json` with its `ssh-ed25519` host key; and set the
server's `STUN_SERVERS` to `bun run service-hosts stun-servers`. The next release installs
and starts both services. Browsers and daemons learn the URL and pin from the server, so no
client release is involved.
